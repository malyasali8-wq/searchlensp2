import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList } from 'node:net';

// Private, loopback, link-local and other reserved IPv4 space. A hostname that
// resolves into any of these is refused, so the function cannot be used to
// reach anything that is not on the public internet.
const reserved = new BlockList();
for (const subnet of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16',
  '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/3']) {
  const [ip, bits] = subnet.split('/');
  reserved.addSubnet(ip, +bits);
}

const PAGE_LIMIT = 1800000;   // 1.8 MB of HTML
const FILE_LIMIT = 520000;    // robots.txt / llms.txt
const MAX_HOPS = 4;
const UA = 'Mozilla/5.0 (compatible; SEOGlint/1.0; +https://www.seoglint.com)';

function validate(u) {
  if (!['https:', 'http:'].includes(u.protocol) || u.port || u.username || u.password ||
      u.href.length > 2048 || !/\.[a-z]{2,}$/i.test(u.hostname) ||
      /(^|\.)(localhost|local|internal|intranet|test|invalid|example|onion)$/i.test(u.hostname) ||
      /\/api\//i.test(u.pathname) ||
      [...u.searchParams.keys()].some(k => /token|secret|password|session|signature|api.key|nonce/i.test(k))) {
    throw Error('rejected');
  }
  u.hash = '';
  return u;
}

// Fetches one URL. The hostname is resolved once and that address is pinned for
// the request, so a DNS answer cannot change between the check and the connect.
// Redirects are followed by hand so every hop is validated and pinned too.
// Fetches one URL and follows redirects by hand, recording every hop. Each hop
// is validated, resolved once and pinned, exactly as in api/scan.js. Unlike
// scan.js this keeps going on a non-200 so the final status can be reported.
async function trace(start, signal) {
  const chain = [];
  let u = start;
  for (let hop = 0; ; hop++) {
    validate(u);
    const { address } = await lookup(u.hostname, { family: 4 });
    if (reserved.check(address)) throw Error('Unavailable host');
    const r = await new Promise((resolve, reject) => {
      const req = (u.protocol === 'https:' ? https : http).get(u, {
        signal, agent: false, family: 4,
        lookup: (_h, _o, cb) => cb(null, address, 4),
        headers: { 'User-Agent': UA, 'Accept-Encoding': 'identity', 'Accept': 'text/html,application/xhtml+xml,*/*;q=0.5' }
      }, res => {
        const status = res.statusCode, headers = res.headers;
        res.on('error', reject);
        if ([301, 302, 303, 307, 308].includes(status) && headers.location) {
          resolve({ status, headers, body: '', next: headers.location }); res.destroy(); return;
        }
        const type = String(headers['content-type'] || '');
        if ((headers['content-encoding'] && headers['content-encoding'] !== 'identity') || (type && !/html|xml|text\/plain/i.test(type))) {
          resolve({ status, headers, body: '', skipped: true }); res.destroy(); return;
        }
        const chunks = []; let size = 0;
        res.on('data', c => {
          size += c.length;
          if (size > PAGE_LIMIT) { resolve({ status, headers, body: Buffer.concat(chunks).toString('utf8'), cut: true }); res.destroy(); return; }
          chunks.push(c);
        });
        res.on('end', () => resolve({ status, headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
    });
    chain.push({ url: u.href, status: r.status, location: r.next || null });
    if (!r.next) return { ...r, url: u.href, chain };
    if (hop >= MAX_HOPS) throw Error('Redirect limit');
    u = new URL(r.next, u);
  }
}

const decode = t => t.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n));
const clean = t => decode(t.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

// Phrases that a page shows when the thing asked for is not there. Matched
// against the title, the H1 and the start of the visible text.
const MISSING = /\b(page not found|not found|404|no longer available|does(?: not|n't) exist|could(?: not|n't) be found|no (?:matching )?(?:products|results|items)(?: found)?|nothing (?:was )?found|product (?:is )?unavailable|has been removed|no posts found|oops)\b/i;
const LOADING = /^(loading|please wait|just a moment)\b/i;

function analyse(page) {
  const html = page.body || '';
  const head = (html.match(/<head[\s\S]*?<\/head>/i) || [''])[0];
  const title = clean((head.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || ['', ''])[1]).slice(0, 300);
  const metas = [...head.matchAll(/<meta\b[^>]*>/gi)].map(m => m[0]);
  const robotsMeta = metas.filter(m => /name=["']?(robots|googlebot)\b/i.test(m)).map(m => (m.match(/content=["']([^"']*)/i) || ['', ''])[1]).join(', ');
  const xRobots = String(page.headers['x-robots-tag'] || '');
  const canonTag = (head.match(/<link\b[^>]*rel=["']?canonical\b[^>]*>/i) || [''])[0];
  const canonical = (canonTag.match(/href=["']([^"']*)/i) || ['', ''])[1];
  let bodyHtml = (html.match(/<body[\s\S]*$/i) || [html])[0]
    .replace(/<(script|style|noscript|template|svg|iframe)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const main = bodyHtml.match(/<main\b[\s\S]*?<\/main>/i);
  const region = main ? main[0] : bodyHtml.replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, ' ');
  const h1 = clean((region.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i) || bodyHtml.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i) || ['', ''])[1]).slice(0, 300);
  const text = clean(region);
  const words = text ? text.split(' ').length : 0;
  const scripts = (html.match(/<script\b/gi) || []).length;
  return {
    title, h1, canonical, robots: [robotsMeta, xRobots].filter(Boolean).join(' | '),
    words, scripts, sample: text.slice(0, 400), truncated: !!page.cut, skipped: !!page.skipped,
    missingIn: [['title', title], ['h1', h1], ['text', text.slice(0, 300)]].filter(([, v]) => MISSING.test(v)).map(([k]) => k),
    loading: LOADING.test(text)
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const origin = req.headers.origin;
  if (origin && !/^https:\/\/(www\.)?seoglint\.com$/i.test(origin)) {
    return res.status(403).json({ success: false, message: 'This endpoint only serves SEOGlint.' });
  }
  if (req.method !== 'GET') return res.status(405).json({ success: false, message: 'Send a GET request.' });

  let target;
  try {
    let raw = String(req.query.url || '').trim();
    if (!raw) return res.status(400).json({ success: false, message: 'Enter a URL to check.' });
    if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
    target = validate(new URL(raw));
  } catch {
    return res.status(400).json({ success: false, message: 'Enter a public web address. Private addresses, custom ports, logins and links with tokens are not checked.' });
  }

  const signal = AbortSignal.timeout(8500);
  // Control request: an address on the same site that cannot exist. If it
  // answers 200, the site treats every unknown URL as a working page.
  const probe = new URL('/seoglint-missing-' + Math.random().toString(36).slice(2, 10) + '-page', target.origin);
  const [main, control] = await Promise.allSettled([trace(target, signal), trace(probe, signal)]);
  if (main.status !== 'fulfilled') {
    return res.status(400).json({ success: false, message: 'The page could not be fetched. Check that it is public and responds within 8 seconds, with at most 4 redirects.' });
  }
  const page = main.value;
  let controlOut = null;
  if (control.status === 'fulfilled') {
    const c = control.value, ca = analyse(c);
    controlOut = { url: probe.href, finalUrl: c.url, status: c.status, chain: c.chain, words: ca.words, title: ca.title, missingIn: ca.missingIn };
  }
  return res.status(200).json({
    success: true,
    url: target.href, finalUrl: page.url, status: page.status, chain: page.chain,
    ...analyse(page),
    control: controlOut
  });
}
