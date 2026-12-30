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
      /\/api\/scan\b/i.test(u.pathname) ||
      [...u.searchParams.keys()].some(k => /token|secret|password|session|signature|api.key|nonce/i.test(k))) {
    throw Error('rejected');
  }
  u.hash = '';
  return u;
}

// Fetches one URL. The hostname is resolved once and that address is pinned for
// the request, so a DNS answer cannot change between the check and the connect.
// Redirects are followed by hand so every hop is validated and pinned too.
async function read(u, limit, signal, hops = 0) {
  validate(u);
  const { address } = await lookup(u.hostname, { family: 4 });
  if (reserved.check(address)) throw Error('Unavailable host');
  const data = await new Promise((resolve, reject) => {
    const req = (u.protocol === 'https:' ? https : http).get(u, {
      signal, agent: false, family: 4,
      lookup: (_h, _o, cb) => cb(null, address, 4),
      headers: { 'User-Agent': UA, 'Accept-Encoding': 'identity', 'Accept': 'text/html,text/plain,application/xhtml+xml,*/*;q=0.5' }
    }, res => {
      const status = res.statusCode, headers = res.headers;
      res.on('error', reject);
      if ([301, 302, 303, 307, 308].includes(status) && headers.location) {
        resolve({ next: headers.location }); res.destroy(); return;
      }
      if (status !== 200) { resolve({ status, headers, body: '' }); res.destroy(); return; }
      if (headers['content-encoding'] && headers['content-encoding'] !== 'identity') {
        reject(Error('Encoded response')); res.destroy(); return;
      }
      const chunks = []; let size = 0;
      res.on('data', chunk => {
        size += chunk.length;
        if (size > limit) { reject(Error('Response too large')); res.destroy(); return; }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status, headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
  });
  if (data.next) {
    if (hops >= MAX_HOPS) throw Error('Redirect limit');
    return read(new URL(data.next, u), limit, signal, hops + 1);
  }
  return { ...data, url: u.href, hops };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // Same-origin only. Nothing on the site calls this from another host, and the
  // wildcard that used to sit here let any page on the web spend our quota.
  const origin = req.headers.origin;
  if (origin && !/^https:\/\/(www\.)?seoglint\.com$/i.test(origin)) {
    return res.status(403).json({ success: false, message: 'Yeh endpoint sirf SEOGlint ke liye hai' });
  }
  if (req.method !== 'GET') {
    return res.status(405).json({ success: false, message: 'GET request bhejein' });
  }

  const { url } = req.query;
  if (!url) return res.status(400).json({ success: false, message: 'URL enter karna zaroori hai' });

  let target;
  try {
    let raw = String(url).trim();
    if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
    target = validate(new URL(raw));
  } catch {
    return res.status(400).json({
      success: false,
      message: 'Aik public website ka URL dein. Private address, custom port, login details ya token wale link check nahi hote.'
    });
  }

  const signal = AbortSignal.timeout(8500);
  let page;
  try {
    page = await read(target, PAGE_LIMIT, signal);
  } catch {
    return res.status(400).json({ success: false, message: 'Website open nahi ho saki. Access, redirects, timeout ya 1.8 MB limit check karein.' });
  }
  if (page.status !== 200) {
    return res.status(400).json({ success: false, message: 'Website open nahi ho saki (Status: ' + page.status + ')' });
  }

  // robots.txt and llms.txt, from the origin the user asked about. An HTML body
  // is a soft 404, not a file.
  const getFile = async (path) => {
    try {
      const r = await read(new URL(path, target.origin), FILE_LIMIT, signal);
      if (r.status >= 500) return { text: '', status: 'unreachable' };
      if (r.status !== 200) return { text: '', status: 'missing' };
      const ct = (r.headers['content-type'] || '').toLowerCase();
      const looksHtml = /^\s*(<!doctype|<html|<head|<body|<\?xml)/i.test(r.body.slice(0, 200));
      if (ct.includes('text/html') || looksHtml) return { text: '', status: 'invalid' };
      return { text: r.body, status: 'ok' };
    } catch {
      return { text: '', status: 'unreachable' };
    }
  };
  const [rf, lf] = await Promise.all([getFile('/robots.txt'), getFile('/llms.txt')]);

  return res.status(200).json({
    success: true,
    url: target.href,
    finalUrl: page.url,
    status: page.status,
    hops: page.hops,
    html: page.body,
    robots: rf.text,
    llms: lf.text,
    robotsStatus: rf.status,
    llmsStatus: lf.status
  });
}
