'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const HOUR = 3600000, DAY = 24 * HOUR, MSK = 3 * HOUR;
const RETENTION = 90, COOKIE = 'ps95_visit';
const sites = ['main', 'render'];
const dateKey = t => new Date(t + MSK).toISOString().slice(0, 10);
const hourKey = t => new Date(Math.floor(t / HOUR) * HOUR).toISOString();
const midnight = day => Date.parse(day + 'T00:00:00+03:00');
const validDate = day => /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(midnight(day)) && dateKey(midnight(day)) === day;
const publicPage = p => /^\/(?:index\.html|lite\.html|ps95_optovik(?:\/lite)?|(?:ps95_optovik\/)?game\/[a-zA-Z0-9_:-]{1,180})?\/?$/.test(p) && p !== '//';
const bots = /bot|crawler|spider|slurp|headless|lighthouse|pagespeed|monitor|curl|wget|python|facebookexternalhit|facebookcatalog|whatsapp|telegrambot|discordbot|preview|bingpreview/i;
const cookieId = raw => String(raw || '').match(/(?:^|;\s*)ps95_visit=([a-f0-9]{32})(?:;|$)/)?.[1];
function isPage(req) {
  const h = req.headers;
  return req.method === 'GET' && publicPage(req.path) &&
    /(?:^|,)\s*text\/html(?:[;,]|$)/i.test(h.accept || '') &&
    !!h['user-agent'] && !bots.test(h['user-agent']) &&
    (!h['sec-fetch-dest'] || h['sec-fetch-dest'] === 'document') &&
    (!h['sec-fetch-mode'] || h['sec-fetch-mode'] === 'navigate') &&
    !/prefetch|prerender|preview/i.test([h.purpose,h['sec-purpose'],h['x-purpose']].join(' '));
}
function read(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
}
function write(file, doc) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(doc), {mode:0o600});
  fs.renameSync(tmp,file);
}
function range(query, now) {
  const today = dateKey(now), start = midnight(today), oldest = start - (RETENTION-1)*DAY;
  const period = String(query.period || '24h');
  let from, to, daily = false;
  switch(period) {
    case '24h': from = Math.floor(now/HOUR)*HOUR - 23*HOUR; to = from+24*HOUR; break;
    case 'today': from = start; to = start+DAY; break;
    case 'yesterday': from = start-DAY; to = start; break;
    case 'week': from = start-6*DAY; to = start+DAY; daily = true; break;
    case 'date': {
      const day = String(query.date || '');
      if (!validDate(day) || midnight(day)<oldest || midnight(day)>start) throw new RangeError('Дата вне доступного периода');
      from = midnight(day); to = from+DAY; break;
    }
    default: throw new RangeError('Неизвестный период');
  }
  const site = String(query.site || 'all');
  if (site !== 'all' && !sites.includes(site)) throw new RangeError('Неизвестный сайт');
  return {period,site,from,to,daily,today,oldest:dateKey(oldest)};
}
function aggregate() { return {total:0, ids:new Set()}; }
function add(out, b) {
  if (!b) return;
  out.total += Number(b.total)||0;
  if (Array.isArray(b.ids)) for(const id of b.ids) out.ids.add(id);
}
const result = a => ({total:a.total,unique:a.ids.size});
function create(dataDir, clock=Date.now) {
  const directory = path.join(dataDir,'visitor_history');
  const metaFile = path.join(directory,'meta.json');
  const legacyFile = path.join(dataDir,'visitors.json');
  let lastPrune, lastError=0;
  function report(e) {
    if (Date.now()-lastError>60000) {
      lastError=Date.now();
      console.error('Visitor history:',e.message);
    }
  }
  function ensure(now) {
    fs.mkdirSync(directory,{recursive:true,mode:0o700});
    let meta = read(metaFile,null);
    if (!meta?.startedAt) {
      meta = {startedAt:new Date(now).toISOString()};
      write(metaFile,meta);
    }
    const day = dateKey(now);
    if(lastPrune!==day){
      const oldest = dateKey(midnight(day)-(RETENTION-1)*DAY);
      for(const file of fs.readdirSync(directory)){
        if(/^\d{4}-\d{2}-\d{2}\.json$/.test(file) && file.slice(0,10)<oldest) fs.unlinkSync(path.join(directory,file));
      }
      lastPrune=day;
    }
    return meta;
  }
  function record(site,id,now=clock()){
    ensure(now);
    const file = path.join(directory,dateKey(now)+'.json');
    const doc = read(file,{hours:{}});
    const key = hourKey(now);
    const h = doc.hours[key] ||= {};
    const b = h[site] ||= {total:0,ids:[]};
    b.total++;
    // Only a digest of a random browser token is persisted. Never store raw IPs or cookies.
    const digest = crypto.createHash('sha256').update(site+':'+id).digest('hex').slice(0,32);
    if(!b.ids.includes(digest) && b.ids.length<20000) b.ids.push(digest);
    write(file,doc);
  }
  function middleware(req,res,next) {
    try {
      if(!isPage(req)) return next();
      const site = req.headers['x-ps95-entry']==='1' ? 'render' : 'main';
      // Do not collapse users into a proxy address, or count every request as a new browser
      // while an older Render build which does not forward the analytics cookie is running.
      if(site==='render' && req.headers['x-ps95-visitor-cookie']!=='1') return next();
      const id = cookieId(req.headers.cookie) || crypto.randomBytes(16).toString('hex');
      if(!cookieId(req.headers.cookie)){
        res.append('Set-Cookie',COOKIE+'='+id+'; Max-Age='+RETENTION*86400+'; Path=/; Secure; HttpOnly; SameSite=Lax');
      }
      res.set('Cache-Control','private, max-age=0, must-revalidate');
      res.once('finish',()=>{
        const status = res.statusCode;
        if(status!==304 && !(status===200 && /^text\/html\b/i.test(String(res.getHeader('Content-Type')||'')))) return;
        try { record(site,id); } catch(e) { report(e); }
      });
    } catch(e) {report(e);}
    next();
  }
  function stats(query={}, now=clock()){
    const r=range(query,now), meta=ensure(now), started=Date.parse(meta.startedAt);
    const from = r.from, to = Math.min(r.to, Math.floor(now/HOUR)*HOUR+HOUR);
    const totals = {main:aggregate(),render:aggregate(),all:aggregate()};
    const rows = [], stride = r.daily?DAY:HOUR;
    const docs = new Map();
    for(let t=from;t<to;t+=stride){
      const sum = aggregate();
      for(let h=t;h<Math.min(t+stride,to);h+=HOUR){
        const d=dateKey(h);
        if(!docs.has(d)) docs.set(d,read(path.join(directory,d+'.json'),{hours:{}}));
        const bucket=docs.get(d).hours[hourKey(h)]||{};
        for(const site of sites){
          add(totals[site],bucket[site]); add(totals.all,bucket[site]);
          if(r.site==='all'||r.site===site) add(sum,bucket[site]);
        }
      }
      rows.push({time:new Date(t).toISOString(),...result(sum),covered:t+stride>started});
    }
    // Old rolling 24-hour counters are frozen and shown separately, never mixed with the new unique IDs.
    const old = read(legacyFile,{buckets:{}}), legacy=aggregate();
    if(r.site==='all') for(const [key,b] of Object.entries(old.buckets||{})){
      const t=Date.parse(key);
      if(t>=from && t<to) add(legacy,{total:b.total,ids:b.ips});
    }
    return {ok:true,period:r.period,site:r.site,daily:r.daily,today:r.today,oldest:r.oldest,
      startedAt:meta.startedAt,now:new Date(now).toISOString(),...result(totals[r.site]),
      bySite:Object.fromEntries(sites.map(s=>[s,result(totals[s])])),
      rows,legacy:result(legacy),partial:from<started,hasCoverage:to>started};
  }
  try {ensure(clock());} catch(e) {report(e);}
  return {middleware,stats,record};
}
module.exports={create,range,isPage,cookieId};

