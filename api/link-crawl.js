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

// ---------------------------------------------------------------------------
// Internal link crawler. Starts at one public page, follows <a href> links on
// the same site breadth-first and records how many clicks each page is from
// the start page. Every request uses the same validation, DNS pinning and
// private-address block as api/scan.js. robots.txt is obeyed.

const MAX_PAGES = 100;
const CONCURRENCY = 6;
const BUDGET_MS = 45000;
const PER_PAGE_MS = 9000;
const SITEMAP_LIMIT = 3000000;
const SKIP_EXT = /\.(jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|pdf|zip|gz|rar|7z|mp[34]|m4a|wav|ogg|webm|mov|avi|wmv|flv|docx?|xlsx?|pptx?|csv|txt|xml|json|rss|atom|css|js|mjs|map|woff2?|ttf|otf|eot|exe|dmg|apk)$/i;

// Best-effort limit per warm instance: a few crawls per address every 10 minutes.
const recent = new Map();
function allowed(ip) {
  const now = Date.now(), list = (recent.get(ip) || []).filter(t => now - t < 600000);
  if (list.length >= 5) { recent.set(ip, list); return false; }
  list.push(now); recent.set(ip, list);
  if (recent.size > 5000) recent.clear();
  return true;
}

const siteKey = h => h.toLowerCase().replace(/^www\./, '');

// One request, no redirects followed. The resolved address is pinned.
async function fetchOnce(u, limit, deadline) {
  validate(u);
  const { address } = await lookup(u.hostname, { family: 4 });
  if (reserved.check(address)) throw Error('Unavailable host');
  const signal = AbortSignal.timeout(Math.max(500, Math.min(PER_PAGE_MS, deadline - Date.now())));
  return new Promise((resolve, reject) => {
    const req = (u.protocol === 'https:' ? https : http).get(u, {
      signal, agent: false, family: 4,
      lookup: (_h, _o, cb) => cb(null, address, 4),
      headers: { 'User-Agent': UA, 'Accept-Encoding': 'identity', 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.5' }
    }, res => {
      const status = res.statusCode, headers = res.headers;
      res.on('error', reject);
      if (status >= 300 && status < 400) { resolve({ status, headers, body: '', location: headers.location || null }); res.destroy(); return; }
      const type = String(headers['content-type'] || '');
      if (status >= 400 || (headers['content-encoding'] && headers['content-encoding'] !== 'identity') || (type && !/html|xml|text\/plain/i.test(type))) {
        resolve({ status, headers, body: '', type }); res.destroy(); return;
      }
      const chunks = []; let size = 0;
      res.on('data', c => {
        size += c.length;
        if (size > limit) { resolve({ status, headers, type, body: Buffer.concat(chunks).toString('utf8'), cut: true }); res.destroy(); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status, headers, type, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
  });
}

// robots.txt: the group for SEOGlint if there is one, otherwise the * group.
function parseRobots(text) {
  const groups = []; let cur = null, lastWasAgent = false; const sitemaps = [];
  for (let line of String(text).split(/\r?\n/)) {
    line = line.replace(/#.*/, '').trim(); if (!line) continue;
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i); if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'sitemap') { if (val) sitemaps.push(val); continue; }
    if (key === 'user-agent') {
      if (!lastWasAgent || !cur) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(val.toLowerCase()); lastWasAgent = true; continue;
    }
    lastWasAgent = false;
    if (cur && (key === 'allow' || key === 'disallow')) cur.rules.push({ allow: key === 'allow', path: val });
  }
  const mine = groups.filter(g => g.agents.some(a => a !== '*' && 'seoglint'.includes(a)));
  const rules = (mine.length ? mine : groups.filter(g => g.agents.includes('*'))).flatMap(g => g.rules).filter(r => r.path);
  return { rules, sitemaps };
}
function robotsAllows(rules, u) {
  const target = u.pathname + u.search; let best = null;
  for (const r of rules) {
    const re = new RegExp('^' + r.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$'));
    if (re.test(target) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))) best = r;
  }
  return !best || best.allow;
}

const decode = t => t.replace(/&amp;/g, '&').replace(/&#0?38;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ');
const attr = (tag, name) => { const m = tag.match(new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i')); return m ? decode(m[1] ?? m[2] ?? m[3] ?? '') : null; };

function parsePage(html) {
  const clean = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|noscript|template)\b[\s\S]*?<\/\1>/gi, ' ');
  const head = (clean.match(/<head[\s\S]*?<\/head>/i) || [''])[0];
  const title = decode(((head.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || ['', ''])[1]).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()).slice(0, 200);
  const metas = [...head.matchAll(/<meta\b[^>]*>/gi)].map(m => m[0]);
  const robots = metas.filter(m => /name\s*=\s*["']?(robots|googlebot)\b/i.test(m)).map(m => attr(m, 'content') || '').join(', ');
  const canonTag = [...head.matchAll(/<link\b[^>]*>/gi)].map(m => m[0]).find(t => /rel\s*=\s*["']?[^"'>]*\bcanonical\b/i.test(t));
  const baseTag = (head.match(/<base\b[^>]*>/i) || [''])[0];
  const links = [];
  for (const m of clean.matchAll(/<a\b[^>]*>/gi)) {
    const href = attr(m[0], 'href'); if (!href) continue;
    const rel = (attr(m[0], 'rel') || '').toLowerCase();
    links.push({ href: href.trim(), nofollow: /\bnofollow\b/.test(rel) });
  }
  return { title, robots, canonical: canonTag ? attr(canonTag, 'href') : null, base: baseTag ? attr(baseTag, 'href') : null, links };
}

function normal(href, baseUrl, key) {
  if (!href || /^(#|mailto:|tel:|javascript:|data:|sms:|ftp:)/i.test(href)) return null;
  let u; try { u = new URL(href, baseUrl); } catch { return null; }
  if (!['http:', 'https:'].includes(u.protocol) || siteKey(u.hostname) !== key || u.port || u.username) return null;
  u.hash = '';
  if (SKIP_EXT.test(u.pathname) || /\/api\//i.test(u.pathname) || u.href.length > 2048) return null;
  return u.href;
}

async function readSitemaps(origin, listed, key, deadline) {
  const out = new Set(); const queue = listed.length ? listed.slice(0, 3) : [origin + '/sitemap.xml'];
  let fetched = 0, found = false;
  while (queue.length && fetched < 6 && Date.now() < deadline) {
    let u; try { u = new URL(queue.shift()); if (siteKey(u.hostname) !== key) continue; } catch { continue; }
    fetched++;
    try {
      let r = await fetchOnce(u, SITEMAP_LIMIT, deadline);
      if (r.status >= 300 && r.status < 400 && r.location) { const n = new URL(r.location, u); if (siteKey(n.hostname) === key) r = await fetchOnce(n, SITEMAP_LIMIT, deadline); }
      if (r.status !== 200 || !/<(urlset|sitemapindex)\b/i.test(r.body)) continue;
      found = true;
      const locs = [...r.body.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map(m => decode(m[1]));
      if (/<sitemapindex\b/i.test(r.body)) queue.push(...locs.slice(0, 5));
      else for (const l of locs) { const n = normal(l, u, key); if (n) out.add(n); if (out.size >= 2000) break; }
    } catch {}
  }
  return { found, urls: out };
}

async function crawl(start, started) {
  const deadline = started + BUDGET_MS;
  // Resolve redirects on the start URL first, staying on the same site.
  let first = new URL(start.href), r, hops = 0;
  for (;;) {
    r = await fetchOnce(first, PAGE_LIMIT, deadline);
    if (r.status >= 300 && r.status < 400 && r.location && hops < MAX_HOPS) {
      const n = new URL(r.location, first);
      if (siteKey(n.hostname) !== siteKey(first.hostname)) return { error: 'The start page redirects to another site (' + n.hostname + '). Enter that address instead.' };
      first = n; hops++; continue;
    }
    break;
  }
  if (r.status !== 200 || !r.body) return { error: 'The start page answered ' + r.status + (r.body ? '' : ' without HTML') + ', so there are no links to follow.' };
  const key = siteKey(first.hostname), origin = first.origin;

  let robots = { rules: [], sitemaps: [] }, robotsFound = false;
  try {
    const rr = await fetchOnce(new URL('/robots.txt', origin), FILE_LIMIT, deadline);
    if (rr.status === 200 && rr.body && !/<html/i.test(rr.body)) { robots = parseRobots(rr.body); robotsFound = true; }
  } catch {}
  const sitemapTask = readSitemaps(origin, robots.sitemaps, key, deadline);

  const pages = new Map();       // url -> record
  const inlinks = new Map();     // url -> Set(source)
  const queue = [];
  const enqueue = (url, depth, from) => {
    if (from) { if (!inlinks.has(url)) inlinks.set(url, new Set()); inlinks.get(url).add(from); }
    if (pages.has(url)) { const r = pages.get(url); if (r.status === null && depth < r.depth) r.depth = depth; return; }
    pages.set(url, { url, depth, status: null });
    queue.push(url);
  };
  pages.set(first.href, { url: first.href, depth: 0, status: null });
  let blocked = 0, fetchedCount = 0, capped = null;

  async function handle(url, pre) {
    const rec = pages.get(url);
    const u = new URL(url);
    if (robotsFound && !robotsAllows(robots.rules, u)) { rec.status = 'blocked'; blocked++; return; }
    let res;
    try { res = pre || await fetchOnce(u, PAGE_LIMIT, deadline); }
    catch (e) { rec.status = 'error'; return; }
    fetchedCount++;
    rec.status = res.status;
    if (res.status >= 300 && res.status < 400) {
      let to = null; try { to = res.location ? new URL(res.location, u) : null; } catch {}
      rec.redirectTo = to ? to.href : null;
      const n = to ? normal(to.href, u, key) : null;
      if (n) enqueue(n, rec.depth, null);
      return;
    }
    if (res.status !== 200 || !res.body) { if (res.status === 200) rec.note = 'Not HTML'; return; }
    const p = parsePage(res.body);
    rec.title = p.title; rec.noindex = /noindex/i.test(p.robots) || /noindex/i.test(String(res.headers['x-robots-tag'] || ''));
    let base = u; if (p.base) { try { base = new URL(p.base, u); } catch {} }
    if (p.canonical) { try { const c = new URL(p.canonical, base); c.hash = ''; if (c.href !== url) rec.canonical = c.href; } catch {} }
    const out = new Set(); let nofollow = 0;
    for (const l of p.links) {
      const n = normal(l.href, base, key); if (!n || n === url) continue;
      if (l.nofollow) { nofollow++; continue; }
      out.add(n);
    }
    rec.outlinks = out.size; if (nofollow) rec.nofollow = nofollow;
    if (res.cut) rec.note = 'Page over 1.8 MB, only the first part was read';
    for (const n of out) enqueue(n, rec.depth + 1, url);
  }

  await handle(first.href, r);
  const running = new Set();
  while (queue.length || running.size) {
    while (queue.length && running.size < CONCURRENCY) {
      if (fetchedCount + running.size >= MAX_PAGES) { capped = 'pages'; break; }
      if (Date.now() > deadline - 1500) { capped = 'time'; break; }
      queue.sort((a, b) => pages.get(a).depth - pages.get(b).depth);
      const url = queue.shift();
      const t = handle(url).finally(() => running.delete(t));
      running.add(t);
    }
    if (!running.size) break;
    await Promise.race(running);
  }
  const unvisited = [...pages.values()].filter(p => p.status === null).length;
  const complete = !capped && unvisited === 0;

  const sm = await Promise.race([sitemapTask, new Promise(res => setTimeout(() => res({ found: false, urls: new Set(), late: true }), Math.max(0, deadline + 4000 - Date.now())))]);
  const known = new Set(pages.keys());
  const redirectTargets = new Set([...pages.values()].map(p => p.redirectTo).filter(Boolean));
  const notLinked = [...sm.urls].filter(u => !known.has(u) && !redirectTargets.has(u));

  const list = [...pages.values()].map(p => ({
    url: p.url, depth: p.depth, status: p.status,
    inlinks: inlinks.has(p.url) ? inlinks.get(p.url).size : 0,
    linkedFrom: inlinks.has(p.url) ? [...inlinks.get(p.url)].slice(0, 3) : [],
    outlinks: p.outlinks ?? null, title: p.title || '', noindex: !!p.noindex,
    canonical: p.canonical || null, redirectTo: p.redirectTo || null, nofollow: p.nofollow || 0, note: p.note || null
  }));
  return {
    success: true, start: start.href, site: origin, complete, capped, maxPages: MAX_PAGES,
    crawled: fetchedCount, discovered: list.length, blocked, robotsFound,
    sitemap: { found: sm.found, urls: sm.urls.size, late: !!sm.late },
    notLinked: notLinked.slice(0, 500), notLinkedCount: notLinked.length,
    elapsedMs: Date.now() - started, pages: list
  };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const origin = req.headers.origin;
  if (origin && !/^https:\/\/(www\.)?seoglint\.com$/i.test(origin)) return res.status(403).json({ success: false, message: 'This endpoint only serves SEOGlint.' });
  if (req.method !== 'GET') return res.status(405).json({ success: false, message: 'Send a GET request.' });
  let start;
  try {
    let raw = String(req.query.url || '').trim();
    if (!raw) return res.status(400).json({ success: false, message: 'Enter a website address to crawl.' });
    if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
    start = validate(new URL(raw));
  } catch {
    return res.status(400).json({ success: false, message: 'Enter a public website address. Private addresses, custom ports, logins and links with tokens are not crawled.' });
  }
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
  if (!allowed(ip)) return res.status(429).json({ success: false, message: 'Too many crawls from your connection. Please wait a few minutes and try again.' });
  const started = Date.now();
  try {
    const out = await crawl(start, started);
    if (out.error) return res.status(400).json({ success: false, message: out.error });
    return res.status(200).json(out);
  } catch {
    return res.status(400).json({ success: false, message: 'The site could not be crawled. Check that the address is public and answers within a few seconds.' });
  }
}
