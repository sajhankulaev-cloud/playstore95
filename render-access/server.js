'use strict';

// Separate public entry for PlayStore95. No database, login, or third-party targets.
const http = require('node:http');
const https = require('node:https');
const { pipeline } = require('node:stream');

const HOST = 'playstore95.ru';
const origin = 'https://' + HOST;
const pool = new https.Agent({ keepAlive: true, maxSockets: 32, maxFreeSockets: 8 });
const pages = new Set(['/', '/index.html', '/lite.html', '/ps95_optovik', '/ps95_optovik/lite']);
const assets = new Set(['/favicon.ico', '/ps95-ui.js', '/ps95-ui.css', '/snow.js',
  '/storefront.js', '/game-page.js', '/product-caption.js', '/ps95-art.js',
  '/styles.css', '/game-page.css', '/storefront-theme.css', '/subscriptions.css']);
const catalog = new Set([
  'storefront-start','allgames','bestsellers','cart-items','calculator','discount-banners',
  'discount-dates','game-editions','game-regions','games','meta','multiplayer','newreleases',
  'optimized-image','preorders','search','snow','subgames','subscriptions-prices'
].map(name => '/api/' + name));

function visible(path) {
  if (pages.has(path) || assets.has(path) || catalog.has(path)) return true;
  if (/^\/(?:(?:ps95_optovik\/)?game|api\/game-page)\/[a-zA-Z0-9_:-]{1,180}\/?$/.test(path)) return true;
  if (/^\/api\/trailer\/[a-zA-Z0-9_:-]{1,180}\/\d{1,4}$/.test(path)) return true;
  return /^\/(?:img|fonts|banners)\/(?:[\w-]+\/)*[\w-][\w.-]*\.(?:png|jpe?g|webp|avif|gif|ico|woff2?|ttf)$/i.test(path);
}

function dynamic(path) {
  return pages.has(path) || path.startsWith('/game/') || path.startsWith('/ps95_optovik/') ||
    (path.startsWith('/api/') && path !== '/api/optimized-image' && !path.startsWith('/api/trailer/'));
}

function reply(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

// Never redirect the customer's browser back to the primary address.
// The image optimizer may fall back to the same original PlayStation image.
function locationFor(location, requestPath, path) {
  try {
    const dest = new URL(location, origin + requestPath);
    if (dest.username || dest.password || dest.port) return null;
    if (dest.origin === origin && visible(dest.pathname) &&
        dest.pathname + dest.search !== requestPath) return dest.pathname + dest.search + dest.hash;
    if (path === '/api/optimized-image' && dest.protocol === 'https:' &&
        /(^|\.)playstation\.(net|com)$/.test(dest.hostname) &&
        dest.href === new URL(new URL(origin + requestPath).searchParams.get('u')).href) return dest.href;
  } catch {}
  return null;
}

let active = 0;
function handle(req, res) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return reply(res,405,'Method not allowed');
  }
  if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) !== 0)
    return reply(res,400,'Unexpected request body');
  // Fail fast if the primary domain is ever pointed at this entry.
  if (req.headers['x-ps95-entry']) return reply(res,508,'Routing loop');
  const target = req.url;
  if (!target.startsWith('/') || target.startsWith('//') || /[\\#\x00-\x20\x7f]/.test(target))
    return reply(res,400,'Invalid URL');
  const path = target.split('?',1)[0];
  if (path === '/healthz') return reply(res,200,'PS95 Render access OK');
  if (path === '/robots.txt') return reply(res,200,'User-agent: *\nDisallow: /\n');
  // Only literal known paths are forwarded. Keep query encoding intact for images and search.
  if (!visible(path)) return reply(res,404,'Страница не найдена');
  if (active >= 96) {
    res.setHeader('Retry-After','5');
    return reply(res,503,'Магазин занят. Обновите страницу через несколько секунд.');
  }
  const headers = { host: HOST, 'x-ps95-entry': '1' };
  const page = pages.has(path) || /^\/(?:ps95_optovik\/)?game\/[a-zA-Z0-9_:-]{1,180}\/?$/.test(path);
  // Only the anonymous counter cookie can cross the public proxy.
  // Never send customer/admin cookies or incoming authorization headers upstream.
  if(page && req.method === 'GET') {
    headers['x-ps95-visitor-cookie'] = '1';
    const id = String(req.headers.cookie || '').match(/(?:^|;\s*)ps95_visit=([a-f0-9]{32})(?:;|$)/)?.[1];
    if(id) headers.cookie = 'ps95_visit=' + id;
    for(const name of ['sec-fetch-dest','sec-fetch-mode','purpose','sec-purpose','x-purpose']){
      if(req.headers[name]) headers[name] = req.headers[name];
    }
  }
  for (const key of ['accept','accept-encoding','accept-language','range','if-range','user-agent']) {
    if (req.headers[key]) headers[key] = req.headers[key];
  }
  if (!dynamic(path)) {
    for (const key of ['if-modified-since','if-none-match']) if (req.headers[key]) headers[key] = req.headers[key];
  }
  // Older wholesale clients use the referring page instead of wholesale=1.
  if (req.headers.referer && path.startsWith('/api/')) {
    try {
      const ref = new URL(req.headers.referer);
      if (ref.host === req.headers.host && /^\/ps95_optovik(?:\/|$)/.test(ref.pathname))
        headers.referer = origin + '/ps95_optovik';
    } catch {}
  }

  active++;
  let upstream, deadline;
  const fail = () => reply(res,502,'Магазин временно недоступен. Обновите страницу немного позже.');
  res.once('close', () => {
    active--;
    clearTimeout(deadline);
    if (upstream && !upstream.destroyed && !res.writableFinished) upstream.destroy();
  });
  try {
    upstream = https.request({
      hostname: HOST, servername: HOST, port: 443, family: 4, method: req.method,
      path: target, headers, agent: pool, rejectUnauthorized: true
    }, source => {
      clearTimeout(deadline);
      if (res.destroyed) return source.destroy();
      const status = source.statusCode;
      const out = {};
      if ([301,302,303,307,308].includes(status)) {
        const next = locationFor(source.headers.location,target,path);
        if (!next) { source.destroy(); return fail(); }
        out.location = next;
      }
      for (const name of ['content-type','content-length','content-encoding','content-range',
        'accept-ranges','vary','content-language','retry-after','content-security-policy','x-frame-options']) {
        if (source.headers[name] !== undefined) out[name] = source.headers[name];
      }
      if (page && req.method === 'GET' && [200,304].includes(status)) {
        const cookies = source.headers['set-cookie'] || [];
        const counter = cookies.filter(c => /^ps95_visit=[a-f0-9]{32};/i.test(c));
        if(counter.length) out['set-cookie'] = counter;
      }
      if (!dynamic(path) && [200,206,304].includes(status)) {
        for (const name of ['cache-control','etag','last-modified','expires']) {
          if (source.headers[name] !== undefined) out[name] = source.headers[name];
        }
      } else out['cache-control'] = 'private, no-store';
      res.writeHead(status,out);
      pipeline(source,res,err => { if (err && !res.destroyed) res.destroy(); });
    });
    upstream.once('error',fail);
    upstream.setTimeout(30000, () => upstream.destroy(new Error('Idle timeout')));
    deadline = setTimeout(() => upstream.destroy(new Error('Origin timeout')), 22000);
    upstream.end();
  } catch { upstream?.destroy(); fail(); }
}

if (require.main === module) {
  const server = http.createServer({headersTimeout: 10000, requestTimeout: 20000},handle);
  server.listen(Number(process.env.PORT || 10000),'0.0.0.0',() => console.log('PlayStore95 public entry ready'));
  process.once('SIGTERM', () => {
    server.close(() => pool.destroy());
    setTimeout(() => { server.closeAllConnections(); pool.destroy(); }, 8000).unref();
  });
}
module.exports = {handle,visible,locationFor};

