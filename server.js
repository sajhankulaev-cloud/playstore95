const {englishEdition}=require('./lib/edition-name');
const fs = require("fs");
const https = require("https");
const path = require("path");
const express = require("express");
const crypto = require("crypto");
const zlib = require("zlib");
const { AsyncLocalStorage } = require("async_hooks");
let sharp = null;
try{ sharp = require("sharp"); sharp.cache({memory:24,files:0,items:64}); sharp.concurrency(1); }catch(_e){ sharp = null; }

const app = express();

const IMAGE_CACHE_DIR = path.join(__dirname, "data", "image_cache");
try{ fs.mkdirSync(IMAGE_CACHE_DIR, { recursive:true }); }catch(_e){}

// --- PlayStation Browse rank ("All games" page order) helpers ---
// We assign popRank to match the ordering on https://store.playstation.com/<locale>/pages/browse
// by scraping browse pages and finding the game's position.

const PS_BROWSE_CACHE_PATH = path.join(__dirname, "data", "ps_browse_rank_cache.json");
const PS_BROWSE_PAGE_SIZE_GUESS = 24; // PS Store browse commonly shows 24 tiles per page
const PS_BROWSE_MAX_PAGES_HARD_LIMIT = 500; // safety
const PS_BROWSE_CANONICAL_LOCALE = "en-tr"; // Default public order follows the Turkish PlayStation Store browse ranking

// --- PlayStation Pre-orders category rank helpers ---
// Category page example (TR):
// https://store.playstation.com/en-tr/category/3bf499d7-7acf-4931-97dd-2667494ee2c9/1
const PS_PREORDERS_CACHE_PATH = path.join(__dirname, "data", "ps_preorders_rank_cache.json");
const PS_PREORDERS_CATEGORY_ID = "3bf499d7-7acf-4931-97dd-2667494ee2c9";
const PS_PREORDERS_PAGE_SIZE_GUESS = 24;

// --- PlayStation New Releases category rank helpers ---
// Category page example (TR):
// https://store.playstation.com/en-tr/category/e1699f77-77e1-43ca-a296-26d08abacb0f/1
const PS_NEW_RELEASES_CACHE_PATH = path.join(__dirname, "data", "ps_new_releases_rank_cache.json");
const PS_NEW_RELEASES_CATEGORY_ID = "e1699f77-77e1-43ca-a296-26d08abacb0f";
const PS_NEW_RELEASES_PAGE_SIZE_GUESS = 24;
const PS_NEW_RELEASES_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// --- EA Play "The Play List" category rank helpers ---
// Category page example (TR):
// https://store.playstation.com/en-tr/category/74d4e266-5c64-4c61-a7e3-1b6e78f643e6/1
const PS_EAPLAY_CACHE_PATH = path.join(__dirname, "data", "ps_eaplay_rank_cache.json");
const VISITORS_PATH = path.join(__dirname, "data", "visitors.json");
const PS_EAPLAY_CATEGORY_ID = "74d4e266-5c64-4c61-a7e3-1b6e78f643e6";
const PS_EAPLAY_PAGE_SIZE_GUESS = 24;

// --- PlayStation Best Sellers category rank helpers ---
// Category requested for the homepage "Лидеры продаж" block:
// https://store.playstation.com/en-tr/category/132bb05e-89dc-4e66-966d-1297b045e21d/1
const PS_BESTSELLERS_CACHE_PATH = path.join(__dirname, "data", "ps_bestsellers_rank_cache.json");
const PS_BESTSELLERS_CATEGORY_ID = "132bb05e-89dc-4e66-966d-1297b045e21d";
const PS_BESTSELLERS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PS_BESTSELLERS_FALLBACK_TITLES = [
  "EA SPORTS FC™ 26",
  "eFootball™",
  "Diablo® IV",
  "Fortnite",
  "VALORANT",
  "Grand Theft Auto V",
  "NBA 2K26",
  "Minecraft",
  "ASTRO BOT",
  "007 First Light"
];

// Normalize a title to the "base" game name (without edition/platform suffixes).
// This is critical to match PS Browse titles like "EA SPORTS FC™ 26" with
// internal items like "EA SPORTS FC™ 26 Standard Edition PS4 & PS5".
function baseTitleForRank(name){
  let s = String(name || "");
  // remove common platform suffixes
  s = s.replace(/\s*\(\s*playstation\s*\S*\s*\)\s*$/i, "");
  s = s.replace(/\s*\(?\s*ps\s*4\s*&\s*ps\s*5\s*\)?\s*$/i, "");
  s = s.replace(/\s*\(?\s*ps4\s*&\s*ps5\s*\)?\s*$/i, "");
  s = s.replace(/\s*\(?\s*ps4\s*and\s*ps5\s*\)?\s*$/i, "");
  s = s.replace(/\s*(PS4™\s*&\s*PS5™)\s*$/i, "");
  s = s.replace(/\s*\(?\s*ps4\s*\/\s*ps5\s*\)?\s*$/i, "");

  // remove common edition suffixes
  // (strip only at the end to avoid breaking titles like "Ultimate Chicken Horse")
  s = s.replace(/\s*[-–—:]?\s*(digital\s+deluxe|deluxe|ultimate|standard|premium|gold|complete|definitive|collector'?s|vault)\s+(edition|bundle)\s*$/i, "");
  s = s.replace(/\s*\((digital\s+deluxe|deluxe|ultimate|standard|premium|gold|complete|definitive|collector'?s|vault)\s+(edition|bundle)\)\s*$/i, "");
  s = s.replace(/\s*[-–—:]?\s*(cross-?gen\s+bundle|premium\s+bundle)\s*$/i, "");

  // trim separators
  s = s.replace(/[\s\-–—:]+$/g, "").trim();
  return s;
}


function editionKeyForRank(name, edition){
  const raw = `${name || ""} ${edition || ""}`.toLowerCase();
  // Keep special editions separate from Standard. Otherwise names like
  // "Icons Edition" are treated as Standard and can replace the real
  // PlayStation Store bestseller edition.
  if(/\b(ultimate|vault)\b/.test(raw)) return "ultimate";
  if(/\b(icons?|icon)\b/.test(raw)) return "icons";
  if(/\b(premium)\b/.test(raw)) return "premium";
  if(/\b(gold)\b/.test(raw)) return "gold";
  if(/\b(digital\s+deluxe|deluxe|dijital\s+deluxe)\b/.test(raw)) return "deluxe";
  if(/\b(collector'?s|collectors)\b/.test(raw)) return "collectors";
  if(/\b(complete|definitive)\b/.test(raw)) return "complete";
  if(/\b(cross[-\s]?gen)\b/.test(raw)) return "crossgen";
  if(/\b(standard|standart)\b/.test(raw)) return "standard";
  return "standard";
}

function hasExplicitNonStandardEdition(name){
  return editionKeyForRank(name, "") !== "standard";
}

function fullTitleKeyForRank(name){
  return normText(String(name || "")
    .replace(/\s*\(?\s*ps\s*4\s*&\s*ps\s*5\s*\)?\s*$/i, "")
    .replace(/\s*\(?\s*ps4\s*&\s*ps5\s*\)?\s*$/i, "")
    .replace(/\s*\(?\s*ps4\s*\/\s*ps5\s*\)?\s*$/i, "")
    .replace(/\s*(PS4™\s*&\s*PS5™)\s*$/i, "")
  );
}

function bestsellerMatchScore(item, psEntry){
  const psTitle = String((psEntry && psEntry.title) || "").trim();
  const psId = String((psEntry && psEntry.id) || "").trim();
  const itemId = String((item && item.conceptId) || "").trim();
  const itemName = String((item && item.name) || "").trim();
  if(!itemName && !itemId) return -1;

  const psFull = fullTitleKeyForRank(psTitle);
  const itemFull = fullTitleKeyForRank(itemName);
  const psBase = normText(baseTitleForRank(psTitle));
  const itemBase = normText(baseTitleForRank(itemName));
  const psEdition = editionKeyForRank(psTitle, "");
  const itemEdition = editionKeyForRank(itemName, item && item.edition);
  const idMatch = !!(psId && itemId && psId === itemId);
  const fullMatch = !!(psFull && itemFull && psFull === itemFull);
  const baseMatch = !!(psBase && itemBase && psBase === itemBase);

  if(!idMatch && !fullMatch && !baseMatch) return -1;

  let score = 0;
  if(fullMatch) score += 10000;
  if(idMatch) score += 7000;
  if(baseMatch) score += 4000;

  // Edition correctness must dominate the choice. If the PS Store title says
  // Standard, Icons/Ultimate/Deluxe must not win only because the base title
  // or concept id is similar.
  if(psEdition === itemEdition) score += 5000;
  else score -= hasExplicitNonStandardEdition(psTitle) ? 9000 : 3500;

  // If PS Store title is a plain/base title, prefer Standard over any named edition.
  if(!hasExplicitNonStandardEdition(psTitle) && itemEdition === "standard") score += 2000;
  if(!hasExplicitNonStandardEdition(psTitle) && itemEdition !== "standard") score -= 2500;

  // Prefer the closest written title when several internal rows share the same conceptId.
  const lenDiff = Math.abs(itemFull.length - psFull.length);
  score -= Math.min(300, lenDiff * 4);
  return score;
}

function readPsBrowseCache(){
  try{
    const raw = fs.readFileSync(PS_BROWSE_CACHE_PATH, "utf-8");
    const j = JSON.parse(raw);
    if(!j || typeof j !== "object") return { updatedAt:null, locale:"", ranksByName:{}, ranksById:{} };
    // Backward compatible: previously we stored only "ranks" keyed by normalized name.
    if(j.ranks && !j.ranksByName) j.ranksByName = j.ranks;
    if(!j.ranksByName || typeof j.ranksByName !== "object") j.ranksByName = {};
    if(!j.ranksById || typeof j.ranksById !== "object") j.ranksById = {};
    return j;
  }catch{
    return { updatedAt:null, locale:"", ranksByName:{}, ranksById:{} };
  }
}
function writePsBrowseCache(obj){
  try{ fs.writeFileSync(PS_BROWSE_CACHE_PATH, JSON.stringify(obj, null, 2), "utf-8"); }catch(_e){}
}

function readPsPreordersCache(){
  try{
    const raw = fs.readFileSync(PS_PREORDERS_CACHE_PATH, "utf-8");
    const j = JSON.parse(raw);
    if(!j || typeof j !== "object") return { updatedAt:null, locale:"", ranksByName:{}, ranksById:{} };
    if(j.ranks && !j.ranksByName) j.ranksByName = j.ranks;
    if(!j.ranksByName || typeof j.ranksByName !== "object") j.ranksByName = {};
    if(!j.ranksById || typeof j.ranksById !== "object") j.ranksById = {};
    return j;
  }catch{
    return { updatedAt:null, locale:"", ranksByName:{}, ranksById:{} };
  }
}
function writePsPreordersCache(obj){
  try{ fs.writeFileSync(PS_PREORDERS_CACHE_PATH, JSON.stringify(obj, null, 2), "utf-8"); }catch(_e){}
}

function readPsEaPlayCache(){
  try{
    const raw = fs.readFileSync(PS_EAPLAY_CACHE_PATH, "utf-8");
    const j = JSON.parse(raw);
    if(!j || typeof j !== "object") return { updatedAt:null, locale:"", ranksByName:{}, ranksById:{} };
    if(j.ranks && !j.ranksByName) j.ranksByName = j.ranks;
    if(!j.ranksByName || typeof j.ranksByName !== "object") j.ranksByName = {};
    if(!j.ranksById || typeof j.ranksById !== "object") j.ranksById = {};
    return j;
  }catch{
    return { updatedAt:null, locale:"", ranksByName:{}, ranksById:{} };
  }
}
function writePsEaPlayCache(obj){
  try{ fs.writeFileSync(PS_EAPLAY_CACHE_PATH, JSON.stringify(obj, null, 2), "utf-8"); }catch(_e){}
}

function readPsNewReleasesCache(){
  try{
    const raw = fs.readFileSync(PS_NEW_RELEASES_CACHE_PATH, "utf-8");
    const j = JSON.parse(raw);
    if(!j || typeof j !== "object") return { updatedAt:null, locale:"", order:[] };
    if(!Array.isArray(j.order)) j.order = Array.isArray(j.ids) ? j.ids : [];
    return j;
  }catch{
    return { updatedAt:null, locale:"", order:[] };
  }
}
function writePsNewReleasesCache(obj){
  try{ fs.writeFileSync(PS_NEW_RELEASES_CACHE_PATH, JSON.stringify(obj, null, 2), "utf-8"); }catch(_e){}
}
function sameDayIso(a, b){
  if(!a || !b) return false;
  try{
    return String(a).slice(0,10) === String(b).slice(0,10);
  }catch{ return false; }
}

async function fetchText(url, opts = {}){
  const headers = Object.assign({
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": opts.acceptLanguage || "ru-UA,ru;q=0.9,uk-UA;q=0.8,uk;q=0.7,en;q=0.4",
  }, opts.headers || {});
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 12000;

  // Не используем только global fetch: на некоторых серверах Node.js он отсутствует
  // или падает с generic "fetch failed". Старый https.request стабильнее для PS Store.
  return await new Promise((resolve, reject) => {
    let u;
    try{ u = new URL(url); }catch(e){ return reject(e); }
    const req = https.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === "https:" ? 443 : 80),
      path: u.pathname + u.search,
      method: "GET",
      headers
    }, (res) => {
      // Follow simple redirects from PS Store.
      if(res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location){
        const nextUrl = new URL(res.headers.location, url).toString();
        res.resume();
        fetchText(nextUrl, opts).then(resolve, reject);
        return;
      }
      let data = "";
      res.setEncoding("utf8");
      res.on("data", c => data += c);
      res.on("end", () => {
        if(res.statusCode && res.statusCode >= 400) return reject(new Error("HTTP " + res.statusCode));
        resolve(data);
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("fetch_timeout")));
    req.on("error", reject);
    req.end();
  });
}

function withTimeout(promise, ms){
  const timeoutMs = Math.max(0, Number(ms) || 0);
  if(timeoutMs <= 0) return promise;
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), timeoutMs))
  ]);
}


// --- PS Store RU-UA descriptions ---
function decodeHtmlEntities(s){
  return String(s||'')
    .replace(/&nbsp;/g,' ')
    .replace(/&amp;/g,'&')
    .replace(/&quot;/g,'"')
    .replace(/&#39;/g,"'")
    .replace(/&lt;/g,'<')
    .replace(/&gt;/g,'>')
    .replace(/&#x([0-9a-f]+);/gi, (_,h)=>{ try{return String.fromCharCode(parseInt(h,16));}catch{return _;} })
    .replace(/&#(\d+);/g, (_,d)=>{ try{return String.fromCharCode(parseInt(d,10));}catch{return _;} });
}
function cleanPsDescriptionText(v){
  let s = String(v||'');
  try{ s = JSON.parse('"' + s.replace(/"/g,'\\"') + '"'); }catch(_e){}
  s = decodeHtmlEntities(s);
  s = s.replace(/<br\s*\/?>/gi,'\n');
  s = s.replace(/<\/p>/gi,'\n\n');
  s = s.replace(/<[^>]+>/g,' ');
  s = s.replace(/\\n/g,'\n').replace(/\\r/g,'');
  s = s.replace(/[ \t]+/g,' ');
  s = s.replace(/\n[ \t]+/g,'\n').replace(/[ \t]+\n/g,'\n');
  s = s.replace(/\n{3,}/g,'\n\n').trim();
  return s;
}

function preserveAdminDescriptionText(v){
  let s = String(v||'');
  try{ s = JSON.parse('"' + s.replace(/"/g,'\\"') + '"'); }catch(_e){}
  s = decodeHtmlEntities(s);
  s = s.replace(/<br\s*\/?>/gi,'\n');
  s = s.replace(/<\/p>/gi,'\n\n');
  s = s.replace(/<[^>]+>/g,'');
  s = s.replace(/\\n/g,'\n').replace(/\\r/g,'');
  s = s.replace(/\r\n?/g,'\n');
  s = s.replace(/\n{4,}/g,'\n\n\n');
  return s.trim();
}
function isGoodPsDescription(s){
  s = cleanPsDescriptionText(s);
  if(!s || s.length < 60 || s.length > 5000) return false;
  if(!/[А-Яа-яЁё]/.test(s)) return false;
  const bad = [
    '__typename','priceCurrencyCode','Product:','ROOT_QUERY','ADD_TO_CART','UAH','TRY',
    'Добавить в корзину','Добавить в список пожеланий','Издания:','Скидка с исходной цены',
    'Минимальная цена за последние 30','Предложение заканчивается',
    'Условия использования программного обеспечения','Политика отмены PS Store','Меры предосторожности','О рейтингах',
    'Facebook','Instagram','Приложение для Android','Приложение для iOS','© 2026 Sony',
    'Центр настроек конфиденциальности','Ваша конфиденциальность','файлы cookie','cookie',
    'YouTube is a Google owned platform'
  ];
  const low = s.toLowerCase();
  if(bad.some(x => low.includes(String(x).toLowerCase()))) return false;
  // reject obvious JSON / page dump
  const jsonPunct = (s.match(/[{}\[\]"]/g)||[]).length;
  if(jsonPunct > 20) return false;
  return true;
}
function extractJsonStringValuesByKey(html, keys){
  const out = [];
  const keyRe = keys.map(k=>k.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('|');
  const re = new RegExp('"(' + keyRe + ')"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"','gi');
  let m;
  while((m = re.exec(String(html||''))) !== null){
    try{
      const val = JSON.parse('"' + m[2] + '"');
      out.push({ key:m[1], value:val });
    }catch(_e){
      out.push({ key:m[1], value:m[2] });
    }
  }
  return out;
}
function extractPsDescriptionFromHtml(html){
  const candidates = [];
  const push = (value, source)=>{
    const text = cleanPsDescriptionText(value);
    if(isGoodPsDescription(text)) candidates.push({ text, source });
  };

  // 1) JSON-LD description: useful when PS exposes it, but still filtered strictly.
  try{
    const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while((m = re.exec(String(html||''))) !== null){
      const raw = decodeHtmlEntities(m[1]||'').trim();
      const j = JSON.parse(raw);
      const arr = Array.isArray(j) ? j : [j];
      for(const it of arr){
        if(it && typeof it === 'object' && it.description) push(it.description, 'jsonld.description');
      }
    }
  }catch(_e){}

  // 2) Embedded PS/Apollo JSON values. Never take plain page text, otherwise footer/cookie text is captured.
  for(const c of extractJsonStringValuesByKey(html, [
    'longDescription','description','shortDescription','productDescription','overview','about'
  ])){
    push(c.value, c.key);
  }

  // Prefer the longest clean Russian description. Short meta descriptions lose to full text.
  candidates.sort((a,b)=> b.text.length - a.text.length);
  return candidates.length ? candidates[0].text : '';
}
function hasUsableDescription(g){
  return isGoodPsDescription(g && g.description ? g.description : '');
}

function publicDescriptionFromValue(v){
  const text = cleanPsDescriptionText(v || '');
  if(!text) return '';
  // Keep admin-entered short descriptions, but never allow PS page dumps/footer/cookies.
  const low = text.toLowerCase();
  const bad = [
    '__typename','pricecurrencycode','product:','root_query','add_to_cart','uah','try',
    'добавить в корзину','добавить в список пожеланий','издания:','скидка с исходной цены',
    'минимальная цена за последние 30','предложение заканчивается',
    'условия использования программного обеспечения','политика отмены ps store','меры предосторожности','о рейтингах',
    'facebook','instagram','приложение для android','приложение для ios','© 2026 sony',
    'центр настроек конфиденциальности','ваша конфиденциальность','файлы cookie','cookie',
    'youtube is a google owned platform'
  ];
  if(bad.some(x => low.includes(x))) return '';
  const jsonPunct = (text.match(/[{}\[\]"]/g)||[]).length;
  if(jsonPunct > 20) return '';
  return text;
}
function buildDescriptionIndex(){
  const paths = [ALL_GAMES_PATH, PREORDERS_PATH, NEW_RELEASES_PATH, GAMES_PATH];
  const sig = publicDataSignature(paths);
  if(buildDescriptionIndex._cache && buildDescriptionIndex._cache.sig === sig) return buildDescriptionIndex._cache.value;
  const idx = new Map();
  const add = (g)=>{
    if(!g) return;
    const desc = g.description;
    if(!desc) return;
    const keys = [];
    if(g.id) keys.push(String(g.id).trim());
    if(g.conceptId) keys.push('concept:' + String(g.conceptId).trim());
    if(g.productIds && typeof g.productIds === 'object'){
      for(const v of Object.values(g.productIds)){ if(v) keys.push(String(v).trim()); }
    }
    for(const k of keys){
      if(!k) continue;
      let values = idx.get(k);
      if (!values) idx.set(k, values = []);
      if (values[values.length-1] !== desc) values.push(desc);
    }
  };
  for(const file of paths){
    const doc = readJsonCachedPublic(file, { items:[] });
    const arr = Array.isArray(doc) ? doc : (Array.isArray(doc.items) ? doc.items : []);
    arr.forEach(add);
  }
  // A page needs only a handful of fallback descriptions. Keep the same
  // longest-text rule without cleaning every description at first access.
  const value = {get(key) {
    const values = idx.get(key);
    if (!Array.isArray(values)) return values;
    let best = '';
    for (const raw of values) {
      const text = publicDescriptionFromValue(raw);
      if (text.length > best.length) best = text;
    }
    idx.set(key, best);
    return best;
  }};
  buildDescriptionIndex._cache = {sig, value};
  return value;
}
function descriptionForPublicGame(g, descIndex){
  const own = publicDescriptionFromValue(g && g.description ? g.description : '');
  if(own) return own;
  const idx = descIndex || buildDescriptionIndex();
  const keys = [];
  if(g && g.id) keys.push(String(g.id).trim());
  if(g && g.conceptId) keys.push('concept:' + String(g.conceptId).trim());
  if(g && g.productIds && typeof g.productIds === 'object'){
    for(const v of Object.values(g.productIds)){ if(v) keys.push(String(v).trim()); }
  }
  for(const k of keys){
    const v = idx.get(k);
    if(v) return v;
  }
  return '';
}
function buildConceptIndex(){
  const paths = [ALL_GAMES_PATH, PREORDERS_PATH, NEW_RELEASES_PATH, GAMES_PATH];
  const sig = publicDataSignature(paths);
  if(buildConceptIndex._cache && buildConceptIndex._cache.sig === sig) return buildConceptIndex._cache.value;
  const idx = new Map();
  const add = (g)=>{
    if(!g || !g.conceptId) return;
    const cid = String(g.conceptId).trim();
    if(!cid) return;
    if(g.id) idx.set(String(g.id).trim(), cid);
    if(g.productIds && typeof g.productIds === 'object'){
      for(const v of Object.values(g.productIds)){ if(v) idx.set(String(v).trim(), cid); }
    }
  };
  for(const file of paths){
    const doc = readJsonCachedPublic(file, { items:[] });
    const arr = Array.isArray(doc) ? doc : (Array.isArray(doc.items) ? doc.items : []);
    arr.forEach(add);
  }
  buildConceptIndex._cache = {sig, value:idx};
  return idx;
}
function conceptForGame(g, conceptIndex){
  const own = String((g && g.conceptId) || '').trim();
  if(own) return own;
  const idx = conceptIndex || buildConceptIndex();
  if(g && g.id && idx.get(String(g.id).trim())) return idx.get(String(g.id).trim());
  if(g && g.productIds && typeof g.productIds === 'object'){
    for(const v of Object.values(g.productIds)){
      const cid = idx.get(String(v||'').trim());
      if(cid) return cid;
    }
  }
  return '';
}

const GENRE_LABEL_WORDS = new Set([
  'genre','genres','subgenre','subgenres','game genre','game genres',
  'primary genre','secondary genre','жанр','жанры','поджанр','поджанры','жанри','піджанр','піджанри'
]);
const NON_GENRE_VALUES = new Set([
  'playstation store','ps4','ps5','ps vr','ps vr2','dualshock','dualsense',
  'offline play enabled','online play optional','vibration function required',
  'trigger effect required','1 player','2 players','network players',
  'in-game purchases','users interact','online play required',
  'full game','premium game','downloadable game','add-on','add ons','add-ons','bundle','demo','avatar','theme',
  ...GENRE_LABEL_WORDS
]);

// Не ограничиваем жанры старым списком. Это только словарь перевода частых
// англ./укр. значений PS Store в русские названия, чтобы в базе не было каши языков.
const PS_GENRE_RU_TRANSLATIONS = new Map(Object.entries({
  'action':'Боевики', 'action and adventure':'Боевики', 'action/adventure':'Боевики', 'action-adventure':'Боевики', 'боевик':'Боевики', 'боевики':'Боевики', 'экшен':'Боевики', 'екшен':'Боевики',
  'adventure':'Приключения', 'adventures':'Приключения', 'приключение':'Приключения', 'приключения':'Приключения', 'пригода':'Приключения', 'пригоди':'Приключения',
  'arcade':'Аркада', 'аркада':'Аркада', 'аркады':'Аркада', 'аркади':'Аркада',
  'brain training':'Тренировка мозга', 'brain-training':'Тренировка мозга', 'тренировка мозга':'Тренировка мозга', 'тренування мозку':'Тренировка мозга',
  'casual':'Казуальные', 'casual games':'Казуальные', 'казуальные':'Казуальные', 'казуальная':'Казуальные', 'казуальні':'Казуальные',
  'driving/racing':'Вождение и гонки', 'driving and racing':'Вождение и гонки', 'driving & racing':'Вождение и гонки', 'driving':'Вождение и гонки', 'racing':'Вождение и гонки', 'гонки':'Вождение и гонки', 'вождение':'Вождение и гонки', 'перегони':'Вождение и гонки',
  'educational':'Обучающие', 'education':'Обучающие', 'обучающие':'Обучающие', 'образовательные':'Обучающие', 'освітні':'Обучающие',
  'family':'Семейные', 'family games':'Семейные', 'семейные':'Семейные', 'семейная':'Семейные', 'семейные игры':'Семейные', 'сімейні':'Семейные', 'для семьи':'Семейные',
  'fighting':'Единоборства', 'fighting games':'Единоборства', 'fighter':'Единоборства', 'fighters':'Единоборства', 'единоборства':'Единоборства', 'файтинг':'Единоборства', 'файтинги':'Единоборства', 'бойові ігри':'Единоборства',
  'fitness':'Фитнес', 'фитнес':'Фитнес', 'фітнес':'Фитнес',
  'horror':'Ужасы', 'horrors':'Ужасы', 'ужасы':'Ужасы', 'ужас':'Ужасы', 'хоррор':'Ужасы', 'жахи':'Ужасы', 'жах':'Ужасы',
  'music/rhythm':'Музыка и ритм', 'music and rhythm':'Музыка и ритм', 'music & rhythm':'Музыка и ритм', 'music':'Музыка и ритм', 'rhythm':'Музыка и ритм', 'музыка':'Музыка и ритм', 'ритм':'Музыка и ритм', 'музика':'Музыка и ритм',
  'party':'Для вечеринок', 'party games':'Для вечеринок', 'вечеринка':'Для вечеринок', 'для вечеринок':'Для вечеринок', 'для вечірок':'Для вечеринок',
  'puzzle':'Головоломки', 'puzzles':'Головоломки', 'головоломка':'Головоломки', 'головоломки':'Головоломки', 'логические':'Головоломки', 'логічні':'Головоломки',
  'quiz':'Викторины', 'quizzes':'Викторины', 'trivia':'Викторины', 'викторина':'Викторины', 'викторины':'Викторины', 'вікторини':'Викторины',
  'role playing games':'Ролевые игры', 'role-playing games':'Ролевые игры', 'role playing':'Ролевые игры', 'role-playing':'Ролевые игры', 'rpg':'Ролевые игры', 'ролевые игры':'Ролевые игры', 'ролевая игра':'Ролевые игры', 'рольові ігри':'Ролевые игры',
  'shooter':'Шутеры', 'shooters':'Шутеры', 'шутер':'Шутеры', 'шутеры':'Шутеры', 'стрелялки':'Шутеры', 'стрілялки':'Шутеры',
  'simulation':'Имитация', 'simulations':'Имитация', 'имитация':'Имитация', 'имитации':'Имитация', 'симуляция':'Имитация', 'симуляции':'Имитация', 'симуляція':'Имитация',
  'simulator':'Симуляторы', 'simulators':'Симуляторы', 'симулятор':'Симуляторы', 'симуляторы':'Симуляторы', 'симулятори':'Симуляторы',
  'sport':'Спорт', 'sports':'Спорт', 'спорт':'Спорт', 'спортивные':'Спорт', 'спортивні':'Спорт',
  'strategy':'Стратегии', 'strategies':'Стратегии', 'стратегия':'Стратегии', 'стратегии':'Стратегии', 'стратегії':'Стратегии', 'стратегія':'Стратегии',
  'unique':'Уникальные', 'unique games':'Уникальные', 'уникальные':'Уникальные', 'уникальная':'Уникальные', 'унікальні':'Уникальные',
  'visual novel':'Визуальные новеллы', 'visual novels':'Визуальные новеллы', 'визуальная новелла':'Визуальные новеллы', 'визуальные новеллы':'Визуальные новеллы',
  'adult':'Для взрослых', 'mature':'Для взрослых', 'для взрослых':'Для взрослых', 'для дорослих':'Для взрослых'
}));

function genreKey(value){
  return String(value || '')
    .toLowerCase()
    .replace(/[ё]/g, 'е')
    .replace(/[’'`´]/g, '')
    .replace(/[®™©]/g, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s*&\s*/g, ' and ')
    .replace(/\s*[|/]\s*/g, '/')
    .replace(/\s+/g, ' ')
    .trim();
}
function cleanGenreCandidate(value){
  let s = String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\\u002F/g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
  if(!s) return '';
  s = s.replace(/^[\[\(]+|[\]\)]+$/g, '').trim();
  s = s.replace(/^(?:genres?|subgenres?|жанры?|жанри|поджанры?|піджанри?)\s*[:：-]\s*/i, '').trim();
  s = s.replace(/\s*[|/]\s*/g, ', ');
  if(/^[A-Z0-9_ -]+$/.test(s) && s.includes('_')){
    s = s.toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase());
  }
  if(!s || s.length > 100) return '';
  const low = genreKey(s);
  if(NON_GENRE_VALUES.has(low)) return '';
  if(/^\d+$/.test(s)) return '';
  if(/^(genre|genres|subgenre|subgenres)$/i.test(s)) return '';
  if(/^(жанр|жанры|жанри|поджанр|поджанры|піджанр|піджанри)$/i.test(s)) return '';
  return s;
}
function normalizeGenreName(value){
  const s = cleanGenreCandidate(value);
  if(!s) return '';
  const key = genreKey(s);
  if(PS_GENRE_RU_TRANSLATIONS.has(key)) return PS_GENRE_RU_TRANSLATIONS.get(key);
  if(/[А-Яа-яЁёІіЇїЄєҐґ]/.test(s)) return s.charAt(0).toUpperCase() + s.slice(1);
  return '';
}
function normalizeGenres(value){
  const raw = Array.isArray(value) ? value.join(',') : String(value || '');
  const seen = new Set();
  const parts = [];
  raw
    .split(',')
    .map(normalizeGenreName)
    .filter(Boolean)
    .forEach(x => {
      const k = genreKey(x);
      if(seen.has(k)) return;
      seen.add(k);
      parts.push(x);
    });
  return parts.join(', ');
}
function isGenreLabel(value){
  const s = String(value || '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  return GENRE_LABEL_WORDS.has(s) || /^(game )?genres?$/.test(s) || /^subgenres?$/.test(s);
}
function extractPsGenresFromJson(obj){
  const out = [];
  const add = (v)=>{
    if(v == null) return;
    if(Array.isArray(v)){ for(const x of v) add(x); return; }
    if(typeof v === 'object'){
      if(Array.isArray(v.values)) add(v.values);
      if(Array.isArray(v.items)) add(v.items);
      if(typeof v.value === 'string') add(v.value);
      if(typeof v.name === 'string') add(v.name);
      if(typeof v.label === 'string') add(v.label);
      if(typeof v.displayName === 'string') add(v.displayName);
      if(typeof v.localizedName === 'string') add(v.localizedName);
      if(typeof v.text === 'string') add(v.text);
      return;
    }
    const s = cleanGenreCandidate(v);
    if(s) out.push(s);
  };
  const scan = (node, path='')=>{
    if(node == null) return;
    if(Array.isArray(node)){ for(const x of node) scan(x, path); return; }
    if(typeof node !== 'object') return;

    const label = node.name || node.label || node.displayName || node.localizedName || node.title;
    if(isGenreLabel(label)) add(node.values || node.value || node.items);

    for(const [k,v] of Object.entries(node)){
      const key = String(k || '').toLowerCase().replace(/[_-]/g, '');
      const nextPath = path ? `${path}.${key}` : key;
      const keyLooksGenre = key.includes('genre') || key.includes('жанр') || key.includes('жанри');
      const pathLooksGenre = /genre|жанр|жанри/i.test(path);
      if(keyLooksGenre) add(v);
      else if(pathLooksGenre && ['name','value','label','displayname','localizedname','text','title'].includes(key)) add(v);
      scan(v, nextPath);
    }
  };
  scan(obj);
  return normalizeGenres(out);
}
function extractPsGenresFromText(text){
  const src = String(text || '').replace(/\s+/g, ' ').trim();
  if(!src) return '';

  // Самый надёжный вариант для ru-ua страницы PS Store:
  // "Жанры: Аркада, Приключения, Боевики Языки отображения: ..."
  const blocks = [
    { start: /(?:^|\s)Жанры\s*:\s*/i, stop: /\s(?:Языки отображения|Язык|Платформа|Выпуск|Издатель|Голос|Экранные языки|Субтитры|Чтобы играть|Загрузка|Перед использованием|PlayStation|Страна\s*\/\s*регион)\s*:/i },
    { start: /(?:^|\s)Жанр\s*:\s*/i, stop: /\s(?:Языки отображения|Язык|Платформа|Выпуск|Издатель|Голос|Экранные языки|Субтитры|Чтобы играть|Загрузка|Перед использованием|PlayStation|Страна\s*\/\s*регион)\s*:/i },
    { start: /(?:^|\s)Жанри\s*:\s*/i, stop: /\s(?:Мови відображення|Мова|Платформа|Випуск|Видавець|Голос|Екранні мови|Субтитри|Щоб грати|Завантаження|Перед використанням|PlayStation|Країна\s*\/\s*регіон)\s*:/i },
    { start: /(?:^|\s)Genres\s*:\s*/i, stop: /\s(?:Screen Languages|Voice|Platform|Release|Publisher|Offline play|Online play|To play this game|Download|Before using|PlayStation|Country\s*\/\s*Region)\s*:/i },
    { start: /(?:^|\s)Genre\s*:\s*/i, stop: /\s(?:Screen Languages|Voice|Platform|Release|Publisher|Offline play|Online play|To play this game|Download|Before using|PlayStation|Country\s*\/\s*Region)\s*:/i }
  ];

  for(const b of blocks){
    const m = b.start.exec(src);
    if(!m) continue;
    let tail = src.slice(m.index + m[0].length);
    const stop = b.stop.exec(tail);
    if(stop) tail = tail.slice(0, stop.index);
    tail = tail
      .replace(/\s+(?:Чтобы играть|Щоб грати|To play this game|Загрузка осуществляется|Завантаження|Download is subject).*$/i, '')
      .replace(/[.;]\s*$/, '')
      .trim();
    const genres = normalizeGenres(tail);
    if(genres) return genres;
  }

  return '';
}
function decodeHtmlEntities(s){
  return String(s || '')
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&#x22;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ');
}
function extractPsGenresFromHtml(html){
  const found = [];
  const src = String(html || '');
  const tryJson = (txt)=>{
    try{
      const g = extractPsGenresFromJson(JSON.parse(decodeHtmlEntities(String(txt || '')).trim()));
      if(g) found.push(g);
    }catch(_e){}
  };
  const next = src.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if(next) tryJson(next[1]);
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while((m = re.exec(src))) tryJson(m[1]);

  // Часто PS Store кладёт нужное поле в большой inline JSON, не обязательно в __NEXT_DATA__.
  const propRe = /"([^"]*genres?[^"]*|[^"]*subgenres?[^"]*)"\s*:\s*(\[[\s\S]{0,1500}?\]|"(?:\\.|[^"])*"|\{[\s\S]{0,1500}?\})/gi;
  while((m = propRe.exec(src))){
    tryJson(m[2]);
  }

  const fromJson = normalizeGenres(found.join(', '));
  if(fromJson) return fromJson;

  const plain = decodeHtmlEntities(src)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return extractPsGenresFromText(plain);
}
function productIdsForGenreLookup(game){
  const ids = [];
  const add = (v)=>{
    const s = String(v || '').trim();
    if(s && !ids.includes(s)) ids.push(s);
  };
  if(game && game.productIds && typeof game.productIds === 'object'){
    add(game.productIds.UA); add(game.productIds.TR);
    for(const v of Object.values(game.productIds)) add(v);
  }
  add(game && game.id);
  add(game && game.productId);
  add(game && game.uaProductId);
  add(game && game.trProductId);
  return ids;
}
async function fetchGameGenresFromProductApis(productId){
  const pid = String(productId || '').trim();
  if(!pid) return '';
  const viewfinderLocales = ['ru-ua', 'uk-ua', 'en-tr', 'en-us'];
  for(const locale of viewfinderLocales){
    try{
      const obj = await fetchChihiro(locale, pid);
      const genres = extractPsGenresFromJson(obj);
      if(genres) return genres;
    }catch(_e){}
  }
  const containers = [
    ['UA','ru','999'], ['UA','ru','19'], ['UA','uk','999'], ['UA','uk','19'],
    ['TR','en','999'], ['TR','en','19'], ['US','en','999']
  ];
  for(const [country, lang, age] of containers){
    const url = `https://store.playstation.com/store/api/chihiro/00_09_000/container/${country}/${lang}/${age}/${encodeURIComponent(pid)}`;
    try{
      const obj = await fetchJson(url, { acceptLanguage: `${lang}-${country},${lang};q=0.9,en;q=0.8` });
      const genres = extractPsGenresFromJson(obj);
      if(genres) return genres;
    }catch(_e){}
  }
  return '';
}
async function fetchGameGenresFromPsConcept(conceptId, game){
  const cid = String(conceptId || '').trim();
  if(!cid) return '';

  // Сначала JSON API: именно он давал результат в рабочей v3. Теперь он очищается
  // нормально и не сохраняет label-поля вроде Genre/Жанр/subgenre.
  for(const pid of productIdsForGenreLookup(game)){
    const genres = await fetchGameGenresFromProductApis(pid);
    if(genres) return genres;
  }

  const urls = [];
  for(const pid of productIdsForGenreLookup(game)){
    urls.push(`https://store.playstation.com/ru-ua/product/${encodeURIComponent(pid)}`);
    urls.push(`https://store.playstation.com/uk-ua/product/${encodeURIComponent(pid)}`);
  }
  urls.push(`https://store.playstation.com/ru-ua/concept/${encodeURIComponent(cid)}`);
  urls.push(`https://store.playstation.com/uk-ua/concept/${encodeURIComponent(cid)}`);
  urls.push(`https://store.playstation.com/en-us/concept/${encodeURIComponent(cid)}`);

  for(const url of urls){
    try{
      const html = await fetchText(url, {
        acceptLanguage: 'ru-UA,ru;q=0.95,uk-UA;q=0.8,uk;q=0.7,en;q=0.3',
        timeoutMs: 20000,
        headers: {
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Cache-Control': 'no-cache',
          'Pragma': 'no-cache'
        }
      });
      if(!html || looksBlocked(html)) continue;
      const genres = extractPsGenresFromHtml(html);
      if(genres) return genres;
    }catch(_e){}
  }
  return '';
}

function normalizeAdditionalConceptIds(value){
  const raw = Array.isArray(value) ? value.join(',') : String(value || '');
  const seen = new Set();
  return raw
    .split(',')
    .map(x => String(x || '').trim())
    .filter(Boolean)
    .filter(x => { if(seen.has(x)) return false; seen.add(x); return true; });
}
function conceptIdsForGame(g, conceptIndex){
  const ids = [];
  const add = (v)=>{
    const s = String(v || '').trim();
    if(s && !ids.includes(s)) ids.push(s);
  };
  add(conceptForGame(g, conceptIndex));
  for(const cid of normalizeAdditionalConceptIds(g && g.additionalConceptIds)) add(cid);
  return ids;
}
function pickUaProductId(g){
  return String((g && g.productIds && (g.productIds.UA || g.productIds.TR)) || (g && g.id) || '').trim();
}
async function fetchGameDescriptionFromPs(productIdOrConceptId){
  const id = String(productIdOrConceptId||'').trim();
  if(!id) return '';
  const urls = /^\d+$/.test(id)
    ? [`https://store.playstation.com/ru-ua/concept/${encodeURIComponent(id)}`]
    : [`https://store.playstation.com/ru-ua/product/${encodeURIComponent(id)}`];
  for(const url of urls){
    try{
      const html = await fetchText(url, {
        acceptLanguage: 'ru-UA,ru;q=0.95,uk-UA;q=0.7,en;q=0.5',
        timeoutMs: 12000,
        headers: { 'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
      });
      const desc = extractPsDescriptionFromHtml(html);
      if(desc) return desc;
    }catch(_e){}
  }
  return '';
}


// --- PlayStation Discounts category scraper (TR) ---
// Admin can trigger a refresh: we scrape the PS Store TR discounts category page,
// resolve discounted products, match them against our local "Всё игры" library, and rebuild games.json (Скидки).
// UA скидочная цена считается от UA базовой цены из базы (процент берём из TR), без запросов к UA стору.

const PS_TR_DISCOUNTS_CATEGORY_ID = "3f772501-f6f8-49b7-abac-874a88ca4897";
const PS_TR_DISCOUNTS_PAGE_SIZE_GUESS = 24;

function safeNum(v){
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function safeIsoDate(v){
  const s = String(v || "").trim();
  if(!s) return null;
  // accept YYYY-MM-DD or ISO datetime
  if(/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/\d{4}-\d{2}-\d{2}/);
  if(m) return m[0];
  // sometimes epoch ms
  const n = Number(s);
  if(Number.isFinite(n) && n > 1000000000){
    try{ return new Date(n).toISOString().slice(0,10); }catch{ return null; }
  }
  return null;
}
function extractProductIdsFromCategoryHtml(html){
  // Category pages contain links like /en-tr/product/<PRODUCT_ID>
  // We only need product IDs; discount percent/date/price are taken from product pages.
  const out = [];
  const seen = new Set();
  const re = /\/product\/([A-Z0-9_-]{10,})/gi;
  let m;
  while((m = re.exec(String(html||""))) !== null){
    const id = String(m[1]||"").toUpperCase().trim();
    if(!id) continue;
    // Typical PSN product id starts like EP9000- or UP0001-
    if(!/^[A-Z]{2}\d{4}-/.test(id)) continue;
    if(seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function parseTrProductHtmlForDiscount(html, expectedSku){
  // Reuse the same parsing helpers used by /api/admin/import.
  // Return discount meta for this exact product page only.
  if(!html || looksBlocked(html)) return { blocked:true };
  const jsonLd = extractJsonLd(html);
  const offer = extractOfferPrice(jsonLd, expectedSku);
  const discPerc = extractDiscountPercent(html);
  const until = (discPerc && discPerc > 0) ? (extractDiscountedUntil(html, jsonLd) || extractUntilDate(html)) : null;
  const sale = (offer && Number.isFinite(offer.price) ? offer.price : null);
  // A version is discounted only when it has its own sale price AND its own end date.
  if(!(discPerc > 0) || !until || sale == null){
    return { blocked:false, discPerc:0, discountedUntil:null, trDiscountPrice:sale };
  }
  return { blocked:false, discPerc: discPerc || 0, discountedUntil: until || null, trDiscountPrice: sale };
}

async function fetchTrDiscountCategoryPageHtml(pageNum, opts={}){
  const p = Math.max(1, Number(pageNum)||1);
  const url = `https://store.playstation.com/en-tr/category/${PS_TR_DISCOUNTS_CATEGORY_ID}/${p}`;
  return await fetchText(url, { acceptLanguage: "en-TR,en;q=0.9", timeoutMs: opts.timeoutMs ?? 10000 });
}

async function scrapeTrDiscountCategory(opts={}){
  // Strategy:
  // 1) Collect product IDs from the discounts category pages.
  // 2) For each product page, parse discount percent, end date and discounted price.
  // This is slower than parsing internal __NEXT_DATA__, but far more stable.

  const pages = Math.max(1, Math.min(80, Number(opts.pages || 12)));
  const timeoutMs = Number(opts.timeoutMs || 15000);
  const maxProducts = Math.max(1, Math.min(1200, Number(opts.maxProducts || 600)));
  const concurrency = Math.max(1, Math.min(6, Number(opts.concurrency || 4)));

  const ids = [];
  const seen = new Set();
  for(let p=1; p<=pages; p++){
    let html;
    try{
      html = await fetchTrDiscountCategoryPageHtml(p, { timeoutMs });
    }catch(_e){
      break;
    }
    if(looksBlocked(html)) break;
    const pageIds = extractProductIdsFromCategoryHtml(html);
    if(!pageIds.length) break;
    for(const id of pageIds){
      if(seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
      if(ids.length >= maxProducts) break;
    }
    if(ids.length >= maxProducts) break;
    // heuristic: if few ids on a page, likely the end
    if(pageIds.length < (opts.pageSizeGuess || PS_TR_DISCOUNTS_PAGE_SIZE_GUESS)) break;
  }

  // Promise pool
  const results = [];
  let idx = 0;
  const workers = Array.from({ length: concurrency }, async ()=>{
    while(true){
      const i = idx++;
      if(i >= ids.length) break;
      const pid = ids[i];
      const url = `https://store.playstation.com/en-tr/product/${pid}`;
      let html = "";
      try{
        html = await fetchText(url, { acceptLanguage: "en-TR,en;q=0.9,tr-TR;q=0.8", timeoutMs });
      }catch(_e){
        continue;
      }
      const parsed = parseTrProductHtmlForDiscount(html, pid);
      if(parsed && !parsed.blocked && parsed.discPerc > 0 && parsed.trDiscountPrice != null){
        results.push({ productId: pid, discPerc: parsed.discPerc, discountedUntil: parsed.discountedUntil, trDiscountPrice: parsed.trDiscountPrice });
      }
    }
  });
  await Promise.all(workers);

  // Deduplicate by productId, prefer higher discount
  const byPid = new Map();
  for(const r of results){
    const key = String(r.productId||"").toUpperCase().trim();
    if(!key) continue;
    const prev = byPid.get(key);
    if(!prev || Number(r.discPerc||0) > Number(prev.discPerc||0)) byPid.set(key, r);
  }
  return Array.from(byPid.values());
}


function collectTrProductIdsFromGame(g){
  const out = [];
  const add = (v)=>{
    if(Array.isArray(v)){
      for(const x of v) add(x);
      return;
    }
    const s = String(v || "").toUpperCase().trim();
    if(s && /^[A-Z]{2}\d{4}-/.test(s) && !out.includes(s)) out.push(s);
  };
  add(g && g.productIds && g.productIds.TR);
  // fallback for older items where id itself is the TR product id
  add(g && g.id);
  return out;
}

function mergeDiscountListsExact(lists){
  const byPid = new Map();
  for(const list of lists || []){
    for(const it of (Array.isArray(list) ? list : [])){
      const key = String(it && it.productId || "").toUpperCase().trim();
      if(!key) continue;
      const cur = Object.assign({}, it, { productId:key });
      const prev = byPid.get(key);
      if(!prev){ byPid.set(key, cur); continue; }
      const prevScore =
        (Number(prev.trDiscountPrice) > 0 ? 4 : 0) +
        (Number(prev.discPerc) > 0 ? 3 : 0) +
        (prev.discountedUntil ? 1 : 0);
      const curScore =
        (Number(cur.trDiscountPrice) > 0 ? 4 : 0) +
        (Number(cur.discPerc) > 0 ? 3 : 0) +
        (cur.discountedUntil ? 1 : 0);
      if(curScore > prevScore || Number(cur.discPerc||0) > Number(prev.discPerc||0)) byPid.set(key, cur);
    }
  }
  return Array.from(byPid.values());
}

async function scrapeKnownTrProductDiscounts(baseItems, opts={}){
  // Extra safe pass: check exact product pages from our own base.
  // This does NOT use conceptId, so Standard/Deluxe/Ultimate cannot be mixed.
  // It only adds a discount when the exact productId stored in all_games.json has an active discount.
  const timeoutMs = Number(opts.timeoutMs || 8000);
  const concurrency = Math.max(1, Math.min(8, Number(opts.concurrency || 5)));
  const maxProducts = Math.max(1, Math.min(3000, Number(opts.maxProducts || 1200)));

  const ids = [];
  const seen = new Set();
  for(const g of (Array.isArray(baseItems) ? baseItems : [])){
    for(const pid of collectTrProductIdsFromGame(g)){
      if(seen.has(pid)) continue;
      seen.add(pid);
      ids.push(pid);
      if(ids.length >= maxProducts) break;
    }
    if(ids.length >= maxProducts) break;
  }

  const results = [];
  let idx = 0;
  const workers = Array.from({ length: concurrency }, async ()=>{
    while(true){
      const i = idx++;
      if(i >= ids.length) break;
      const pid = ids[i];
      const url = `https://store.playstation.com/en-tr/product/${pid}`;
      // PS Store occasionally resets/times out individual requests. One retry prevents
      // a transient network error from silently making a discounted game disappear.
      for(let attempt=0; attempt<2; attempt++){
        try{
          const html = await fetchText(url, { acceptLanguage: "en-TR,en;q=0.9,tr-TR;q=0.8", timeoutMs });
          const parsed = parseTrProductHtmlForDiscount(html, pid);
          if(parsed && !parsed.blocked && Number(parsed.discPerc||0) > 0 && parsed.trDiscountPrice != null){
            results.push({
              productId: pid,
              discPerc: Number(parsed.discPerc || 0),
              discountedUntil: parsed.discountedUntil || null,
              trDiscountPrice: Number(parsed.trDiscountPrice || 0),
              source: "known_product_page"
            });
          }
          break;
        }catch(_e){
          if(attempt >= 1) break;
          await new Promise(resolve => setTimeout(resolve, 180));
        }
      }
    }
  });
  await Promise.all(workers);
  return mergeDiscountListsExact([results]);
}

function computeDiscountedPrice(basePrice, discPerc){
  const b = Number(basePrice);
  const d = Number(discPerc);
  if(!Number.isFinite(b) || b <= 0) return 0;
  if(!Number.isFinite(d) || d <= 0) return b;
  const v = b * (1 - (d/100));
  // keep 2 decimals max (UAH/TRY can be .5 sometimes)
  return Math.round(v * 100) / 100;
}

function computeDiscountPercentFromPrices(basePrice, salePrice){
  const b = Number(basePrice);
  const s = Number(salePrice);
  if(!Number.isFinite(b) || b <= 0 || !Number.isFinite(s) || s <= 0 || s >= b) return 0;
  const pct = Math.round(((b - s) / b) * 100);
  return (Number.isFinite(pct) && pct > 0 && pct <= 100) ? pct : 0;
}

// --- Subscription helpers (PS Plus Extra / EA Play) ---
// In some environments Playwright browsers may be missing and we fall back to plain HTTP.
// Subscription badges are usually still present in the server-rendered HTML / __NEXT_DATA__,
// so we can detect them without a browser.
function extractSubFromHtml(html){
  if(!html || typeof html !== "string") return "";
  // Use a small, decoded text surface to improve robustness across locales.
  const txt = decodeHtml(String(html))
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // EA Play
  if(/\bea\s*play\b/i.test(txt)) return "eaplay";

  // PS Plus Extra (different locales can spell Extra differently)
  const hasPsPlus = /(playstation\s*plus|ps\s*plus)/i.test(txt);
  const hasExtra = /(\bextra\b|\bekstra\b|экстра)/i.test(txt);
  if(hasPsPlus && hasExtra) return "psplus_extra";

  return "";
}

// Extract PlayStation conceptId from a /product/... HTML page.
// We mainly rely on data-telemetry-meta blocks which contain JSON like:
// {"conceptId":"209441","productId":"EP..."}
function extractConceptIdFromProductHtml(html, expectedProductId){
  if(!html || typeof html !== 'string') return null;
  const exp = expectedProductId ? String(expectedProductId).toUpperCase() : "";

  let best = null;
  let bestScore = -1;

  const reMeta = /data-telemetry-meta="([^"]+)"/gi;
  let m;
  while((m = reMeta.exec(html))){
    const raw = String(m[1]||"");
    const decoded = decodeHtml(raw);
    let obj = null;
    try{ obj = JSON.parse(decoded); }catch(_e){
      // fallback: try to pull conceptId/productId via regex from decoded fragment
      const cidM = decoded.match(/"conceptId"\s*:\s*"?(\d{4,12})"?/i);
      const pidM = decoded.match(/"productId"\s*:\s*"?([A-Z0-9_-]{10,})"?/i);
      obj = { conceptId: cidM ? cidM[1] : null, productId: pidM ? pidM[1] : null };
    }
    const cid = obj && (obj.conceptId || obj.conceptID || obj.topConceptId);
    if(!cid || !/^\d{4,12}$/.test(String(cid))) continue;
    const pid = obj && obj.productId ? String(obj.productId).toUpperCase() : "";
    let score = 1;
    if(exp && pid && pid === exp) score += 1000;
    if(pid) score += 10;
    if(score > bestScore){
      bestScore = score;
      best = String(cid);
    }
  }

  if(best) return best;

  // Fallback: scan the page for a JSON field
  const mm = html.match(/"conceptId"\s*:\s*"?(\d{4,12})"?/i);
  if(mm) return String(mm[1]);

  // Fallback: sometimes /concept/<id> appears in canonical links
  const mc = html.match(/\/concept\/(\d{4,12})/i);
  if(mc) return String(mc[1]);

  return null;
}

// --- RU localization helpers (TR only for now) ---
// When Playwright isn't available we only have raw HTML, so we parse the server-rendered
// "Voice" and "Screen Languages" sections.
function extractRuFromHtmlTR(html){
  if(!html || typeof html !== "string") return { ru:"none", ruVoice:false, ruText:false };

  // Build a readable text surface: remove scripts/styles, convert <br> to newlines, strip tags.
  let txt = String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<\/li>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  txt = decodeHtml(txt)
    .replace(/\u00A0/g, " ")
    .replace(/[\t\r]+/g, " ")
    .replace(/\n[ \f\v\u00A0]+/g, "\n")
    .replace(/[ \f\v\u00A0]+\n/g, "\n")
    .replace(/\n{2,}/g, "\n")
    .replace(/ {2,}/g, " ")
    .trim();

  // Ensure labels start at a new line even if the markup renders them inline.
  txt = txt.replace(/(ps[45]\s*)?(voice|screen\s*languages?|audio|subtitles?|interface|ses|ekran\s*dilleri?|ekran\s*dili|altyaz[ıi]lar)\s*:/gi, "\n$&");

  const RU_TOKEN = /(\brussian\b|русск(?:ий|ая|ое|ие)?|\brusça\b|\brusca\b|\brusse\b)/i;

  // We parse sections with a small state machine so we don't confuse Screen Languages with Voice.
  const lines = txt.split("\n").map(s=>s.trim()).filter(Boolean);

  const isVoiceLabel = (s)=>/^(ps[45]\s*)?(voice|audio|ses|dublaj|dub)\s*:/i.test(s);
  const isScreenLabel = (s)=>/^(ps[45]\s*)?(screen\s*languages?|interface|subtitles?|ekran\s*dilleri?|ekran\s*dili|altyaz[ıi]lar)\s*:/i.test(s);
  const isAnyLabel = (s)=>isVoiceLabel(s) || isScreenLabel(s);

  const collectAfterColonOrNextLine = (line, i)=>{
    // return { value, nextIndex }
    const parts = line.split(":");
    const after = parts.slice(1).join(":").trim();
    if(after) return { value: after, nextIndex: i+1 };
    // if nothing after colon, take next non-label line as value
    let j = i+1;
    while(j < lines.length){
      const ln = lines[j];
      if(isAnyLabel(ln)) break;
      if(ln) return { value: ln, nextIndex: j+1 };
      j++;
    }
    return { value: "", nextIndex: i+1 };
  };

  let ruVoice = false;
  let ruText = false;

  for(let i=0;i<lines.length;i++){
    const ln = lines[i];
    if(isVoiceLabel(ln)){
      const { value, nextIndex } = collectAfterColonOrNextLine(ln, i);
      if(value && RU_TOKEN.test(value)) ruVoice = true;
      i = nextIndex - 1;
      continue;
    }
    if(isScreenLabel(ln)){
      const { value, nextIndex } = collectAfterColonOrNextLine(ln, i);
      if(value && RU_TOKEN.test(value)) ruText = true;
      i = nextIndex - 1;
      continue;
    }
  }

  const ru = ruVoice ? "voice" : (ruText ? "text" : "none");
  return { ru, ruVoice, ruText };
}

function extractBrowseEntries(html){
  // Pull product/concept anchors in document order.
  // Return [{ id, title }]. "id" is the last segment in /product/<id> or /concept/<id>.
  const out = [];
  if(!html || typeof html !== "string") return out;
  const re = /<a\b[^>]*href=["']([^"']+\/(?:product|concept)\/[^"'?#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  const seen = new Set();
  while((m = re.exec(html)) !== null){
    const href = String(m[1] || "");
    const id = href.split("/").filter(Boolean).pop();

    let txt = m[2] || "";
    txt = txt.replace(/<[^>]+>/g, " ");
    txt = decodeHtml(txt).replace(/\s+/g, " ").trim();
    if(!txt) continue;
    if(txt.length < 2) continue;
    if(/^(image|ps plus|free|бесплатно)$/i.test(txt)) continue;

    const titleKey = normText(txt);
    const dedupeKey = (id ? ("id:" + id) : ("t:" + titleKey));
    if(seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({ id: id || "", title: txt });
  }
  return out;
}

function psBrowseUrl(locale, page){
  const loc = String(locale || "ru-ua").trim();
  if(!page || page === 1) return `https://store.playstation.com/${loc}/pages/browse`;
  // PS store uses /pages/browse/2/ style paging
  return `https://store.playstation.com/${loc}/pages/browse/${page}/`;
}

function psPreordersUrl(locale, page){
  const loc = String(locale || "en-tr").trim();
  const p = Math.max(1, Number(page) || 1);
  return `https://store.playstation.com/${loc}/category/${PS_PREORDERS_CATEGORY_ID}/${p}`;
}

function psEaPlayUrl(locale, page){
  const loc = String(locale || "en-tr").trim();
  const p = Math.max(1, Number(page) || 1);
  return `https://store.playstation.com/${loc}/category/${PS_EAPLAY_CATEGORY_ID}/${p}`;
}

function psNewReleasesUrl(locale, page){
  const loc = String(locale || "en-tr").trim();
  const p = Math.max(1, Number(page) || 1);
  return `https://store.playstation.com/${loc}/category/${PS_NEW_RELEASES_CATEGORY_ID}/${p}`;
}

function psBestSellersUrl(locale, page){
  const loc = String(locale || "en-tr").trim();
  const p = Math.max(1, Number(page) || 1);
  return `https://store.playstation.com/${loc}/category/${PS_BESTSELLERS_CATEGORY_ID}/${p}`;
}

function readPsBestSellersCache(){
  return readJson(PS_BESTSELLERS_CACHE_PATH, { updatedAt:null, locale:"", order:[] });
}

function writePsBestSellersCache(doc){
  writeJson(PS_BESTSELLERS_CACHE_PATH, doc || { updatedAt:null, locale:"", order:[] });
}

async function refreshPsBestSellersCache(locale, opts = {}){
  const loc = String(locale || "en-tr").trim();
  const maxPages = Math.max(1, Math.min(25, Number(opts.pages || 10)));
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 4500;
  const all = [];
  const titles = [];
  const entriesOrdered = [];
  const seen = new Set();
  const seenTitles = new Set();
  const seenEntryKeys = new Set();

  for(let p=1; p<=maxPages; p++){
    let html;
    try{
      html = await fetchText(psBestSellersUrl(loc, p), { acceptLanguage: loc.replace('-', '_'), timeoutMs });
    }catch(_e){
      break;
    }
    const entries = extractBrowseEntries(html);
    const ids = extractConceptOrderFromCategoryHtml(html);

    for(const e of entries){
      const title = String(e.title || "").trim();
      const id = String(e.id || e.conceptId || "").trim();
      const titleKey = fullTitleKeyForRank(title) || normText(baseTitleForRank(title));
      const entryKey = id ? `${id}|${titleKey || ""}` : titleKey;
      if(title && titleKey && !seenTitles.has(titleKey)){
        seenTitles.add(titleKey);
        titles.push(title);
      }
      if((id || titleKey) && !seenEntryKeys.has(entryKey)){
        seenEntryKeys.add(entryKey);
        entriesOrdered.push({ id, title });
      }
    }

    if(!ids.length && !entries.length) break;
    for(const id of ids){
      if(!seen.has(id)){
        seen.add(id);
        all.push(id);
      }
    }
    if((ids.length || entries.length) < 6) break;
  }

  if(all.length || titles.length || entriesOrdered.length){
    const doc = { updatedAt:new Date().toISOString(), locale:loc, order:all, titles, entries:entriesOrdered };
    writePsBestSellersCache(doc);
    return doc;
  }

  return readPsBestSellersCache();
}

function extractConceptOrderFromCategoryHtml(html){
  // Collect concept IDs in document order from category pages.
  // Prefer explicit /concept/<id> links; fallback to telemetry meta.
  const order = [];
  const seen = new Set();
  if(!html || typeof html !== 'string') return order;

  // 1) /concept/<digits>
  const reConcept = /\/concept\/(\d{4,12})/gi;
  let m;
  while((m = reConcept.exec(html))){
    const id = String(m[1]);
    if(!seen.has(id)){
      seen.add(id);
      order.push(id);
    }
  }

  // 2) telemetry meta (HTML-escaped JSON)
  const reMeta = /data-telemetry-meta="([^"]+)"/gi;
  while((m = reMeta.exec(html))){
    const raw = String(m[1]||'');
    const decoded = decodeHtml(raw);
    // decoded may still contain quotes if encoded differently; try parse + regex fallback
    try{
      const obj = JSON.parse(decoded);
      const cid = obj && (obj.conceptId || obj.conceptID || obj.topConceptId);
      if(cid && /^\d+$/.test(String(cid))){
        const id = String(cid);
        if(!seen.has(id)){
          seen.add(id);
          order.push(id);
        }
      }
    }catch(_e){
      const mm = decoded.match(/"conceptId"\s*:\s*"?(\d+)"?/i);
      if(mm){
        const id = String(mm[1]);
        if(!seen.has(id)){
          seen.add(id);
          order.push(id);
        }
      }
    }
  }

  return order;
}

async function refreshPsNewReleasesCache(locale, opts = {}){
  const loc = String(locale || 'en-tr').trim();
  const maxPages = Math.max(1, Math.min(50, Number(opts.pages || 12)));
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 4000;

  const all = [];
  const seen = new Set();
  for(let p=1; p<=maxPages; p++){
    let html;
    try{
      html = await fetchText(psNewReleasesUrl(loc, p), { acceptLanguage: loc.replace('-', '_'), timeoutMs });
    }catch(_e){
      break;
    }
    const ids = extractConceptOrderFromCategoryHtml(html);
    if(!ids.length) break;
    for(const id of ids){
      if(!seen.has(id)){
        seen.add(id);
        all.push(id);
      }
    }
    // heuristic: if page has very few entries, probably last page
    if(ids.length < 6) break;
  }

  const cache = { updatedAt: new Date().toISOString(), locale: loc, order: all };
  writePsNewReleasesCache(cache);
  return cache;
}

async function ensurePsNewReleasesCacheFresh(locale){
  const loc = String(locale || 'en-tr').trim();
  const c = readPsNewReleasesCache();
  const updated = c && c.updatedAt ? Date.parse(c.updatedAt) : 0;
  const stale = !updated || (Date.now() - updated) > PS_NEW_RELEASES_TTL_MS;
  if(!c || c.locale !== loc || stale || !Array.isArray(c.order) || !c.order.length){
    return await refreshPsNewReleasesCache(loc, { pages: 12 });
  }
  return c;
}

async function warmupPsPreordersCache(locale, pagesToFetch = 2){
  const loc = String(locale || "en-tr").trim();
  const today = new Date().toISOString();
  const cache = readPsPreordersCache();
  if(cache.locale === loc && cache.updatedAt && sameDayIso(cache.updatedAt, today)){
    if(cache.ranksById && Object.keys(cache.ranksById).length) return;
  }
  if(cache.locale !== loc){
    cache.locale = loc;
    cache.ranksByName = {};
    cache.ranksById = {};
    cache.updatedAt = null;
  }
  const n = Math.max(1, Math.min(25, Number(pagesToFetch) || 2));
  for(let page=1; page<=n; page++){
    let html;
    try{
      html = await fetchText(psPreordersUrl(loc, page), { acceptLanguage: loc.replace("-", "_"), timeoutMs: 2500 });
    }catch(_e){
      break;
    }
    const entries = extractBrowseEntries(html);
    if(!entries.length) break;
    for(let i=0;i<entries.length;i++){
      const e = entries[i];
      const rank = (page-1) * PS_PREORDERS_PAGE_SIZE_GUESS + (i+1);
      if(e.id && !cache.ranksById[e.id]) cache.ranksById[e.id] = rank;
      const tKey = normText(e.title);
      if(tKey && !cache.ranksByName[tKey]) cache.ranksByName[tKey] = rank;
      const bKey = normText(baseTitleForRank(e.title));
      if(bKey && !cache.ranksByName[bKey]) cache.ranksByName[bKey] = rank;
    }
  }
  cache.updatedAt = today;
  writePsPreordersCache(cache);
}

async function warmupPsEaPlayCache(locale, pagesToFetch = 2){
  // EA Play uses a dedicated category page ("The Play List"). We scrape it in
  // document order so our EA Play subscription page matches PS Store Turkey.
  const loc = String(locale || "en-tr").trim();
  const today = new Date().toISOString();
  const cache = readPsEaPlayCache();
  if(cache.locale === loc && cache.updatedAt && sameDayIso(cache.updatedAt, today)){
    if(cache.ranksById && Object.keys(cache.ranksById).length) return;
  }
  if(cache.locale !== loc){
    cache.locale = loc;
    cache.ranksByName = {};
    cache.ranksById = {};
    cache.updatedAt = null;
  }
  const n = Math.max(1, Math.min(25, Number(pagesToFetch) || 2));
  for(let page=1; page<=n; page++){
    let html;
    try{
      html = await fetchText(psEaPlayUrl(loc, page), { acceptLanguage: loc.replace("-", "_"), timeoutMs: 2500 });
    }catch(_e){
      break;
    }
    const entries = extractBrowseEntries(html);
    if(!entries.length) break;
    for(let i=0;i<entries.length;i++){
      const e = entries[i];
      const rank = (page-1) * PS_EAPLAY_PAGE_SIZE_GUESS + (i+1);
      if(e.id && !cache.ranksById[e.id]) cache.ranksById[e.id] = rank;
      const tKey = normText(e.title);
      if(tKey && !cache.ranksByName[tKey]) cache.ranksByName[tKey] = rank;
      const bKey = normText(baseTitleForRank(e.title));
      if(bKey && !cache.ranksByName[bKey]) cache.ranksByName[bKey] = rank;
    }
  }
  cache.updatedAt = today;
  writePsEaPlayCache(cache);
}


function candidateBrowseRankKeysForGame(g){
  const keys = { ids: [], names: [] };
  if(!g || typeof g !== "object") return keys;
  const addId = (v)=>{
    const x = String(v || "").trim();
    if(x && !keys.ids.includes(x)) keys.ids.push(x);
  };
  const addName = (v)=>{
    const x = normText(v || "");
    if(x && !keys.names.includes(x)) keys.names.push(x);
  };
  addId(g.conceptId);
  addId(g.id);
  if(g.productIds && typeof g.productIds === "object"){
    for(const v of Object.values(g.productIds)) addId(v);
  }
  addName(g.name);
  addName(baseTitleForRank(g.name));
  return keys;
}

function lookupBrowseRankForGame(g, cache){
  if(!cache || typeof cache !== "object") return null;
  const ids = cache.ranksById || {};
  const names = cache.ranksByName || {};
  const keys = candidateBrowseRankKeysForGame(g);
  for(const k of keys.ids){
    const r = Number(ids[k]);
    if(Number.isFinite(r) && r > 0) return r;
  }
  for(const k of keys.names){
    const r = Number(names[k]);
    if(Number.isFinite(r) && r > 0) return r;
  }
  return null;
}

async function rebuildPsBrowseRankCacheForTargets(targetGames, locale, opts = {}){
  const loc = String(locale || "en-tr").trim();
  const maxPages = Math.max(1, Math.min(600, Number(opts.maxPages) || 420));
  const timeoutMs = Math.max(1500, Math.min(15000, Number(opts.timeoutMs) || 5000));
  const targetList = Array.isArray(targetGames) ? targetGames : [];
  const remainingIds = new Set();
  const remainingNames = new Set();
  for(const g of targetList){
    const keys = candidateBrowseRankKeysForGame(g);
    for(const id of keys.ids) remainingIds.add(String(id));
    for(const nm of keys.names) remainingNames.add(String(nm));
  }

  // Keep any already known ranks for this locale. Discount refreshes must not
  // replace the full browse cache with only discount-game ranks, otherwise the
  // public "Все игры" order changes after every discount update.
  const existing = readPsBrowseCache();
  const cache = (existing && existing.locale === loc)
    ? {
        updatedAt: existing.updatedAt || null,
        locale: loc,
        ranksByName: (existing.ranksByName && typeof existing.ranksByName === "object") ? existing.ranksByName : {},
        ranksById: (existing.ranksById && typeof existing.ranksById === "object") ? existing.ranksById : {}
      }
    : { updatedAt: null, locale: loc, ranksByName: {}, ranksById: {} };
  let fetchedPages = 0;
  let entriesTotal = 0;

  for(let page=1; page<=maxPages; page++){
    let html = "";
    try{
      html = await fetchText(psBrowseUrl(loc, page), { acceptLanguage: loc.replace("-", "_"), timeoutMs });
    }catch(_e){
      break;
    }
    const entries = extractBrowseEntries(html);
    if(!entries.length) break;
    fetchedPages++;
    entriesTotal += entries.length;

    for(let i=0;i<entries.length;i++){
      const e = entries[i];
      const rank = (page-1) * PS_BROWSE_PAGE_SIZE_GUESS + (i+1);
      if(e.id && !cache.ranksById[e.id]) cache.ranksById[e.id] = rank;
      const tKey = normText(e.title);
      if(tKey && !cache.ranksByName[tKey]) cache.ranksByName[tKey] = rank;
      const bKey = normText(baseTitleForRank(e.title));
      if(bKey && !cache.ranksByName[bKey]) cache.ranksByName[bKey] = rank;

      if(e.id) remainingIds.delete(String(e.id));
      if(tKey) remainingNames.delete(tKey);
      if(bKey) remainingNames.delete(bKey);
    }

    if(targetList.length && remainingIds.size === 0 && remainingNames.size === 0) break;
  }

  cache.updatedAt = new Date().toISOString();
  writePsBrowseCache(cache);
  return { cache, fetchedPages, entriesTotal };
}

function applyBrowseRanksToItems(items, cache){
  const arr = Array.isArray(items) ? items : [];
  let ranked = 0;
  for(const it of arr){
    const r = lookupBrowseRankForGame(it, cache);
    if(Number.isFinite(r) && r > 0){
      it.popRank = r;
      ranked++;
    }else if(!Number.isFinite(Number(it.popRank)) || Number(it.popRank) <= 0){
      it.popRank = 1000000000;
    }
  }
  return ranked;
}

async function warmupPsBrowseCache(locale, pagesToFetch = 3){
  // Light, fast prefill of browse ranks so the first request already sorts correctly.
  // We only fetch a few pages to avoid slow startups / timeouts.
  const loc = String(locale || "en-tr").trim();
  const today = new Date().toISOString();
  const cache = readPsBrowseCache();
  const n = Math.max(1, Math.min(25, Number(pagesToFetch) || 3));
  if(cache.locale === loc && cache.updatedAt && sameDayIso(cache.updatedAt, today)){
    // Do not trust a tiny cache: discount updates may have found only several
    // products. For stable default sorting, make sure the first browse pages
    // for the canonical locale are present.
    const idCount = cache.ranksById ? Object.keys(cache.ranksById).length : 0;
    const nameCount = cache.ranksByName ? Object.keys(cache.ranksByName).length : 0;
    const minEntries = Math.max(12, Math.floor(n * PS_BROWSE_PAGE_SIZE_GUESS * 0.75));
    if(Math.max(idCount, nameCount) >= minEntries) return;
  }
  if(cache.locale !== loc){
    cache.locale = loc;
    cache.ranksByName = {};
    cache.ranksById = {};
    cache.updatedAt = null;
  }
  for(let page=1; page<=n; page++){
    let html;
    try{
      html = await fetchText(psBrowseUrl(loc, page), { acceptLanguage: loc.replace("-", "_"), timeoutMs: 2000 });
    }catch(_e){
      break;
    }
    const entries = extractBrowseEntries(html);
    if(!entries.length) break;
    for(let i=0;i<entries.length;i++){
      const e = entries[i];
      const rank = (page-1) * PS_BROWSE_PAGE_SIZE_GUESS + (i+1);
      if(e.id && !cache.ranksById[e.id]) cache.ranksById[e.id] = rank;
      const tKey = normText(e.title);
      if(tKey && !cache.ranksByName[tKey]) cache.ranksByName[tKey] = rank;
      const bKey = normText(baseTitleForRank(e.title));
      if(bKey && !cache.ranksByName[bKey]) cache.ranksByName[bKey] = rank;
    }
  }
  cache.updatedAt = today;
  writePsBrowseCache(cache);
}

function bestTitleMatchIndex(titles, query){
  const nq = normText(query);
  if(!nq) return { idx:-1, score:0 };
  let best = { idx:-1, score:0 };
  for(let i=0;i<titles.length;i++){
    const t = titles[i];
    const nt = normText(t);
    if(!nt) continue;
    // exact / containment wins
    if(nt === nq) return { idx:i, score:9999 };
    if(nt.includes(nq) || nq.includes(nt)){
      const sc = 5000 + Math.min(nt.length, nq.length);
      if(sc > best.score) best = { idx:i, score:sc };
      continue;
    }
    // fallback to existing fuzzy logic
    if(smartMatch(t, query)){
      const sc = relevanceScore(t, query);
      if(sc > best.score) best = { idx:i, score:sc };
    }
  }
  return best;
}

async function getPsBrowseRankById(id, locale){
  const pid = String(id || "").trim();
  if(!pid) return null;
  const today = new Date().toISOString();
  const cache = readPsBrowseCache();
  const loc = String(locale || "en-tr").trim();

  if(cache.locale === loc && cache.updatedAt && sameDayIso(cache.updatedAt, today)){
    const r = cache.ranksById[pid];
    if(Number.isFinite(r)) return r;
  }

  if(cache.locale !== loc){
    cache.locale = loc;
    cache.ranksByName = {};
    cache.ranksById = {};
    cache.updatedAt = null;
  }

  const maxPages = Math.min(PS_BROWSE_MAX_PAGES_HARD_LIMIT, 500);
  for(let page=1; page<=maxPages; page++){
    let html;
    try{
      html = await fetchText(psBrowseUrl(loc, page), { acceptLanguage: loc.replace("-", "_") });
    }catch(_e){
      break;
    }
    const entries = extractBrowseEntries(html);
    if(!entries.length) break;

    for(let i=0;i<entries.length;i++){
      const e = entries[i];
      const rank = (page-1) * PS_BROWSE_PAGE_SIZE_GUESS + (i+1);
      if(e.id && !cache.ranksById[e.id]) cache.ranksById[e.id] = rank;
      const tKey = normText(e.title);
      if(tKey && !cache.ranksByName[tKey]) cache.ranksByName[tKey] = rank;
      const bKey = normText(baseTitleForRank(e.title));
      if(bKey && !cache.ranksByName[bKey]) cache.ranksByName[bKey] = rank;
    }

    if(cache.ranksById[pid]){
      cache.updatedAt = today;
      writePsBrowseCache(cache);
      return cache.ranksById[pid];
    }
  }

  cache.updatedAt = today;
  writePsBrowseCache(cache);
  return null;
}

async function getPsBrowseRankByName(name, locale){
  // Returns a 1-based absolute rank (across pages) if found; otherwise null.
  const today = new Date().toISOString();
  const cache = readPsBrowseCache();
  const loc = String(locale || "en-tr").trim();
  const key = normText(name);
  if(!key) return null;

  // Use cache if it was updated today and locale matches.
  if(cache.locale === loc && cache.updatedAt && sameDayIso(cache.updatedAt, today)){
    const r = cache.ranksByName[key];
    if(Number.isFinite(r)) return r;
  }

  // Always (re)use cache map as we discover more titles.
  if(cache.locale !== loc){
    cache.locale = loc;
    cache.ranksByName = {};
    cache.ranksById = {};
    cache.updatedAt = null;
  }

  // Scan pages until we find the title.
  const maxPages = Math.min(PS_BROWSE_MAX_PAGES_HARD_LIMIT, 500);
  for(let page=1; page<=maxPages; page++){
    let html;
    try{
      html = await fetchText(psBrowseUrl(loc, page), { acceptLanguage: loc.replace("-","_") });
    }catch(e){
      // if page fetch fails, stop early
      break;
    }
    const entries = extractBrowseEntries(html);
    if(!entries.length){
      // stop if we can no longer parse
      break;
    }
    const titles = entries.map(e => e.title);
    // store ranks into cache
    for(let i=0;i<titles.length;i++){
      const tKey = normText(titles[i]);
      if(tKey && !cache.ranksByName[tKey]){
        cache.ranksByName[tKey] = (page-1) * PS_BROWSE_PAGE_SIZE_GUESS + (i+1);
      }
      const bKey = normText(baseTitleForRank(titles[i]));
      if(bKey && !cache.ranksByName[bKey]){
        cache.ranksByName[bKey] = (page-1) * PS_BROWSE_PAGE_SIZE_GUESS + (i+1);
      }
    }
    const best = bestTitleMatchIndex(titles, name);
    // 9999 means exact match
    if(best.idx >= 0 && (best.score >= 120 || best.score === 9999 || best.score >= 5000)){
      const rank = (page-1) * PS_BROWSE_PAGE_SIZE_GUESS + (best.idx+1);
      cache.ranksByName[key] = rank;
      cache.updatedAt = today;
      writePsBrowseCache(cache);
      return rank;
    }
  }

  // Persist what we learned today even if not found.
  cache.updatedAt = today;
  writePsBrowseCache(cache);
  return null;
}

function applyPsBrowseRanksToItems(items, locale){
  // best-effort: update popRank of existing items if cache knows their rank.
  const cache = readPsBrowseCache();
  const loc = String(locale || "en-tr").trim();
  const mapById = (cache.locale === loc && cache.ranksById) ? cache.ranksById : {};
  const mapByName = (cache.locale === loc && cache.ranksByName) ? cache.ranksByName : {};

  // First pass: set known ranks; unknown -> large number
  for(let i=0;i<items.length;i++){
    const it = items[i];
    const rid = mapById[String(it?.id || "").trim()];
    if(Number.isFinite(rid)) { it.popRank = rid; continue; }
    const k = normText(it?.name || "");
    const rn = k ? mapByName[k] : null;
    if(Number.isFinite(rn)) it.popRank = rn;
  }
  let bump = 0;
  for(let i=0;i<items.length;i++){
    const it = items[i];
    const r = Number(it?.popRank);
    if(!Number.isFinite(r) || r <= 0){
      it.popRank = 1000000000 + (++bump);
    }
  }
  // Resolve ties deterministically (keep known PS ranks first)
  const byRank = new Map();
  for(const it of items){
    const r = Number(it.popRank);
    const arr = byRank.get(r) || [];
    arr.push(it);
    byRank.set(r, arr);
  }
  for(const [r, arr] of byRank.entries()){
    if(arr.length <= 1) continue;
    arr.sort((a,b)=> String(a.name||"").localeCompare(String(b.name||"")));
    for(let i=0;i<arr.length;i++){
      arr[i].popRank = r + (i*0.001);
    }
  }
}

// Background rank & resort (non-blocking for admin "Add")
// ------------------------------------------------------
// We keep this extremely small and isolated so it doesn't affect other logic.
// --- FIX: node18-safe JSON fetch + Chihiro fallback for cover & prices ---


function extractTitleFromHtml(html){
  if(!html || typeof html !== "string") return null;
  // og:title
  // meta attribute order varies across PS Store pages
  let m = html.match(/<meta[^>]+(?:property|name)=["']og:title["'][^>]+content=["']([^"']+)["']/i);
  if(!(m && m[1])) m = html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']og:title["']/i);
  if(m && m[1]) return decodeHtml(m[1]).trim();
  // twitter:title
  m = html.match(/<meta[^>]+(?:property|name)=["']twitter:title["'][^>]+content=["']([^"']+)["']/i);
  if(!(m && m[1])) m = html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']twitter:title["']/i);
  if(m && m[1]) return decodeHtml(m[1]).trim();
  // h1 (store pages)
  m = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if(m && m[1]){
    const t = decodeHtml(m[1].replace(/<[^>]+>/g," ").replace(/\s+/g," ").trim());
    if(t) return t;
  }
  // title tag
  m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if(m && m[1]){
    const t = decodeHtml(m[1].replace(/\s+/g," ").trim());
    if(t) return t;
  }
  return null;
}
function decodeHtml(s){
  if(!s) return "";
  return s
    .replace(/&amp;/g,"&")
    .replace(/&quot;/g,'"')
    .replace(/&#39;/g,"'")
    .replace(/&lt;/g,"<")
    .replace(/&gt;/g,">");
}
async function fetchTitleFromAltLocales(productId){
  const locales = ["en-fi","fi-fi","en-us","en-gb","en-au"];
  for(const loc of locales){
    try{
      const url = `https://store.playstation.com/${loc}/product/${productId}`;
      const html = await fetchText(url, { acceptLanguage: loc.replace("-","_") });
      const t = extractTitleFromHtml(html);
      if(t && !looksDenied(t)) return t;
    }catch(_e){}
  }
  return null;
}

function looksDenied(s){
  if(!s || typeof s !== "string") return false;
  const low = s.toLowerCase();
  return low.includes("access denied") || low.includes("forbidden") || low.includes("denied");
}

function fetchJson(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const headers = Object.assign({
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36",
      "Accept": "application/json,text/plain,*/*",
      "Accept-Language": opts.acceptLanguage || "en-US,en;q=0.9",
    }, opts.headers || {});

    const req = https.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === "https:" ? 443 : 80),
      path: u.pathname + u.search,
      method: "GET",
      headers
    }, (res) => {
      let data = "";
      res.on("data", (c) => data += c);
      res.on("end", () => {
        if (res.statusCode && res.statusCode >= 400) {
          return reject(new Error("HTTP " + res.statusCode));
        }
        try {
          resolve(JSON.parse(data));
        } catch (e) {
          reject(new Error("INVALID_JSON"));
        }
      });
    });
    req.on("error", reject);
    req.end();
  });
}

async function fetchChihiro(locale, productId){
  // Locale examples: "en-tr", "ru-ua"
  const url = `https://store.playstation.com/chihiro-api/viewfinder/${locale}/${productId}`;
  return await fetchJson(url, { acceptLanguage: locale.replace("-", "_") });
}

function pickCoverFromChihiro(obj){
  const imgs = obj?.images || obj?.data?.images || obj?.included?.images;
  if (Array.isArray(imgs)) {
    // choose first big image with url
    for (const im of imgs) {
      const u = im?.url || im?.src || im?.source || im?.image?.url;
      if (u && typeof u === "string" && /^https?:\/\//.test(u)) return u;
    }
  }
  // sometimes image is nested in "default_sku" or "webctas"
  const u = obj?.default_sku?.image_url || obj?.image_url || obj?.thumbnail_url;
  if (u && typeof u === "string" && /^https?:\/\//.test(u)) return u;
  return null;
}

function pickPricesFromChihiro(obj){
  // Возвращает обычную цену PS Store (base/list/original), а не скидочную.
  // У PS Store встречаются разные формы Chihiro:
  // - sku.prices.basePrice / discountedPrice
  // - sku.prices.nonPlusUser.actualPrice + strikethroughPrice
  // - значения могут лежать строкой, числом или объектом { value, display }
  const skus = obj?.skus || obj?.data?.skus || [];
  const def = obj?.default_sku || obj?.data?.default_sku || null;
  const skuId = def?.id || def?.sku_id;
  let sku = null;
  if (skuId && Array.isArray(skus)) sku = skus.find(s => String(s?.id || s?.sku_id || '').toUpperCase() === String(skuId).toUpperCase()) || null;
  if (!sku && Array.isArray(skus) && skus.length) sku = skus[0];
  if (!sku && def) sku = def;

  const priceRoots = [];
  if (sku) {
    priceRoots.push(sku?.prices, sku?.price, sku?.default_price, sku?.price_info, sku);
  }
  if (def && def !== sku) {
    priceRoots.push(def?.prices, def?.price, def?.default_price, def?.price_info, def);
  }
  priceRoots.push(obj?.prices, obj?.price, obj?.data?.prices, obj?.data?.price);

  const toNum = (v, currencyHint) => {
    if (v === null || v === undefined) return null;
    if (typeof v === "number") {
      if (!Number.isFinite(v) || v <= 0) return null;
      // В Chihiro поле value иногда приходит в копейках/грошах/пайсах.
      // Если это явно minor units, рядом обычно есть display; его мы парсим раньше.
      // Этот fallback нужен только когда display отсутствует.
      if (v >= 10000 && Number.isInteger(v)) return v / 100;
      return v;
    }
    if (typeof v === "object") {
      // Сначала берём человекочитаемое поле, чтобы не ошибиться на minor units value=32900.
      const stringKeys = ["display", "displayPrice", "display_price", "formatted", "formattedPrice", "formatted_price", "text", "label", "priceText", "price_text"];
      for (const k of stringKeys) {
        const n = toNum(v[k], currencyHint);
        if (n !== null) return n;
      }
      const valueKeys = ["amount", "price", "value", "centAmount", "cent_amount"];
      for (const k of valueKeys) {
        const n = toNum(v[k], currencyHint);
        if (n !== null) return n;
      }
      return null;
    }
    if (typeof v !== "string") return null;
    let s = v.replace(/\u00a0/g, " ").trim();
    if (!s) return null;
    // keep digits, dot, comma
    s = s.replace(/[^\d,\.\-]/g, "").trim();
    if (!s) return null;
    // if both comma and dot, the last separator is decimal; other separators are thousands
    const lastComma = s.lastIndexOf(",");
    const lastDot = s.lastIndexOf(".");
    if (lastComma >= 0 && lastDot >= 0) {
      if (lastComma > lastDot) s = s.replace(/\./g, "").replace(",", ".");
      else s = s.replace(/,/g, "");
    } else if (lastComma >= 0) {
      s = s.replace(",", ".");
    }
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  const detectCurrency = (node) => {
    let cur = null;
    const walk = (x) => {
      if (cur || !x || typeof x !== "object") return;
      if (Array.isArray(x)) { for (const it of x) walk(it); return; }
      for (const [k,v] of Object.entries(x)) {
        const key = String(k).toLowerCase();
        if ((key.includes("currency") || key === "code") && typeof v === "string" && /^[A-Z]{3}$/.test(v.trim().toUpperCase())) {
          cur = v.trim().toUpperCase();
          return;
        }
        if (v && typeof v === "object") walk(v);
      }
    };
    walk(node);
    return cur;
  };

  const currency = detectCurrency(sku) || detectCurrency(def) || detectCurrency(obj) || null;

  const candidates = [];
  const addCandidate = (kind, value, path) => {
    const n = toNum(value, currency);
    if (n === null) return;
    if (!Number.isFinite(n) || n <= 0 || n > 999999) return;
    candidates.push({ kind, value:n, path:String(path || "") });
  };

  const scan = (node, path="") => {
    if (node === null || node === undefined) return;
    if (typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (let i=0;i<node.length;i++) scan(node[i], `${path}[${i}]`);
      return;
    }

    for (const [k,v] of Object.entries(node)) {
      const key = String(k);
      const lowPath = `${path}.${key}`.toLowerCase();

      // PS Plus цены не должны становиться обычной ценой региона.
      if (/plus|psplus|playstationplus|subscription|member|membership/.test(lowPath)) {
        continue;
      }

      // Самые надёжные имена обычной цены / зачёркнутой цены.
      if (/base\s*price|base_price|original\s*price|original_price|strikethrough|strike_through|list\s*price|list_price|regular\s*price|regular_price|was\s*price|was_price|full\s*price|full_price/.test(lowPath)) {
        addCandidate("base", v, lowPath);
      }

      // Цена без скидки иногда лежит как actual/current, если скидки нет.
      // Используем её только если base-кандидатов нет.
      if (/actual\s*price|actual_price|current\s*price|current_price|display\s*price|display_price|final\s*price|final_price/.test(lowPath)) {
        addCandidate("actual", v, lowPath);
      }

      if (v && typeof v === "object") scan(v, lowPath);
    }
  };

  for (const root of priceRoots) if (root) scan(root, "priceRoot");

  const baseCandidates = candidates.filter(c => c.kind === "base");
  const actualCandidates = candidates.filter(c => c.kind === "actual");

  // Если есть зачёркнутая/base цена — это и есть обычная цена. Берём максимальную
  // среди base-кандидатов, потому что скидочная цена всегда ниже обычной.
  if (baseCandidates.length) {
    baseCandidates.sort((a,b)=>b.value-a.value);
    return { base: baseCandidates[0].value, discounted: (actualCandidates[0] ? actualCandidates[0].value : null), currency, display:null, sourcePath: baseCandidates[0].path };
  }

  // Если скидки нет, в Chihiro часто есть только actual/display price — тогда это обычная цена.
  if (actualCandidates.length) {
    actualCandidates.sort((a,b)=>b.value-a.value);
    return { base: actualCandidates[0].value, discounted:null, currency, display:null, sourcePath: actualCandidates[0].path };
  }

  return { base:null, discounted:null, currency, display:null };
}


function hasDiscountSignalInChihiro(obj){
  let found = false;
  const seen = new Set();
  const walk = (node, path="") => {
    if(found || node === null || node === undefined) return;
    if(typeof node !== "object") {
      if(typeof node === "string") {
        const t = node.toLowerCase();
        if(/save\s*\d+%|discount(ed)?|sale|offer|promo/.test(t)) found = true;
      }
      return;
    }
    if(seen.has(node)) return;
    seen.add(node);
    if(Array.isArray(node)) { for(const it of node) walk(it, path); return; }
    for(const [k,v] of Object.entries(node)){
      const low = `${path}.${k}`.toLowerCase();
      if(/discount|saving|promo|offer|sale/.test(low)){
        if(typeof v === "number" && Number(v) > 0) { found = true; return; }
        if(typeof v === "string" && v.trim() && !/^0+%?$/.test(v.trim())) { found = true; return; }
        if(v && typeof v === "object") { found = true; return; }
      }
      walk(v, low);
      if(found) return;
    }
  };
  walk(obj);
  return found;
}

function isBasePriceSourcePath(pathValue){
  const p = String(pathValue || "").toLowerCase();
  return /base\s*price|base_price|original\s*price|original_price|strikethrough|strike_through|list\s*price|list_price|regular\s*price|regular_price|was\s*price|was_price|full\s*price|full_price/.test(p);
}

function parseRegionalMoneyText(text){
  let s = String(text || "").replace(/\u00a0/g," ").trim();
  s = s.replace(/(?:Rs\.?|INR|₹|zł|zl|PLN)/ig, "");
  s = s.replace(/[^\d.,-]/g, "").trim();
  if(!s) return null;
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if(lastComma >= 0 && lastDot >= 0){
    if(lastComma > lastDot) s = s.replace(/\./g, "").replace(",", ".");
    else s = s.replace(/,/g, "");
  }else if(lastComma >= 0){
    const dec = s.length - lastComma - 1;
    if(dec === 2) s = s.replace(",", ".");
    else s = s.replace(/,/g, "");
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function normalizePsStoreVisibleText(html){
  return String(html || "")
    .replace(/\\u0026/g,"&")
    .replace(/&nbsp;/gi," ")
    .replace(/&#160;/gi," ")
    .replace(/&amp;/gi,"&")
    .replace(/&quot;/gi,'"')
    .replace(/&#x27;/gi,"'")
    .replace(/<script[\s\S]*?<\/script>/gi," ")
    .replace(/<style[\s\S]*?<\/style>/gi," ")
    .replace(/<[^>]+>/g," ")
    .replace(/\s+/g," ")
    .trim();
}

function moneyPatternForLocale(locale){
  const loc = String(locale || "").toLowerCase();
  return loc.includes("in")
    ? String.raw`(?:Rs\.?|INR|₹)\s*[\d.,]+|[\d.,]+\s*(?:Rs\.?|INR|₹)`
    : String.raw`[\d.,]+\s*(?:zł|zl|PLN)|(?:zł|zl|PLN)\s*[\d.,]+`;
}

function extractRegularPriceFromTextBlock(textBlock, locale){
  const text = String(textBlock || "").replace(/\s+/g," ").trim();
  if(!text) return null;
  const currencyPattern = moneyPatternForLocale(locale);

  const labels = [
    /discounted\s+from\s+original\s+price\s+of/i,
    /original\s+price\s+of/i,
    /original\s+price/i,
    /regular\s+price/i,
    /list\s+price/i
  ];
  for(const lab of labels){
    const m = text.match(new RegExp(lab.source + String.raw`\s*(` + currencyPattern + `)`, "i"));
    if(m){
      const n = parseRegionalMoneyText(m[1]);
      if(n) return n;
    }
  }

  // If there is a visible discount marker but no explicit original price, do not guess.
  if(/discounted\s+from|original\s+price|save\s+\d+%|lowest\s+price|offer\s+ends|discount/i.test(text)){
    return null;
  }

  const m = text.match(new RegExp(currencyPattern, "i"));
  if(m){
    const n = parseRegionalMoneyText(m[0]);
    if(n) return n;
  }
  return null;
}

function extractRegularPriceFromHeroHtml(html, locale){
  const text = normalizePsStoreVisibleText(html);
  if(!text) return null;

  // The exact product price is in the top/hero purchase block before the first Add to Cart.
  // Edition cards below contain other edition prices, so they must not be scanned.
  const firstCart = text.search(/Add\s+to\s+Cart/i);
  if(firstCart >= 0){
    const beforeCart = text.slice(0, firstCart);
    // Keep only the last part before the hero Add to Cart to avoid header/footer text.
    const hero = beforeCart.slice(Math.max(0, beforeCart.length - 2500));
    const n = extractRegularPriceFromTextBlock(hero, locale);
    if(n) return n;
  }

  // Fallback for pages where the button text is different: cut everything from Editions downward.
  const editionsAt = text.search(/\bEditions\s*:/i);
  const topOnly = editionsAt >= 0 ? text.slice(0, editionsAt) : text.slice(0, 4000);
  return extractRegularPriceFromTextBlock(topOnly, locale);
}

function extractRegularPriceFromVisibleHtml(html, locale){
  // Kept for compatibility with older code paths, but now it is hero-scoped.
  return extractRegularPriceFromHeroHtml(html, locale);
}

function extractRegularPriceFromHtmlNextData(html, expectedSku){
  const h = String(html || "");
  const m = h.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if(!m) return null;
  try{
    const data = JSON.parse(m[1]);
    const skuNeedle = String(expectedSku || "").trim().toUpperCase();
    let best = null;
    const visit = (node) => {
      if(!node || typeof node !== "object") return;
      if(Array.isArray(node)){ for(const it of node) visit(it); return; }
      const id = String(node.id || node.skuId || node.sku_id || node.productId || node.product_id || "").trim().toUpperCase();
      if(!skuNeedle || id === skuNeedle || (id && skuNeedle && skuNeedle.includes(id))){
        const pr = pickPricesFromChihiro({ default_sku: node, skus:[node] });
        if(pr && Number.isFinite(Number(pr.base)) && Number(pr.base) > 0){
          if(!best || Number(pr.base) > Number(best.base)) best = pr;
        }
      }
      for(const v of Object.values(node)) visit(v);
    };
    visit(data);
    return best;
  }catch(_e){
    return null;
  }
}


function extractDiscountPercentFromHeroHtml(html){
  const text = normalizePsStoreVisibleText(html);
  if(!text) return 0;
  const firstCart = text.search(/Add\s+to\s+Cart/i);
  const before = firstCart >= 0 ? text.slice(0, firstCart) : text;
  const hero = before.slice(Math.max(0, before.length - 2500));
  const vals = [];
  const patterns = [
    /Save\s*(\d{1,3})%/gi,
    /(\d{1,3})%\s*(?:off|discount|indirim)/gi,
    /%(\d{1,3})\s*indirim/gi,
  ];
  for(const re of patterns){
    let m;
    while((m=re.exec(hero))){
      const n=Number(m[1]);
      if(Number.isFinite(n) && n>0 && n<=100) vals.push(n);
    }
  }
  return vals.length ? Math.max(...vals) : 0;
}

function extractCurrentDiscountPriceFromHeroHtml(html, locale){
  const text = normalizePsStoreVisibleText(html);
  if(!text) return null;
  const firstCart = text.search(/Add\s+to\s+Cart/i);
  const before = firstCart >= 0 ? text.slice(0, firstCart) : text;
  const hero = before.slice(Math.max(0, before.length - 2500));
  const currencyPattern = moneyPatternForLocale(locale);

  // Prefer an explicitly labelled current/discounted price when PS Store exposes one.
  const labels = [
    /discounted\s+price/i,
    /sale\s+price/i,
    /current\s+price/i,
    /now/i,
  ];
  for(const lab of labels){
    const m = hero.match(new RegExp(lab.source + String.raw`\s*(` + currencyPattern + `)`, 'i'));
    if(m){
      const n = parseRegionalMoneyText(m[1]);
      if(n) return n;
    }
  }

  const regular = extractRegularPriceFromTextBlock(hero, locale);
  const pct = extractDiscountPercentFromHeroHtml(html);
  if(regular && pct > 0){
    return computeDiscountedPrice(regular, pct);
  }
  return null;
}

async function fetchDiscountRegionalPrice(productId, locale){
  const pid = String(productId || '').trim().toUpperCase();
  const loc = String(locale || '').trim().toLowerCase();
  if(!pid || !loc) return null;
  try{
    const html = await fetchText(`https://store.playstation.com/${loc}/product/${pid}`, { acceptLanguage: loc.replace('-', '_') });
    if(html && !looksBlocked(html)){
      const current = extractCurrentDiscountPriceFromHeroHtml(html, loc);
      const regular = extractRegularPriceFromHeroHtml(html, loc);
      const pct = extractDiscountPercentFromHeroHtml(html);
      if(Number.isFinite(Number(current)) && Number(current) > 0){
        return { price:Number(current), regularPrice:Number(regular)||null, discPerc:Number(pct)||0, currency: loc.includes('in') ? 'INR' : (loc.includes('pl') ? 'PLN' : null), productId:pid, source:'html_hero_discount' };
      }

      // JSON-LD often carries the currently payable price. Accept it only when it is
      // lower than the hero regular price, so another edition/regular price is not used.
      const offer = extractOfferPrice(extractJsonLd(html));
      if(offer && Number.isFinite(Number(offer.price)) && Number(offer.price) > 0 && Number.isFinite(Number(regular)) && Number(regular) > 0 && Number(offer.price) < Number(regular)){
        return { price:Number(offer.price), regularPrice:Number(regular), discPerc:Number(pct)||computeDiscountPercentFromPrices(regular, offer.price), currency:offer.currency || (loc.includes('in') ? 'INR' : 'PLN'), productId:pid, source:'jsonld_discount' };
      }
    }
  }catch(_e){}
  return null;
}

async function resolveRegionalDiscountPrice(productId, title, locale){
  const first = await fetchDiscountRegionalPrice(productId, locale);
  if(first) return first;
  const loc = String(locale || '').trim().toLowerCase();
  const q = String(title || '').trim();
  if(!loc || !q) return null;
  try{
    const html = await fetchText(`https://store.playstation.com/${loc}/search/${encodeURIComponent(q)}`, { acceptLanguage: loc.replace('-', '_') });
    if(!html || looksBlocked(html)) return null;
    const ids=[];
    const re = new RegExp(`/${loc}/product/([A-Z0-9_-]{10,})`, 'gi');
    let m;
    while((m=re.exec(html))){ const id=String(m[1]||'').toUpperCase(); if(id && !ids.includes(id)) ids.push(id); }
    const src=String(productId||'').toUpperCase();
    const tail=src.includes('_00-') ? src.split('_00-')[1] : '';
    const prefix=src.includes('-') ? src.split('-')[0] : '';
    ids.sort((a,b)=>{
      const score=(id)=>(tail && id.includes('_00-'+tail)?500:0)+(prefix && id.startsWith(prefix+'-')?100:0);
      return score(b)-score(a);
    });
    for(const id of ids.slice(0,8)){
      const found=await fetchDiscountRegionalPrice(id,loc);
      if(found) return found;
    }
  }catch(_e){}
  return null;
}

async function fetchRegularRegionalPrice(productId, locale){
  const pid = String(productId || "").trim().toUpperCase();
  const loc = String(locale || "").trim().toLowerCase();
  if(!pid || !loc) return null;

  // For PL/IN updates we must not read prices from the Editions block or from default_sku.
  // PS Store pages contain the exact edition price in the hero purchase block before
  // the first "Add to Cart" button. We parse only that block and ignore other editions.
  try{
    const html = await fetchText(`https://store.playstation.com/${loc}/product/${pid}`, { acceptLanguage: loc.replace('-', '_') });
    if(html && !looksBlocked(html)){
      const fromHero = extractRegularPriceFromHeroHtml(html, loc);
      if(Number.isFinite(Number(fromHero)) && Number(fromHero) > 0){
        return { price: Number(fromHero), currency: loc.includes("in") ? "INR" : (loc.includes("pl") ? "PLN" : null), productId: pid, source: "html_hero_regular" };
      }
    }
  }catch(_e){}

  // No guessing: if the exact hero price cannot be parsed, keep the previous/manual value.
  // This avoids writing a Deluxe/Ultimate price into Standard Edition.
  return null;
}

async function resolveRegionalRegularPrice(productId, title, locale){
  const first = await fetchRegularRegionalPrice(productId, locale);
  if(first) return first;
  const loc = String(locale || '').trim().toLowerCase();
  const q = String(title || '').trim();
  if(!loc || !q) return null;
  try{
    const html = await fetchText(`https://store.playstation.com/${loc}/search/${encodeURIComponent(q)}`, { acceptLanguage: loc.replace('-', '_') });
    if(!html || looksBlocked(html)) return null;
    const ids=[];
    const re = new RegExp(`/${loc}/product/([A-Z0-9_-]{10,})`, 'gi');
    let m;
    while((m=re.exec(html))){ const id=String(m[1]||'').toUpperCase(); if(id && !ids.includes(id)) ids.push(id); }
    const src=String(productId||'').toUpperCase();
    const tail=src.includes('_00-') ? src.split('_00-')[1] : '';
    const prefix=src.includes('-') ? src.split('-')[0] : '';
    ids.sort((a,b)=>{
      const score=(id)=>(tail && id.includes('_00-'+tail)?500:0)+(prefix && id.startsWith(prefix+'-')?100:0);
      return score(b)-score(a);
    });
    for(const id of ids.slice(0,8)){
      const found=await fetchRegularRegionalPrice(id,loc);
      if(found) return found;
    }
  }catch(_e){}
  return null;
}

function regionalPriceProductCandidates(game, regionCode){
  const r = String(regionCode || '').toUpperCase();
  const ids = [];
  const add = (v)=>{
    const s = String(v || '').trim().toUpperCase();
    if(s && !ids.includes(s)) ids.push(s);
  };
  // The full product id after /product/ identifies the exact edition. Try the game's own id first.
  add(game && game.id);
  add(game && game.productIds && game.productIds[r]);
  add(game && game.productIds && game.productIds.TR);
  add(game && game.productIds && game.productIds.UA);
  return ids;
}

async function updatePlInRegularPricesForDoc(filePath){
  const doc = readJson(filePath, { updatedAt:null, items:[] });
  const items = Array.isArray(doc.items) ? doc.items : [];
  const regions = [
    { code:'PL', locale: PL_LOCALE, currency:'PLN' },
    { code:'IN', locale: IN_LOCALE, currency:'INR' },
  ];
  const stats = { total: items.length, PL:{updated:0, skipped:0, failed:0}, IN:{updated:0, skipped:0, failed:0} };

  for(const g of items){
    if(!g || typeof g !== 'object') continue;
    g.regions = (g.regions && typeof g.regions === 'object') ? g.regions : {};
    g.productIds = (g.productIds && typeof g.productIds === 'object') ? g.productIds : {};

    for(const rr of regions){
      const cur = (g.regions[rr.code] && typeof g.regions[rr.code] === 'object') ? g.regions[rr.code] : {};
      let found = null;
      for(const pid of regionalPriceProductCandidates(g, rr.code)){
        found = await fetchRegularRegionalPrice(pid, rr.locale);
        if(found) break;
      }
      if(found && Number.isFinite(Number(found.price)) && Number(found.price) > 0){
        g.regions[rr.code] = Object.assign({}, cur, {
          salePrice: Number(found.price),
          ru: (g.regions.TR && g.regions.TR.ru) ? g.regions.TR.ru : (cur.ru || 'none'),
          sub: (g.regions.TR && g.regions.TR.sub) ? String(g.regions.TR.sub) : (cur.sub ? String(cur.sub) : ''),
          currency: found.currency || rr.currency,
          updatedAt: new Date().toISOString()
        });
        g.productIds[rr.code] = found.productId || g.productIds[rr.code] || null;
        stats[rr.code].updated++;
      }else{
        // Do not erase existing manually entered prices.
        if(Number.isFinite(Number(cur.salePrice)) && Number(cur.salePrice) > 0) stats[rr.code].skipped++;
        else stats[rr.code].failed++;
      }
    }
  }

  writeJson(filePath, { updatedAt: new Date().toISOString(), items });
  return stats;
}

async function updatePlInRegularPricesForAllGames(){
  return updatePlInRegularPricesForDoc(ALL_GAMES_PATH);
}
async function updatePlInRegularPricesForNewReleases(){
  return updatePlInRegularPricesForDoc(NEW_RELEASES_PATH);
}
async function updatePlInRegularPricesForPreorders(){
  return updatePlInRegularPricesForDoc(PREORDERS_PATH);
}

async function updateRegularPricesForDocRegion(filePath, regionCode){
  const code = String(regionCode || '').toUpperCase();
  const region = code === 'PL'
    ? { code:'PL', locale: PL_LOCALE, currency:'PLN' }
    : code === 'IN'
      ? { code:'IN', locale: IN_LOCALE, currency:'INR' }
      : null;
  if(!region) throw new Error('unsupported_region');

  const doc = readJson(filePath, { updatedAt:null, items:[] });
  const items = Array.isArray(doc.items) ? doc.items : [];
  const stats = { total: items.length, updated:0, skipped:0, failed:0 };

  for(const g of items){
    if(!g || typeof g !== 'object') continue;
    g.regions = (g.regions && typeof g.regions === 'object') ? g.regions : {};
    g.productIds = (g.productIds && typeof g.productIds === 'object') ? g.productIds : {};

    const cur = (g.regions[code] && typeof g.regions[code] === 'object') ? g.regions[code] : {};
    let found = null;
    for(const pid of regionalPriceProductCandidates(g, code)){
      found = await fetchRegularRegionalPrice(pid, region.locale);
      if(found) break;
    }

    if(found && Number.isFinite(Number(found.price)) && Number(found.price) > 0){
      // Always update the value when the regular price is found, even if a price already exists.
      g.regions[code] = Object.assign({}, cur, {
        salePrice: Number(found.price),
        ru: (g.regions.TR && g.regions.TR.ru) ? g.regions.TR.ru : (cur.ru || 'none'),
        sub: (g.regions.TR && g.regions.TR.sub) ? String(g.regions.TR.sub) : (cur.sub ? String(cur.sub) : ''),
        currency: found.currency || region.currency,
        updatedAt: new Date().toISOString()
      });
      g.productIds[code] = found.productId || g.productIds[code] || null;
      stats.updated++;
    }else{
      // Do not overwrite a manually entered price with an unknown or suspected discount price.
      if(Number.isFinite(Number(cur.salePrice)) && Number(cur.salePrice) > 0) stats.skipped++;
      else stats.failed++;
    }
  }

  writeJson(filePath, { updatedAt: new Date().toISOString(), items });
  return stats;
}

async function updateRegularPricesForRegion(regionCode){
  const allGames = await updateRegularPricesForDocRegion(ALL_GAMES_PATH, regionCode);
  const newReleases = await updateRegularPricesForDocRegion(NEW_RELEASES_PATH, regionCode);
  const preorders = await updateRegularPricesForDocRegion(PREORDERS_PATH, regionCode);
  return { region: String(regionCode || '').toUpperCase(), allGames, newReleases, preorders };
}


function pickTitleFromChihiro(obj){
  // Recursive search for plausible title fields in Chihiro payload.
  const seen = new Set();
  const candidates = [];

  const push = (v, path="") => {
    if(!v || typeof v !== "string") return;
    const t = v.trim();
    if(!t) return;
    if(t.length < 2) return;
    const low = t.toLowerCase();
    if(low.includes("access denied") || low.includes("forbidden") || low === "denied") return;
    // filter urls / ids
    if(/^https?:\/\//.test(t)) return;
    if(/^[A-Z]{2}\d{3,}/.test(t)) return;
    const key = t.toLowerCase();
    if(seen.has(key)) return;
    seen.add(key);
    candidates.push({t, path});
  };

  const walk = (node, path="") => {
    if(!node) return;
    if(typeof node === "string"){ push(node, path); return; }
    if(typeof node !== "object") return;
    if(Array.isArray(node)){
      for(let i=0;i<node.length;i++) walk(node[i], path + "["+i+"]");
      return;
    }
    for(const k of Object.keys(node)){
      const v = node[k];
      const p = path ? (path + "." + k) : k;
      // prioritize keys that look like title/name
      if(typeof v === "string"){
        if(/name|title|product_name|localized|display|label/i.test(k)) push(v, p);
      }
      walk(v, p);
    }
  };

  walk(obj);

  if(!candidates.length) return null;

  // Scoring: prefer paths with name/title, shorter but not too short
  const score = (c) => {
    let s = 0;
    const p = c.path.toLowerCase();
    if(p.includes("localized")) s += 6;
    if(p.includes("title")) s += 6;
    if(p.includes("name")) s += 5;
    if(p.includes("product")) s += 2;
    if(p.includes("default_sku")) s += 1;
    const len = c.t.length;
    if(len >= 6 && len <= 60) s += 4;
    if(len > 60 && len <= 120) s += 2;
    if(len < 6) s -= 2;
    // penalize obviously non-titles
    if(/\btry\b|\buah\b|\b₺\b|\b₴\b/.test(c.t.toLowerCase())) s -= 3;
    return s;
  };

  candidates.sort((a,b)=>score(b)-score(a));
  return candidates[0].t;
}



app.use(express.json({ limit: "50mb" }));

// Per-request price mode. /ps95_optovik is an open wholesale storefront.
// API calls made from that page inherit wholesale pricing via the Referer header.
const requestContext = new AsyncLocalStorage();
function isWholesaleHttpRequest(req){
  try{
    if(String(req.path || "").startsWith("/api/admin") || String(req.path || "") === "/ps95_manage") return false;
    if(String(req.query && req.query.wholesale || "") === "1") return true;
    if(String(req.path || "") === "/ps95_optovik" || String(req.path || "").startsWith("/ps95_optovik/")) return true;
    const ref = String(req.get && req.get("referer") || "");
    if(ref){
      const u = new URL(ref);
      if(u.pathname === "/ps95_optovik" || u.pathname.startsWith("/ps95_optovik/")) return true;
    }
  }catch(_e){}
  return false;
}
app.use((req, _res, next)=> requestContext.run({ wholesale:isWholesaleHttpRequest(req), signatures:req.method==='GET'&&!req.path.startsWith('/api/admin')?new Map():null }, next));

// visitors counter (admin-only display)
app.use((req, _res, next)=>{ recordVisit(req); next(); });

const storefrontDelivery = require('./lib/storefront-delivery');
// Grid cards fetch the full product only when the customer opens its page.
app.use(['/api/games','/api/allgames','/api/newreleases','/api/preorders',
  '/api/search','/api/bestsellers','/api/multiplayer','/api/subgames','/api/cart-items'],(req,res,next)=>{
  if(req.method==='GET' && req.query.view==='cards' && (req.baseUrl!=='/api/cart-items'||req.query.lite==='1')){
    res.set('Cache-Control','private, no-store');
    const sendJson=res.json.bind(res);
    res.json=payload=>{
      if(!Array.isArray(payload?.items))return sendJson(payload);
      const items=req.query.lite==='1' ? payload.items.map(storefrontDelivery.liteItem)
        : payload.items.map(({description,mediaGallery,editions,...card})=>card);
      return storefrontDelivery.sendList(req,res,{...payload,items});
    };
  }
  next();
});

function isAllowedRemoteImageUrl(raw){
  try{
    const u = new URL(String(raw || ""));
    if(u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return !u.username && !u.password && !u.port && /(^|\.)playstation\.(com|net)$/.test(host);
  }catch(_e){
    return false;
  }
}

async function fetchRemoteImageBuffer(url, redirectsLeft=3){
  return new Promise((resolve, reject)=>{
    const req = https.get(url, {
      headers:{
        "User-Agent":"Mozilla/5.0 (compatible; PlayStore95ImageOptimizer/1.0)",
        "Accept":"image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8"
      },
      timeout:15000
    }, (res)=>{
      const status = Number(res.statusCode || 0);
      if(status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0){
        res.resume();
        try{
          const next = new URL(res.headers.location, url).href;
          if(!isAllowedRemoteImageUrl(next))return reject(new Error("invalid redirect"));
          return resolve(fetchRemoteImageBuffer(next, redirectsLeft - 1));
        }catch(e){ return reject(e); }
      }
      if(status < 200 || status >= 300){
        res.resume();
        return reject(new Error("remote_status_" + status));
      }
      const contentType = String(res.headers["content-type"] || "").toLowerCase();
      if(contentType && !contentType.startsWith("image/")){
        res.resume();
        return reject(new Error("not_image"));
      }
      const chunks = [];
      let total = 0;
      res.on("data", (chunk)=>{
        total += chunk.length;
        if(total > 12 * 1024 * 1024){
          req.destroy(new Error("image_too_large"));
          return;
        }
        chunks.push(chunk);
      });
      res.on("end", ()=>resolve(Buffer.concat(chunks)));
    });
    req.on("timeout", ()=>req.destroy(new Error("remote_timeout")));
    req.on("error", reject);
  });
}

const pendingImages=new Map();
let activeImages=0;
const imageQueue=[];
function imageWork(task){
  return new Promise((resolve,reject)=>{
    const start=()=>{
      activeImages++;
      Promise.resolve().then(task).then(resolve,reject).finally(()=>{
        activeImages--;
        imageQueue.shift()?.();
      });
    };
    if(activeImages<3)start();
    else if(imageQueue.length<60){
      const queued=()=>{clearTimeout(timer);start()};
      const timer=setTimeout(()=>{
        const i=imageQueue.indexOf(queued);
        if(i!==-1)imageQueue.splice(i,1);
        reject(new Error('image queue timeout'));
      },12000);
      imageQueue.push(queued);
    }else reject(new Error('image queue full'));
  });
}
app.get("/api/optimized-image", async (req, res)=>{
  try{
    const remoteUrl = String(req.query.u || "");
    const width = Math.max(80, Math.min(1920, parseInt(String(req.query.w || "322"), 10) || 322));
    if(!isAllowedRemoteImageUrl(remoteUrl)) return res.status(400).send("bad image url");

    const accept = String(req.headers.accept || "").toLowerCase();
    const canWebp = accept.includes("image/webp");
    const ext = (sharp && canWebp) ? "webp" : "bin";
    const key = crypto.createHash("sha1").update(remoteUrl + "|" + width + "|" + ext).digest("hex");
    const filePath = path.join(IMAGE_CACHE_DIR, key + "." + ext);

    if(fs.existsSync(filePath)){
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.setHeader("Content-Type", ext === "webp" ? "image/webp" : "image/jpeg");
      return fs.createReadStream(filePath).pipe(res);
    }

    async function prepareImage(){
      const original=await fetchRemoteImageBuffer(remoteUrl);
      const output=ext==='webp'?await sharp(original,{failOn:'none',limitInputPixels:32000000})
        .resize({width,withoutEnlargement:true}).webp({quality:80,effort:3}).toBuffer():original;
      const temporary=filePath+'.'+crypto.randomUUID()+'.tmp';
      try{await fs.promises.writeFile(temporary,output);await fs.promises.rename(temporary,filePath);}
      catch{await fs.promises.unlink(temporary).catch(()=>{});}
      return output;
    }
    if(!pendingImages.has(key))pendingImages.set(key,imageWork(prepareImage).finally(()=>pendingImages.delete(key)));
    const output=await pendingImages.get(key);
    const contentType=ext==='webp'?'image/webp':'image/jpeg';
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("Content-Type", contentType);
    return res.send(output);
  }catch(e){
    const msg = e && e.message ? e.message : String(e || "");
    // A cold cache / overloaded optimizer must not make all artwork disappear.
    const original=String(req.query.u||'');
    if(msg.startsWith('image queue') && isAllowedRemoteImageUrl(original)){
      res.setHeader('Cache-Control','no-store');
      return res.redirect(302,original);
    }
    console.error("optimized image error:", msg);
    return res.status(502).send("image optimize failed");
  }
});

const DATA_DIR = path.join(__dirname, "data");
const STORE_PATH = path.join(DATA_DIR, "store.json");
const GAMES_PATH = path.join(DATA_DIR, "games.json");
const ALL_GAMES_PATH = path.join(DATA_DIR, "all_games.json");
const DISCOUNT_BANNERS_PATH = path.join(DATA_DIR, "discount_banners.json");
const DESCRIPTION_BACKFILL_STATE_PATH = path.join(DATA_DIR, "description_backfill_state.json");
const GENRE_BACKFILL_CACHE_PATH = path.join(DATA_DIR, "genres_backfill_cache.json");

const PUBLIC_DIR = path.join(__dirname, "public");
const BANNERS_DIR = path.join(PUBLIC_DIR, "banners");
// Admin-only list for upcoming releases (not shown on public site yet)
const PREORDERS_PATH = path.join(DATA_DIR, "preorders.json");
const NEW_RELEASES_PATH = path.join(DATA_DIR, "newreleases.json");

// Ensure banner directory exists (for admin-uploaded discount banners)
try{ fs.mkdirSync(BANNERS_DIR, { recursive: true }); }catch(_){ }

function loadEnv() {
  const envPath = path.join(__dirname, ".env");
  const env = {};
  if (!fs.existsSync(envPath)) return env;
  for (const line of fs.readFileSync(envPath, "utf-8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i === -1) continue;
    env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return env;
}
const ENV = loadEnv();
const TR_LOCALE = (ENV.TR_LOCALE || "tr-tr").trim();
const UA_LOCALE = (ENV.UA_LOCALE || "ru-ua").trim();
const PL_LOCALE = (ENV.PL_LOCALE || "en-pl").trim();
const IN_LOCALE = (ENV.IN_LOCALE || "en-in").trim();

const calendar = require('./lib/discount-calendar');
const catalogFiles = new Set([GAMES_PATH,ALL_GAMES_PATH,PREORDERS_PATH,NEW_RELEASES_PATH]);
const catalogIO = require('./lib/catalog-io');
function readDocument(p) {
  if (catalogFiles.has(p)) return calendar.project(catalogIO.readCatalog(p));
  return JSON.parse(fs.readFileSync(p,'utf8'));
}
function readJson(p, fallback) {
  try { return readDocument(p); }
  catch (error) {
    // Writers must never replace a broken/unreadable library with a fallback.
    if (catalogFiles.has(p) && error.code !== 'ENOENT') throw error;
    return fallback;
  }
}

// Hot public catalog endpoints used to parse the same JSON files many times per request.
// Keep a read-only parsed copy keyed by mtime+size. Admin writes invalidate the entry,
// so public requests see changes immediately without repeated disk I/O / JSON.parse work.
const __publicJsonCache = new Map();
// Derived indexes reference the old games. Release them together, even
// when the next request is for another region or an admin list only.
function invalidateCatalog(p) {
  __publicJsonCache.delete(p);
  requestContext.getStore()?.signatures?.delete(p);
  if (!catalogFiles.has(p)) return;
  resetGamePage();
  buildDescriptionIndex._cache = buildConceptIndex._cache = undefined;
  collectPublicGenres._cache = undefined;
  if (p === NEW_RELEASES_PATH) buildNewReleaseKeySet._cache = undefined;
  if (p === GAMES_PATH) readActiveDiscountsIndex._cache = undefined;
  if (p === GAMES_PATH || p === ALL_GAMES_PATH) promotionCache.clear();
  if (p === ALL_GAMES_PATH) {
    discountCatalogTypes._doc = discountCatalogTypes._index = undefined;
    buildAllGamesRegionExactIndex._cache?.clear();
    buildAllGamesRegionPriceIndex._cache?.clear();
  }
}
function fileVersion(st) {
  return `${st.ino}:${st.mtimeMs}:${st.size}`;
}
function readJsonCachedPublic(p, fallback){
  try{
    const st = fs.statSync(p);
    const sig = fileVersion(st);
    const prev = __publicJsonCache.get(p);
    if(prev && prev.sig === sig) return prev.value;
    if (prev) invalidateCatalog(p);
    const value = readDocument(p);
    __publicJsonCache.set(p, {sig, value});
    return value;
  }catch(_e){
    return fallback;
  }
}
function publicDataSignature(paths){
  const memo=requestContext.getStore()?.signatures;
  return paths.map(p=>{
    if(memo?.has(p))return memo.get(p);
    let value;
    try{const st=fs.statSync(p);value=`${p}:${st.ino}:${st.mtimeMs}:${st.size}`}
    catch{value=p+':missing'}
    memo?.set(p,value);
    return value;
  }).join('|');
}
// Both single-product editors have copied the item and array, and have
// not yielded since reading them. Reuse unchanged data after atomic rename.
// A later external replacement is still detected by the usual file version.
function commitItemEdit(p, items, index) {
  const saved = calendar.forSave({updatedAt:new Date().toISOString(),items}, true);
  saved.items[index] = JSON.parse(JSON.stringify(saved.items[index]));
  const stat = catalogIO.writeCatalog(p, saved);
  invalidateCatalog(p);
  // A cache miss can retry from disk. The edit has already been committed.
  try { __publicJsonCache.set(p, {sig:fileVersion(stat), value:calendar.project(saved)}); }
  catch (error) { console.error('Catalog cache refresh:', error.message); }
}
function writeJson(p, obj) {
  if (catalogFiles.has(p)) obj=calendar.forSave(obj);
  if (p === GAMES_PATH || p === ALL_GAMES_PATH) {
    catalogIO.writeCatalog(p, obj);
  } else if (p === path.join(DATA_DIR,'ea-overrides.json')) {
    const temporary = p + "." + process.pid + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(obj, null, 2), "utf-8");
    fs.renameSync(temporary, p);
  } else {
    fs.writeFileSync(p, JSON.stringify(obj, null, 2), "utf-8");
  }
  invalidateCatalog(p);
}

// --- Visitors counter (admin-only) ---
// We store rolling per-hour buckets for the last 24 hours.
// File format:
// { updatedAt, buckets: { [hourIso]: { total:number, ips:string[] } } }
function hourKeyIso(d){
  const dt = new Date(d);
  dt.setMinutes(0,0,0);
  return dt.toISOString();
}

function hashIp(ip){
  // Store only a hash for privacy; good enough for unique count.
  return crypto.createHash("sha1").update(String(ip||""), "utf8").digest("hex");
}

function readVisitors(){
  const doc = readJson(VISITORS_PATH, { updatedAt:null, buckets:{} });
  if(!doc || typeof doc !== 'object') return { updatedAt:null, buckets:{} };
  if(!doc.buckets || typeof doc.buckets !== 'object') doc.buckets = {};
  return doc;
}

function writeVisitors(doc){
  try{ writeJson(VISITORS_PATH, doc); }catch(_e){}
}

function pruneVisitors(doc, now=new Date()){
  const cutoff = now.getTime() - 24*60*60*1000;
  const out = { updatedAt: new Date().toISOString(), buckets:{} };
  const buckets = doc && doc.buckets ? doc.buckets : {};
  for(const [k,v] of Object.entries(buckets)){
    const t = Date.parse(k);
    if(!Number.isFinite(t)) continue;
    if(t >= cutoff) out.buckets[k] = v;
  }
  return out;
}

function recordVisit(req){
  try{
    // Best-effort: count only real page views (not APIs/assets)
    if(req.method !== 'GET') return;
    const p = String(req.path||'');
    if(p.startsWith('/api')) return;
    if(p.startsWith('/ps95_manage')) return;
    if(p.startsWith('/admin')) return;
    if(p.startsWith('/styles') || p.startsWith('/snow') || p.startsWith('/banners') || p.startsWith('/img')) return;
    if(/\.(js|css|png|jpg|jpeg|webp|svg|ico|map)$/i.test(p)) return;

    const now = new Date();
    const key = hourKeyIso(now);
    const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip || req.connection?.remoteAddress || '';
    const hip = hashIp(ip);

    let doc = pruneVisitors(readVisitors(), now);
    if(!doc.buckets[key]) doc.buckets[key] = { total:0, ips:[] };
    const b = doc.buckets[key];
    b.total = Number(b.total||0) + 1;
    if(hip && !b.ips.includes(hip)){
      // Keep the list bounded per hour to avoid accidental growth
      if(b.ips.length < 20000) b.ips.push(hip);
    }
    doc.updatedAt = new Date().toISOString();
    writeVisitors(doc);
  }catch(_e){}
}

function visitorsStatsLast24(doc, now=new Date()){
  const cutoff = now.getTime() - 24*60*60*1000;
  const buckets = doc && doc.buckets ? doc.buckets : {};
  const byHour = [];
  let total = 0;
  const uniq = new Set();
  for(const [k,v] of Object.entries(buckets)){
    const t = Date.parse(k);
    if(!Number.isFinite(t) || t < cutoff) continue;
    const tot = Number(v?.total||0) || 0;
    const ips = Array.isArray(v?.ips) ? v.ips : [];
    total += tot;
    for(const h of ips) uniq.add(h);
    byHour.push({ hour:k, total:tot, unique: ips.length });
  }
  byHour.sort((a,b)=> a.hour.localeCompare(b.hour));
  return { total24h: total, unique24h: uniq.size, byHour };
}

const amsterdamDayFormatter = new Intl.DateTimeFormat('sv-SE', {timeZone:'Europe/Amsterdam'});
let daySecond=-1, dayValue='';
function todayYMDAmsterdam(){
  const now=Date.now(), second=Math.floor(now/1000);
  if(second!==daySecond){
    daySecond=second;
    dayValue=amsterdamDayFormatter.format(new Date(now));
  }
  return dayValue;
}


function isFutureReleaseDateYMD(dateStr){
  const d = dateStr ? String(dateStr).slice(0,10) : '';
  if(!/^20\d{2}-\d{2}-\d{2}$/.test(d)) return false;
  return d > todayYMDAmsterdam();
}

function addOneMonthYMD(dateStr){
  const d = String(dateStr || '').slice(0,10);
  if(!/^20\d{2}-\d{2}-\d{2}$/.test(d)) return '';
  const [y,m,day] = d.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, day));
  const originalDay = dt.getUTCDate();
  dt.setUTCMonth(dt.getUTCMonth() + 1);
  // JS overflows dates like Jan 31 -> Mar 03; clamp to last day of target month.
  if(dt.getUTCDate() !== originalDay) dt.setUTCDate(0);
  return dt.toISOString().slice(0,10);
}

function isActiveNewReleaseByReleaseDate(dateStr){
  const d = String(dateStr || '').slice(0,10);
  if(!/^20\d{2}-\d{2}-\d{2}$/.test(d)) return true;
  const today = todayYMDAmsterdam();
  return d <= today && today < addOneMonthYMD(d);
}

function readNewReleasesDoc(){
  const doc = readJson(NEW_RELEASES_PATH, { updatedAt:null, items:[] });
  if(!doc || typeof doc !== 'object') return { updatedAt:null, items:[] };
  if(!Array.isArray(doc.items)) doc.items = [];
  return doc;
}

function pruneExpiredNewReleases(){
  const doc = readJsonCachedPublic(NEW_RELEASES_PATH,{updatedAt:null,items:[]});
  const before = (doc.items||[]).length;
  const items = (doc.items||[]).filter(g => isActiveNewReleaseByReleaseDate(g && g.releaseDate));
  if(items.length !== before){
    writeJson(NEW_RELEASES_PATH, { updatedAt: new Date().toISOString(), items });
  }
  return { pruned: before - items.length, items };
}

function addItemsToNewReleases(itemsToAdd){
  const doc = readNewReleasesDoc();
  const items = Array.isArray(doc.items) ? doc.items.filter(g => isActiveNewReleaseByReleaseDate(g && g.releaseDate)) : [];
  const existingIds = new Set(items.map(x => String(x && x.id || '').trim()).filter(Boolean));
  let added = 0;
  for(const g of (Array.isArray(itemsToAdd) ? itemsToAdd : [])){
    const id = String(g && g.id || '').trim();
    if(!id || existingIds.has(id)) continue;
    items.unshift(Object.assign({}, g, { addedToNewReleasesAt: new Date().toISOString() }));
    existingIds.add(id);
    added++;
  }
  if(added || items.length !== (doc.items || []).length){
    writeJson(NEW_RELEASES_PATH, { updatedAt: new Date().toISOString(), items });
  }
  return { added, total: items.length };
}

function moveReleasedPreordersToAllGames(){
  // If a preorder has releaseDate <= today, move it into all_games.json and newreleases.json.
  const today = todayYMDAmsterdam();
  const preDoc = readJson(PREORDERS_PATH, { updatedAt:null, items:[] });
  const preItems = Array.isArray(preDoc.items) ? preDoc.items : [];
  pruneExpiredNewReleases();
  if(!preItems.length) return { moved:0, addedToNewReleases:0 };

  const canMove = (g)=>{
    const d = g && g.releaseDate ? String(g.releaseDate).slice(0,10) : '';
    if(!d) return false;
    // expects yyyy-mm-dd
    if(!/^20\d{2}-\d{2}-\d{2}$/.test(d)) return false;
    return d <= today;
  };

  if(!preItems.some(canMove))return {moved:0,addedToNewReleases:0};
  const allDoc = readJson(ALL_GAMES_PATH, {updatedAt:null,items:[]});
  const allItems = Array.isArray(allDoc.items)?allDoc.items:[];
  const existingIds = new Set(allItems.map(x=>String(x && x.id || '')));

  const keep = [];
  const toMove = [];
  for(const g of preItems){
    if(canMove(g)) toMove.push(g);
    else keep.push(g);
  }
  if(!toMove.length) return { moved:0, addedToNewReleases:0 };

  for(const g of toMove){
    const id = String(g && g.id || '').trim();
    if(!id) continue;
    if(!existingIds.has(id)){
      allItems.unshift(g);
      existingIds.add(id);
    }
  }

  const nr = addItemsToNewReleases(toMove);
  writeJson(PREORDERS_PATH, { updatedAt: new Date().toISOString(), items: keep });
  writeJson(ALL_GAMES_PATH, { updatedAt: new Date().toISOString(), items: allItems });
  return { moved: toMove.length, addedToNewReleases: nr.added };
}

function requireAdmin(req, res, next) {
  const user = ENV.ADMIN_USER || "Sayhan2305";
  const pass = ENV.ADMIN_PASS || "Sayhan1994";
  const header = req.headers.authorization || "";
  if (!header.startsWith("Basic ")) {
    res.setHeader("WWW-Authenticate", 'Basic realm="PlayStore95 Admin"');
    return res.status(401).json({ error: "auth_required" });
  }
  const decoded = Buffer.from(header.slice(6), "base64").toString("utf-8");
  const [u, p] = decoded.split(":");
  if (u === user && p === pass) return next();
  res.setHeader("WWW-Authenticate", 'Basic realm="PlayStore95 Admin"');
  return res.status(401).json({ error: "invalid_credentials" });
}

function defaultDiscountRates(){
  return {
    TR:[
      {min:0,max:97,rate:5.20},{min:97,max:297,rate:4.00},{min:297,max:397,rate:3.60},
      {min:397,max:497,rate:3.30},{min:497,max:597,rate:3.20},{min:597,max:797,rate:3.10},
      {min:797,max:997,rate:3.00},{min:997,max:1297,rate:2.80},{min:1297,max:1497,rate:2.70},
      {min:1497,max:2197,rate:2.60},{min:2197,max:2497,rate:2.50},{min:2497,max:null,rate:2.40}
    ],
    UA:[
      {min:0,max:297,rate:3.60},{min:297,max:397,rate:3.40},{min:397,max:497,rate:3.20},
      {min:497,max:597,rate:3.10},{min:597,max:797,rate:2.95},{min:797,max:1197,rate:2.85},
      {min:1197,max:1597,rate:2.75},{min:1597,max:1897,rate:2.55},{min:1897,max:2097,rate:2.45},
      {min:2097,max:3397,rate:2.40},{min:3397,max:null,rate:2.25}
    ],
    IN:[
      {min:0,max:600,rate:1.75},{min:600,max:800,rate:1.65},{min:800,max:1000,rate:1.55},
      {min:1000,max:1200,rate:1.50},{min:1200,max:1600,rate:1.45},{min:1600,max:2400,rate:1.40},
      {min:2400,max:3200,rate:1.30},{min:3200,max:4200,rate:1.25},{min:4200,max:6800,rate:1.20},
      {min:6800,max:null,rate:1.10}
    ]
  };
}

function defaultIndiaRates(){
  return [
    {min:0,max:600,rate:1.80},{min:600,max:800,rate:1.70},{min:800,max:1000,rate:1.60},
    {min:1000,max:1200,rate:1.55},{min:1200,max:1600,rate:1.50},{min:1600,max:2400,rate:1.45},
    {min:2400,max:3200,rate:1.35},{min:3200,max:4200,rate:1.30},{min:4200,max:6800,rate:1.25},
    {min:6800,max:null,rate:1.15}
  ];
}

function defaultIndiaDiscountRates(){
  return [
    {min:0,max:600,rate:1.75},{min:600,max:800,rate:1.65},{min:800,max:1000,rate:1.55},
    {min:1000,max:1200,rate:1.50},{min:1200,max:1600,rate:1.45},{min:1600,max:2400,rate:1.40},
    {min:2400,max:3200,rate:1.30},{min:3200,max:4200,rate:1.25},{min:4200,max:6800,rate:1.20},
    {min:6800,max:null,rate:1.10}
  ];
}


function defaultTopupCards(){
  return {
    US:[],
    TR:[
      {amount:250, rub:1050},
      {amount:500, rub:1500},
      {amount:750, rub:2200},
      {amount:1000, rub:2650},
      {amount:1500, rub:4000},
      {amount:2000, rub:4800},
      {amount:2500, rub:6200},
      {amount:3000, rub:7150},
      {amount:4000, rub:9350},
      {amount:5000, rub:11600}
    ],
    PL:[
      {amount:50, rub:1750},
      {amount:100, rub:3200},
      {amount:200, rub:5900},
      {amount:500, rub:13200}
    ],
    IN:[
      {amount:1000, rub:1650},
      {amount:2000, rub:2750},
      {amount:3000, rub:4200},
      {amount:4000, rub:5100},
      {amount:5000, rub:6600}
    ]
  };
}

function readStore() {
  const s = readJson(STORE_PATH, { settings:{roundStep:50, whatsappLink:"", minPriceRub:450}, rates:{TR:[],UA:[]}, discountRates:defaultDiscountRates() });
  if(!s.settings) s.settings = { roundStep:50, whatsappLink:"", minPriceRub:450 };
  if(!s.rates || typeof s.rates !== "object") s.rates = { TR:[], UA:[], PL:[], IN:[] };
  if(!Array.isArray(s.rates.TR)) s.rates.TR = [];
  if(!Array.isArray(s.rates.UA)) s.rates.UA = [];
  if(!Array.isArray(s.rates.PL)) s.rates.PL = [];
  if(!Array.isArray(s.rates.IN)) s.rates.IN = [];
  if(!s.rates.IN.length) s.rates.IN = defaultIndiaRates();
  if(typeof s.settings.useTurkeyTopupCards === "undefined") s.settings.useTurkeyTopupCards = false;
  if(typeof s.settings.useIndiaTopupCards === "undefined") s.settings.useIndiaTopupCards = true;
  s.settings.usePolandTopupCards ??= true;
  s.settings.useUsTopupCards ??= false;
  // Public storefront regions can be enabled/disabled from admin.
  // Keep the setting as a simple map so older store.json files migrate safely.
  if(!s.settings.enabledRegions || typeof s.settings.enabledRegions !== "object") {
    s.settings.enabledRegions = { TR:true, UA:true, PL:true, IN:true };
  }
  for(const _r of ["TR","UA","PL","IN","US"]){
    if(typeof s.settings.enabledRegions[_r] === "undefined") s.settings.enabledRegions[_r] = true;
    else s.settings.enabledRegions[_r] = !!s.settings.enabledRegions[_r];
  }
  // Never allow a configuration with no public region at all.
  if(!["TR","UA","PL","IN","US"].some(_r => s.settings.enabledRegions[_r])) s.settings.enabledRegions.TR = true;
  if(!s.topupCards || typeof s.topupCards !== "object") s.topupCards = defaultTopupCards();
  const _defaultTopupCards = defaultTopupCards();
  for(const _r of ["TR","PL","IN","US"]){
    if(!Array.isArray(s.topupCards[_r])) s.topupCards[_r] = _defaultTopupCards[_r];
    s.topupCards[_r] = s.topupCards[_r]
      .map(c => ({ amount:Number(c.amount), rub:Number(c.rub) }))
      .filter(c => Number.isFinite(c.amount) && c.amount > 0 && Number.isFinite(c.rub) && c.rub > 0);
    if(!s.topupCards[_r].length) s.topupCards[_r] = _defaultTopupCards[_r];
  }
  if(typeof s.settings.minPriceRub === "undefined") s.settings.minPriceRub = 450;
  if(!s.discountRates) s.discountRates = defaultDiscountRates();
  if(!Array.isArray(s.discountRates.TR)) s.discountRates.TR = defaultDiscountRates().TR;
  if(!Array.isArray(s.discountRates.UA)) s.discountRates.UA = defaultDiscountRates().UA;
  if(!Array.isArray(s.discountRates.PL)) s.discountRates.PL = [];
  if(!Array.isArray(s.discountRates.IN)) s.discountRates.IN = [];
  if(!s.discountRates.IN.length) s.discountRates.IN = defaultIndiaDiscountRates();
  // Subscription prices live in the same store.json and are editable from admin.
  // If missing (older installs) – seed defaults.
  const _defaultSubscriptionsPrices = {
    TR:{
      psplus:{
        essential:{"1":1200,"3":2400,"12":5850},
        extra:{"1":1600,"3":3550,"12":9750},
        deluxe:{"1":1700,"3":3950,"12":11250},
      },
      eaplay:{"1":1100,"12":4350}
    },
    UA:{
      psplus:{
        essential:{"1":1100,"3":2000,"12":4200},
        extra:{"1":1400,"3":3150,"12":6100},
        deluxe:{"1":1600,"3":3450,"12":6850},
      },
      eaplay:{"1":900,"12":3000}
    },
    IN:{
      psplus:{
        essential:{"1":1600,"3":2900,"12":6450},
        extra:{"1":1600,"3":3600,"12":10000},
        deluxe:{"1":2600,"3":3900,"12":10850},
      },
      eaplay:{"1":0,"12":0}
    },
    PL:{
      psplus:{
        essential:{"1":1750,"3":4300,"12":7650},
        extra:{"1":3100,"3":5700,"12":13800},
        deluxe:{"1":3150,"3":6750,"12":15900},
      },
      eaplay:{"1":0,"12":0}
    }
  };
  if(!s.subscriptionsPrices || typeof s.subscriptionsPrices !== 'object') s.subscriptionsPrices = {};
  for(const _r of ['TR','UA','PL','IN']){
    if(!s.subscriptionsPrices[_r]) s.subscriptionsPrices[_r] = _defaultSubscriptionsPrices[_r];
    if(!s.subscriptionsPrices[_r].psplus) s.subscriptionsPrices[_r].psplus = _defaultSubscriptionsPrices[_r].psplus;
    if(!s.subscriptionsPrices[_r].eaplay) s.subscriptionsPrices[_r].eaplay = _defaultSubscriptionsPrices[_r].eaplay;
    for(const _tier of ['essential','extra','deluxe']){
      if(!s.subscriptionsPrices[_r].psplus[_tier]) s.subscriptionsPrices[_r].psplus[_tier] = _defaultSubscriptionsPrices[_r].psplus[_tier];
    }
  }
  if (ENV.WHATSAPP_LINK) s.settings.whatsappLink = ENV.WHATSAPP_LINK;
  if (ENV.ROUND_STEP) s.settings.roundStep = Number(ENV.ROUND_STEP) === 100 ? 100 : 50;
  if (ENV.MIN_PRICE_RUB) {
    const n = Number(ENV.MIN_PRICE_RUB);
    if(Number.isFinite(n) && n > 0) s.settings.minPriceRub = n;
  }

  // Wholesale rates are a fully independent range table, just like retail rates.
  // Migration from the previous "retail minus X" model keeps the currently
  // effective wholesale values once, then removes the old reduction settings.
  if(!s.wholesaleRates || typeof s.wholesaleRates !== "object") {
    const reductions = (s.settings && s.settings.wholesaleRateReductions && typeof s.settings.wholesaleRateReductions === "object")
      ? s.settings.wholesaleRateReductions : {};
    const legacy = Number(s.settings && s.settings.wholesaleRateReduction);
    const fallbackReduction = Number.isFinite(legacy) && legacy >= 0 ? legacy : 0;
    s.wholesaleRates = {};
    for(const _r of ["TR","UA","PL","IN","US"]){
      const reductionRaw = Number(reductions[_r]);
      const reduction = Number.isFinite(reductionRaw) && reductionRaw >= 0 ? reductionRaw : fallbackReduction;
      s.wholesaleRates[_r] = (Array.isArray(s.rates && s.rates[_r]) ? s.rates[_r] : []).map(rule => ({
        min:rule.min, max:rule.max, rate:Math.max(0.01, Number((Number(rule.rate || 0) - reduction).toFixed(4)))
      }));
    }
  }
  for(const _r of ["TR","UA","PL","IN","US"]){
    if(!Array.isArray(s.wholesaleRates[_r])) s.wholesaleRates[_r] = JSON.parse(JSON.stringify((s.rates && s.rates[_r]) || []));
    s.wholesaleRates[_r] = s.wholesaleRates[_r]
      .map(r => ({ min:Number(r.min), max:(r.max===null||r.max===""||typeof r.max==="undefined")?null:Number(r.max), rate:Number(r.rate) }))
      .filter(r => Number.isFinite(r.min) && (r.max===null || Number.isFinite(r.max)) && Number.isFinite(r.rate));
  }
  delete s.settings.wholesaleRateReductions;
  delete s.settings.wholesaleRateReduction;
  if(!s.wholesaleTopupCards || typeof s.wholesaleTopupCards !== "object"){
    s.wholesaleTopupCards = JSON.parse(JSON.stringify(s.topupCards || defaultTopupCards()));
  }
  for(const _r of ["TR","PL","IN","US"]){
    if(!Array.isArray(s.wholesaleTopupCards[_r])) s.wholesaleTopupCards[_r] = JSON.parse(JSON.stringify((s.topupCards && s.topupCards[_r]) || []));
    s.wholesaleTopupCards[_r] = s.wholesaleTopupCards[_r]
      .map(c => ({ amount:Number(c.amount), rub:Number(c.rub) }))
      .filter(c => Number.isFinite(c.amount) && c.amount > 0 && Number.isFinite(c.rub) && c.rub > 0);
  }
  if(!s.wholesaleSubscriptionsPrices || typeof s.wholesaleSubscriptionsPrices !== "object"){
    s.wholesaleSubscriptionsPrices = JSON.parse(JSON.stringify(s.subscriptionsPrices || {}));
  }
  for(const _r of ["TR","UA","PL","IN"]){
    if(!s.wholesaleSubscriptionsPrices[_r]) s.wholesaleSubscriptionsPrices[_r] = JSON.parse(JSON.stringify(s.subscriptionsPrices[_r] || {}));
    if(!s.wholesaleSubscriptionsPrices[_r].psplus) s.wholesaleSubscriptionsPrices[_r].psplus = JSON.parse(JSON.stringify(s.subscriptionsPrices[_r].psplus || {}));
    if(!s.wholesaleSubscriptionsPrices[_r].eaplay) s.wholesaleSubscriptionsPrices[_r].eaplay = JSON.parse(JSON.stringify(s.subscriptionsPrices[_r].eaplay || {}));
    for(const _tier of ["essential","extra","deluxe"]){
      if(!s.wholesaleSubscriptionsPrices[_r].psplus[_tier]) s.wholesaleSubscriptionsPrices[_r].psplus[_tier] = JSON.parse(JSON.stringify(s.subscriptionsPrices[_r].psplus[_tier] || {}));
    }
  }

  const ctx = requestContext.getStore();
  if(ctx && ctx.wholesale){
    const view = JSON.parse(JSON.stringify(s));
    // Wholesale storefront uses its own persisted rate table. Discount rates stay
    // independent and continue to work exactly as the shared discount table.
    view.rates = JSON.parse(JSON.stringify(view.wholesaleRates || {}));
    view.topupCards = JSON.parse(JSON.stringify(view.wholesaleTopupCards || {}));
    view.subscriptionsPrices = JSON.parse(JSON.stringify(view.wholesaleSubscriptionsPrices || {}));
    view.settings.priceMode = "wholesale";
    return view;
  }
  s.settings.priceMode = "retail";
  return s;
}

function clampMinGamePriceRub(store, rub){
  const min = Number(store?.settings?.minPriceRub);
  const m = (Number.isFinite(min) && min > 0) ? min : 450;
  return Math.max(m, Number(rub||0));
}

function pickRate(rules, price) {
  for (const r of rules) {
    const maxOk = (r.max === null) ? true : price < r.max;
    if (price >= r.min && maxOk) return r.rate;
  }
  return rules.length ? rules[rules.length - 1].rate : 1;
}
function roundUp(value, step) { const s = Number(step) || 50; return Math.ceil(value / s) * s; }
function roundDown(value, step) { const s = Number(step) || 50; return Math.floor(value / s) * s; }

function shouldUseTopupCards(store, region){
  const R = String(region || "TR").toUpperCase();
  if(R === "PL") return store.settings.usePolandTopupCards;
  if(R === "US") return store.settings.useUsTopupCards;
  if(R === "IN") return !!(store && store.settings && store.settings.useIndiaTopupCards);
  if(R === "TR") return !!(store && store.settings && store.settings.useTurkeyTopupCards);
  return false;
}

function calcTopupCardsRub(cards, price){
  const rawPrice = Number(price || 0);
  const target = Math.ceil(rawPrice);
  const list = (Array.isArray(cards) ? cards : [])
    .map(c => ({ amount:Math.ceil(Number(c.amount || 0)), rub:Number(c.rub || 0) }))
    .filter(c => Number.isFinite(c.amount) && c.amount > 0 && Number.isFinite(c.rub) && c.rub > 0)
    .sort((a,b) => a.amount - b.amount);
  if(!Number.isFinite(rawPrice) || rawPrice <= 0 || !Number.isFinite(target) || target <= 0 || !list.length) return 0;

  const key=JSON.stringify(list)+':'+target;
  const memo=calcTopupCardsRub._cache ||= new Map();
  if(memo.has(key))return rawPrice*memo.get(key);
  const gcd=(a,b)=>{while(b){const r=a%b;a=b;b=r}return a};
  const unit=list.reduce((a,c)=>gcd(a,c.amount),0);
  const maxAmount = Math.max(...list.map(c => c.amount));
  const limit = Math.floor((target+maxAmount)/unit);
  const minSum = Math.ceil(target/unit);
  const inf = Number.POSITIVE_INFINITY;
  const dp = new Float64Array(limit+1);dp.fill(inf);
  dp[0] = 0;
  for(let sum=0; sum<=limit; sum++){
    if(!Number.isFinite(dp[sum])) continue;
    for(const card of list){
      const next = sum + card.amount/unit;
      if(next <= limit && dp[sum] + card.rub < dp[next]) dp[next] = dp[sum] + card.rub;
    }
  }
  let bestRub = inf;
  let bestSum = inf;
  for(let sum=minSum; sum<=limit; sum++){
    if(dp[sum] < bestRub || (dp[sum] === bestRub && sum < bestSum)){
      bestRub = dp[sum];
      bestSum = sum;
    }
  }
  if(!Number.isFinite(bestRub) || !Number.isFinite(bestSum) || bestSum <= 0) return 0;

  // Cards are selected only to determine the real top-up rate.
  // On the site we show the proportional price of the game itself,
  // not the full price of the selected cards. Example: 339 ZL with
  // 350 ZL cards for 10850 RUB => 339 * 10850 / 350.
  const ratio=bestRub/(bestSum*unit);
  if(memo.size>=4096)memo.clear();
  memo.set(key,ratio);
  return rawPrice*ratio;
}

const regionalOrder=require('./lib/official-order');
const eaDiscount=require('./lib/ea-price');
const eaFile=path.join(DATA_DIR,'ea-overrides.json');
let eaOverrides=readJson(eaFile,{});
function eaStatus(game){
  return Object.fromEntries(Object.keys(eaDiscount.currencies).map(r=>[r,eaDiscount.eligible(game,r,eaOverrides)]));
}
function saveEaChanges(game,changes){
  const pairs=Object.entries(changes||{}).filter(([r,v])=>Object.hasOwn(eaDiscount.currencies,r)&&typeof v==='boolean');
  if(!pairs.length)return;
  const next={...eaOverrides};
  for(const [r,v] of pairs){
    for(const id of new Set([game.id,game.productIds?.[r]].filter(Boolean)))next[id]={...next[id],[r]:v};
  }
  writeJson(eaFile,next);eaOverrides=next;
}
function activePlusOffer(game,region,price,discount){
  const deal=game.regions?.[region]?.psPlusOffer;
  return deal && !(discount>0) && Number(price)===deal.base && deal.price>0 && deal.price<price &&
    deal.percent>0 && deal.percent<100 && Date.now()<deal.until ? deal : null;
}
function memberPrice(game,region,price,store,discount){
  const deal=activePlusOffer(game,region,price,discount);
  if(deal){
    return {plusDeal:{...deal,rub:calcRegionRub(store,region,deal.price)}};
  }
  if(discount>0 || !eaDiscount.eligible(game,region,eaOverrides))return {};
  const byId=readActiveDiscountsIndex().byId;
  const scheduled=byId.get(String(game.productIds?.[region]))||byId.get(String(game.id));
  if(catalogDiscountRegionFor(game,region) || isDiscountActiveForRegion(scheduled?.regions?.[region]))return {};
  return eaDiscount.publicPrice(game,region,price,store,calcRegionRub,discount,eaOverrides);
}
function rankOf(ranks,game,region){
  return ranks.get(String(game.conceptId)) ?? ranks.get(game.productIds?.[region]) ?? ranks.get(String(game.id)) ?? 999999;
}
function discountGroups(game){
  const dates=new Map();
  for(const [region,offer] of Object.entries(game.regions||{})){
    if(!(offer?.discPerc>0))continue;
    const date=String(offer.discountedUntil||'').match(/^\d{4}-\d{2}-\d{2}/)?.[0] || null;
    if(!dates.has(date))dates.set(date,[]);
    dates.get(date).push(region);
  }
  if(!dates.size)dates.set(null,[]);
  return dates;
}
function calcRegionRub(store, region, price){
  const R = String(region || "TR").toUpperCase();
  const p = Number(price || 0);
  const step = Number(store && store.settings && store.settings.roundStep || 50);
  if(!Number.isFinite(p) || p <= 0) return 0;
  let rub = 0;
  const usesTopupCards = shouldUseTopupCards(store, R);
  if(usesTopupCards){
    rub = calcTopupCardsRub(store && store.topupCards && store.topupCards[R], p);
    if(rub <= 0) return 0;
    rub = roundUp(rub, step);
  }else{
    const rules = (store && store.rates && store.rates[R]) ? store.rates[R] : [];
    if((R === "US" || R === "PL") && !rules.some(rule =>
      rule.rate > 0 && p >= rule.min && (rule.max == null || p < rule.max))) return 0;
    rub = roundUp(p * pickRate(rules, p), step);
  }

  // The 450 RUB minimum remains for Ukraine and for Turkey with the usual rate.
  // When admin enables top-up card calculation for Turkey, show the real calculated
  // price even if it is lower than the global minimum.
  if(R === "TR" && usesTopupCards) return rub;
  return clampMinGamePriceRub(store, rub);
}


app.get('/api/calculator', (req, res) => {
  res.set('Cache-Control', 'no-store');
  const {region, amount} = req.query;
  if(!['TR','UA','PL','IN','US'].includes(region) || typeof amount !== 'string' ||
     !/^\d{1,7}(?:[.,]\d{1,2})?$/.test(amount)) {
    return res.status(400).json({error:'Введите сумму с точностью до двух знаков.'});
  }
  const price = Number(amount.replace(',', '.'));
  if(price <= 0 || price > 1000000) return res.status(400).json({error:'Введите сумму больше нуля и не более 1 000 000.'});
  const store = readStore();
  if(!store.settings.enabledRegions[region]) return res.status(400).json({error:'Регион недоступен.'});
  const configured = shouldUseTopupCards(store, region)
    ? store.topupCards[region]?.length > 0
    : store.rates[region]?.some(rule => rule.rate > 0);
  const rub = configured ? calcRegionRub(store, region, price) : 0;
  return res.json({rub:rub > 0 ? rub : null});
});

// --- parsing helpers
function extractTitle(html){
  const m = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  return m ? m[1].replace(/\s+/g," ").trim() : null;
}
function extractH1(html){
  const m = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if(!m) return null;
  return m[1].replace(/<[^>]+>/g," ").replace(/\s+/g," ").trim() || null;
}
function looksBlocked(html){
  const h = String(html||"");
    const bad = /(Sorry, you have been blocked|Access Denied|Forbidden|Request blocked|Checking your browser|cf-browser-verification|captcha|Cloudflare)/i.test(h);
  const hasNext = /__NEXT_DATA__|data-reactroot|application\/ld\+json/i.test(h);
  // считаем блокировкой только если есть явные признаки и нет нормального контента
  return bad && !hasNext;
}

async function fetchChihiroTitle(productId, regionOrLocale){
  // Backwards compatible helper used by the importer.
  // Prefer the modern Viewfinder ("chihiro-api/viewfinder") endpoint first,
  // then fall back to the older container API.
  // regionOrLocale can be: "TR" | "UA" or a locale like "en-tr" / "ru-ua".

  const toLocale = (x) => {
    const v = String(x || "").toLowerCase().trim();
    if(v === "tr") return (TR_LOCALE || "tr-tr").toLowerCase();
    if(v === "ua") return (UA_LOCALE || "ru-ua").toLowerCase();
    if(/^([a-z]{2}-[a-z]{2})$/.test(v)) return v;
    return (UA_LOCALE || "ru-ua").toLowerCase();
  };

  const locale = toLocale(regionOrLocale);

  // 1) Viewfinder
  try{
    const obj = await fetchChihiro(locale, productId);
    const t = pickTitleFromChihiro(obj);
    if(t && !looksBlocked(t)) return String(t).trim();
  }catch(_e){}

  // 2) Older container API fallback (kept for compatibility)
  const region = (locale === (UA_LOCALE||"ru-ua").toLowerCase()) ? "UA" : "TR";
  const country = region === "UA" ? "UA" : "TR";
  const lang = region === "UA" ? "ru" : "en";
  const tries = [ { age:"999" }, { age:"19" } ];
  for(const t of tries){
    const url = `https://store.playstation.com/store/api/chihiro/00_09_000/container/${country}/${lang}/${t.age}/${productId}`;
    try{
      const r = await fetch(url, { headers:{
        "User-Agent":"Mozilla/5.0",
        "Accept":"application/json,text/plain,*/*"
      }});
      if(!r.ok) continue;
      const j = await r.json();
      const title = j?.name || j?.long_name || j?.default_sku?.name || j?.default_sku?.title_name || null;
      if(title && !looksBlocked(title)) return String(title).trim();
    }catch(_e){}
  }

  return null;
}
function extractOg(html, prop){
  // Support different attribute orders in <meta> tags.
  // Example A: <meta property="og:title" content="...">
  // Example B: <meta content="..." property="og:title">
  let re = new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]+content=["']([^"']+)["']`, "i");
  let m = html.match(re);
  if(m && m[1]) return m[1];
  re = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${prop}["']`, "i");
  m = html.match(re);
  return m ? m[1] : null;
}
function extractImgByAlt(html, alt){
  if(!alt) return null;
  const safe = alt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let re = new RegExp(`<img[^>]+alt=["']${safe}["'][^>]+src=["']([^"']+)["']`, "i");
  let m = html.match(re);
  if(m) return m[1];
  re = new RegExp(`<img[^>]+src=["']([^"']+)["'][^>]+alt=["']${safe}["']`, "i");
  m = html.match(re);
  return m ? m[1] : null;
}
function extractFirstHeroImage(html){
  const re = /<img[^>]+src=["']([^"']+store\.playstation\.com[^"']+\.(?:jpg|jpeg|png|webp)[^"']*)["']/ig;
  const m = re.exec(html);
  return m ? m[1] : null;
}
function extractJsonLd(html){
  const out=[];
  const re=/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while((m=re.exec(html))!==null){
    const txt=m[1].trim();
    try{ out.push(JSON.parse(txt)); }catch{}
  }
  return out;
}
function extractAnyImage(jsonLd){
  const pick=(obj)=>{
    if(!obj || typeof obj!=="object") return null;
    if(obj.image){
      if(Array.isArray(obj.image)) return obj.image[0];
      return obj.image;
    }
    return null;
  };
  for(const j of jsonLd){
    const im = pick(j);
    if(im) return im;
    if(j["@graph"] && Array.isArray(j["@graph"])){
      for(const g of j["@graph"]){
        const iim = pick(g);
        if(iim) return iim;
      }
    }
  }
  return null;
}
function extractOfferPrice(jsonLd){
  const scan=(obj)=>{
    if(!obj || typeof obj!=="object") return null;
    if(obj.offers){
      const o=obj.offers;
      if(Array.isArray(o)){
        for(const it of o){
          if(it && it.price) return {price:Number(it.price), currency:it.priceCurrency||null};
        }
      }else if(o.price){
        return {price:Number(o.price), currency:o.priceCurrency||null};
      }
    }
    return null;
  };
  for(const j of jsonLd){
    const r=scan(j);
    if(r && Number.isFinite(r.price)) return r;
    if(j["@graph"] && Array.isArray(j["@graph"])){
      for(const g of j["@graph"]){
        const rr=scan(g);
        if(rr && Number.isFinite(rr.price)) return rr;
      }
    }
  }
  return null;
}
function extractDiscountPercent(html){
  const h = String(html || "");
  const found = [];
  const addMatches = (re, groupIndex=1) => {
    let m;
    while((m = re.exec(h)) !== null){
      const pct = Number(m[groupIndex]);
      if(!Number.isFinite(pct) || pct <= 0 || pct > 100) continue;
      const start = Math.max(0, m.index - 220);
      const end = Math.min(h.length, m.index + m[0].length + 220);
      const ctx = h.slice(start, end).toLowerCase();
      // PS Plus discounts must not become the game's main discount.
      if(/ps\s*plus|playstation\s*plus|ps\+|plus/.test(ctx)) continue;
      found.push(pct);
    }
  };
  addMatches(/Save\s*(\d{1,3})%/gi);
  addMatches(/%(\d{1,3})\s*indirim/gi);
  addMatches(/(\d{1,3})%\s*(?:off|discount|indirim)/gi);
  return found.length ? Math.max(...found) : 0;
}
function extractUntilDate(html){
  let m = html.match(/(20\d{2}-\d{2}-\d{2})/);
  if(m) return m[1];
  m = html.match(/(?:Offer ends|Teklif sonu:)\s*([0-3]?\d)[\/\.]([0-1]?\d)[\/\.](20\d{2})/i);
  if(m){
    const dd=String(m[1]).padStart(2,"0");
    const mm=String(m[2]).padStart(2,"0");
    const yy=m[3];
    return `${yy}-${mm}-${dd}`;
  }
  return null;
}

// Extract discount end date in format yyyy-mm-dd.
// Prefer JSON-LD Offer fields; fall back to HTML text patterns.
function extractDiscountedUntil(html, jsonLd){
  const norm = (v) => {
    if(!v) return null;
    const s = String(v).trim();
    // ISO date or datetime
    const iso = s.match(/(20\d{2}-\d{2}-\d{2})/);
    if(iso) return iso[1];
    // dd/mm/yyyy or dd.mm.yyyy
    let m = s.match(/\b([0-3]?\d)[\/\.]([0-1]?\d)[\/\.](20\d{2})\b/);
    if(m){
      const dd=String(m[1]).padStart(2,"0");
      const mm=String(m[2]).padStart(2,"0");
      return `${m[3]}-${mm}-${dd}`;
    }
    return null;
  };

  const scanOffers = (obj) => {
    if(!obj || typeof obj !== "object") return null;
    const offers = obj.offers;
    if(offers){
      const arr = Array.isArray(offers) ? offers : [offers];
      for(const o of arr){
        if(!o || typeof o !== "object") continue;
        const d = norm(o.priceValidUntil || o.validThrough || o.availabilityEnds || o.endDate);
        if(d) return d;
      }
    }
    return null;
  };

  // 1) JSON-LD structured data
  try{
    if(Array.isArray(jsonLd)){
      for(const j of jsonLd){
        const d1 = scanOffers(j);
        if(d1) return d1;
        if(j && j["@graph"] && Array.isArray(j["@graph"])){
          for(const g of j["@graph"]){
            const d2 = scanOffers(g);
            if(d2) return d2;
          }
        }
      }
    }
  }catch(_e){}

  // 2) Visible HTML (multi-locale)
  if(html){
    const h = String(html).slice(0, 250000);
    // Common strings across locales
    const patterns = [
      /(?:Offer ends|Deal ends|Ends|Teklif sonu:|Teklif bitiş|İndirim bitiş)\s*[:\-–]?\s*([0-3]?\d)[\/\.]([0-1]?\d)[\/\.](20\d{2})/i,
      /(?:Предложение действует до|Скидка действует до|Акция заканчивается|Знижка діє до|Пропозиція діє до)\s*[:\-–]?\s*([0-3]?\d)[\.\/]([0-1]?\d)[\.\/]?(20\d{2})/i,
      /(20\d{2}-\d{2}-\d{2})/
    ];
    for(const re of patterns){
      const m = h.match(re);
      if(!m) continue;
      if(m[1] && m[2] && m[3]){
        const dd=String(m[1]).padStart(2,"0");
        const mm=String(m[2]).padStart(2,"0");
        return `${m[3]}-${mm}-${dd}`;
      }
      if(m[1] && /^20\d{2}-/.test(m[1])) return m[1];
    }
  }

  return null;
}





function normalizeGameMetaField(v){
  if(v === null || typeof v === "undefined") return null;
  const s = String(v).replace(/\s+/g," ").trim();
  return s || null;
}
function normalizeRatingValue(v){
  if(v === null || typeof v === "undefined") return null;
  let s = String(v).replace(",", ".").trim();
  const m = s.match(/(\d+(?:\.\d+)?)/);
  if(!m) return null;
  const n = Number(m[1]);
  if(!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(5, n));
}
function extractGameMeta(html, jsonLd){
  const text = String(html||"")
    .replace(/<script[\s\S]*?<\/script>/gi," ")
    .replace(/<style[\s\S]*?<\/style>/gi," ")
    .replace(/<[^>]+>/g," ")
    .replace(/&nbsp;|&#160;/gi," ")
    .replace(/&amp;/gi,"&")
    .replace(/\s+/g," ")
    .trim();
  const lower = text.toLowerCase();

  let rating = null;
  const walk = (node)=>{
    if(!node || rating !== null) return;
    if(Array.isArray(node)){ node.forEach(walk); return; }
    if(typeof node === 'object'){
      const ar = node.aggregateRating || node.aggregateRatings || null;
      if(ar && typeof ar === 'object'){
        rating = normalizeRatingValue(ar.ratingValue || ar.rating || ar.value);
        if(rating !== null) return;
      }
      if(node.ratingValue || node.rating){
        rating = normalizeRatingValue(node.ratingValue || node.rating);
        if(rating !== null) return;
      }
      Object.values(node).forEach(walk);
    }
  };
  try{ walk(jsonLd); }catch(_e){}
  if(rating === null){
    const m = text.match(/(?:rating|рейтинг|оценка)\s*[:：]?\s*(\d+(?:[.,]\d+)?)\s*(?:\/|из)\s*5/i) || text.match(/(\d+(?:[.,]\d+)?)\s*(?:\/|из)\s*5\s*(?:stars|зв[её]зд)/i);
    if(m) rating = normalizeRatingValue(m[1]);
  }

  let size = null;
  const sizeMatch = text.match(/(?:Размер|File size|Size|Storage|Место на диске|Память)\s*[:：]?\s*(\d+(?:[.,]\d+)?\s*(?:ГБ|GB|МБ|MB))/i) || text.match(/\b(\d+(?:[.,]\d+)?\s*(?:ГБ|GB|МБ|MB))\b/i);
  if(sizeMatch) size = normalizeGameMetaField(sizeMatch[1].replace(/GB/i,'ГБ').replace(/MB/i,'МБ').replace('.',','));

  let players = null;
  const playerPatterns = [
    /(?:Offline players|Players|Игроки|Локальные игроки|Количество игроков)\s*[:：]?\s*(\d+\s*[-–—]\s*\d+|\d+)\s*(?:players?|игрока?|игроков)?/i,
    /(\d+\s*[-–—]\s*\d+|\d+)\s*(?:offline\s*)?(?:players?|игрока?|игроков)\b/i
  ];
  for(const re of playerPatterns){
    const m = text.match(re);
    if(m){
      const v = String(m[1]).replace(/[–—]/g,'-').replace(/\s+/g,'');
      if(/^\d+(?:-\d+)?$/.test(v)){
        players = v === '1' ? '1 игрок' : `${v} игрока`;
        break;
      }
    }
  }
  return { players: normalizeGameMetaField(players), size: normalizeGameMetaField(size), rating };
}

// Extract release date in format yyyy-mm-dd.
// Used for "Предзаказы" in admin.

function _decodeJsonishUrl(v){
  let s = String(v || '').replace(/\\u0026/g, '&').replace(/\\u002F/gi, '/').replace(/\\\//g, '/');
  try{ s = JSON.parse('"' + s.replace(/"/g,'\\"') + '"'); }catch(_e){}
  return s;
}

// PlayStation frequently exposes the same image several times with resize/thumbnail
// query parameters. Keep one stable, full-size URL so the gallery does not contain
// duplicate thumbnails or differently-sized copies of the same frame.
function canonicalPsMediaUrl(raw, type){
  let url = _decodeJsonishUrl(raw).replace(/&amp;/g,'&').trim();
  if(!/^https:\/\//i.test(url)) return '';
  try{
    const u = new URL(url);
    if(type === 'image'){
      // PS image CDN transformation parameters. Removing these requests the original asset.
      for(const k of ['w','h','width','height','thumb','thumbnail','resize','size','quality','q','format','fit','crop']){
        u.searchParams.delete(k);
      }
    }
    // Hashes never identify another media asset and only create duplicate keys.
    u.hash = '';
    url = u.toString();
  }catch(_e){}
  return url;
}

function psMediaIdentity(raw, type){
  const url = canonicalPsMediaUrl(raw, type);
  if(!url) return '';
  try{
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./,'');
    const mediaType = String(type||'');

    // YouTube watch URLs share the same pathname (/watch). The actual video ID is
    // stored in ?v=..., so ignoring the query makes every YouTube video look like
    // the same asset and only the first one survives limitMediaGallery().
    if(mediaType === 'video'){
      let youtubeId = '';
      if(host === 'youtu.be'){
        youtubeId = u.pathname.split('/').filter(Boolean)[0] || '';
      }else if(host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com'){
        if(u.pathname === '/watch') youtubeId = u.searchParams.get('v') || '';
        else {
          const m = u.pathname.match(/^\/(?:embed|shorts|live)\/([^/?#]+)/i);
          if(m) youtubeId = m[1];
        }
      }
      if(youtubeId) return mediaType + '|youtube|' + youtubeId.toLowerCase();
    }

    // Sony assets are identified by host + pathname. Ignore resize/transformation
    // query strings so thumbnail variants of the same asset are deduplicated.
    return mediaType + '|' + u.hostname.toLowerCase() + u.pathname.toLowerCase();
  }catch(_e){ return String(type||'') + '|' + url.split('?')[0].toLowerCase(); }
}

function _mediaContext(src, index, len){
  const a=Math.max(0,index-500), b=Math.min(src.length,index+len+500);
  return src.slice(a,b).toLowerCase();
}

function _scorePsImageContext(ctx, url){
  let score=0;
  // Strong positive markers used in PS Store media objects.
  if(/screenshot|screen[_ -]?shot|gameplay[_ -]?image/.test(ctx)) score += 120;
  if(/media[_ -]?gallery|mediagallery|gallery|mediaitems|media\"|media\\\"/.test(ctx)) score += 35;
  if(/preview/.test(ctx)) score += 10;
  // Things that are visually useful elsewhere, but are NOT screenshots.
  if(/cover[_ -]?art|gamehub[_ -]?cover|master[_ -]?art|key[_ -]?art|hero[_ -]?image|background/.test(ctx)) score -= 100;
  if(/logo|icon|avatar|badge|rating[_ -]?image|edition[_ -]?image|package|product[_ -]?image/.test(ctx)) score -= 120;
  // Screenshots on modern PS Store are overwhelmingly jpg/jpeg and landscape assets.
  if(/\.jpe?g(?:\?|$)/i.test(url)) score += 8;
  if(/\.png(?:\?|$)/i.test(url)) score -= 3;
  return score;
}

function extractPsMediaGallery(html){
  const src = String(html || '');
  const videosByKey = new Map();
  const imagesByKey = new Map();

  const videoRe = /https:\\?\/\\?\/vulcan\.dl\.playstation\.net[^"'<>\\\s]+?\.mp4(?:\?[^"'<>\\\s]*)?/gi;
  const imageRe = /https:\\?\/\\?\/image\.api\.playstation\.com[^"'<>\\\s]+?\.(?:jpg|jpeg|png|webp)(?:\?[^"'<>\\\s]*)?/gi;

  for(const m of src.matchAll(videoRe)){
    const url=canonicalPsMediaUrl(m[0],'video');
    if(!url || !/vulcan\.dl\.playstation\.net/i.test(url)) continue;
    const key=psMediaIdentity(url,'video');
    if(!key || videosByKey.has(key)) continue;
    const ctx=_mediaContext(src,m.index||0,m[0].length);
    let score=0;
    if(/trailer|video|preview|media[_ -]?gallery|mediagallery/.test(ctx)) score+=30;
    videosByKey.set(key,{type:'video',url,score,order:m.index||0});
  }

  for(const m of src.matchAll(imageRe)){
    const url=canonicalPsMediaUrl(m[0],'image');
    if(!url || !/image\.api\.playstation\.com/i.test(url) || !/\/vulcan\//i.test(url)) continue;
    const key=psMediaIdentity(url,'image');
    if(!key) continue;
    const ctx=_mediaContext(src,m.index||0,m[0].length);
    const score=_scorePsImageContext(ctx,url);
    const prev=imagesByKey.get(key);
    // Same Sony asset can occur many times. Keep the occurrence whose surrounding
    // metadata most clearly identifies it as a screenshot.
    if(!prev || score>prev.score) imagesByKey.set(key,{type:'image',url,score,order:m.index||0});
  }

  const videos=[...videosByKey.values()]
    .sort((a,b)=>(b.score-a.score)||(a.order-b.order))
    .slice(0,3)
    .map(({type,url})=>({type,url}));

  let candidates=[...imagesByKey.values()];
  const stronglyTagged=candidates.filter(x=>x.score>=80);
  if(stronglyTagged.length){
    candidates=stronglyTagged;
  }else{
    // Older Store pages do not always expose an explicit SCREENSHOT role. In that
    // case only accept neutral/positive gallery-looking assets, never covers/logos.
    candidates=candidates.filter(x=>x.score>=0);
  }
  const images=candidates
    .sort((a,b)=>(b.score-a.score)||(a.order-b.order))
    .slice(0,6)
    .map(({type,url})=>({type,url}));

  return videos.concat(images);
}


function _directProductIdsFromNode(node){
  if(!node || typeof node !== 'object' || Array.isArray(node)) return [];
  const keys=['id','productId','productID','product_id','skuId','skuID','sku_id','storeId','store_id'];
  const out=[];
  for(const k of keys){
    const v=node[k];
    if(typeof v!=='string' && typeof v!=='number') continue;
    const x=String(v).trim().toUpperCase();
    if(/^[A-Z]{2}\d{4}-[A-Z0-9]+_\d{2}-[A-Z0-9]+$/i.test(x) && !out.includes(x)) out.push(x);
  }
  return out;
}

function _collectExactProductMediaFromJson(root, expectedProductId){
  const wanted=String(expectedProductId||'').trim().toUpperCase();
  if(!wanted || !root || typeof root!=='object') return [];
  const matches=[];
  const seenNodes=new Set();

  const find=(node)=>{
    if(!node || typeof node!=='object' || seenNodes.has(node)) return;
    seenNodes.add(node);
    if(Array.isArray(node)){ for(const x of node) find(x); return; }
    const ids=_directProductIdsFromNode(node);
    if(ids.includes(wanted)) matches.push(node);
    for(const v of Object.values(node)) find(v);
  };
  find(root);
  if(!matches.length) return [];

  const byVideo=new Map(), byImage=new Map();
  const collect=(node,pathParts,visited)=>{
    if(node===null || typeof node==='undefined') return;
    if(typeof node==='string'){
      const raw=node.replace(/\\u002F/gi,'/').replace(/\\\//g,'/');
      const path=pathParts.join(' ').toLowerCase();
      const add=(url,type)=>{
        url=canonicalPsMediaUrl(url,type);
        if(!url) return;
        const key=psMediaIdentity(url,type); if(!key) return;
        let score=0;
        if(/screenshot|screen[-_ ]?shot|gallery|media|preview/.test(path)) score+=80;
        if(/trailer|video|preview/.test(path) && type==='video') score+=80;
        if(/cover|hero|background|bg|logo|thumbnail|edition|tile|master/.test(path) && type==='image') score-=120;
        const map=type==='video'?byVideo:byImage;
        const prev=map.get(key);
        if(!prev || score>prev.score) map.set(key,{type,url,score});
      };
      const vm=raw.match(/https:\/\/vulcan\.dl\.playstation\.net[^\s"'<>]+?\.mp4(?:\?[^\s"'<>]*)?/ig)||[];
      for(const u of vm) add(u,'video');
      const im=raw.match(/https:\/\/image\.api\.playstation\.com[^\s"'<>]+?\.(?:jpg|jpeg|png|webp)(?:\?[^\s"'<>]*)?/ig)||[];
      for(const u of im) add(u,'image');
      return;
    }
    if(typeof node!=='object') return;
    if(visited.has(node)) return;
    visited.add(node);
    if(!Array.isArray(node)){
      const ids=_directProductIdsFromNode(node);
      if(ids.length && !ids.includes(wanted)) return; // prune media belonging to sibling products
    }
    if(Array.isArray(node)){
      for(let i=0;i<node.length;i++) collect(node[i],pathParts.concat(String(i)),visited);
    }else{
      const meta=[];
      for(const k of ['role','type','purpose','kind','imageType','mediaType','name','title','alt']){
        const v=node[k];
        if(typeof v==='string' && v.length<120) meta.push(k, v);
      }
      const ctxPath=meta.length ? pathParts.concat(meta) : pathParts;
      for(const [k,v] of Object.entries(node)) collect(v,ctxPath.concat(k),visited);
    }
  };

  for(const match of matches) collect(match,[],new Set());
  const videos=[...byVideo.values()].sort((a,b)=>b.score-a.score).slice(0,3).map(({type,url})=>({type,url}));
  let images=[...byImage.values()].filter(x=>x.score>=0).sort((a,b)=>b.score-a.score).slice(0,6).map(({type,url})=>({type,url}));
  return limitMediaGallery(videos.concat(images));
}

function extractPsMediaGalleryForProduct(html, expectedProductId){
  const src=String(html||'');
  const pid=String(expectedProductId||'').trim().toUpperCase();
  if(!src || !pid) return [];
  const jsonBlocks=[];
  const next=src.match(/<script[^>]+id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if(next){ try{ jsonBlocks.push(JSON.parse(decodeHtmlEntities(next[1]))); }catch(_e){} }
  const appJson=/<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while((m=appJson.exec(src))){ try{ jsonBlocks.push(JSON.parse(decodeHtmlEntities(m[1]))); }catch(_e){} }
  for(const obj of jsonBlocks){
    const media=_collectExactProductMediaFromJson(obj,pid);
    if(media.length) return media;
  }
  return [];
}

async function fetchExactPsMediaForGame(game){
  const candidates=[];
  const add=(locale,pid)=>{
    const p=String(pid||'').trim().toUpperCase();
    if(!p || !/^[A-Z]{2}\d{4}-/.test(p)) return;
    if(!candidates.some(x=>x.pid===p && x.locale===locale)) candidates.push({locale,pid:p});
  };
  if(game && game.productIds && typeof game.productIds==='object'){
    add(UA_LOCALE||'ru-ua',game.productIds.UA);
    add(TR_LOCALE||'en-tr',game.productIds.TR);
    add(PL_LOCALE||'pl-pl',game.productIds.PL);
    add(IN_LOCALE||'en-in',game.productIds.IN);
    add('en-us',game.productIds.US);
  }
  add(UA_LOCALE||'ru-ua',game && game.productId);
  add(UA_LOCALE||'ru-ua',game && game.id);
  if(!candidates.length) return [];

  for(const c of candidates){
    // Exact Product ID via Viewfinder is preferred because it is product-scoped.
    try{
      const obj=await fetchChihiro(c.locale,c.pid);
      const media=_collectExactProductMediaFromJson(obj,c.pid);
      if(media.length) return media;
    }catch(_e){}
    // HTML fallback is accepted only when media is structurally nested under the exact Product ID.
    try{
      const html=await fetchText(`https://store.playstation.com/${c.locale}/product/${encodeURIComponent(c.pid)}`,{acceptLanguage:String(c.locale).replace('-','_'),timeoutMs:15000});
      if(html && !looksBlocked(html)){
        const media=extractPsMediaGalleryForProduct(html,c.pid);
        if(media.length) return media;
      }
    }catch(_e){}
  }
  return [];
}

function limitMediaGallery(list){
  const src = Array.isArray(list) ? list : [];
  const seenV=new Set(), seenI=new Set(), videos=[], images=[];
  for(const x of src){
    if(!x || !x.url) continue;
    const type=String(x.type||'').toLowerCase();
    if(type!=='video' && type!=='image') continue;
    const url=canonicalPsMediaUrl(x.url,type);
    const key=psMediaIdentity(url,type);
    if(!url || !key) continue;
    if(type==='video'){
      if(seenV.has(key) || videos.length>=3) continue;
      seenV.add(key); videos.push({type:'video',url});
    }else{
      if(seenI.has(key) || images.length>=6) continue;
      seenI.add(key); images.push({type:'image',url});
    }
  }
  return videos.concat(images);
}
function mergeMissingMediaGallery(current, incoming){
  const existing = limitMediaGallery(current);
  const add = limitMediaGallery(incoming);
  const videos = existing.filter(x=>x.type==='video');
  const images = existing.filter(x=>x.type==='image');
  const seenV=new Set(videos.map(x=>psMediaIdentity(x.url,'video')));
  const seenI=new Set(images.map(x=>psMediaIdentity(x.url,'image')));
  for(const x of add){
    if(x.type==='video'){
      const key=psMediaIdentity(x.url,'video');
      if(!key || seenV.has(key) || videos.length>=3) continue;
      seenV.add(key); videos.push(x);
    }else if(x.type==='image'){
      const key=psMediaIdentity(x.url,'image');
      if(!key || seenI.has(key) || images.length>=6) continue;
      seenI.add(key); images.push(x);
    }
  }
  return videos.slice(0,3).concat(images.slice(0,6));
}
function mediaGalleryNeedsFill(list){
  const a=limitMediaGallery(list);
  return a.filter(x=>x.type==='video').length<3 || a.filter(x=>x.type==='image').length<6;
}
async function fetchPsMediaForGame(game){
  return await fetchExactPsMediaForGame(game);
}
function extractRatingCount(html){
  const src=String(html||'');
  const pats=[
    /"ratingCount"\s*:\s*"?(\d{1,12})"?/i,
    /"ratingsCount"\s*:\s*"?(\d{1,12})"?/i,
    /"reviewCount"\s*:\s*"?(\d{1,12})"?/i,
    /(\d[\d\s,.]{0,15})\s+(?:ratings|reviews|оцен(?:ок|ки)|відгук)/i
  ];
  for(const re of pats){
    const m=src.match(re); if(!m) continue;
    const n=Number(String(m[1]).replace(/[^0-9]/g,''));
    if(Number.isFinite(n) && n>0) return n;
  }
  return null;
}
function extractPublisher(html, jsonLd){
  let found='';
  const walk=(node)=>{
    if(!node || found) return;
    if(Array.isArray(node)){ for(const x of node) walk(x); return; }
    if(typeof node==='object'){
      const p=node.publisher || node.author || node.brand;
      if(typeof p==='string' && p.trim()) { found=p.trim(); return; }
      if(p && typeof p==='object' && typeof p.name==='string' && p.name.trim()){ found=p.name.trim(); return; }
      for(const v of Object.values(node)) walk(v);
    }
  };
  try{ walk(jsonLd); }catch(_e){}
  if(found) return found;
  const txt=decodeHtml(String(html||'').replace(/<[^>]+>/g,' ').replace(/\s+/g,' '));
  const m=txt.match(/(?:Publisher|Издатель|Видавець)\s*[:：]?\s*([^|•]{2,80}?)(?=\s{2,}|Release|Дата|Genre|Жанр|$)/i);
  return m ? m[1].trim() : '';
}
function mergeMissingGameData(target, incoming){
  const isMissing=(v)=>v===null || typeof v==='undefined' || String(v).trim()==='' || v==='unknown';
  const scalar=['name','cover','platform','edition','players','size','rating','ratingCount','description','genres','releaseDate','publisher','conceptId'];
  for(const k of scalar){ if(isMissing(target[k]) && !isMissing(incoming[k])) target[k]=incoming[k]; }
  if((!Array.isArray(target.mediaGallery) || !target.mediaGallery.length) && Array.isArray(incoming.mediaGallery) && incoming.mediaGallery.length) target.mediaGallery=limitMediaGallery(incoming.mediaGallery);
  target.productIds = target.productIds && typeof target.productIds==='object' ? target.productIds : {};
  target.regions = target.regions && typeof target.regions==='object' ? target.regions : {};
  for(const code of ['TR','UA','PL','IN','US']){
    const ir=incoming.regions && incoming.regions[code]; if(!ir) continue;
    const tr=target.regions[code] && typeof target.regions[code]==='object' ? target.regions[code] : {};
    if((!Number.isFinite(Number(tr.salePrice)) || Number(tr.salePrice)<=0) && Number.isFinite(Number(ir.salePrice)) && Number(ir.salePrice)>0) tr.salePrice=Number(ir.salePrice);
    if(isMissing(tr.ru) && !isMissing(ir.ru)) tr.ru=ir.ru;
    if(isMissing(tr.sub) && !isMissing(ir.sub)) tr.sub=ir.sub;
    target.regions[code]=tr;
    if(isMissing(target.productIds[code]) && incoming.productIds && !isMissing(incoming.productIds[code])) target.productIds[code]=incoming.productIds[code];
  }
  return target;
}
async function fetchPsMissingDataForGame(game){
  const locales={TR:TR_LOCALE,UA:UA_LOCALE,PL:PL_LOCALE,IN:IN_LOCALE,US:'en-us'};
  const out={productIds:{},regions:{},mediaGallery:[]};
  const pidFallback=String((game.productIds && (game.productIds.UA||game.productIds.TR)) || game.id || '').trim();
  for(const code of Object.keys(locales)){
    const pid=String((game.productIds && game.productIds[code]) || pidFallback || '').trim();
    if(!pid) continue;
    const url=`https://store.playstation.com/${locales[code]}/product/${encodeURIComponent(pid)}`;
    let html='';
    try{
      const ac=new AbortController(); const t=setTimeout(()=>ac.abort(),30000);
      const r=await fetch(url,{redirect:'follow',signal:ac.signal,headers:{'user-agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36','accept-language':code==='UA'?'ru-UA,ru;q=0.9,uk;q=0.8':'en-US,en;q=0.9'}}); clearTimeout(t); html=await r.text();
    }catch(_e){ continue; }
    if(!html || looksBlocked(html)) continue;
    const jsonLd=extractJsonLd(html);
    const offer=extractOfferPrice(jsonLd,pid);
    const meta=extractGameMeta(html,jsonLd);
    const ruInfo=extractRuFromHtmlTR(html);
    const sub=extractSubFromHtml(html);
    out.productIds[code]=pid;
    out.regions[code]={salePrice:(offer&&Number.isFinite(offer.price)?offer.price:0),ru:ruInfo.ru||'none',sub:sub||''};
    if(code==='UA' || !out.name){
      const nameRaw=extractOg(html,'og:title') || extractOg(html,'twitter:title') || extractH1(html) || extractTitle(html);
      const coverRaw=extractOg(html,'og:image') || extractOg(html,'twitter:image') || extractAnyImage(jsonLd);
      out.name=nameRaw ? String(nameRaw).replace(/\s+/g,' ').trim() : out.name;
      out.cover=coverRaw ? canonicalPsMediaUrl(String(coverRaw).trim(),'image') : out.cover;
      out.platform=finalizePlatform(new Set([...extractPlatformsFromJsonLd(jsonLd),...extractPlatformsFromHtml(html)]),pid);
      out.edition=extractEdition(jsonLd,nameRaw,html) || out.edition;
      out.players=meta.players || out.players;
      out.size=meta.size || out.size;
      out.rating=meta.rating ?? out.rating;
      out.ratingCount=extractRatingCount(html) ?? out.ratingCount;
      out.releaseDate=extractReleaseDate(html,jsonLd) || out.releaseDate;
      out.genres=extractPsGenresFromHtml(html) || out.genres;
      out.publisher=extractPublisher(html,jsonLd) || out.publisher;
      out.conceptId=extractConceptIdFromProductHtml(html,pid) || game.conceptId || out.conceptId;
      const media=extractPsMediaGalleryForProduct(html,pid); if(media.length) out.mediaGallery=media;
    }
  }
  if(!out.description){
    try{ out.description=await fetchGameDescriptionFromPs((out.productIds.UA||out.productIds.TR||game.conceptId||pidFallback)); }catch(_e){}
  }
  return out;
}

function extractReleaseDate(html, jsonLd){
  const norm = (v) => {
    if(!v) return null;
    const s = String(v).trim();
    // ISO date or datetime
    const iso = s.match(/(20\d{2}-\d{2}-\d{2})/);
    if(iso) return iso[1];
    // dd/mm/yyyy or dd.mm.yyyy
    const m = s.match(/\b([0-3]?\d)[\/.]([0-1]?\d)[\/.](20\d{2})\b/);
    if(m){
      const dd = String(m[1]).padStart(2,"0");
      const mm = String(m[2]).padStart(2,"0");
      return `${m[3]}-${mm}-${dd}`;
    }
    return null;
  };

  // 1) JSON-LD (SoftwareApplication / Product / Game)
  try{
    const walk = (node) => {
      if(!node) return null;
      if(Array.isArray(node)){
        for(const it of node){
          const r = walk(it);
          if(r) return r;
        }
        return null;
      }
      if(typeof node === "object"){
        const d = norm(node.releaseDate || node.datePublished || node.dateCreated || node.availableFrom);
        if(d) return d;
        if(node.offers){
          const offers = Array.isArray(node.offers) ? node.offers : [node.offers];
          for(const o of offers){
            const od = norm(o.validFrom || o.availabilityStarts || o.releaseDate || o.datePublished);
            if(od) return od;
          }
        }
        for(const v of Object.values(node)){
          const r = walk(v);
          if(r) return r;
        }
      }
      return null;
    };

    if(Array.isArray(jsonLd)){
      for(const j of jsonLd){
        const r = walk(j);
        if(r) return r;
        if(j && j["@graph"] && Array.isArray(j["@graph"])){
          const rr = walk(j["@graph"]);
          if(rr) return rr;
        }
      }
    }
  }catch(_e){}

  // 2) Embedded JSON in HTML (common)
  if(html){
    const h = String(html).slice(0, 300000);
    const candidates = [
      /"releaseDate"\s*:\s*"([^"]+)"/i,
      /"release_date"\s*:\s*"([^"]+)"/i,
      /"datePublished"\s*:\s*"([^"]+)"/i,
      /"availableFrom"\s*:\s*"([^"]+)"/i
    ];
    for(const re of candidates){
      const m = h.match(re);
      if(m){
        const d = norm(m[1]);
        if(d) return d;
      }
    }
    // Visible text fallback (multi-locale)
    const m2 = h.match(/(?:Release\s*date|Çıkış\s*tarihi|Дата\s*выхода|Дата\s*виходу)\s*[:\-–]?\s*([0-3]?\d)[\/.]([0-1]?\d)[\/.](20\d{2})/i);
    if(m2){
      const dd = String(m2[1]).padStart(2,"0");
      const mm = String(m2[2]).padStart(2,"0");
      return `${m2[3]}-${mm}-${dd}`;
    }
  }

  return null;
}
// --- Platform extraction helpers (Importer) ---
function _normPlatformToken(v){
  if(!v) return "";
  let s = String(v).toLowerCase();
  s = s.replace(/[\u00ae\u2122]/g, ""); // ® ™
  s = s.replace(/playstation\s*5/g, "ps5").replace(/playstation\s*4/g, "ps4");
  s = s.replace(/\s+/g, " ").trim();
  return s;
}
function _addPlatform(set, token){
  const s = _normPlatformToken(token);
  if(!s) return;
  if(/\bps4\b/.test(s)) set.add("PS4");
  if(/\bps5\b/.test(s)) set.add("PS5");
}
function extractPlatformsFromHtml(html){
  const set = new Set();
  if(!html) return set;
  // IMPORTANT: don't scan the whole HTML for lone "PS4"/"PS5" tokens.
  // The Store page contains many unrelated references that cause false "PS4 / PS5".
  // We only trust strong, user-visible signals:
  //   1) Combined "PS4/PS5" style strings
  //   2) Title/H1/meta-title mentioning platform(s)
  const h = String(html).slice(0, 250000);

  // 1) Strong combined signal
  if(/ps4[\u00ae\u2122]?\s*(\/|\||,|&|и|and)\s*ps5[\u00ae\u2122]?/i.test(h) ||
     /ps5[\u00ae\u2122]?\s*(\/|\||,|&|и|and)\s*ps4[\u00ae\u2122]?/i.test(h)){
    set.add("PS4");
    set.add("PS5");
    return set;
  }

  // 2) Extract a small, relevant text surface (title/meta/h1) and detect there.
  const head = String(html).slice(0, 200000);
  const title = (head.match(/<title[^>]*>([\s\S]{0,200}?)<\/title>/i)?.[1] || "").replace(/<[^>]+>/g," ");
  const h1 = (head.match(/<h1[^>]*>([\s\S]{0,300}?)<\/h1>/i)?.[1] || "").replace(/<[^>]+>/g," ");
  const ogt = (head.match(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']+)["'][^>]*>/i)?.[1]
            || head.match(/<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:title["'][^>]*>/i)?.[1]
            || "");
  const surface = `${title} ${h1} ${ogt}`;
  _addPlatform(set, surface);
  return set;
}

function extractPlatformsFromJsonLd(jsonLd){
  const set = new Set();
  if(!jsonLd) return set;

  const walk = (node) => {
    if(!node) return;
    if(Array.isArray(node)){ for(const x of node) walk(x); return; }
    if(typeof node === "object"){
      for(const [k,v] of Object.entries(node)){
        const key = String(k).toLowerCase();
        if(key === "gameplatform" || key === "platforms" || key === "platform" || key === "game_platform"){
          if(Array.isArray(v)){
            for(const it of v){
              if(typeof it === "string") _addPlatform(set, it);
              else if(it && typeof it === "object") _addPlatform(set, it.name || it.label || it.id || it.value || it.platform || "");
            }
          }else if(typeof v === "string"){
            _addPlatform(set, v);
          }else if(v && typeof v === "object"){
            _addPlatform(set, v.name || v.label || v.id || v.value || v.platform || "");
          }
        }
        walk(v);
      }
    }
  };
  walk(jsonLd);
  return set;
}

function pickPlatformsFromChihiro(obj){
  const set = new Set();
  if(!obj) return set;

  const walk = (node) => {
    if(!node) return;
    if(Array.isArray(node)){ for(const x of node) walk(x); return; }
    if(typeof node === "object"){
      for(const [k,v] of Object.entries(node)){
        const key = String(k).toLowerCase();
        if(key === "platforms" || key === "platform" || key === "gameplatform" || key === "game_platform" || key === "playableplatforms"){
          if(Array.isArray(v)){
            for(const it of v){
              if(typeof it === "string") _addPlatform(set, it);
              else if(it && typeof it === "object") _addPlatform(set, it.name || it.label || it.id || it.value || it.platform || "");
            }
          }else if(typeof v === "string"){
            _addPlatform(set, v);
          }else if(v && typeof v === "object"){
            _addPlatform(set, v.name || v.label || v.id || v.value || v.platform || "");
          }
        }
        walk(v);
      }
    }
  };
  walk(obj);
  return set;
}

function finalizePlatform(platformSet, productId){
  const set = platformSet || new Set();
  if(set.has("PS4") && set.has("PS5")) return "PS4 / PS5";
  if(set.has("PS5")) return "PS5";
  if(set.has("PS4")) return "PS4";

  // Fallback: infer from productId
  const pid = String(productId||"").toUpperCase();
  if(pid.includes("CUSA")) return "PS4";
  if(pid.includes("PPSA")) return "PS5";
  return "PS4 / PS5";
}

async function fetchChihiroPlatforms(productId, locale){
  try{
    const obj = await fetchChihiro(locale, productId);
    const set = pickPlatformsFromChihiro(obj);
    return finalizePlatform(set, productId);
  }catch(_e){
    return null;
  }
}

async function fetchPlatformsFromAltLocales(productId){
  const locales = ["ru-ua","en-tr","en-us","en-gb","de-de","fr-fr","es-es","it-it","pl-pl"];
  let best = null;
  for(const loc of locales){
    const p = await fetchChihiroPlatforms(productId, loc);
    if(!p) continue;
    if(p === "PS4 / PS5") return p; // strongest
    if(p === "PS4" || p === "PS5") best = p;
  }
  return best;
}



function extractEditionFromText(txt){
  if(!txt) return null;
  const s = String(txt);
  // Common edition keywords (keep it simple and robust)
  const patterns = [
    /\b(Standard|Premium|Ultimate|Gold|Complete|Definitive|Anniversary)\s+Edition\b/i,
    /\b(Digital\s+Deluxe)\b/i,
    /\bDeluxe\s+Edition\b/i,
    /\bCollector'?s\s+Edition\b/i,
    /\b(Game\s+of\s+the\s+Year)\b/i,
    /\b(Deluxe|Ultimate|Premium)\s+Bundle\b/i
  ];
  for(const re of patterns){
    const m = s.match(re);
    if(m && m[0]){
      let out = m[0].replace(/\s+/g," ").trim();
      // normalize Digital Deluxe -> Digital Deluxe Edition
      if(/^digital\s+deluxe$/i.test(out)) out = "Digital Deluxe Edition";
      // normalize GOTY
      if(/^game\s+of\s+the\s+year$/i.test(out)) out = "Game of the Year Edition";
      // Title-case first letters lightly
      out = out.split(" ").map(w => w ? (w[0].toUpperCase() + w.slice(1).toLowerCase()) : w).join(" ");
      // Keep abbreviations like "of", "the"
      out = out.replace(/\bOf\b/g,"of").replace(/\bThe\b/g,"the");
      return out;
    }
  }
  return null;
}

function extractEdition(jsonLd, title, html){
  // 1) from title/meta name
  let ed = extractEditionFromText(title);
  if(ed) return ed;

  // 2) from JSON-LD name/description
  try{
    const j = jsonLd;
    if(j){
      const names = [];
      const pushName = (x)=>{ if(x) names.push(String(x)); };
      if(Array.isArray(j)){
        for(const it of j){
          if(it && it.name) pushName(it.name);
          if(it && it.description) pushName(it.description);
        }
      }else if(typeof j === "object"){
        if(j.name) pushName(j.name);
        if(j.description) pushName(j.description);
      }
      for(const n of names){
        ed = extractEditionFromText(n);
        if(ed) return ed;
      }
    }
  }catch(_){}

  // 3) brute-force search in HTML (rarely needed)
  if(html){
    const m = String(html).match(/\b(Standard|Premium|Ultimate|Gold|Complete|Definitive|Anniversary)\s+Edition\b/i)
      || String(html).match(/\bDeluxe\s+Edition\b/i)
      || String(html).match(/\bDigital\s+Deluxe\b/i);
    if(m && m[0]) return extractEditionFromText(m[0]);
  }
  return null;
}


storefrontDelivery.install(app, readStore);

app.get("/api/meta", (req, res) => {
  const store = readStore();
  const games = readJsonCachedPublic(GAMES_PATH, { updatedAt:null, items:[] });
  const allGames = readJsonCachedPublic(ALL_GAMES_PATH, { updatedAt:null, items:[] });
  const preorders = readJsonCachedPublic(PREORDERS_PATH, { updatedAt:null, items:[] });
  const hasAnyUntil = { TR:false, UA:false, PL:false, IN:false, US:false };
  const discountGames=(games.items||[]).filter(g=>!discountIsAddon(g));
  for (const g of discountGames) {
    for (const r of ["TR","UA","PL","IN","US"]) {
      if (virtualDiscountUntilFor(g, r)) hasAnyUntil[r]=true;
    }
  }
  res.json({
    settings: store.settings,
    discountRates: store.discountRates || defaultDiscountRates(),
    topupCards: store.topupCards || defaultTopupCards(),
    updatedAt: { games: games.updatedAt || null },
    hasAnyUntil,
    total: discountGames.length,
    allGamesTotal: Array.isArray(allGames.items) ? allGames.items.length : 0,
    preordersTotal: Array.isArray(preorders.items) ? preorders.items.length : 0,
    genres: collectPublicGenres(),
  });
});

// Public: subscription prices (editable in admin, stored in data/store.json)
app.get("/api/subscriptions-prices", (req, res) => {
  try{
    const store = readStore();
    res.json(store.subscriptionsPrices || {});
  }catch(e){
    res.status(500).json({ error: "failed_to_read_store" });
  }
});


// Public: refresh cart items from current database state.
// The cart stores product IDs in localStorage, but price/discount data can change later.
// This endpoint returns the same public shape as catalog cards for the requested IDs.
function buildCurrentPublicCartItem(raw, region, source, ctx){
  if(!raw || typeof raw !== 'object') return null;
  const store = ctx.store || readStore();
  const R = String(region || 'TR').toUpperCase();
  const conceptIndex = ctx.conceptIndex || buildConceptIndex();
  const discountsIndex = ctx.discountsIndex || readActiveDiscountsIndex();

  let reg = (raw.regions && raw.regions[R]) ? raw.regions[R] : null;
  let baseStorePrice = currentStorePrice(reg);
  let storePrice = baseStorePrice;
  let discPerc = 0;
  let discountedUntil = null;

  const indexed=discountsIndex.byId.get(String(raw.id)) || discountsIndex.byId.get(raw.productIds?.[R]);
  const active=publicDiscountRegionFor(indexed,R) || catalogDiscountRegionFor(raw,R);
  if(active){
    discPerc=Number(active.discPerc);
    discountedUntil=active.discountedUntil || null;
    baseStorePrice=Number(active.originalPrice) || baseStorePrice;
    storePrice=Number(active.salePrice) || baseStorePrice*(1-discPerc/100);
  }else if(source==='discount')return null;

  if(!Number.isFinite(storePrice) || storePrice <= 0) return null;

  const rub = calcRegionRub(store, R, storePrice);
  const anySub = raw.regions?.[R]?.sub || "";

  return {
    id: raw.id,
    name: raw.name || '',
    edition: englishEdition(raw),
    sub: anySub,
    platform: raw.platform || 'PS4 / PS5',
    cover: raw.cover || '',
    discPerc,
    discountedUntil,
    storePrice,
    finalPriceRub: rub,
        ...memberPrice(raw,R,storePrice,store,discPerc),
    oldStorePrice: discPerc > 0 && baseStorePrice > storePrice ? baseStorePrice : null,
    oldPriceRub: (discPerc > 0 && Number.isFinite(baseStorePrice) && baseStorePrice > storePrice) ? calcRegionRub(store, R, baseStorePrice) : 0,
    conceptId: conceptForGame(raw, conceptIndex),
    isPreorder: source === 'preorder' || isFutureReleaseDateYMD(raw.releaseDate)
  };
}

app.get("/api/cart-items", (req, res) => {
  try{
    const region = String(req.query.region || "TR").toUpperCase();
    const ids = String(req.query.ids || "").split(",").map(x=>String(x||"").trim()).filter(Boolean).slice(0, 100);
    if(!ids.length) return res.json({ ok:true, items:[], missingIds:[] });

    const allDoc = readJsonCachedPublic(ALL_GAMES_PATH, {items:[]});
    const preDoc = readJsonCachedPublic(PREORDERS_PATH, {items:[]});
    const disDoc = readJsonCachedPublic(GAMES_PATH, {items:[]});
    const allItems = Array.isArray(allDoc.items) ? allDoc.items : [];
    const preItems = Array.isArray(preDoc.items) ? preDoc.items : [];
    const disItems = Array.isArray(disDoc.items) ? disDoc.items : [];

    const byId = (arr)=>{
      const m = new Map();
      for(const g of arr){ if(g && g.id && !m.has(String(g.id))) m.set(String(g.id), g); }
      return m;
    };
    const allById = byId(allItems);
    const preById = byId(preItems);
    const disById = byId(disItems);
    const ctx = {
      store: readStore(),
      conceptIndex: buildConceptIndex(),
      discountsIndex: readActiveDiscountsIndex()
    };

    const items = [];
    const missingIds = [];
    for(const id of ids){
      let out = null;
      if(allById.has(id)) out = buildCurrentPublicCartItem(allById.get(id), region, 'all', ctx);
      if(!out && preById.has(id)) out = buildCurrentPublicCartItem(preById.get(id), region, 'preorder', ctx);
      if(!out && disById.has(id)) out = buildCurrentPublicCartItem(disById.get(id), region, 'discount', ctx);
      if(out) items.push(out);
      else missingIds.push(id);
    }
    res.json({ ok:true, region, items, missingIds });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e && e.message || e) });
  }
});


// --- Smart search / platform helpers ---
function normText(s){
  return String(s||"")
    .toLowerCase()
    .replace(/ё/g,"е")
    .replace(/[^a-z0-9а-я]+/gi," ")
    .replace(/\s+/g," ")
    .trim();
}

function normalizeRuVal(v){
  const s = String(v||"").toLowerCase().trim();
  if(!s) return "none";
  if(s==="unknown" || s.includes("неизвест")) return "unknown";
  if(s==="voice" || s.includes("озвуч") || s.includes("voice")) return "voice";
  if(s==="text" || s.includes("текст") || s.includes("sub") || s.includes("screen")) return "text";
  if(s==="none" || s.includes("отсут")) return "none";
  return "none";
}

// ---------------- Active discounts overlay ----------------
function parseDateSafe(v){
  if(!v) return null;
  const d = new Date(String(v));
  return Number.isFinite(d.getTime()) ? d : null;
}

function currentStorePrice(reg, catalog = true){
  const sale = Number(reg?.salePrice || 0);
  const original = Number(reg?.originalPrice);
  if(sale > 0 && original > sale && reg.discPerc > 0 && (!isDiscountActiveForRegion(reg) || (catalog && !reg.discountedUntil && reg.currency))){
    return original;
  }
  return sale;
}

function isDiscountActiveForRegion(reg){
  if(!reg) return false;
  const perc = Number(reg.discPerc || 0) || 0;
  if(perc <= 0) return false;
  // If no end date provided — treat as active (admin might set it manually)
  if(!reg.discountedUntil) return true;

  // IMPORTANT:
  // In our data, `discountedUntil` is often stored as a date-only string (YYYY-MM-DD)
  // meaning "valid through that day". If we parse it as a Date, JS treats it as
  // midnight UTC, which makes the discount look expired for most of the day.
  // So for date-only values, compare as YMD in Europe/Amsterdam.
  const untilRaw = String(reg.discountedUntil || "").trim();
  if(/^\d{4}-\d{2}-\d{2}$/.test(untilRaw)){
    // inclusive: active if until day is today or in the future
    return untilRaw >= todayYMDAmsterdam();
  }

  const until = parseDateSafe(untilRaw);
  if(!until) return true;
  return until.getTime() > Date.now();
}

// Build map of currently discounted games (by internal id and by conceptId)
function readActiveDiscountsIndex(){
  const sig = publicDataSignature([GAMES_PATH]);
  if(readActiveDiscountsIndex._cache && readActiveDiscountsIndex._cache.sig === sig) return readActiveDiscountsIndex._cache.value;
  const doc = readJsonCachedPublic(GAMES_PATH, { updatedAt:null, items:[] });
  const items = Array.isArray(doc.items) ? doc.items : [];
  const byId = new Map();
  for(const g of items){
    if(!g || !g.regions) continue;
    if(!Object.values(g.regions).some(isDiscountActiveForRegion))continue;
    if(g.id) byId.set(String(g.id).trim(), g);
    if(g.productIds && typeof g.productIds === 'object'){
      for(const v of Object.values(g.productIds)){
        if(v) byId.set(String(v).trim(), g);
      }
    }
  }
  const value = { byId, updatedAt: doc.updatedAt || null };
  readActiveDiscountsIndex._cache = {sig, value};
  return value;
}
function pruneExpiredDiscountItems(){
  const doc = readJson(GAMES_PATH, { updatedAt:null, items:[] });
  const items = Array.isArray(doc.items) ? doc.items : [];
  const activeItems = [];
  const activeProductIds = new Set();

  for(const g of items){
    if(!g || !g.regions) continue;
    const trActive = isDiscountActiveForRegion(g.regions.TR);
    const uaActive = isDiscountActiveForRegion(g.regions.UA);
    if(!trActive && !uaActive) continue;

    activeItems.push(g);
    if(g.id) activeProductIds.add(String(g.id).toUpperCase().trim());
  }

  return {
    activeItems,
    activeProductIds,
    removedExpired: Math.max(0, items.length - activeItems.length),
    previousCount: items.length
  };
}

function hasActiveDiscountForAnyTrProduct(g, activeProductIds){
  if(!g || !activeProductIds || typeof activeProductIds.has !== 'function') return false;
  if(g.id && activeProductIds.has(String(g.id).toUpperCase().trim())) return true;
  for(const pid of collectTrProductIdsFromGame(g)){
    if(activeProductIds.has(String(pid).toUpperCase().trim())) return true;
  }
  return false;
}

function mergeDiscountItemsById(existingItems, newItems){
  const byId = new Map();
  for(const g of (Array.isArray(existingItems) ? existingItems : [])){
    if(g && g.id) byId.set(String(g.id), g);
  }
  for(const g of (Array.isArray(newItems) ? newItems : [])){
    if(g && g.id) byId.set(String(g.id), g);
  }
  return Array.from(byId.values());
}




function collectExactProductLookupKeys(g, region){
  const keys = [];
  const push = (v)=>{ const k = String(v || '').trim(); if(k && !keys.includes(k)) keys.push(k); };
  const R = String(region || '').toUpperCase();
  if(!g || typeof g !== 'object') return keys;
  // Exact product/version identifiers only. Do not include conceptId here:
  // different games/editions can share one conceptId (for example Call of Duty).
  push(g.id);
  if(g.productIds && typeof g.productIds === 'object'){
    if(R) push(g.productIds[R]);
    push(g.productIds.TR);
    push(g.productIds.UA);
    push(g.productIds.PL);
    push(g.productIds.IN);
  }
  if(g.regions && typeof g.regions === 'object'){
    for(const key of [R,'TR','UA','PL','IN']){
      const rg = g.regions[key];
      if(rg && typeof rg === 'object'){
        push(rg.id);
        push(rg.productId);
        push(rg.storeId);
      }
    }
  }
  return keys;
}

function buildAllGamesRegionExactIndex(region){
  const R = String(region || '').toUpperCase();
  const doc = readJsonCachedPublic(ALL_GAMES_PATH, {items:[]});
  const cache=buildAllGamesRegionExactIndex._cache ||= new Map();
  if(cache.get(R)?.doc===doc)return cache.get(R).map;
  const items = Array.isArray(doc) ? doc : (Array.isArray(doc.items) ? doc.items : []);
  const map = new Map();
  for(const g of items){
    const reg = g && g.regions && g.regions[R] ? g.regions[R] : null;
    const price = reg ? Number(reg.salePrice || 0) : 0;
    if(!Number.isFinite(price) || price <= 0) continue;
    const entry = {game:g, reg:reg.salePrice === price ? reg : {...reg, salePrice:price}};
    for(const key of collectExactProductLookupKeys(g, R)){
      if(!key || map.has(key)) continue;
      map.set(key, entry);
    }
  }
  if(cache.size>=5&&!cache.has(R))cache.clear();
  cache.set(R,{doc,map});
  return map;
}

function findAllGamesExactRegionEntry(index, g, region){
  if(!index || typeof index.get !== 'function') return null;
  for(const key of collectExactProductLookupKeys(g, region)){
    const found = index.get(key);
    if(found) return found;
  }
  return null;
}

function collectRegionLookupKeys(g, region){
  const keys = [];
  const push = (v)=>{ const k = String(v || '').trim(); if(k && !keys.includes(k)) keys.push(k); };
  const R = String(region || '').toUpperCase();
  if(!g || typeof g !== 'object') return keys;
  push(g.id);
  push(g.conceptId);
  if(g.productIds && typeof g.productIds === 'object'){
    push(g.productIds[R]);
    push(g.productIds.TR);
    push(g.productIds.UA);
    push(g.productIds.PL);
    push(g.productIds.IN);
  }
  if(g.regions && typeof g.regions === 'object'){
    for(const key of [R,'TR','UA','PL','IN']){
      const rg = g.regions[key];
      if(rg && typeof rg === 'object'){
        push(rg.id);
        push(rg.productId);
        push(rg.storeId);
      }
    }
  }
  return keys;
}

function buildAllGamesRegionPriceIndex(region){
  const R = String(region || '').toUpperCase();
  const sig = publicDataSignature([ALL_GAMES_PATH]);
  buildAllGamesRegionPriceIndex._cache = buildAllGamesRegionPriceIndex._cache || new Map();
  const cached = buildAllGamesRegionPriceIndex._cache.get(R);
  if(cached && cached.sig === sig) return cached.value;
  const doc = readJsonCachedPublic(ALL_GAMES_PATH, {items:[]});
  const items = Array.isArray(doc) ? doc : (Array.isArray(doc.items) ? doc.items : []);
  const map = new Map();
  for(const g of items){
    const reg = g && g.regions && g.regions[R] ? g.regions[R] : null;
    const price = reg ? Number(reg.salePrice || 0) : 0;
    if(!Number.isFinite(price) || price <= 0) continue;
    const value = reg.salePrice === price ? reg : {...reg, salePrice:price};
    for(const key of collectRegionLookupKeys(g, R)){
      if(key && !map.has(key)) map.set(key, value);
    }
  }
  buildAllGamesRegionPriceIndex._cache.set(R, {sig, value:map});
  return map;
}
function findIndexedRegionBaseReg(index, g, region){
  if(!index || typeof index.get !== 'function') return null;
  for(const key of collectRegionLookupKeys(g, region)){
    const found = index.get(key);
    if(found) return found;
  }
  return null;
}

function catalogDiscountRegionFor(game, region){
  const reg = game?.regions?.[region];
  if(reg?.currency && Number(reg.originalPrice) > Number(reg.salePrice) && !reg.discountedUntil) return null;
  return publicDiscountRegionFor(game, region);
}

function publicDiscountRegionFor(game, region){
  const offer = game?.regions?.[String(region || 'TR').toUpperCase()];
  return isDiscountActiveForRegion(offer) ? offer : null;
}

function virtualDiscountUntilFor(game, region){
  return publicDiscountRegionFor(game,region)?.discountedUntil || '';
}

const {addon,gameOnly,standard}=require('./lib/catalog-visibility');
function productTypePass(req,g,isAddon=addon){
  const type=req.query.productType;
  return type==='addon'?isAddon(g):type==='game'?!isAddon(g):true;
}
// Discount rows may be lightweight copies without the product type. Resolve
// the type against the main catalog by exact SKU/internal id, never conceptId.
function discountCatalogTypes(){
  const doc=readJsonCachedPublic(ALL_GAMES_PATH,{items:[]});
  if(discountCatalogTypes._doc===doc) return discountCatalogTypes._index;
  const ids=new Map(), conflicts=new Set();
  const catalog=Array.isArray(doc.items)?doc.items:[];
  for(const game of catalog){
    const value=addon(game);
    const keys=collectExactProductLookupKeys(game,'US');
    for(const id of keys){
      if(conflicts.has(id))continue;
      if(ids.has(id) && ids.get(id)!==value){ids.delete(id);conflicts.add(id);}
      else ids.set(id,value);
    }
  }
  const direct=new Map(catalog.filter(g=>g.id).map(g=>[String(g.id).trim(),addon(g)]));
  const index={ids,direct,catalog};
  discountCatalogTypes._doc=doc;discountCatalogTypes._index=index;
  return index;
}
function discountIsAddon(game,index=discountCatalogTypes()){
  if(addon(game))return true;
  const id=String(game.id||'').trim();
  if(index.direct.has(id))return index.direct.get(id);
  const types=new Set(collectExactProductLookupKeys(game,'US').filter(k=>index.ids.has(k)).map(k=>index.ids.get(k)));
  return types.size===1 && types.has(true);
}
// Subscriber prices live with the exact catalog edition. Never convert them
// into unconditional public discounts, including after a PM2 restart.
function plusListingRows(region){
  const byId=readActiveDiscountsIndex().byId;
  const rows=[];
  for(const g of discountCatalogTypes().catalog){
    const reg=g.regions?.[region];
    if(!reg?.psPlusOffer || !activePlusOffer(g,region,currentStorePrice(reg),0))continue;
    const scheduled=byId.get(g.productIds?.[region]) || byId.get(g.id);
    if(publicDiscountRegionFor(scheduled,region)||catalogDiscountRegionFor(g,region))continue;
    rows.push(g);
  }
  return rows;
}
// Older 'new' and preorder lists can contain a separate copy of the same SKU.
// Join only on a regional product ID or the exact internal catalog ID.
function syncPlusPrices(items,region){
  const byId=new Map();
  for(const g of plusListingRows(region)){
    for(const id of new Set([g.id,g.productIds?.[region]])){
      if(id)byId.set(id,byId.has(id)?null:g);
    }
  }
  return items.map(g=>{
    const id=g.productIds?.[region]||g.id;
    const match=byId.get(id);
    if(!match || catalogDiscountRegionFor(g,region))return g;
    const canonical=match.productIds?.[region]||match.id;
    if(g.productIds?.[region] && canonical!==id)return g;
    return {...g,id:match.id,regions:{...g.regions,[region]:match.regions[region]}};
  });
}
// A public banner must have at least one purchasable game in this region.
// The date picker and the listing share this operation, before search, filters
// and pagination. A DLC-only batch stays available by ID and in family search.
const promotionCache=new Map();
function publicPromotions(doc,region){
  const types=discountCatalogTypes(), now=Date.now(), day=todayYMDAmsterdam();
  const cached=promotionCache.get(region);
  if(cached?.doc===doc && cached.types===types && cached.day===day && now<cached.until)return cached.value;
  let until=Infinity;
  for(const rows of [doc.items||[],types.catalog]){
    for(const g of rows){
      const r=g.regions?.[region];
      if(!r)continue;
      const end=String(r.discountedUntil||'');
      const t=end.length>10?Date.parse(end):NaN;
      const plus=Number(r.psPlusOffer?.until);
      if(t>now)until=Math.min(until,t);
      if(plus>now)until=Math.min(until,plus);
    }
  }
  const regular=new Map(), member=new Map();
  const plusRows=new Set(), addonRows=new Set(), allGames=[], plusGames=[];
  function add(row,isPlus,isAddon,date){
    if(isPlus)plusRows.add(row);
    if(isAddon)addonRows.add(row);
    else (isPlus?plusGames:allGames).push(row);
    if(!date)return;
    const map=isPlus?member:regular;
    if(!map.has(date))map.set(date,{date,games:[],addons:[]});
    map.get(date)[isAddon?'addons':'games'].push(row);
  }
  for(const g of doc.items||[]){
    const offer=publicDiscountRegionFor(g,region);
    if(!(Number(offer?.salePrice)>0) || !Number.isFinite(Number(offer.salePrice)))continue;
    if(!collectExactProductLookupKeys(g,region).some(id=>types.direct.has(id)||types.ids.has(id)))continue;
    add(g,false,discountIsAddon(g,types),String(offer.discountedUntil||'').slice(0,10));
  }
  for(const g of plusListingRows(region)){
    add(g,true,addon(g),plusSales.day(g.regions[region].psPlusOffer.until));
  }
  for(const [map,other] of [[regular,member],[member,regular]]){
    for(const [date,group] of map){
      if(group.games.length)continue;
      // If only the other kind has a game banner on this date, use that
      // existing block. Each card keeps its own price and subscription label.
      const host=other.get(date);
      if(host?.games.length)host.addons.push(...group.addons);
      map.delete(date);
    }
  }
  const value={regular,member,plusRows,addonRows,allGames,plusGames};
  if(promotionCache.size>=5&&!promotionCache.has(region))promotionCache.clear();
  promotionCache.set(region,{doc,types,day,until,value});
  return value;
}
const {rankedTitles}=require('./lib/title-search');
function smartMatch(name, q){
  const nq0 = normText(q);
  if(!nq0) return true;

  const nn = normText(name);
  if(!nn) return false;

  // Expand common abbreviations / equivalents used by players.
  // - "gta" -> "grand theft auto" (so "gta 5" finds "Grand Theft Auto V")
  // - roman numerals / digits equivalence for common cases ("v" <-> "5")
  const rawTokens = nq0.split(" ").filter(Boolean);
  const tokens = [];
  for(const t0 of rawTokens){
    const t = String(t0);
    if(t === "gta"){
      tokens.push("grand","theft","auto");
      continue;
    }
    tokens.push(t);
  }

  return tokens.every(t => {
    if(t === "5") return nn.includes("5") || nn.includes("v");
    if(t === "v") return nn.includes("v") || nn.includes("5");
    return nn.includes(t);
  });
}

// Relevance scoring for search results.
// Higher score = closer match to the query.
function relevanceScore(name, q){
  const nq = normText(q);
  if(!nq) return 0;

  const nn = normText(name);
  if(!nn) return 0;

  // Exact and phrase matches first
  if(nn === nq) return 400;
  if(nn.startsWith(nq)) return 320;
  if(nn.includes(nq)) return 240;

  // Token-level heuristics (all tokens are guaranteed to be included by smartMatch)
  const tokens = nq.split(" ").filter(Boolean);
  const words = nn.split(" ").filter(Boolean);

  let score = 180;

  // Boost if tokens match word starts (e.g. "gta sa")
  let starts = 0;
  for(const t of tokens){
    if(words.some(w => w.startsWith(t))) starts++;
  }
  score += Math.min(80, starts * 20);

  // Slight boost for shorter names (closer match)
  const diff = Math.abs(nn.length - nq.length);
  score += Math.max(0, 40 - Math.min(40, diff));

  return score;
}
const {gameVr}=require('./lib/vr-support');
function platformPass(game, filter){
  const f = String(filter||"").trim().toUpperCase();
  if(!f) return true;
  const gp = String((game && game.platform)||"").toUpperCase();
  if(f==="VR1" || f==="VR2") return !!gameVr(game)[f] || (f==="VR2" && game.vr2===true);
  if(f==="PS4") return gp.includes("PS4");
  if(f==="PS5") return gp.includes("PS5");
  return true;
}
function splitPublicGenres(value){
  return String(value||"").split(/[,;|/]+/).map(x=>x.trim()).filter(Boolean);
}
function genrePass(gameGenres, filterGenres){
  const selected = Array.isArray(filterGenres) ? filterGenres : String(filterGenres||"").split(",");
  const wanted = selected.map(x=>normText(String(x||""))).filter(Boolean);
  if(!wanted.length) return true;
  const own = new Set(splitPublicGenres(gameGenres).map(x=>normText(x)).filter(Boolean));
  return wanted.some(g=>own.has(g));
}


function playersPass(gamePlayers, filter){
  const filters = String(filter || '')
    .split(',')
    .map(x => x.replace(/[–—]/g,'-').replace(/\s+/g,'').trim())
    .filter(Boolean);
  if(!filters.length) return true;
  const s = String(gamePlayers || '').toLowerCase().replace(/[–—]/g,'-').replace(/ё/g,'е');
  const nums = (s.match(/\d+/g) || []).map(n=>Number(n)).filter(Number.isFinite);
  if(!nums.length) return false;
  const maxPlayers = Math.max(...nums);
  return filters.some(f => {
    const m = f.match(/(\d+)\-(\d+)/);
    if(!m) return true;
    return maxPlayers === Number(m[2]);
  });
}

function gameRuStatus(game, region){
  const regs = game && game.regions ? game.regions : {};
  const r = String(region||'').toUpperCase();
  const hasRuValue = (v)=> v !== undefined && v !== null && String(v).trim() !== '';

  // Для сравнения регионов и карточек берём русский язык только из базы сайта:
  // regions.<REGION>.ru у конкретной записи игры в all_games/games/preorders/newreleases.
  // Никаких подстановок из других регионов и никакого угадывания.
  if(r && regs && regs[r]){
    const reg = regs[r];
    const rawRu = reg.ru ?? reg.ruLang ?? reg.russian ?? reg.rus ?? reg.langRu ?? reg.languageRu;
    if(hasRuValue(rawRu)) return normalizeRuVal(rawRu);
  }

  // Если для этого региона в записи игры нет значения — показываем "неизвестно".
  return 'unknown';
}
function languagePass(game, filter, region){
  const f = normText(String(filter||''));
  if(!f) return true;
  const ru = gameRuStatus(game, region);
  if(f === 'voice' || f.includes('polnost') || f.includes('полност') || f.includes('озвуч')) return ru === 'voice';
  if(f === 'text' || f.includes('subtitle') || f.includes('sub') || f.includes('субтит') || f.includes('текст')) return ru === 'text';
  if(f === 'none' || f.includes('bez') || f.includes('без') || f.includes('no')) return ru === 'none';
  return true;
}
function collectPublicGenres(){
  const paths=[GAMES_PATH, ALL_GAMES_PATH, PREORDERS_PATH, NEW_RELEASES_PATH];
  const sig=publicDataSignature(paths);
  if(collectPublicGenres._cache && collectPublicGenres._cache.sig===sig) return collectPublicGenres._cache.value;
  const map=new Map();
  for(const file of paths){
    const doc=readJsonCachedPublic(file,{items:[]});
    for(const g of (Array.isArray(doc.items)?doc.items:[])){
      for(const genre of splitPublicGenres(g && g.genres)){
        const key=normText(genre);
        if(key && !map.has(key)) map.set(key, genre);
      }
    }
  }
  const value=Array.from(map.values()).sort((a,b)=>String(a).localeCompare(String(b),"ru"));
  collectPublicGenres._cache={sig,value};
  return value;
}
// --- end helpers ---
const plusSales=require('./lib/plus-admin');
plusSales.install({app,requireAdmin,catalog:ALL_GAMES_PATH,read:readDocument,cache:readJsonCachedPublic,write:writeJson,addon,visible:plusListingRows});
app.get("/api/discount-dates", (req, res) => {
  try {
    const region = String(req.query.region || "TR").toUpperCase();
    const gamesDoc = readJsonCachedPublic(GAMES_PATH, { updatedAt:null, items:[] });
    const sales=publicPromotions(gamesDoc,region);
    const byDate=(a,b)=>a.date.localeCompare(b.date);
    const dates=[...sales.regular.values()].sort(byDate).map(({date,games,addons})=>({
      date,count:games.length+addons.length,games:games.length,addons:addons.length
    }));
    const plusDates=[...sales.member.values()].sort(byDate).map(({date,games,addons})=>{
      const offers=[...games,...addons].filter(g=>sales.plusRows.has(g)).map(g=>g.regions[region].psPlusOffer);
      return {date,games:games.length,addons:addons.length,count:games.length+addons.length,
        maxPercent:Math.max(...offers.map(d=>d.percent)),nextEnd:Math.min(...offers.map(d=>d.until))};
    });
    const psPlus=plusDates.length ? {
      games:plusDates.reduce((n,x)=>n+x.games,0),addons:plusDates.reduce((n,x)=>n+x.addons,0),
      maxPercent:Math.max(...plusDates.map(d=>d.maxPercent)),nextEnd:Math.min(...plusDates.map(d=>d.nextEnd))
    } : null;
    // The storefront needs the internal collection covers together with the dates.
    // Keep the older metadata API for existing clients and the admin unchanged.
    const artwork = req.query.artwork === '1' ? publicCollectionArtwork() : {};
    res.set('Cache-Control','no-store').json({region,psPlus,plusDates,dates,...artwork});
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// Separate PS Plus artwork from ordinary campaigns ending on the same day.
// Older files contained a flat map of dates rather than a nested banners map.
function discountBannerSettings(){
  const raw=readJson(DISCOUNT_BANNERS_PATH,{banners:{}})||{};
  const nested=raw.banners && typeof raw.banners==='object';
  const banners=nested?raw.banners:Object.fromEntries(Object.entries(raw).filter(([k])=>/^(?:psplus-)?\d{4}-\d{2}-\d{2}$/.test(k)));
  const plusCaptions=raw.plusCaptions && typeof raw.plusCaptions==='object'?raw.plusCaptions:{};
  // Reuse pre-existing artwork after unifying dates. A banner already set
  // on the earliest day wins, and ordinary and Plus keys stay independent.
  for(const map of [banners,plusCaptions]){
    for(const key of Object.keys(map)){
      const doc=readJsonCachedPublic(key.startsWith('psplus-')?ALL_GAMES_PATH:GAMES_PATH,null);
      const target=calendar.alias(doc,key);
      if(target===key)continue;
      if(!map[target])map[target]=map[key];
      delete map[key];
    }
  }
  return {banners,plusCaptions};
}
// Public image URLs for store navigation. Leave saved paths, existing files
// and externally hosted images untouched.
function publicCollectionCover(raw){
  if(typeof raw!=='string' || !raw)return raw;
  try{
    const u=new URL(raw,'https://playstore95.ru');
    if(!['https://playstore95.ru','https://ps95.onrender.com'].includes(u.origin))return raw;
    const match=u.pathname.match(/^\/banners\/banner-((?:psplus-)?\d{4}-\d{2}-\d{2})\.(png|jpe?g|webp)$/);
    if(match)return '/img/collections/cover-'+match[1]+'.'+match[2]+u.search;
  }catch(_){}
  return raw;
}
function publicCollectionArtwork(){
  try{
    const {banners,plusCaptions}=discountBannerSettings();
    return {covers:Object.fromEntries(Object.entries(banners).map(([key,url])=>[key,publicCollectionCover(url)])),
      coverCaptions:plusCaptions};
  }catch(_){
    return {covers:{},coverCaptions:{}};
  }
}
// Public: mapping date(YYYY-MM-DD) -> banner URL
app.get("/api/discount-banners", (req, res) => {
  try{
    return res.set('Cache-Control','no-store').json({ok:true,...discountBannerSettings()});
  }catch(e){
    return res.json({ ok:false, banners:{} });
  }
});


function attachPublicEditions(items){
  if(!Array.isArray(items) || !items.length) return items;
  const editionPriority = (name)=>{
    const s = String(name||'');
    if(/\bstandard\b/i.test(s) && /\bedition\b/i.test(s)) return 0;
    if(/\bdigital\s+deluxe\b/i.test(s)) return 1;
    if(/\bdeluxe\b/i.test(s) && /\bedition\b/i.test(s)) return 1;
    if(/\bspecial\b/i.test(s) && /\bedition\b/i.test(s)) return 2;
    if(/\bultimate\b/i.test(s) && /\bedition\b/i.test(s)) return 3;
    if(/\bgold\b/i.test(s) && /\bedition\b/i.test(s)) return 4;
    if(/\bcomplete\b/i.test(s) && /\bedition\b/i.test(s)) return 5;
    if(/\bdefinitive\b/i.test(s) && /\bedition\b/i.test(s)) return 6;
    if(/\bbundle\b/i.test(s) || /\bpack\b/i.test(s)) return 8;
    return 9;
  };
  const groups = new Map();
  for(const it of items){
    const conceptKey = String(it.conceptId || '').trim();
    const titleKey = normText(baseTitleForRank(it.name || '')) || normText(it.name || '');
    const key = conceptKey ? `c:${conceptKey}` : `t:${titleKey}`;
    if(!groups.has(key)) groups.set(key, []);
    groups.get(key).push(it);
  }
  for(const group of groups.values()){
    group.sort((a,b)=>{
      const pa=editionPriority(a.edition || a.name), pb=editionPriority(b.edition || b.name);
      if(pa!==pb) return pa-pb;
      return (Number(a.finalPriceRub||0)-Number(b.finalPriceRub||0)) || String(a.name||'').localeCompare(String(b.name||''));
    });
    const editions = group.map(e=>({
      id:e.id,
      ...(e.plusDeal?{plusDeal:e.plusDeal,storePrice:e.storePrice}:{}),
      name:e.name,
      edition:e.edition || 'Standard Edition',
      platform:e.platform || '',
      cover:e.cover || '',
      ru:e.ru || 'none',
      sub:e.sub || '',
      discPerc:Number(e.discPerc||0)||0,
      discountedUntil:e.discountedUntil || null,
      players:e.players || null,
      rating:e.rating ?? null,
      ratingCount:Number(e.ratingCount||0)||0,
      publisher:e.publisher || '',
      mediaGallery:Array.isArray(e.mediaGallery)?e.mediaGallery:[],
      finalPriceRub:Number(e.finalPriceRub||0)||0,
      oldPriceRub:Number(e.oldPriceRub||0)||0,
      description:e.description || '',
      releaseDate:e.releaseDate || null,
      isPreorder:!!e.isPreorder
    }));
    for(const it of group)it.editions=editions;
  }
  return items;
}

app.get("/api/games", async (req, res) => {
  try {
    const store = readStore();
    const region = String(req.query.region || "TR").toUpperCase();
    const sort = String(req.query.sort || "pop");
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
    let perPage = 24;
    if(req.query.perPage){
      const n = parseInt(String(req.query.perPage),10);
      if(Number.isFinite(n) && n>0) perPage = Math.min(50, Math.max(1, n));
    }
    const q = String(req.query.q || "").trim();
    const platform = String(req.query.platform || "").trim();
    const players = String(req.query.players || req.query.player || "").trim();
    const genres = String(req.query.genres || req.query.genre || "").split(",").map(x=>x.trim()).filter(Boolean);
    const language = String(req.query.language || req.query.lang || "").trim();
    const until = String(req.query.until || req.query.discountedUntil || "").trim();

    const popularity=regionalOrder.load(region,'browse').ranks;


    const gamesDoc = readJsonCachedPublic(GAMES_PATH, { updatedAt:null, items:[] });
    const plusFilter=/^(psplus(?:-dlc)?)(?::(\d{4}-\d{2}-\d{2}))?$/.exec(until);
    const plusOnly=!!plusFilter;
    const cardsOnly=req.query.view==="cards";
    const plusCards=plusOnly && cardsOnly;
    const sales=publicPromotions(gamesDoc,region);
    const {plusRows,addonRows}=sales;
    const requestedDay=plusOnly?plusFilter[2]:until.split('T')[0];
    let all;
    if(requestedDay){
      const key=calendar.alias(plusOnly?readJsonCachedPublic(ALL_GAMES_PATH,null):gamesDoc,
        (plusOnly?'psplus-':'')+requestedDay);
      const group=(plusOnly?sales.member:sales.regular).get(key.replace(/^psplus-/,''));
      all=group?[...group.games,...group.addons]:[];
    }else{
      // General carousels and "Все скидки" contain games only.
      all=plusOnly?sales.plusGames:[...sales.allGames,...sales.plusGames];
      if(req.query.productType==='all'||req.query.productType==='addon') all=all.concat([...addonRows].filter(g=>!plusOnly||plusRows.has(g)));
    }

    if(req.query.productType) all=all.filter(g=>productTypePass(req,g,x=>addonRows.has(x)));
    if (q) all = all.filter(x => smartMatch(x.name || "", q));
    if (platform) all = all.filter(x => platformPass(x, platform));
    if (genres.length) all = all.filter(x => genrePass(x.genres || "", genres));
    if (language) all = all.filter(x => languagePass(x, language, region));

    const rules = store.rates[region] || [];
    const step = store.settings.roundStep || 50;

    const descIndex = cardsOnly?null:buildDescriptionIndex();
    const conceptIndex = buildConceptIndex();
    const allGamesDocForPlayers = readJsonCachedPublic(ALL_GAMES_PATH, { updatedAt:null, items:[] });
    const allGamesPlayersById = new Map();
    // Discounts may contain a lightweight copy of a game while its media was
    // already filled in the main "Все игры" database. Keep media indexes so
    // the discount card can reuse that gallery instead of appearing empty.
    const allGamesMediaById = new Map();
    const allGamesMediaByConcept = new Map();
    const allGamesMediaByName = new Map();
    const allGamesMediaByBaseName = new Map();
    const ambiguousMediaNames = new Set();
    const ambiguousMediaBaseNames = new Set();
    const mediaIdKey = (v)=>String(v || '').trim().toUpperCase();
    const mediaNameKey = (v)=>normText(String(v || '')).trim();
    const addUniqueMediaName = (map, ambiguous, key, mediaVal)=>{
      if(!key || ambiguous.has(key)) return;
      if(!map.has(key)){ map.set(key, mediaVal); return; }
      const prev = JSON.stringify(map.get(key) || []);
      const next = JSON.stringify(mediaVal || []);
      if(prev !== next){ map.delete(key); ambiguous.add(key); }
    };
    for(const ag of (!plusCards && Array.isArray(allGamesDocForPlayers.items) ? allGamesDocForPlayers.items : [])){
      const mediaVal = !cardsOnly && Array.isArray(ag.mediaGallery) ? limitMediaGallery(ag.mediaGallery) : [];
      if(mediaVal.length){
        for(const key of collectExactProductLookupKeys(ag, region)){
          const k = mediaIdKey(key);
          if(k && !allGamesMediaById.has(k)) allGamesMediaById.set(k, mediaVal);
        }
        const cid = String(ag.conceptId || ag.psStoreConceptId || '').trim();
        if(cid && !allGamesMediaByConcept.has(cid)) allGamesMediaByConcept.set(cid, mediaVal);
        // Discount rows are sometimes rebuilt with a regional product id that is
        // different from the one stored in all_games.json. In that case the
        // exact product-id lookup cannot find the gallery. Use the normalized
        // game title as a safe fallback, but only when that title maps to one
        // unambiguous gallery in the main library.
        const nameKey = mediaNameKey(ag.name);
        addUniqueMediaName(allGamesMediaByName, ambiguousMediaNames, nameKey, mediaVal);
        const baseNameKey = mediaNameKey(baseTitleForRank(ag.name || ''));
        addUniqueMediaName(allGamesMediaByBaseName, ambiguousMediaBaseNames, baseNameKey, mediaVal);
      }
      const playersVal = normalizeGameMetaField(ag.players);
      if(!playersVal) continue;
      // Exact product/version identifiers only. Do not use conceptId for players:
      // one conceptId can belong to several Call of Duty releases with different metadata.
      for(const key of collectExactProductLookupKeys(ag, region)){
        const k = String(key || '').trim();
        if(k && !allGamesPlayersById.has(k)) allGamesPlayersById.set(k, playersVal);
      }
    }

    const playersFromAllGames = (g) => {
      const own = normalizeGameMetaField(g && g.players);
      if(own) return own;
      for(const key of collectExactProductLookupKeys(g, region)){
        const k = String(key || '').trim();
        if(k && allGamesPlayersById.has(k)) return allGamesPlayersById.get(k);
      }
      return null;
    };
    const mediaFromAllGames = (g, conceptId) => {
      const own = Array.isArray(g && g.mediaGallery) ? limitMediaGallery(g.mediaGallery) : [];
      if(own.length) return own;
      for(const key of collectExactProductLookupKeys(g, region)){
        const k = mediaIdKey(key);
        if(k && allGamesMediaById.has(k)) return allGamesMediaById.get(k);
      }
      const cid = String(conceptId || g && (g.conceptId || g.psStoreConceptId) || '').trim();
      if(cid && allGamesMediaByConcept.has(cid)) return allGamesMediaByConcept.get(cid);
      const nameKey = mediaNameKey(g && g.name);
      if(nameKey && allGamesMediaByName.has(nameKey)) return allGamesMediaByName.get(nameKey);
      const baseNameKey = mediaNameKey(baseTitleForRank((g && g.name) || ''));
      if(baseNameKey && allGamesMediaByBaseName.has(baseNameKey)) return allGamesMediaByBaseName.get(baseNameKey);
      return [];
    };

    let computed = all.map((g, sourceIndex) => {
      const isPlus=plusRows.has(g);
      const reg=isPlus?{...g.regions[region], salePrice:currentStorePrice(g.regions[region]),discPerc:0,discountedUntil:null}
        :publicDiscountRegionFor(g, region);
      const storePrice = currentStorePrice(reg, false);

      // Hide the game ONLY in the selected region when that region's price is 0 (or missing/invalid).
      // Example: TR=450 -> visible in TR; UA=0 -> hidden in UA.
      if (!Number.isFinite(storePrice) || storePrice <= 0) return null;

      const rub = calcRegionRub(store, region, storePrice);
      const anySub = g.regions?.[region]?.sub || "";
      const conceptId = conceptForGame(g, conceptIndex);

      const base = {
        id: g.id,
        ...(addonRows.has(g)?{isAddon:true}:{}),
        name: g.name,
        edition: englishEdition(g),
        ru: gameRuStatus(g, (typeof R !== 'undefined' ? R : (typeof region !== 'undefined' ? region : 'TR'))),
        // Subscription is not tied to a region in the UI (one badge for the game).
        // Prefer TR value (admin currently sets it there), fallback to UA.
        sub: anySub,
        platform: g.platform || "PS4 / PS5",
        genres: g.genres || "",
        players: playersFromAllGames(g) || null,
        size: g.size || null,
        rating: (typeof g.rating !== "undefined" ? g.rating : null),
        ratingCount: Number(g.ratingCount||0)||0,
        publisher: g.publisher || "",
        mediaGallery: cardsOnly?[]:mediaFromAllGames(g, conceptId),
        cover: g.cover || "",
        description: cardsOnly?'':descriptionForPublicGame(g, descIndex),
        discPerc: reg ? Number(reg.discPerc || 0) : 0,
        discountedUntil: reg ? (reg.discountedUntil || null) : null,
        storePrice: storePrice,
        finalPriceRub: rub,
        ...memberPrice(g,region,storePrice,store,reg?.discPerc),
        oldPriceRub: (Number(reg && reg.discPerc || 0) > 0 ? calcRegionRub(store, region, (storePrice / Math.max(0.01, (1 - (Number(reg.discPerc||0)/100))))) : 0),
        conceptId,
        popRank: g.popRank || 999999,
        _sourceOrder: sourceIndex,
        psRank: rankOf(popularity,g,region)
      };

      if(isPlus && !base.plusDeal)return null;
      if(q) base._score = relevanceScore(g.name || "", q);
      return base;
    });

    // Remove games that were excluded for the selected region (e.g., region price is 0).
    computed = computed.filter(Boolean);
    if (players) computed = computed.filter(x => playersPass(x.players, players));

    // When searching, show the closest matches first, then apply the selected sort as a tiebreaker.
    const tieBySort = (a,b)=>{
      if (sort === "name_asc") return String(a.name||"").localeCompare(String(b.name||""), "ru") || ((a.popRank||0)-(b.popRank||0));
      if (sort === "name_desc") return String(b.name||"").localeCompare(String(a.name||""), "ru") || ((a.popRank||0)-(b.popRank||0));
      if (sort === "price_desc") return ((b.plusDeal?.rub||b.finalPriceRub)-(a.plusDeal?.rub||a.finalPriceRub)) || ((a.popRank||0)-(b.popRank||0));
      if (sort === "price_asc") return ((a.plusDeal?.rub||a.finalPriceRub)-(b.plusDeal?.rub||b.finalPriceRub)) || ((a.popRank||0)-(b.popRank||0));
      // "Без сортировки" means PlayStation order. Never use the title as an
      // implicit fallback: if PS rank is unavailable, keep the stored source order.
      const aps = Number(a.psRank); const bps = Number(b.psRank);
      const apsKnown = Number.isFinite(aps) && aps < 999999;
      const bpsKnown = Number.isFinite(bps) && bps < 999999;
      if(apsKnown !== bpsKnown) return apsKnown ? -1 : 1;
      if(apsKnown && bpsKnown && aps !== bps) return aps - bps;
      const ap = Number(a.popRank); const bp = Number(b.popRank);
      const apKnown = Number.isFinite(ap) && ap > 0 && ap < 999999;
      const bpKnown = Number.isFinite(bp) && bp > 0 && bp < 999999;
      if(apKnown !== bpKnown) return apKnown ? -1 : 1;
      if(apKnown && bpKnown && ap !== bp) return ap - bp;
      return Number(a._sourceOrder||0) - Number(b._sourceOrder||0);
    };

    if(q){
      computed.sort((a,b)=> (Number(b._score||0)-Number(a._score||0)) || tieBySort(a,b));
    }else{
      computed.sort(tieBySort);
    }

    if(!plusCards && req.query.view!=='cards')attachPublicEditions(computed.filter(g=>!g.isAddon));

    const total = computed.length;
    const startIndex = (page - 1) * perPage;
    const items = computed.slice(startIndex, startIndex + perPage).map(({ _score, psRank, _sourceOrder, ...rest }) => rest);
    res.json({ region, page, perPage, total, items, updatedAt: gamesDoc.updatedAt || null });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});


const resetGamePage = require('./lib/game-page').registerGamePage(app,{
  files:{all:ALL_GAMES_PATH,preorder:PREORDERS_PATH,new:NEW_RELEASES_PATH,discount:GAMES_PATH},
  read:readJsonCachedPublic,signature:publicDataSignature,price:buildCurrentPublicCartItem,ruStatus:gameRuStatus,
  indexPage:path.join(__dirname,'public','index.html'),
  context:region=>({store:readStore(),conceptIndex:buildConceptIndex(),
    discountsIndex:readActiveDiscountsIndex()})
});

app.get("/api/game-editions", (req, res) => {
  try{
    const store = readStore();
    const region = String(req.query.region || "TR").toUpperCase();
    const requestedId = String(req.query.id || '').trim();
    const requestedConcept = String(req.query.conceptId || '').trim();
    const rules = store.rates[region] || [];
    const step = store.settings.roundStep || 50;
    const descIndex = buildDescriptionIndex();
    const conceptIndex = buildConceptIndex();

    const collect = [];
    const pushAll = (file, source)=>{
      const doc = readJsonCachedPublic(file, {items:[]});
      const arr = Array.isArray(doc) ? doc : (Array.isArray(doc.items) ? doc.items : []);
      for(const raw of arr){ collect.push({ raw, source }); }
    };
    pushAll(ALL_GAMES_PATH, 'all');
    pushAll(PREORDERS_PATH, 'preorder');
    pushAll(GAMES_PATH, 'discount');

    let targetConcept = requestedConcept;
    let targetMainConcept = requestedConcept;
    let targetAdditionalConceptIds = [];
    if(requestedId){
      const found = collect.find(x=>{
        const g=x.raw||{};
        if(String(g.id||'').trim() === requestedId) return true;
        if(g.productIds && Object.values(g.productIds).some(v=>String(v||'').trim()===requestedId)) return true;
        return false;
      });
      if(found){
        targetMainConcept = conceptForGame(found.raw, conceptIndex);
        targetAdditionalConceptIds = normalizeAdditionalConceptIds(found.raw && found.raw.additionalConceptIds);
      }
    }
    if(!targetMainConcept && targetConcept) targetMainConcept = targetConcept;
    targetMainConcept = String(targetMainConcept || '').trim();
    targetAdditionalConceptIds = Array.from(new Set(targetAdditionalConceptIds.map(x => String(x || '').trim()).filter(Boolean)));
    if(!targetMainConcept && !targetAdditionalConceptIds.length) return res.json({ok:true, items:[]});
    if(!targetConcept) targetConcept = targetMainConcept || targetAdditionalConceptIds[0] || '';
    const isDirectConceptMatch = (g)=>{
      const candidateMainConcept = String(conceptForGame(g, conceptIndex) || '').trim();
      const candidateAdditionalConceptIds = normalizeAdditionalConceptIds(g && g.additionalConceptIds);
      if(targetMainConcept && candidateMainConcept && candidateMainConcept === targetMainConcept) return true;
      if(candidateMainConcept && targetAdditionalConceptIds.includes(candidateMainConcept)) return true;
      if(targetMainConcept && candidateAdditionalConceptIds.includes(targetMainConcept)) return true;
      return false;
    };

    // Discount/preorder entries are lightweight copies. Media must always come
    // from the main "Все игры" library when that game exists there. This keeps
    // the same gallery in normal and discount cards and avoids a discount row
    // overwriting media with an empty array.
    const matching = collect.filter(entry => isDirectConceptMatch(entry.raw || {}));
    const neededIds = new Set(matching.map(entry => String(entry.raw?.id || '').trim()));
    const allGamesMediaByIdForEditions = new Map();
    const allGamesDocForEditionsMedia = readJsonCachedPublic(ALL_GAMES_PATH, { updatedAt:null, items:[] });
    for(const ag of (Array.isArray(allGamesDocForEditionsMedia.items) ? allGamesDocForEditionsMedia.items : [])){
      const key = String(ag && ag.id || '').trim();
      if (!neededIds.has(key)) continue;
      const media = Array.isArray(ag && ag.mediaGallery) ? limitMediaGallery(ag.mediaGallery) : [];
      if(key && media.length) allGamesMediaByIdForEditions.set(key, media);
    }
    const mediaForPublicEdition = (g)=>{
      const key = String(g && g.id || '').trim();
      if(key && allGamesMediaByIdForEditions.has(key)) return allGamesMediaByIdForEditions.get(key);
      return Array.isArray(g && g.mediaGallery) ? limitMediaGallery(g.mediaGallery) : [];
    };

    // Discount entries may not store the players field themselves.
    // Use the same game metadata source as the regular catalog when possible.
    const allGamesPlayersByKey = new Map();
    const addPlayerKey = (key, val)=>{
      const k = String(key || '').trim();
      if(k && val && !allGamesPlayersByKey.has(k)) allGamesPlayersByKey.set(k, val);
    };
    for(const entry of collect){
      if(entry.source !== 'all') continue;
      const ag = entry.raw || {};
      const val = normalizeGameMetaField(ag.players);
      if(!val) continue;
      // Exact product/version identifiers only. Do not index by conceptId:
      // several different Call of Duty products share conceptId and must keep
      // their own players value from the database/admin panel.
      for(const key of collectExactProductLookupKeys(ag, region)) addPlayerKey(key, val);
    }
    const playersForPublicEdition = (g)=>{
      const own = normalizeGameMetaField(g && g.players);
      if(own) return own;
      for(const key of collectExactProductLookupKeys(g, region)){
        const k = String(key || '').trim();
        if(k && allGamesPlayersByKey.has(k)) return allGamesPlayersByKey.get(k);
      }
      return null;
    };

    const byId = new Map();
    for(const entry of matching){
      const g = entry.raw || {};
      const cid = conceptForGame(g, conceptIndex);
      const reg = entry.source === 'discount' ? publicDiscountRegionFor(g, region) : ((g.regions && g.regions[region]) ? g.regions[region] : null);
      const storePrice = currentStorePrice(reg, entry.source !== 'discount');
      if(!Number.isFinite(storePrice) || storePrice <= 0) continue;
      const discPerc = (entry.source === 'discount' || catalogDiscountRegionFor(g, region)) ? Number(reg?.discPerc || 0) : 0;
      const rub = calcRegionRub(store, region, storePrice);
      const baseStorePrice = discPerc > 0 ? (storePrice / Math.max(0.01, (1 - (discPerc/100)))) : storePrice;
      const anySub = g.regions?.[region]?.sub || "";
      const item = {
        id: g.id,
        name: g.name,
        edition: englishEdition(g),
        ru: gameRuStatus(g, (typeof R !== 'undefined' ? R : (typeof region !== 'undefined' ? region : 'TR'))),
        sub: anySub,
        platform: g.platform || "PS4 / PS5",
        genres: g.genres || "",
        players: playersForPublicEdition(g) || null,
        size: g.size || null,
        rating: (typeof g.rating !== "undefined" ? g.rating : null),
        ratingCount: Number(g.ratingCount||0)||0,
        publisher: g.publisher || "",
        mediaGallery: mediaForPublicEdition(g),
        cover: g.cover || "",
        description: descriptionForPublicGame(g, descIndex),
        discPerc,
        discountedUntil: discPerc > 0 ? (reg.discountedUntil || null) : null,
        storePrice,
        finalPriceRub: rub,
        ...memberPrice(g,region,storePrice,store,discPerc),
        oldPriceRub: (discPerc > 0 ? calcRegionRub(store, region, baseStorePrice) : 0),
        conceptId: cid,
        releaseDate: g.releaseDate || null,
        isPreorder: entry.source === 'preorder' && isFutureReleaseDateYMD(g.releaseDate)
      };
      const key = String(item.id || '').trim();
      if(!key) continue;
      const prev = byId.get(key);
      // Prefer discounted library entries, then items with description.
      if(!prev || entry.source === 'discount' || (!prev.description && item.description)) byId.set(key, item);
    }
    let items = Array.from(byId.values());
    const pr = (name)=>{
      const s=String(name||'');
      if(/\bstandard\b/i.test(s) && /\bedition\b/i.test(s)) return 0;
      if(/\bdeluxe\b/i.test(s)) return 1;
      if(/\bspecial\b/i.test(s)) return 2;
      if(/\bultimate\b/i.test(s)) return 3;
      if(/\bgold\b/i.test(s)) return 4;
      if(/\bcomplete\b/i.test(s)) return 5;
      if(/\bbundle\b|\bpack\b/i.test(s)) return 8;
      return 9;
    };
    items.sort((a,b)=> (pr(a.edition||a.name)-pr(b.edition||b.name)) || (Number(a.finalPriceRub||0)-Number(b.finalPriceRub||0)) || String(a.name||'').localeCompare(String(b.name||'')));
    res.json({ok:true, conceptId:targetConcept, items});
  }catch(e){
    res.status(500).json({ok:false, error:String(e && e.message || e)});
  }
});

// Admin: rates/settings
app.get("/api/admin/rates", requireAdmin, (req, res) => {
  const store = readStore();
  const region = String(req.query.region || "TR").toUpperCase();
  const type = String(req.query.type || "main");
  const bucket = type === "discount" ? store.discountRates : (type === "wholesale" ? store.wholesaleRates : store.rates);
  res.json({ region, type, rules: bucket[region] || [] });
});
app.put("/api/admin/rates", requireAdmin, (req, res) => {
  const store = readStore();
  const region = String(req.body.region || "TR").toUpperCase();
  const type = String(req.body.type || "main");
  const rules = Array.isArray(req.body.rules) ? req.body.rules : [];
  const cleaned = rules
    .map(r => ({ min:Number(r.min), max:(r.max===null||r.max===""||typeof r.max==="undefined")?null:Number(r.max), rate:Number(r.rate) }))
    .filter(r => Number.isFinite(r.min) && (r.max===null || Number.isFinite(r.max)) && Number.isFinite(r.rate));
  if(type === "discount"){
    store.discountRates = store.discountRates || defaultDiscountRates();
    store.discountRates[region] = cleaned;
  }else if(type === "wholesale"){
    store.wholesaleRates = store.wholesaleRates || {};
    store.wholesaleRates[region] = cleaned;
  }else{
    store.rates[region] = cleaned;
  }
  writeJson(STORE_PATH, store);
  res.json({ ok:true });
});

app.get("/api/admin/topup-cards", requireAdmin, (req, res) => {
  const store = readStore();
  const region = String(req.query.region || "TR").toUpperCase();
  res.json({ ok:true, region, cards: (store.topupCards && store.topupCards[region]) || [] });
});

function saveAdminTopupCards(req, res){
  const store = readStore();
  const region = String(req.body.region || "TR").toUpperCase();
  if(!["TR","PL","IN","US"].includes(region)) return res.status(400).json({ ok:false, error:"bad_region" });
  const cards = Array.isArray(req.body.cards) ? req.body.cards : [];
  const cleaned = cards
    .map(c => ({ amount:Number(c.amount), rub:Number(c.rub) }))
    .filter(c => Number.isFinite(c.amount) && c.amount > 0 && Number.isFinite(c.rub) && c.rub > 0)
    .sort((a,b) => a.amount - b.amount);
  store.topupCards = store.topupCards || defaultTopupCards();
  store.topupCards[region] = cleaned.length ? cleaned : (defaultTopupCards()[region] || []);
  writeJson(STORE_PATH, store);
  res.json({ ok:true, region, cards: store.topupCards[region] });
}
app.put("/api/admin/topup-cards", requireAdmin, saveAdminTopupCards);
app.post("/api/admin/topup-cards", requireAdmin, saveAdminTopupCards);

// Admin: subscriptions prices (PS Plus + EA Play)
app.get("/api/admin/subscriptions-prices", requireAdmin, (req, res) => {
  const store = readStore();
  res.json({ ok:true, prices: store.subscriptionsPrices || {} });
});
app.put("/api/admin/subscriptions-prices", requireAdmin, (req, res) => {
  const store = readStore();
  const p = req.body && req.body.prices ? req.body.prices : null;
  if(!p || typeof p !== "object") return res.status(400).json({ ok:false, error:"bad_prices" });

  const normRegion = (region) => {
    const r = (p[region] && typeof p[region] === "object") ? p[region] : {};
    const ps = (r.psplus && typeof r.psplus === "object") ? r.psplus : {};
    const ea = (r.eaplay && typeof r.eaplay === "object") ? r.eaplay : {};
    const cleanNum = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(0, n) : 0;
    };
    const normTier = (t) => ({
      "1": cleanNum(t && t["1"]),
      "3": cleanNum(t && t["3"]),
      "12": cleanNum(t && t["12"]),
      discount12: cleanNum(t && t.discount12)
    });
    const essential = normTier(ps.essential);
    const extra = normTier(ps.extra);
    const deluxe = normTier(ps.deluxe);
    const eaplay = {
      "1": cleanNum(ea && ea["1"]),
      "12": cleanNum(ea && ea["12"]),
      discount12: cleanNum(ea && ea.discount12)
    };
    return {
      psplus: { essential, extra, deluxe },
      eaplay
    };
  };

  store.subscriptionsPrices = {
    TR: normRegion("TR"),
    UA: normRegion("UA"),
    PL: normRegion("PL"),
    IN: normRegion("IN")
  };
  writeJson(STORE_PATH, store);
  res.json({ ok:true, prices: store.subscriptionsPrices });
});
// Admin: bulk rate adjustment. This changes the persisted table itself.
app.post("/api/admin/rates/adjust", requireAdmin, (req, res) => {
  const store = readStore();
  const region = String(req.body && req.body.region || "TR").toUpperCase();
  const type = String(req.body && req.body.type || "main");
  const delta = Number(req.body && req.body.delta);
  if(!["TR","UA","PL","IN","US"].includes(region)) return res.status(400).json({ ok:false, error:"bad_region" });
  if(!["main","wholesale","discount"].includes(type)) return res.status(400).json({ ok:false, error:"bad_type" });
  if(!Number.isFinite(delta) || delta === 0 || Math.abs(delta) > 20) return res.status(400).json({ ok:false, error:"bad_delta" });
  const bucket = type === "discount" ? store.discountRates : (type === "wholesale" ? store.wholesaleRates : store.rates);
  const rules = Array.isArray(bucket && bucket[region]) ? bucket[region] : [];
  if(!rules.length) return res.status(400).json({ ok:false, error:"empty_rates" });
  const adjusted = rules.map(r => ({
    min:r.min,
    max:r.max,
    rate:Math.max(0.01, Number((Number(r.rate || 0) + delta).toFixed(4)))
  }));
  if(type === "discount") store.discountRates[region] = adjusted;
  else if(type === "wholesale") store.wholesaleRates[region] = adjusted;
  else store.rates[region] = adjusted;
  writeJson(STORE_PATH, store);
  res.json({ ok:true, region, type, delta, rules:adjusted });
});

app.get("/api/admin/wholesale/topup-cards", requireAdmin, (req, res) => {
  const region = String(req.query.region || "TR").toUpperCase();
  if(!["TR","PL","IN","US"].includes(region)) return res.status(400).json({ ok:false, error:"bad_region" });
  const store = readStore();
  res.json({ ok:true, region, cards:(store.wholesaleTopupCards && store.wholesaleTopupCards[region]) || [] });
});
app.put("/api/admin/wholesale/topup-cards", requireAdmin, (req, res) => {
  const region = String(req.body && req.body.region || "TR").toUpperCase();
  if(!["TR","PL","IN","US"].includes(region)) return res.status(400).json({ ok:false, error:"bad_region" });
  const cards = Array.isArray(req.body && req.body.cards) ? req.body.cards : [];
  const cleaned = cards.map(c => ({ amount:Number(c.amount), rub:Number(c.rub) }))
    .filter(c => Number.isFinite(c.amount) && c.amount > 0 && Number.isFinite(c.rub) && c.rub > 0)
    .sort((a,b)=>a.amount-b.amount);
  const store = readStore();
  store.wholesaleTopupCards = store.wholesaleTopupCards || {};
  store.wholesaleTopupCards[region] = cleaned;
  writeJson(STORE_PATH, store);
  res.json({ ok:true, region, cards:cleaned });
});

app.get("/api/admin/wholesale/subscriptions-prices", requireAdmin, (req, res) => {
  const store = readStore();
  res.json({ ok:true, prices:store.wholesaleSubscriptionsPrices || {} });
});
app.put("/api/admin/wholesale/subscriptions-prices", requireAdmin, (req, res) => {
  const p = req.body && req.body.prices;
  if(!p || typeof p !== "object") return res.status(400).json({ ok:false, error:"bad_prices" });
  const cleanNum = (v)=>{ const n=Number(v); return Number.isFinite(n) ? Math.max(0,n) : 0; };
  const normRegion = (region)=>{
    const r = p[region] && typeof p[region] === "object" ? p[region] : {};
    const ps = r.psplus && typeof r.psplus === "object" ? r.psplus : {};
    const ea = r.eaplay && typeof r.eaplay === "object" ? r.eaplay : {};
    const normTier=(t)=>({"1":cleanNum(t&&t["1"]),"3":cleanNum(t&&t["3"]),"12":cleanNum(t&&t["12"]),discount12:cleanNum(t&&t.discount12)});
    return { psplus:{ essential:normTier(ps.essential), extra:normTier(ps.extra), deluxe:normTier(ps.deluxe) }, eaplay:{"1":cleanNum(ea["1"]),"12":cleanNum(ea["12"]),discount12:cleanNum(ea.discount12)} };
  };
  const store = readStore();
  store.wholesaleSubscriptionsPrices = {TR:normRegion("TR"),UA:normRegion("UA"),PL:normRegion("PL"),IN:normRegion("IN")};
  writeJson(STORE_PATH, store);
  res.json({ ok:true, prices:store.wholesaleSubscriptionsPrices });
});

const snowPath=path.join(DATA_DIR,"snow.json");
const snowDefaults={enabled:true,density:100,size:100,speed:100,wind:20,shape:"flakes"};
const snowConfig=()=>({...snowDefaults,...readJson(snowPath,{})});
app.get("/api/snow",(req,res)=>res.set("Cache-Control","no-store").json(snowConfig()));
app.put("/api/admin/snow",requireAdmin,(req,res)=>{
  const {enabled,density,size,speed,wind,shape}={...snowConfig(),...req.body};
  if(!Number.isInteger(wind)||wind<0||wind>100||!["flakes","dots"].includes(shape))
    return res.status(400).json({error:"invalid_snow_style"});
  if(typeof enabled!=="boolean" || ![density,size,speed].every(v=>Number.isInteger(v)&&v>=25&&v<=200))
    return res.status(400).json({error:"invalid_snow_settings"});
  const config={enabled,density,size,speed,wind,shape};
  writeJson(snowPath,config);
  res.json(config);
});

app.get("/api/admin/settings", requireAdmin, (req, res) => res.json(readStore().settings));

// Admin: visitors counter (last 24 hours)
app.get("/api/admin/visitors", requireAdmin, (req, res) => {
  try{
    const now = new Date();
    const doc = pruneVisitors(readVisitors(), now);
    // Ensure we persist pruning
    writeVisitors(doc);
    const stats = visitorsStatsLast24(doc, now);
    res.json({ ok:true, updatedAt: doc.updatedAt || null, now: now.toISOString(), ...stats });
  }catch(e){
    res.status(500).json({ ok:false, error: String(e) });
  }
});
app.put("/api/admin/settings", requireAdmin, (req, res) => {
  const store = readStore();
  store.settings = store.settings || {};
  if (req.body.roundStep !== undefined) store.settings.roundStep = Number(req.body.roundStep) === 100 ? 100 : 50;
  if (req.body.whatsappLink !== undefined) store.settings.whatsappLink = String(req.body.whatsappLink);
  if (req.body.useTurkeyTopupCards !== undefined) store.settings.useTurkeyTopupCards = !!req.body.useTurkeyTopupCards;
  for(const key of ["usePolandTopupCards", "useUsTopupCards"]){
    if(req.body[key] !== undefined) store.settings[key] = !!req.body[key];
  }
  if (req.body.useIndiaTopupCards !== undefined) store.settings.useIndiaTopupCards = !!req.body.useIndiaTopupCards;
  if(req.body.enabledRegions !== undefined){
    const src = (req.body.enabledRegions && typeof req.body.enabledRegions === "object") ? req.body.enabledRegions : {};
    const enabledRegions = {};
    for(const _r of ["TR","UA","PL","IN","US"]) enabledRegions[_r] = !!src[_r];
    if(!Object.values(enabledRegions).some(Boolean)){
      return res.status(400).json({ ok:false, error:"at_least_one_region_required" });
    }
    store.settings.enabledRegions = enabledRegions;
  }
  const dd = req.body.defaultDiscountUntil ?? req.body.defaultDate;
  if (dd !== undefined) store.settings.defaultDiscountUntil = dd ? String(dd) : null;
  writeJson(STORE_PATH, store);
  res.json({ ok:true, settings: store.settings });
});

// Admin: manage discount banner images per discount-end date (YYYY-MM-DD)
app.get("/api/admin/discount-banners", requireAdmin, (req, res) => {
  try{
    return res.set('Cache-Control','no-store').json({ok:true,...discountBannerSettings()});
  }catch(e){
    return res.status(500).json({ ok:false, error:String(e) });
  }
});

app.post("/api/admin/discount-banners", requireAdmin, (req, res) => {
  try{
    const date = String(req.body?.date||"").trim();
    const url = String(req.body?.url||"").trim();
    const dataUrl = String(req.body?.dataUrl||"").trim();
    if(!/^(?:psplus-)?\d{4}-\d{2}-\d{2}$/.test(date)){
      return res.status(400).json({ ok:false, error:"bad_date" });
    }

    const isPlus=date.startsWith('psplus-');
    const editCaption=isPlus && req.body.caption!==undefined;
    if(isPlus && !plusSales.validDate(date.slice(7)))return res.status(400).json({ok:false,error:'Проверьте дату'});
    if(editCaption && (typeof req.body.caption!=='string'||req.body.caption.length>80)){
      return res.status(400).json({ok:false,error:'Подпись может содержать до 80 символов'});
    }
    const {banners,plusCaptions}=discountBannerSettings();
    let finalUrl = "";
    if(dataUrl){
      const m = dataUrl.match(/^data:(image\/(png|jpeg|webp));base64,(.+)$/i);
      if(!m) return res.status(400).json({ ok:false, error:"bad_data_url" });
      const mime = m[1].toLowerCase();
      const ext = (mime.endsWith("jpeg")?"jpg":mime.endsWith("webp")?"webp":"png");
      const b64 = m[3];
      const buf = Buffer.from(b64, "base64");
      if(!buf || !buf.length) return res.status(400).json({ ok:false, error:"empty_image" });
      if(buf.length > 4*1024*1024) return res.status(400).json({ ok:false, error:"image_too_large" });
      const fname = `banner-${date}.${ext}`;
      const fpath = path.join(BANNERS_DIR, fname);
      fs.writeFileSync(fpath, buf);
      finalUrl = `/banners/${fname}?v=${Date.now()}`;
    }else if(url){
      if(date.startsWith("psplus-")&&!/^(https?:\/\/|\/(?!\/))/.test(url))return res.status(400).json({ok:false,error:"Проверьте ссылку"});
      finalUrl = url;
    }else if(!editCaption){
      return res.status(400).json({ ok:false, error:"no_image" });
    }
    if(finalUrl)banners[date]=finalUrl;
    if(editCaption){
      const caption=req.body.caption.trim();
      if(caption)plusCaptions[date]=caption;
      else delete plusCaptions[date];
    }
    writeJson(DISCOUNT_BANNERS_PATH,{updatedAt:new Date().toISOString(),banners,plusCaptions});
    return res.json({ok:true,date,url:banners[date]||''});
  }catch(e){
    return res.status(500).json({ ok:false, error:String(e) });
  }
});

app.delete("/api/admin/discount-banners", requireAdmin, (req, res) => {
  try{
    const date = String((req.query && req.query.date) || "").trim();
    if(!/^(?:psplus-)?\d{4}-\d{2}-\d{2}$/.test(date)){
      return res.status(400).json({ ok:false, error:"bad_date" });
    }
    const {banners,plusCaptions}=discountBannerSettings();
    delete banners[date];
    writeJson(DISCOUNT_BANNERS_PATH,{updatedAt:new Date().toISOString(),banners,plusCaptions});
    return res.json({ ok:true, date });
  }catch(e){
    return res.status(500).json({ ok:false, error:String(e) });
  }
});

// Admin: list & delete games
app.get("/api/admin/games/list", requireAdmin, (req, res) => {
  const doc = readJsonCachedPublic(GAMES_PATH, { updatedAt:null, items:[] });
  const items = Array.isArray(doc.items) ? doc.items : [];
  catalogIO.sendList(res, {
    updatedAt: doc.updatedAt || null,
    items: items.flatMap(g=>Array.from(discountGroups(g),([until,regions])=>({
        id: g.id,
        name: g.name,
        platform: g.platform || "",
        cover: g.cover || null,
        popRank: g.popRank || 0,
        discountedUntil: until,discountRegions:regions,edition:g.edition,isAddon:discountIsAddon(g),eaRegions:eaStatus(g)
    })))
  });
});

// Admin: read full game info (for editing)
app.get("/api/admin/games/:id", requireAdmin, (req, res) => {
  try{
    const id = String(req.params.id || "").trim();
    if(!id) return res.status(400).json({ ok:false, error:"id_required" });
    const doc = readJsonCachedPublic(GAMES_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items : [];
    const g = items.find(x => String(x.id) === id);
    if(!g) return res.status(404).json({ ok:false, error:"not_found" });

    // In the discount editor PL/IN fields should show the same discounted
    // PS Store prices that are used on the public discounts page. The base
    // PL/IN prices live in the all-games database, while the discount percent
    // and date come from the TR discount row.
    const out = JSON.parse(JSON.stringify(g));
    try{
      const pl = publicDiscountRegionFor(g, 'PL');
      const ind = publicDiscountRegionFor(g, 'IN');
      out.regions = (out.regions && typeof out.regions === 'object') ? out.regions : {};
      if(pl) out.regions.PL = Object.assign({}, out.regions.PL || {}, pl);
      if(ind) out.regions.IN = Object.assign({}, out.regions.IN || {}, ind);
    }catch(_e){}

    res.json({ ok:true, item: {...out,eaRegions:eaStatus(out)} });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});

// Admin: update full game info (edit after adding)
app.put("/api/admin/games/:id", requireAdmin, (req, res) => {
  try{
    const id = String(req.params.id || "").trim();
    if(!id) return res.status(400).json({ ok:false, error:"id_required" });

    const body = req.body || {};
    const doc = readJsonCachedPublic(GAMES_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items.slice() : [];
    const idx = items.findIndex(x => String(x.id) === id);
    if(idx < 0) return res.status(404).json({ ok:false, error:"not_found" });

    const cur = calendar.copyForEdit(items[idx] || {});
    const shared=Object.prototype.hasOwnProperty.call(body,'sharedUntil');
    const group=shared?discountGroups(cur).get(body.saleGroup||null):null;
    if(shared && !group)return res.status(409).json({ok:false,error:'Срок изменился. Обновите список.'});
    if(shared && body.sharedUntil!==null && !plusSales.validDate(body.sharedUntil)){
      return res.status(400).json({ok:false,error:'Проверьте дату окончания'});
    }

    const numOr = (v, fallback)=>{
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    };
    const strOr = (v, fallback)=>{
      if(v === null) return null;
      if(typeof v === "undefined") return fallback;
      return String(v);
    };
    const dateOrNull = (v)=>{
      const s = (v===null || typeof v === "undefined") ? null : String(v).trim();
      if(!s) return null;
      return s.match(/^\d{4}-\d{2}-\d{2}/)?.[0] || null;
    };

    const next = Object.assign({}, cur);
    if(typeof body.name !== "undefined") next.name = String(body.name || "").trim();
    if(typeof body.cover !== "undefined") next.cover = body.cover ? String(body.cover) : null;
    if(typeof body.platform !== "undefined") next.platform = String(body.platform || "");
    if(typeof body.edition !== "undefined") next.edition = (body.edition===null) ? null : String(body.edition || "");
    if(typeof body.players !== "undefined") next.players = normalizeGameMetaField(body.players);
    if(typeof body.size !== "undefined") next.size = normalizeGameMetaField(body.size);
    if(typeof body.rating !== "undefined") next.rating = normalizeRatingValue(body.rating);
    if(typeof body.mediaGallery !== "undefined") next.mediaGallery = Array.isArray(body.mediaGallery) ? limitMediaGallery(body.mediaGallery) : [];
    if(typeof body.genres !== "undefined") next.genres = normalizeGenres(body.genres || "");
    if(typeof body.vr2 !== "undefined") next.vr2 = !!body.vr2;

    next.regions = next.regions && typeof next.regions === "object" ? next.regions : {};
    const updRegion = (code)=>{
      const rBody = body.regions && body.regions[code] ? body.regions[code] : null;
      if(!rBody) return;
      const rCur = next.regions[code] && typeof next.regions[code] === "object" ? next.regions[code] : {};
      const rNext = Object.assign({}, rCur);
      if(typeof rBody.salePrice !== "undefined") rNext.salePrice = numOr(rBody.salePrice, rCur.salePrice ?? 0);
      if(typeof rBody.discPerc !== "undefined") rNext.discPerc = numOr(rBody.discPerc, rCur.discPerc ?? 0);
      if(!shared && typeof rBody.discountedUntil !== "undefined") rNext.discountedUntil = dateOrNull(rBody.discountedUntil);
      if(shared && rNext.discPerc>0 && !(rCur.discPerc>0)) rNext.discountedUntil=body.sharedUntil;
      if(typeof rBody.sub !== "undefined") rNext.sub = strOr(rBody.sub, rCur.sub || "") || "";
      if(typeof rBody.ru !== "undefined"){
        try{ rNext.ru = normalizeRuVal(rBody.ru); }catch(_e){ rNext.ru = normalizeRuVal(rCur.ru || "none"); }
      }else if(typeof rCur.ru !== "undefined"){
        try{ rNext.ru = normalizeRuVal(rCur.ru); }catch(_e){}
      }
      next.regions[code] = Object.assign(rCur,rNext);
    };
    updRegion("TR");
    updRegion("UA");
    updRegion("PL");
    updRegion("IN");
    updRegion("US");
    if(shared && body.sharedUntil!==(body.saleGroup||null)){
      for(const code of group){
        const reg=next.regions[code];
        if(reg?.discPerc>0)calendar.setEnd(reg,'discountedUntil',body.sharedUntil);
      }
    }

    // Ensure required region shape exists
    if(!next.regions.TR) next.regions.TR = { discPerc:0, discountedUntil:null, salePrice:0, ru:"none", sub:"" };
    if(!next.regions.UA) next.regions.UA = { discPerc:0, discountedUntil:null, salePrice:0, ru:"none", sub:"" };
    if(!next.regions.PL) next.regions.PL = { discPerc:0, discountedUntil:null, salePrice:0, ru:"none", sub:"" };
    if(!next.regions.IN) next.regions.IN = { discPerc:0, discountedUntil:null, salePrice:0, ru:"none", sub:"" };

    // Normalize RU values
    try{ next.regions.TR.ru = normalizeRuVal(next.regions.TR.ru); }catch(_e){}
    try{ next.regions.UA.ru = normalizeRuVal(next.regions.UA.ru); }catch(_e){}
    try{ next.regions.PL.ru = normalizeRuVal(next.regions.PL.ru || next.regions.TR.ru); }catch(_e){}
    try{ next.regions.IN.ru = normalizeRuVal(next.regions.IN.ru || next.regions.TR.ru); }catch(_e){}
    if(typeof next.regions.TR.sub !== "string") next.regions.TR.sub = next.regions.TR.sub ? String(next.regions.TR.sub) : "";
    if(typeof next.regions.UA.sub !== "string") next.regions.UA.sub = next.regions.UA.sub ? String(next.regions.UA.sub) : "";
    if(typeof next.regions.PL.sub !== "string") next.regions.PL.sub = next.regions.PL.sub ? String(next.regions.PL.sub) : "";
    if(typeof next.regions.IN.sub !== "string") next.regions.IN.sub = next.regions.IN.sub ? String(next.regions.IN.sub) : "";

    // Подписка единая (TR=UA=PL=IN)
    next.regions.UA.sub = next.regions.TR.sub;
    next.regions.PL.sub = next.regions.TR.sub;
    next.regions.IN.sub = next.regions.TR.sub;

    // Basic safety: id stays immutable
    next.id = cur.id;

    saveEaChanges(next,body.eaChanges);
    items[idx] = next;
    commitItemEdit(GAMES_PATH, items, idx);
    res.json({ ok:true, item: next });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});

app.post("/api/admin/games/:id/fill-missing-media", requireAdmin, async (req,res)=>{
  try{
    const id=String(req.params.id||'').trim();
    const doc=readJson(GAMES_PATH,{updatedAt:null,items:[]});
    const items=Array.isArray(doc.items)?doc.items:[];
    const idx=items.findIndex(x=>String(x.id)===id);
    if(idx<0) return res.status(404).json({ok:false,error:'not_found'});
    const before=JSON.stringify(items[idx].mediaGallery||[]);
    const next=Object.assign({},items[idx]);
    const freshMedia=await fetchPsMediaForGame(items[idx]);
    if(freshMedia.length) next.mediaGallery=limitMediaGallery(freshMedia);
    items[idx]=next;
    writeJson(GAMES_PATH,{updatedAt:new Date().toISOString(),items});
    return res.json({ok:true,changed:before!==JSON.stringify(next.mediaGallery||[]),item:next});
  }catch(e){ return res.status(500).json({ok:false,error:String(e&&e.message||e)}); }
});

// Admin: delete games by discount date (yyyy-mm-dd) or "none" for empty dates
app.delete("/api/admin/games/by-discount-date", requireAdmin, (req, res) => {
  try{
    const dateRaw = String(req.query.date || "").trim();
    if(!dateRaw) return res.status(400).json({ ok:false, error:"date_required" });

    const kind=String(req.query.kind||'game');
    if(!['game','addon'].includes(kind)) return res.status(400).json({ok:false,error:'bad_kind'});
    const wantNone = dateRaw.toLowerCase() === "none";
    const date = wantNone ? null : dateRaw;
    if(!wantNone && !/^\d{4}-\d{2}-\d{2}$/.test(date)){
      return res.status(400).json({ ok:false, error:"bad_date" });
    }

    const doc = readJson(GAMES_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items : [];

    const keep = [];
    const removed = [];
    for(const g of items){
      if(discountIsAddon(g)!==(kind==='addon')){keep.push(g);continue;}
      const dates=discountGroups(g);
      if(!dates.has(date)){keep.push(g);continue}
      removed.push(g);
      if(dates.size>1){
        for(const region of dates.get(date))Object.assign(g.regions[region],{salePrice:0,discPerc:0,discountedUntil:null});
        keep.push(g);
      }
    }

    keep.forEach((g, idx)=>{ g.popRank = idx+1; });
    writeJson(GAMES_PATH, { updatedAt: new Date().toISOString(), items: keep });

    res.json({ ok:true, removed: removed.length, count: keep.length });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});
app.delete("/api/admin/games/:id", requireAdmin, (req, res) => {
  try{
    const id = String(req.params.id || "").trim();
    if(!id) return res.status(400).json({ ok:false, error:"id_required" });
    const doc = readJson(GAMES_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items : [];
    const next = items.filter(g => String(g.id) !== id);
    if(next.length === items.length) return res.status(404).json({ ok:false, error:"not_found" });
    next.forEach((g, idx)=>{ g.popRank = idx+1; });
    writeJson(GAMES_PATH, { updatedAt: new Date().toISOString(), items: next });
    res.json({ ok:true, count: next.length });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});

app.delete("/api/admin/games", requireAdmin, (req, res) => {
  try{
    writeJson(GAMES_PATH, { updatedAt: new Date().toISOString(), items: [] });
    res.json({ ok:true });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});

// Admin: list/add/update/delete ALL GAMES (library without discounts)

app.post("/api/admin/allgames/update-pl-in-prices", requireAdmin, async (req, res) => {
  try{
    const stats = await updatePlInRegularPricesForAllGames();
    res.json({ ok:true, stats });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e && e.message || e) });
  }
});

app.post("/api/admin/newreleases/update-pl-in-prices", requireAdmin, async (req, res) => {
  try{
    const stats = await updatePlInRegularPricesForNewReleases();
    res.json({ ok:true, stats });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e && e.message || e) });
  }
});

app.post("/api/admin/preorders/update-pl-in-prices", requireAdmin, async (req, res) => {
  try{
    const stats = await updatePlInRegularPricesForPreorders();
    res.json({ ok:true, stats });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e && e.message || e) });
  }
});

app.post("/api/admin/prices/update-pl", requireAdmin, async (req, res) => {
  try{
    const stats = await updateRegularPricesForRegion('PL');
    res.json({ ok:true, stats });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e && e.message || e) });
  }
});

app.post("/api/admin/prices/update-in", requireAdmin, async (req, res) => {
  try{
    const stats = await updateRegularPricesForRegion('IN');
    res.json({ ok:true, stats });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e && e.message || e) });
  }
});

app.get("/api/admin/allgames/list", requireAdmin, (req, res) => {
  const doc = readJsonCachedPublic(ALL_GAMES_PATH, { updatedAt:null, items:[] });
  const items = Array.isArray(doc.items) ? doc.items : [];
  catalogIO.sendList(res, {
    updatedAt: doc.updatedAt || null,
    items:items.map(g=>({id:g.id,name:g.name,edition:g.edition,platform:g.platform,productIds:g.productIds,isAddon:addon(g),eaRegions:eaStatus(g)}))
  });

});

// Admin: refresh "Новинки" manually. This is the only PS Store request path for new releases.
app.get("/api/admin/newreleases/status", requireAdmin, (req, res) => {
  pruneExpiredNewReleases();
  const c = readNewReleasesDoc();
  res.json({ ok:true, updatedAt: c.updatedAt || null, count: Array.isArray(c.items) ? c.items.length : 0, locale: "local-json" });
});
app.post("/api/admin/newreleases/refresh", requireAdmin, async (req, res) => {
  try{
    const c = await refreshPsNewReleasesCache('en-tr', { pages: 12, timeoutMs: 8000 });
    const order = Array.isArray(c.order) ? c.order : [];
    const orderRank = new Map();
    for(let i=0;i<order.length;i++) orderRank.set(String(order[i]), i+1);

    const allDoc = readJson(ALL_GAMES_PATH, { updatedAt:null, items:[] });
    const allItems = Array.isArray(allDoc.items) ? allDoc.items : [];
    const psItems = allItems
      .filter(g => {
        const cid = String(g && g.conceptId || "").trim();
        return cid && orderRank.has(cid);
      })
      .map(g => Object.assign({}, g, { _newReleaseRank: orderRank.get(String(g.conceptId).trim()) || 999999 }))
      .sort((a,b)=> (Number(a._newReleaseRank||999999)-Number(b._newReleaseRank||999999)) || String(a.name||"").localeCompare(String(b.name||"")));

    // Keep active released preorders too, so manual PS refresh does not remove them before their 1-month window ends.
    const existing = readNewReleasesDoc().items.filter(g => g && g.releaseDate && isActiveNewReleaseByReleaseDate(g.releaseDate));
    const seen = new Set();
    const items = [];
    for(const g of psItems.concat(existing)){
      const id = String(g && g.id || '').trim();
      if(!id || seen.has(id)) continue;
      seen.add(id);
      items.push(g);
    }

    writeJson(NEW_RELEASES_PATH, { updatedAt: new Date().toISOString(), items });
    res.json({ ok:true, updatedAt: new Date().toISOString(), count: items.length });
  }catch(e){
    res.status(500).json({ ok:false, error: String(e) });
  }
});


// Admin: refresh discounts list from PS Store TR discounts category
app.post("/api/admin/discounts/refresh_from_ps", requireAdmin, async (req, res) => {
  try{
    const pages = Number(req.body && req.body.pages) || 25;
    const timeoutMs = Number(req.body && req.body.timeoutMs) || 10000;

    const baseDoc = readJson(ALL_GAMES_PATH, { updatedAt:null, items:[] });
    const baseItems = Array.isArray(baseDoc.items) ? baseDoc.items : [];

    // First clean local expired discounts. This must happen before any PS Store requests:
    // if Sony blocks scraping or returns 0 items, expired discounts still disappear locally.
    const localDiscounts = pruneExpiredDiscountItems();
    const activeExistingItems = localDiscounts.activeItems;
    const activeProductIds = localDiscounts.activeProductIds;
    const baseItemsToCheck = baseItems.filter(g => !hasActiveDiscountForAnyTrProduct(g, activeProductIds));

    const byTrPid = new Map();
    for(const g of baseItems){
      for(const pid of collectTrProductIdsFromGame(g)){
        if(pid && !byTrPid.has(pid)) byTrPid.set(pid, g);
      }
    }

    const discountsFromCategory = await scrapeTrDiscountCategory({ pages, timeoutMs });
    // Check every exact TR Product ID from our own library.
    // The library can be larger than the old hard limit of 1200 items, which meant
    // games after that point were never checked directly and their discounts could be missed.
    const knownTrProductCount = (() => {
      const ids = new Set();
      for(const g of baseItemsToCheck){
        for(const pid of collectTrProductIdsFromGame(g)) ids.add(String(pid).toUpperCase().trim());
      }
      return ids.size;
    })();
    const discountsFromKnownProducts = await scrapeKnownTrProductDiscounts(baseItemsToCheck, {
      timeoutMs: Math.min(Math.max(3000, timeoutMs), 8000),
      concurrency: Number(req.body && req.body.extraConcurrency) || 6,
      maxProducts: Number(req.body && req.body.extraMaxProducts) || Math.max(1, Math.min(3000, knownTrProductCount))
    });
    const discounts = mergeDiscountListsExact([discountsFromCategory, discountsFromKnownProducts]);

    // Safety: never wipe existing скидки if scraping failed / returned nothing.
    // PS Store иногда блокирует requests (Cloudflare / captcha) и тогда "0" — это не "скидок нет".
    if(!Array.isArray(discounts) || discounts.length === 0){
      if(localDiscounts.removedExpired > 0){
        writeJson(GAMES_PATH, { updatedAt: new Date().toISOString(), items: activeExistingItems });
      }
      return res.status(502).json({
        ok:false,
        error:"scrape_empty",
        cleanedExpired: localDiscounts.removedExpired,
        keptActive: activeExistingItems.length,
        skippedActiveKnownProducts: baseItems.length - baseItemsToCheck.length,
        hint:"PS Store вернул 0 товаров (возможна блокировка). Истёкшие локальные скидки удалены, активные сохранены."
      });
    }

    const matched = [];
    const missing = [];

    for(const d of discounts){
      const key = String(d.productId||"").toUpperCase().trim();
      const base = byTrPid.get(key);
      if(!base){
        missing.push(key);
        continue;
      }

      const trBasePrice = base?.regions?.TR ? Number(base.regions.TR.salePrice || 0) : 0;
      const trDiscountPrice = Number(d.trDiscountPrice || 0);
      // A version is discounted only if THIS exact version has a real sale price,
      // an end date, and the sale price is lower than its own regular TR price.
      if(!d.discountedUntil || !Number.isFinite(trBasePrice) || trBasePrice <= 0 || !Number.isFinite(trDiscountPrice) || trDiscountPrice <= 0 || trDiscountPrice >= trBasePrice){
        continue;
      }
      const exactDiscPerc = computeDiscountPercentFromPrices(trBasePrice, trDiscountPrice);
      if(!(exactDiscPerc > 0)) continue;
      const uaBasePrice = base?.regions?.UA ? Number(base.regions.UA.salePrice || 0) : 0;
      const trBaseRu = base?.regions?.TR ? normalizeRuVal(base.regions.TR.ru) : "none";
      const uaBaseRu = base?.regions?.UA ? normalizeRuVal(base.regions.UA.ru) : "none";
      const sub = (base?.regions?.TR?.sub) ? String(base.regions.TR.sub) : (base?.regions?.UA?.sub ? String(base.regions.UA.sub) : "");

      matched.push({
        id: String(base.id),
        name: String(base.name),
        cover: base.cover ? String(base.cover) : null,
        platform: base.platform ? String(base.platform) : "PS4 / PS5",
        edition: base.edition ? String(base.edition) : null,
        vrSupport: gameVr(base),
        psProductType: addon(base) ? 'addon' : (base.psProductType || 'edition'),
        conceptId: base.conceptId ? String(base.conceptId) : null,
        productIds: base.productIds && typeof base.productIds === "object" ? base.productIds : null,
        popRank: Number.isFinite(base.popRank) ? base.popRank : 1000000000,
        regions: {
          TR: {
            salePrice: Number(d.trDiscountPrice || 0),
            discPerc: exactDiscPerc,
            discountedUntil: d.discountedUntil || null,
            ru: trBaseRu,
            sub
          },
          UA: {
            salePrice: computeDiscountedPrice(uaBasePrice, exactDiscPerc),
            discPerc: exactDiscPerc,
            discountedUntil: d.discountedUntil || null,
            ru: uaBaseRu,
            sub
          }
        }
      });
    }

    const browseRankInfo = await rebuildPsBrowseRankCacheForTargets(matched, PS_BROWSE_CANONICAL_LOCALE, {
      maxPages: Number(req.body && (req.body.browsePages || req.body.rankPages)) || 420,
      timeoutMs: Math.min(Math.max(3000, timeoutMs), 8000)
    });
    const browseRankedMatched = applyBrowseRanksToItems(matched, browseRankInfo.cache);

    matched.sort((a,b)=> (Number(a.popRank||0) - Number(b.popRank||0)) || String(a.name||"").localeCompare(String(b.name||"")));

    // Safety: if nothing matched our local library, keep active local discounts and only remove expired ones.
    if(matched.length === 0){
      if(localDiscounts.removedExpired > 0){
        writeJson(GAMES_PATH, { updatedAt: new Date().toISOString(), items: activeExistingItems });
      }
      return res.status(502).json({
        ok:false,
        error:"no_matches",
        scraped: discounts.length,
        scrapedFromCategory: discountsFromCategory.length,
        scrapedFromKnownProducts: discountsFromKnownProducts.length,
        knownProductsCheckedTarget: knownTrProductCount,
        cleanedExpired: localDiscounts.removedExpired,
        keptActive: activeExistingItems.length,
        skippedActiveKnownProducts: baseItems.length - baseItemsToCheck.length,
        missingInAllGames: missing.length,
        missingSample: missing.slice(0, 20),
        hint:"Скидки нашли, но ни одна не совпала с твоей базой all_games.json. Истёкшие локальные скидки удалены, активные сохранены."
      });
    }

    const finalItems = mergeDiscountItemsById(activeExistingItems, matched);
    applyBrowseRanksToItems(finalItems, browseRankInfo.cache);
    finalItems.sort((a,b)=> (Number(a.popRank||0) - Number(b.popRank||0)) || String(a.name||"").localeCompare(String(b.name||"")));
    writeJson(GAMES_PATH, { updatedAt: new Date().toISOString(), items: finalItems });

    res.json({
      ok:true,
      scraped: discounts.length,
      scrapedFromCategory: discountsFromCategory.length,
      scrapedFromKnownProducts: discountsFromKnownProducts.length,
      knownProductsCheckedTarget: knownTrProductCount,
      cleanedExpired: localDiscounts.removedExpired,
      keptActive: activeExistingItems.length,
      skippedActiveKnownProducts: baseItems.length - baseItemsToCheck.length,
      addedOrUpdated: matched.length,
      browseRanked: browseRankedMatched,
      browseRankPagesFetched: browseRankInfo.fetchedPages,
      browseRankEntriesFetched: browseRankInfo.entriesTotal,
      totalDiscounts: finalItems.length,
      missingInAllGames: missing.length,
      missingSample: missing.slice(0, 20)
    });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});



// Admin: fetch one Russian description from PS Store UA region.
app.post("/api/admin/description/fetch", requireAdmin, async (req, res) => {
  try{
    const body = req.body || {};
    const id = String(body.productId || body.uaProductId || body.conceptId || '').trim();
    if(!id) return res.status(400).json({ ok:false, error:'product_or_concept_id_required' });
    const description = await fetchGameDescriptionFromPs(id);
    res.json({ ok:true, description });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});

// Admin: clean descriptions polluted by PS page/footer/cookie dumps.
app.post("/api/admin/descriptions/clean", requireAdmin, (req, res) => {
  try{
    const files = [ALL_GAMES_PATH, PREORDERS_PATH, GAMES_PATH];
    let cleaned = 0, total = 0;
    for(const file of files){
      const doc = readJson(file, { updatedAt:null, items:[] });
      const items = Array.isArray(doc.items) ? doc.items : [];
      for(const g of items){
        total++;
        if(g && g.description && !hasUsableDescription(g)){
          g.description = '';
          cleaned++;
        }
      }
      writeJson(file, { updatedAt: new Date().toISOString(), items });
    }
    res.json({ ok:true, total, cleaned });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});

// Admin: backfill missing Russian descriptions.
// Resumable batch: each click processes the next 50 games and stores the cursor.
app.post("/api/admin/descriptions/backfill", requireAdmin, async (req, res) => {
  try{
    const body = req.body || {};
    const batchSize = Math.max(1, Math.min(100, Number(body.limit || body.batchSize || 50)));
    const concurrency = Math.max(1, Math.min(50, Number(body.concurrency || 50)));
    const force = !!body.force;
    const reset = !!body.reset;
    const files = [
      { path: ALL_GAMES_PATH, name: 'all_games' },
      { path: PREORDERS_PATH, name: 'preorders' },
      { path: GAMES_PATH, name: 'games' },
    ];

    let state = reset ? null : readJson(DESCRIPTION_BACKFILL_STATE_PATH, null);
    if(!state || typeof state !== 'object') state = { fileIndex: 0, itemIndex: 0, completedCycles: 0 };
    state.fileIndex = Math.max(0, Math.min(files.length - 1, Number(state.fileIndex || 0)));
    state.itemIndex = Math.max(0, Number(state.itemIndex || 0));

    let total = 0, skipped = 0, checked = 0, updated = 0, failed = 0, cleaned = 0;
    const errors = [];
    const docs = files.map(f => {
      const doc = readJson(f.path, { updatedAt:null, items:[] });
      const items = Array.isArray(doc.items) ? doc.items : [];
      total += items.length;
      return { ...f, doc, items, changed:false };
    });

    const targets = [];
    let scans = 0;
    const maxScans = Math.max(1, total) + files.length;
    let fileIndex = state.fileIndex;
    let itemIndex = state.itemIndex;

    while(targets.length < batchSize && scans < maxScans){
      const d = docs[fileIndex];
      if(!d || !d.items.length || itemIndex >= d.items.length){
        fileIndex = (fileIndex + 1) % docs.length;
        itemIndex = 0;
        scans++;
        continue;
      }
      const g = d.items[itemIndex];
      const currentIndex = itemIndex;
      itemIndex++;
      scans++;
      if(!g) continue;
      if(g.description && !hasUsableDescription(g)){
        g.description = '';
        d.changed = true;
        cleaned++;
      }
      if(!force && hasUsableDescription(g)){ skipped++; continue; }
      const pid = pickUaProductId(g) || String(g.conceptId || '').trim();
      if(!pid){ failed++; continue; }
      targets.push({ d, g, pid, index: currentIndex });
    }

    let next = 0;
    const worker = async ()=>{
      while(true){
        const cur = targets[next++];
        if(!cur) return;
        checked++;
        try{
          const desc = await fetchGameDescriptionFromPs(cur.pid);
          if(desc && isGoodPsDescription(desc)){
            cur.g.description = cleanPsDescriptionText(desc);
            cur.d.changed = true;
            updated++;
          }else{
            failed++;
          }
        }catch(e){
          failed++;
          if(errors.length < 20) errors.push(`${cur.pid}: ${String(e)}`);
        }
      }
    };
    await Promise.all(Array.from({length: Math.min(concurrency, targets.length || 1)}, worker));

    for(const d of docs){
      if(d.changed) writeJson(d.path, { updatedAt: new Date().toISOString(), items: d.items });
    }

    const remaining = docs.reduce((sum, d)=> sum + d.items.filter(g => {
      if(!g) return false;
      if(!force && hasUsableDescription(g)) return false;
      return !!(pickUaProductId(g) || String(g.conceptId || '').trim());
    }).length, 0);

    if(targets.length === 0 || remaining === 0){
      state = { fileIndex: 0, itemIndex: 0, completedCycles: Number(state.completedCycles || 0) + 1, updatedAt: new Date().toISOString() };
    }else{
      state = { fileIndex, itemIndex, completedCycles: Number(state.completedCycles || 0), updatedAt: new Date().toISOString() };
    }
    writeJson(DESCRIPTION_BACKFILL_STATE_PATH, state);

    const currentFile = docs[state.fileIndex] ? docs[state.fileIndex].name : docs[0].name;
    res.json({ ok:true, mode:'resumable_batch', batchSize, total, skipped, cleaned, checked, updated, failed, remaining, concurrency, nextFile: currentFile, nextIndex: state.itemIndex, completedCycles: state.completedCycles, errors });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});

// Admin: backfill conceptId for already added items in "Всё игры" (uses stored productIds)
app.post("/api/admin/allgames/backfill_conceptid", requireAdmin, async (req, res) => {
  try{
    const doc = readJson(ALL_GAMES_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items : [];

    const targets = items.filter(g => !String(g.conceptId||"").trim());
    const max = Math.max(1, Math.min(targets.length, Number(req.body && req.body.limit || 9999)));
    const concurrency = Math.max(1, Math.min(4, Number(req.body && req.body.concurrency || 2)));

    let updated = 0, failed = 0;
    const errs = [];

    const pickPid = (g)=>{
      const tr = g?.productIds?.TR ? String(g.productIds.TR) : "";
      const ua = g?.productIds?.UA ? String(g.productIds.UA) : "";
      return tr || ua || String(g.id||"");
    };

    const queue = targets.slice(0, max).map(g => ({ g, pid: pickPid(g) }));
    let idx = 0;

    const worker = async ()=>{
      while(true){
        const cur = queue[idx++];
        if(!cur) return;
        const pid = String(cur.pid||"").trim();
        if(!pid) { failed++; continue; }
        const url = `https://store.playstation.com/en-tr/product/${pid}`;
        try{
          const html = await fetchText(url, { acceptLanguage: "en-TR,en;q=0.9,tr-TR;q=0.8", timeoutMs: 8000 });
          const cid = extractConceptIdFromProductHtml(html, pid);
          if(cid){
            cur.g.conceptId = String(cid);
            updated++;
          }else{
            failed++;
          }
        }catch(e){
          failed++;
          if(errs.length < 10) errs.push(String(e));
        }
      }
    };

    await Promise.all(Array.from({length:concurrency}, worker));

    writeJson(ALL_GAMES_PATH, { updatedAt: new Date().toISOString(), items });
    res.json({ ok:true, updated, failed, total: items.length, errors: errs });
  }catch(e){
    res.status(500).json({ ok:false, error: String(e) });
  }
});

// Admin: backfill conceptId for already added items in "Предзаказы" (uses stored productIds)
app.post("/api/admin/preorders/backfill_conceptid", requireAdmin, async (req, res) => {
  try{
    const doc = readJson(PREORDERS_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items : [];

    const targets = items.filter(g => !String(g.conceptId||"").trim());
    const max = Math.max(1, Math.min(targets.length, Number(req.body && req.body.limit || 9999)));
    const concurrency = Math.max(1, Math.min(4, Number(req.body && req.body.concurrency || 2)));

    let updated = 0, failed = 0;
    const errs = [];

    const pickPid = (g)=>{
      const tr = g?.productIds?.TR ? String(g.productIds.TR) : "";
      const ua = g?.productIds?.UA ? String(g.productIds.UA) : "";
      return tr || ua || String(g.id||"");
    };

    const queue = targets.slice(0, max).map(g => ({ g, pid: pickPid(g) }));
    let idx = 0;

    const worker = async ()=>{
      while(true){
        const cur = queue[idx++];
        if(!cur) return;
        const pid = String(cur.pid||"").trim();
        if(!pid) { failed++; continue; }
        const url = `https://store.playstation.com/en-tr/product/${pid}`;
        try{
          const html = await fetchText(url, { acceptLanguage: "en-TR,en;q=0.9,tr-TR;q=0.8", timeoutMs: 8000 });
          const cid = extractConceptIdFromProductHtml(html, pid);
          if(cid){
            cur.g.conceptId = String(cid);
            updated++;
          }else{
            failed++;
          }
        }catch(e){
          failed++;
          if(errs.length < 10) errs.push(String(e));
        }
      }
    };

    await Promise.all(Array.from({length:concurrency}, worker));
    writeJson(PREORDERS_PATH, { updatedAt: new Date().toISOString(), items });
    res.json({ ok:true, updated, failed, total: items.length, errors: errs });
  }catch(e){
    res.status(500).json({ ok:false, error: String(e) });
  }
});


// Admin: backfill missing genres by conceptId. Reuses one PS Store request per conceptId.
app.post("/api/admin/genres/backfill", requireAdmin, async (req, res) => {
  try{
    const files = [
      { path: ALL_GAMES_PATH, name: 'all_games' },
      { path: PREORDERS_PATH, name: 'preorders' },
      { path: GAMES_PATH, name: 'games' },
    ];
    const concurrency = Math.max(1, Math.min(4, Number(req.body && req.body.concurrency || 2)));
    const maxConcepts = Math.max(1, Math.min(9999, Number(req.body && req.body.limit || 9999)));
    const cacheVersion = 'all-psstore-real-genres-v12';
    let cacheDoc = readJson(GENRE_BACKFILL_CACHE_PATH, { version: cacheVersion, items: {} });
    if(!cacheDoc || cacheDoc.version !== cacheVersion || !cacheDoc.items || typeof cacheDoc.items !== 'object'){
      cacheDoc = { version: cacheVersion, updatedAt: null, items: {} };
    }
    const docs = files.map(f => {
      const doc = readJson(f.path, { updatedAt:null, items:[] });
      return { ...f, doc, items: Array.isArray(doc.items) ? doc.items : [], changed:false };
    });

    // Сначала чистим мусорные/не русскоязычные значения жанров.
    let cleaned = 0;
    for(const d of docs){
      for(const g of d.items){
        if(!g || typeof g.genres === 'undefined') continue;
        const before = String(g.genres || '');
        const after = normalizeGenres(before);
        if(before !== after){
          g.genres = after;
          d.changed = true;
          cleaned++;
        }
      }
    }

    const genresByConcept = new Map();
    for(const [cid, genres] of Object.entries(cacheDoc.items || {})){
      const normalized = normalizeGenres(genres || '');
      if(cid && normalized) genresByConcept.set(String(cid), normalized);
    }

    // Новый кэш v11 считается источником истины. Он нужен, чтобы перезаписать старые
    // ошибочные жанры один раз, а при следующих нажатиях не грузить PS Store заново.
    let propagated = 0;
    const applyGenres = (cid, genres, overwrite=false)=>{
      for(const d of docs){
        for(const g of d.items){
          if(String(g && g.conceptId || '').trim() !== cid) continue;
          const current = normalizeGenres(g.genres || '');
          if(!overwrite && current) continue;
          if(current === genres) continue;
          g.genres = genres;
          d.changed = true;
          propagated++;
        }
      }
    };
    for(const [cid, genres] of genresByConcept.entries()) applyGenres(cid, genres, true);

    const concepts = [];
    const seen = new Set();
    for(const d of docs){
      for(const g of d.items){
        const cid = String(g && g.conceptId || '').trim();
        if(!cid || seen.has(cid)) continue;
        seen.add(cid);
        // Если conceptId уже есть в кэше v11 — повторно PS Store не трогаем.
        if(genresByConcept.has(cid)) continue;
        concepts.push({ cid, game: g });
        if(concepts.length >= maxConcepts) break;
      }
      if(concepts.length >= maxConcepts) break;
    }

    let fetched = 0, updated = 0, failed = 0;
    const errors = [];
    let cacheChanged = false;
    let idx = 0;
    const writeFetchedGenres = (cid, genres)=>{
      cacheDoc.items[cid] = genres;
      cacheChanged = true;
      for(const d of docs){
        for(const g of d.items){
          if(String(g && g.conceptId || '').trim() !== cid) continue;
          const current = normalizeGenres(g.genres || '');
          if(current === genres) continue;
          g.genres = genres;
          d.changed = true;
          updated++;
        }
      }
    };
    const worker = async ()=>{
      while(true){
        const entry = concepts[idx++];
        if(!entry) return;
        const cid = entry.cid;
        fetched++;
        try{
          const genres = await fetchGameGenresFromPsConcept(cid, entry.game);
          if(genres){
            genresByConcept.set(cid, genres);
            writeFetchedGenres(cid, genres);
          }else{
            failed++;
            if(errors.length < 10) errors.push(`${cid}: genres_not_found (${(entry.game && (entry.game.id || (entry.game.productIds && (entry.game.productIds.UA || entry.game.productIds.TR)))) || 'no_product_id'})`);
          }
        }catch(e){
          failed++;
          if(errors.length < 10) errors.push(`${cid}: ${String(e && e.message || e)}`);
        }
      }
    };
    await Promise.all(Array.from({length: Math.min(concurrency, concepts.length || 1)}, worker));
    for(const d of docs){
      if(d.changed) writeJson(d.path, { updatedAt: new Date().toISOString(), items: d.items });
    }
    if(cacheChanged){
      cacheDoc.version = cacheVersion;
      cacheDoc.updatedAt = new Date().toISOString();
      writeJson(GENRE_BACKFILL_CACHE_PATH, cacheDoc);
    }
    const remaining = docs.reduce((sum, d)=> sum + d.items.filter(g => String(g && g.conceptId || '').trim() && !normalizeGenres(g && g.genres || '')).length, 0);
    res.json({ ok:true, fetched, updated, propagated, cleaned, failed, remaining, cachedConcepts: Object.keys(cacheDoc.items || {}).length, errors });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});

// Public: list ALL GAMES (library without discounts)

app.get("/api/subgames", async (req, res) => {
  try {
    const store = readStore();
    const region = String(req.query.region || "TR").toUpperCase();
    if(req.query.productType==='addon') return res.json({region,page:1,perPage:24,total:0,items:[]});
    const sub = String(req.query.sub || "").trim().toLowerCase();

    const doc = readJsonCachedPublic(ALL_GAMES_PATH, { updatedAt:null, items:[] });
    let all = (Array.isArray(doc.items) ? doc.items : []).filter(gameOnly);

    if(sub){
      all = all.filter(g => {
        const reg = g.regions && g.regions[region];
        const primary = String(reg?.sub || "").trim().toLowerCase();
        if(primary === sub) return true;
        // A manual selection takes precedence over an outdated list of memberships.
        const plans = reg?.subscriptions;
        return Array.isArray(plans) && plans[0] === primary && plans.includes(sub);
      });
    }

    const rules = store.rates[region] || [];
    const step = store.settings.roundStep || 50;

    const items = all.map(g => {
      const reg = (g.regions && g.regions[region]) ? g.regions[region] : null;
      const storePrice = currentStorePrice(reg);
      const rub = calcRegionRub(store, region, storePrice);

      return {
        conceptId:g.conceptId,
        id: g.id,
        name: g.name,
        edition: englishEdition(g),
        platform: g.platform || "PS4 / PS5",
        cover: g.cover || "",
        finalPriceRub: rub,
        ...memberPrice(g,region,storePrice,store,0),
        sub: (reg && reg.sub) || "",
        regions: g.regions || {},
      };
    });

    const ranks=regionalOrder.load(region,"browse").ranks;
    items.sort((a,b)=>rankOf(ranks,a,region)-rankOf(ranks,b,region));
    res.json({ ok:true, items });
  } catch (e) {
    res.status(500).json({ ok:false, error:String(e && e.message || e) });
  }
});



function buildNewReleaseKeySet(){
  const sig = publicDataSignature([NEW_RELEASES_PATH]);
  if(buildNewReleaseKeySet._cache && buildNewReleaseKeySet._cache.sig === sig) return buildNewReleaseKeySet._cache.value;
  const doc = readJsonCachedPublic(NEW_RELEASES_PATH, {items:[]});
  const items = Array.isArray(doc.items) ? doc.items : [];
  const set = new Set();
  for(const g of items){
    if(g && g.id) set.add('id:'+String(g.id));
    if(g && g.conceptId) set.add('concept:'+String(g.conceptId));
    if(g && g.name) set.add('name:'+normText(String(g.name))+'|'+normText(String(g.edition||'')));
  }
  buildNewReleaseKeySet._cache = {sig, value:set};
  return set;
}
function isGameInNewReleases(g, keySet, conceptIndex){
  if(!g || !keySet) return false;
  if(g.id && keySet.has('id:'+String(g.id))) return true;
  const cid = String(g.conceptId || conceptForGame(g, conceptIndex) || '').trim();
  if(cid && keySet.has('concept:'+cid)) return true;
  return !!(g.name && keySet.has('name:'+normText(String(g.name))+'|'+normText(String(g.edition||''))));
}

function buildPublicAllGamesItems(region, cardsOnly=false){
  const store = readStore();
  const R = String(region || "TR").toUpperCase();
  const doc = readJsonCachedPublic(ALL_GAMES_PATH, { updatedAt:null, items:[] });
  const all = (Array.isArray(doc.items) ? doc.items : []).filter(gameOnly);
  const rules = store.rates[R] || [];
  const step = store.settings.roundStep || 50;
  const discountsIndex = readActiveDiscountsIndex();
  const descIndex = cardsOnly ? null : buildDescriptionIndex();
  const conceptIndex = buildConceptIndex();
  const newReleaseKeys = buildNewReleaseKeySet();

  let computed = all.map(g => {
    const reg = (g.regions && g.regions[R]) ? g.regions[R] : null;
    const baseStorePrice = currentStorePrice(reg);
    if(!Number.isFinite(baseStorePrice) || baseStorePrice <= 0) return null;

    const dg = (g.id && discountsIndex.byId.get(String(g.id))) || null;
    let discPerc = 0;
    let discountedUntil = null;
    let storePrice = baseStorePrice;
    if(dg && dg.regions && dg.regions[R] && isDiscountActiveForRegion(dg.regions[R])){
      const dreg = dg.regions[R];
      discPerc = Number(dreg.discPerc || 0) || 0;
      discountedUntil = dreg.discountedUntil || null;
      const dPrice = Number(dreg.salePrice || 0);
      if(Number.isFinite(dPrice) && dPrice > 0){
        storePrice = dPrice;
      }else if(discPerc > 0){
        storePrice = Math.max(0, baseStorePrice * (1 - (discPerc/100)));
      }
    }

    const rub = calcRegionRub(store, R, storePrice);
    const anySub = g.regions?.[R]?.sub || "";

    return {
      vrSupport: gameVr(g),
      id: g.id,
      name: g.name,
      edition: englishEdition(g),
      ru: gameRuStatus(g, (typeof R !== 'undefined' ? R : (typeof region !== 'undefined' ? region : 'TR'))),
      sub: anySub,
      platform: g.platform || "PS4 / PS5",
      players: g.players || null,
      size: g.size || null,
      rating: (typeof g.rating !== "undefined" ? g.rating : null),
      cover: g.cover || "",
      description: cardsOnly ? '' : descriptionForPublicGame(g, descIndex),
      discPerc,
      discountedUntil,
      storePrice,
      finalPriceRub: rub,
        ...memberPrice(g,R,storePrice,store,discPerc),
      oldPriceRub: (discPerc > 0 ? calcRegionRub(store, R, baseStorePrice) : 0),
      conceptId: conceptForGame(g, conceptIndex),
      popRank: g.popRank || 999999,
      isNewRelease: isGameInNewReleases(g, newReleaseKeys, conceptIndex)
    };
  }).filter(Boolean);

  if (!cardsOnly) attachPublicEditions(computed);

  const isStandardEdition = (it)=> String((it && it.edition) || "").trim().toLowerCase() === "standard edition";
  const priceForBasePick = (it)=> {
    const n = Number(it && it.finalPriceRub);
    return Number.isFinite(n) ? n : 999999999;
  };
  const groups = new Map();
  for(let i=0;i<computed.length;i++){
    const it = computed[i];
    const key = String((it && it.conceptId) || "").trim();
    const g = groups.get(key) || { firstIndex:i, items:[] };
    g.items.push(it);
    groups.set(key, g);
  }
  return Array.from(groups.values()).sort((a,b)=> a.firstIndex - b.firstIndex).flatMap(g => {
    const items = g.items || [];
    if(items.length <= 1) return items;
    const standards = items.filter(isStandardEdition);
    if(standards.length) return standards;
    const cheapest = items.slice().sort((a,b)=>
      (priceForBasePick(a)-priceForBasePick(b)) ||
      String(a.name||"").localeCompare(String(b.name||""))
    )[0];
    return cheapest ? [cheapest] : [];
  }).filter(Boolean);
}

function buildPublicItemsFromDocForBestsellers(region, filePath, sourceTab, wanted=null, cardsOnly=!!wanted){
  const store = readStore();
  const R = String(region || "TR").toUpperCase();
  const doc = readJsonCachedPublic(filePath, { updatedAt:null, items:[] });
  const all = (Array.isArray(doc) ? doc : (Array.isArray(doc.items) ? doc.items : [])).filter(g=>gameOnly(g)&&(!wanted||wanted.has(g.id)||wanted.has(g.productIds?.[R])));
  const rules = store.rates[R] || [];
  const step = store.settings.roundStep || 50;
  const discountsIndex = readActiveDiscountsIndex();
  const descIndex = cardsOnly?null:buildDescriptionIndex();
  const conceptIndex = buildConceptIndex();
  const newReleaseKeys = buildNewReleaseKeySet();

  const computed = all.map(g => {
    const reg = (g.regions && g.regions[R]) ? g.regions[R] : null;
    const baseStorePrice = currentStorePrice(reg);
    if(!Number.isFinite(baseStorePrice) || baseStorePrice <= 0) return null;

    let discPerc = 0;
    let discountedUntil = null;
    let storePrice = baseStorePrice;
    if(sourceTab === "allgames"){
      const dg = (g.id && discountsIndex.byId.get(String(g.id))) || null;
      if(dg && dg.regions && dg.regions[R] && isDiscountActiveForRegion(dg.regions[R])){
        const dreg = dg.regions[R];
        discPerc = Number(dreg.discPerc || 0) || 0;
        discountedUntil = dreg.discountedUntil || null;
        const dPrice = Number(dreg.salePrice || 0);
        if(Number.isFinite(dPrice) && dPrice > 0){
          storePrice = dPrice;
        }else if(discPerc > 0){
          storePrice = Math.max(0, baseStorePrice * (1 - (discPerc/100)));
        }
      }
    }

    const rub = calcRegionRub(store, R, storePrice);
    const anySub = g.regions?.[R]?.sub || "";
    const cid = conceptForGame(g, conceptIndex);

    return {
      regionalId:g.productIds?.[R],
      vrSupport: gameVr(g),
      id: g.id,
      name: g.name,
      edition: englishEdition(g),
      ru: gameRuStatus(g, (typeof R !== 'undefined' ? R : (typeof region !== 'undefined' ? region : 'TR'))),
      sub: anySub,
      platform: g.platform || "PS4 / PS5",
      players: g.players || null,
      size: g.size || null,
      rating: (typeof g.rating !== "undefined" ? g.rating : null),
      cover: g.cover || "",
      description: cardsOnly?"":descriptionForPublicGame(g, descIndex),
      discPerc,
      discountedUntil,
      storePrice,
      finalPriceRub: rub,
        ...memberPrice(g,R,storePrice,store,discPerc),
      oldPriceRub: (discPerc > 0 ? calcRegionRub(store, R, baseStorePrice) : 0),
      conceptId: cid,
      popRank: g.popRank || 999999,
      releaseDate: g.releaseDate || null,
      isPreorder: sourceTab === "preorders" || isFutureReleaseDateYMD(g.releaseDate),
      isNewRelease: sourceTab === "new" || isGameInNewReleases(g, newReleaseKeys, conceptIndex),
      sourceTab
    };
  }).filter(Boolean);

  if(!cardsOnly)attachPublicEditions(computed);
  return computed;
}

app.get("/api/bestsellers", async (req, res) => {
  try{
    const region = String(req.query.region || "TR").toUpperCase();
    if(req.query.productType==='addon') return res.json({region,page:1,perPage:24,total:0,items:[]});
    const perPage=Math.max(1,Math.min(100,Number(req.query.perPage||req.query.limit||10)));
    const page=Math.max(1,Number(req.query.page||1));
    const {entries}=regionalOrder.load(region,'best');
    const products=new Map();
    const wanted=req.query.view==='cards'?new Set(entries.flatMap(e=>[e.id,...e.products])):null;
    for(const [file,tab] of [[ALL_GAMES_PATH,'allgames'],[PREORDERS_PATH,'preorders'],[NEW_RELEASES_PATH,'new']]){
      for(const game of buildPublicItemsFromDocForBestsellers(region,file,tab,wanted)){
        for(const id of [game.regionalId,game.id])if(id && !products.has(id))products.set(id,game);
      }
    }
    // PS Store determines the ranking, not the storefront's assortment.
    // Exclude unmatched products before counting and paginating the results.
    const items=entries.map(e=>{
      const local=e.products.map(id=>products.get(id)).find(Boolean) || products.get(e.id);
      return local ? {...local,cover:local.cover||e.cover} : null;
    }).filter(Boolean);
    const total = items.length;
    const pageItems = items.slice((page - 1) * perPage, page * perPage);

    res.json({ region, page, perPage, total, source:"ps_bestsellers", items:pageItems });
  }catch(e){
    res.status(500).json({ error:String(e) });
  }
});

app.get("/api/allgames", async (req, res) => {
  try {
    const store = readStore();
    const region = String(req.query.region || "TR").toUpperCase();
    const sort = String(req.query.sort || "pop");
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
    const perPage = req.query.lite==='1' && req.query.view==='cards' ? 8 : 24;
    const q = String(req.query.q || "").trim();
    const platform = String(req.query.platform || "").trim();
    const players = String(req.query.players || req.query.player || "").trim();
    const genres = String(req.query.genres || req.query.genre || "").split(",").map(x=>x.trim()).filter(Boolean);
    const language = String(req.query.language || req.query.lang || "").trim();

    // For PS browse-like ordering, prefill ranks for the first pages so the order matches
    // https://store.playstation.com/en-in/pages/browse immediately.
    const popularity=regionalOrder.load(region,'browse').ranks;


    const doc = readJsonCachedPublic(ALL_GAMES_PATH, { updatedAt:null, items:[] });
    let all = (Array.isArray(doc.items) ? doc.items : []).filter(g=>req.query.productType==='addon'?addon(g):standard(g)||(req.query.productType==='all'&&addon(g)));
    if (q) all = all.filter(x => smartMatch(x.name || "", q));
    if (platform) all = all.filter(x => platformPass(x, platform));
    if (genres.length) all = all.filter(x => genrePass(x.genres || "", genres));
    if (language) all = all.filter(x => languagePass(x, language, region));
    if (players) all = all.filter(x => playersPass(x.players, players));

    const rules = store.rates[region] || [];
    const step = store.settings.roundStep || 50;

    // Overlay active discounts from discounts storage (data/games.json)
    // so the "Все игры" page can show the same discount badge/price without duplicating cards.
    const discountsIndex = readActiveDiscountsIndex();
    const descIndex = req.query.view==="cards"?null:buildDescriptionIndex();
    const conceptIndex = buildConceptIndex();
    const newReleaseKeys = buildNewReleaseKeySet();

    let computed = all.map((g, sourceIndex) => {
      const reg = (g.regions && g.regions[region]) ? g.regions[region] : null;
      const baseStorePrice = currentStorePrice(reg);

      // Hide game in selected region if price missing/invalid
      if (!Number.isFinite(baseStorePrice) || baseStorePrice <= 0) return null;

      // Find matching discounted entry by exact product/version id only.
      const dg = (g.id && discountsIndex.byId.get(String(g.id))) || null;

      const active=publicDiscountRegionFor(dg,region) || catalogDiscountRegionFor(g,region);
      const discPerc=Number(active?.discPerc || 0);
      const discountedUntil=active?.discountedUntil || null;
      const storePrice=Number(active?.salePrice) || (active?baseStorePrice*(1-discPerc/100):baseStorePrice);

      const rub = calcRegionRub(store, region, storePrice);
      const anySub = g.regions?.[region]?.sub || "";

      const base = {
        id: g.id,
        name: g.name,
        psProductType: g.psProductType,
        ...(addon(g)?{isAddon:true}:{}),
        edition: englishEdition(g),
        ru: gameRuStatus(g, (typeof R !== 'undefined' ? R : (typeof region !== 'undefined' ? region : 'TR'))),
        sub: anySub,
        platform: g.platform || "PS4 / PS5",
        genres: g.genres || "",
        players: g.players || null,
        size: g.size || null,
        rating: (typeof g.rating !== "undefined" ? g.rating : null),
        ratingCount: Number(g.ratingCount||0)||0,
        publisher: g.publisher || "",
        mediaGallery: Array.isArray(g.mediaGallery) ? g.mediaGallery : [],
        cover: g.cover || "",
        description: req.query.view==="cards"?"":descriptionForPublicGame(g, descIndex),
        discPerc,
        discountedUntil,
        storePrice: storePrice,
        finalPriceRub: rub,
        ...memberPrice(g,region,storePrice,store,discPerc),
        oldPriceRub: (discPerc > 0 ? calcRegionRub(store, region, baseStorePrice) : 0),
        conceptId: conceptForGame(g, conceptIndex),
        popRank: g.popRank || 999999,
        _sourceOrder: sourceIndex,
        isNewRelease: isGameInNewReleases(g, newReleaseKeys, conceptIndex),
        sourceTab: "allgames",
        // Prefer PS browse rank by id; fallback to title match.
        // IMPORTANT: match by base title too, because PS Browse often shows a single tile
        // for the game (e.g. "EA SPORTS FC™ 26") while our library stores per-edition items
        // (e.g. "EA SPORTS FC™ 26 Standard Edition PS4 & PS5").
        psRank: rankOf(popularity,g,region)
      };

      if(q) base._score = relevanceScore(g.name || "", q);
      return base;
    });

    computed = computed.filter(Boolean);
    if (players) computed = computed.filter(x => playersPass(x.players, players));

    // Sorting
    if (q) {
      computed.sort((a,b)=> (b._score||0)-(a._score||0));
    } else if (sort === "name_asc") {
      computed.sort((a,b)=> String(a.name||"").localeCompare(String(b.name||""), "ru"));
    } else if (sort === "name_desc") {
      computed.sort((a,b)=> String(b.name||"").localeCompare(String(a.name||""), "ru"));
    } else if (sort === "name_asc") {
      computed.sort((a,b)=> String(a.name||"").localeCompare(String(b.name||""), "ru"));
    } else if (sort === "name_desc") {
      computed.sort((a,b)=> String(b.name||"").localeCompare(String(a.name||""), "ru"));
    } else if (sort === "price_asc") {
      computed.sort((a,b)=> (a.finalPriceRub||0)-(b.finalPriceRub||0));
    } else if (sort === "price_desc") {
      computed.sort((a,b)=> (b.finalPriceRub||0)-(a.finalPriceRub||0));
    } else {
      // "Без сортировки" = PlayStation Store browse order.
      // Do not alphabetize items that have no PS rank. Unknown items stay in
      // their original database order after all ranked PlayStation items.
      computed.sort((a,b)=>{
        const aps = Number(a.psRank); const bps = Number(b.psRank);
        const apsKnown = Number.isFinite(aps) && aps < 999999;
        const bpsKnown = Number.isFinite(bps) && bps < 999999;
        if(apsKnown !== bpsKnown) return apsKnown ? -1 : 1;
        if(apsKnown && bpsKnown && aps !== bps) return aps - bps;
        const ap = Number(a.popRank); const bp = Number(b.popRank);
        const apKnown = Number.isFinite(ap) && ap > 0 && ap < 999999;
        const bpKnown = Number.isFinite(bp) && bp > 0 && bp < 999999;
        if(apKnown !== bpKnown) return apKnown ? -1 : 1;
        if(apKnown && bpKnown && ap !== bp) return ap - bp;
        return Number(a._sourceOrder||0) - Number(b._sourceOrder||0);
      });
    }

    const displayed = new Set();
    computed = computed.filter(game=>{
      const key=game.conceptId || normText(baseTitleForRank(game.name)) || game.id;
      if(displayed.has(key))return false;
      displayed.add(key);return true;
    });
    const total = computed.length;
    const startIdx = (page - 1) * perPage;
    const items = computed.slice(startIdx, startIdx + perPage).map(({ _sourceOrder, psRank, _score, ...rest }) => rest);

    res.json({ region, page, perPage, total, items });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// Public: list NEW RELEASES ("Новинки")
// Source of truth for ordering is PS Store category (TR) cached weekly.
// We only show games that exist in our "Всё игры" library and have conceptId.

app.get("/api/game-regions", (req, res) => {
  try{
    const store = readStore();
    const requestedId = String(req.query.id || '').trim();
    const requestedConcept = String(req.query.conceptId || '').trim();
    const requestedSourceRaw = String(req.query.source || '').trim().toLowerCase();
    const requestedSourceMap = {
      allgames: 'all',
      all: 'all',
      newreleases: 'new',
      new: 'new',
      preorders: 'preorder',
      preorder: 'preorder',
      discounts: 'discount',
      discount: 'discount',
      games: 'discount'
    };
    const requestedSource = requestedSourceMap[requestedSourceRaw] || '';
    const activeRegion = String(req.query.region || 'TR').toUpperCase();
    const conceptIndex = buildConceptIndex();
    const discountsIndex = readActiveDiscountsIndex();
    const docs = [
      {file: ALL_GAMES_PATH, source:'all'},
      {file: NEW_RELEASES_PATH, source:'new'},
      {file: PREORDERS_PATH, source:'preorder'},
      {file: GAMES_PATH, source:'discount'}
    ];
    const match = g => requestedId && (String(g?.id || '').trim() === requestedId ||
      (g?.productIds && Object.values(g.productIds).some(v => String(v || '').trim() === requestedId)));
    let target, exactCatalog;
    for (const {file,source} of docs) {
      const doc = readJsonCachedPublic(file, {items:[]});
      const rows = Array.isArray(doc) ? doc : (Array.isArray(doc.items) ? doc.items : []);
      const raw = rows.find(match);
      if (!raw) continue;
      if (source === 'all') exactCatalog = raw;
      if (!target || source === requestedSource) target = {raw,source};
      if (!requestedSource || source === requestedSource) break;
    }
    if (!target) return res.json({ok:true,items:[]});
    const raw = exactCatalog?.regions?.[activeRegion]?.psPlusOffer ? exactCatalog : (target.raw || {});

    // Region compare must use the exact product that was clicked.
    // Several PlayStation products/editions can share one conceptId, so using
    // conceptId here can accidentally copy a discount from another product.
    const g = raw;
    const baseConcept = String(conceptForGame(g, conceptIndex)||'').trim();

    // Сравнение регионов работает только по точному product id.
    // ConceptId здесь не используем: у разных версий/игр он может совпадать.
    const enabledRegions = (store.settings && store.settings.enabledRegions && typeof store.settings.enabledRegions === 'object')
      ? store.settings.enabledRegions
      : { TR:true, UA:true, PL:true, IN:true };
    const order = ['UA','TR','PL','IN','US'].filter(R => enabledRegions[R] !== false);
    const exactProductIds = new Set();
    for(const key of collectExactProductLookupKeys(g, activeRegion)){
      if(key) exactProductIds.add(String(key).trim());
    }
    let exactDiscountGame = null;
    for(const pid of exactProductIds){
      const found = discountsIndex.byId.get(pid);
      if(found){ exactDiscountGame = found; break; }
    }
    const regionBaseIndexes = {
      UA: buildAllGamesRegionExactIndex('UA'),
      TR: buildAllGamesRegionExactIndex('TR'),
      PL: buildAllGamesRegionPriceIndex('PL'),
      IN: buildAllGamesRegionPriceIndex('IN')
    };
    const items=[];
    for(const R of order){
      const dg = exactDiscountGame;
      let reg = (g.regions && g.regions[R]) ? g.regions[R] : null;
      if(!reg && dg && (R === 'PL' || R === 'IN')){
        reg = findIndexedRegionBaseReg(regionBaseIndexes[R], dg, R) || null;
      }
      let baseStorePrice = currentStorePrice(reg);
      if(!Number.isFinite(baseStorePrice) || baseStorePrice <= 0) continue;
      let storePrice = baseStorePrice;
      let discPerc = 0;
      let discountedUntil = null;

      if(dg){
        if(R === 'PL' || R === 'IN'){
          const dreg = publicDiscountRegionFor(dg, R, regionBaseIndexes[R]);
          const baseReg = findIndexedRegionBaseReg(regionBaseIndexes[R], dg, R);
          const basePrice = baseReg ? currentStorePrice(baseReg) : 0;
          if(Number.isFinite(basePrice) && basePrice > 0) baseStorePrice = basePrice;
          if(dreg){
            const dPrice = Number(dreg.salePrice || 0);
            discPerc = Number(dreg.discPerc || 0) || 0;
            discountedUntil = dreg.discountedUntil || null;
            if(Number.isFinite(dPrice) && dPrice > 0) storePrice = dPrice;
            else if(discPerc > 0) storePrice = Math.max(0, baseStorePrice * (1 - discPerc/100));
          }
        }else if(dg.regions && dg.regions[R] && isDiscountActiveForRegion(dg.regions[R])){
          const dreg = dg.regions[R];
          const exactBase = findAllGamesExactRegionEntry(regionBaseIndexes[R], dg, R);
          const basePrice = exactBase && exactBase.reg ? currentStorePrice(exactBase.reg) : 0;
          if(Number.isFinite(basePrice) && basePrice > 0) baseStorePrice = basePrice;
          discPerc = Number(dreg.discPerc || 0) || 0;
          discountedUntil = dreg.discountedUntil || null;
          const dPrice = Number(dreg.salePrice || 0);
          if(Number.isFinite(dPrice) && dPrice > 0) storePrice = dPrice;
          else if(discPerc > 0) storePrice = Math.max(0, baseStorePrice * (1 - discPerc/100));
        }
      }

      items.push({
        region:R,
        active:R===activeRegion,
        id:g.id,
        name:g.name || '',
        edition:englishEdition(g),
        platform:g.platform || 'PS4 / PS5',
        cover:g.cover || '',
        ru: gameRuStatus(g, R),
        discPerc,
        discountedUntil,
        storePrice,
        finalPriceRub: calcRegionRub(store, R, storePrice),
        ...memberPrice(g,R,storePrice,store,discPerc),
        oldPriceRub: discPerc > 0 ? calcRegionRub(store, R, baseStorePrice) : 0,
        conceptId: baseConcept
      });
    }
    res.json({ ok:true, region:activeRegion, items });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e && e.message || e) });
  }
});

app.get("/api/newreleases", async (req, res) => {
  try{
    pruneExpiredNewReleases();
    const store = readStore();
    const region = String(req.query.region || "TR").toUpperCase();
    const sort = String(req.query.sort || "pop");
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
    const perPage = 24;
    const q = String(req.query.q || "").trim();
    const platform = String(req.query.platform || "").trim();
    const players = String(req.query.players || req.query.player || "").trim();
    const genres = String(req.query.genres || req.query.genre || "").split(",").map(x=>x.trim()).filter(Boolean);
    const language = String(req.query.language || req.query.lang || "").trim();

    const popularity=regionalOrder.load(region,'browse').ranks;
    const nrDoc = readJsonCachedPublic(NEW_RELEASES_PATH,{updatedAt:null,items:[]});
    let all = (Array.isArray(nrDoc.items) ? nrDoc.items : []).filter(g=>req.query.productType?productTypePass(req,g):gameOnly(g));
    if(q) all = all.filter(x => smartMatch(x.name || "", q));
    if(platform) all = all.filter(x => platformPass(x, platform));
    if(genres.length) all = all.filter(x => genrePass(x.genres || "", genres));
    if(language) all = all.filter(x => languagePass(x, language, region));

    const rules = store.rates[region] || [];
    const step = store.settings.roundStep || 50;
    const descIndex = req.query.view==="cards"?null:buildDescriptionIndex();
    const conceptIndex = buildConceptIndex();
    const allGamesRegionExactIndex = (region === "PL" || region === "IN") ? buildAllGamesRegionExactIndex(region) : null;
    const normKey = (s)=> normText(String(s||""));
    const baseTitle = (name)=> baseTitleForRank(name);
    const editionPriority = (name)=>{
      const s = String(name||"");
      if(/\bstandard\b/i.test(s) && /\bedition\b/i.test(s)) return 0;
      if(/\bdigital\s+deluxe\b/i.test(s)) return 1;
      if(/\bdeluxe\b/i.test(s) && /\bedition\b/i.test(s)) return 1;
      if(/\bultimate\b/i.test(s) && /\bedition\b/i.test(s)) return 2;
      if(/\bgold\b/i.test(s) && /\bedition\b/i.test(s)) return 3;
      if(/\bcomplete\b/i.test(s) && /\bedition\b/i.test(s)) return 4;
      if(/\bdefinitive\b/i.test(s) && /\bedition\b/i.test(s)) return 5;
      if(/\bcollector'?s\b/i.test(s)) return 6;
      if(/\bbundle\b/i.test(s) || /\bpack\b/i.test(s)) return 8;
      return 9;
    };

    let computed = syncPlusPrices(all,region).map((g, idx) => {
      const ownReg = (g.regions && g.regions[region]) ? g.regions[region] : null;
      const exactAllGamesEntry = (!ownReg && (region === "PL" || region === "IN")) ? findAllGamesExactRegionEntry(allGamesRegionExactIndex, g, region) : null;
      const reg = ownReg || (exactAllGamesEntry ? exactAllGamesEntry.reg : null);
      const regionMetaGame = ownReg ? g : ((exactAllGamesEntry && exactAllGamesEntry.game) ? exactAllGamesEntry.game : g);
      const storePrice = currentStorePrice(reg);
      if(!Number.isFinite(storePrice) || storePrice <= 0) return null;

      const rub = calcRegionRub(store, region, storePrice);
      const anySub = g.regions?.[region]?.sub || "";
      const cid = String(g.conceptId||"").trim();
      const psRank = rankOf(popularity,g,region);
      const base = {
        id: g.id,
        ...(addon(g)?{isAddon:true}:{}),
        name: g.name,
        edition: englishEdition(g),
        ru: gameRuStatus(regionMetaGame, region),
        sub: anySub,
        platform: g.platform || "PS4 / PS5",
        genres: g.genres || "",
        players: g.players || null,
        size: g.size || null,
        rating: (typeof g.rating !== "undefined" ? g.rating : null),
        ratingCount: Number(g.ratingCount||0)||0,
        publisher: g.publisher || "",
        mediaGallery: Array.isArray(g.mediaGallery) ? g.mediaGallery : [],
        cover: g.cover || "",
        description: req.query.view==="cards"?"":descriptionForPublicGame(g, descIndex),
        discPerc: 0,
        discountedUntil: null,
        storePrice: storePrice,
        finalPriceRub: rub,
        ...memberPrice(g,region,storePrice,store,0),
        oldPriceRub: 0,
        conceptId: conceptForGame(g, conceptIndex),
        isNewRelease: true,
        sourceTab: "new",
        popRank: g.popRank || 999999,
        psRank,
        releaseDate: g.releaseDate || null
      };
      if(q) base._score = relevanceScore(g.name || "", q);
      return base;
    }).filter(Boolean);

    if(q){
      computed.sort((a,b)=> (b._score||0)-(a._score||0));
    }else if(sort === "name_asc"){
      computed.sort((a,b)=> String(a.name||"").localeCompare(String(b.name||""), "ru"));
    }else if(sort === "name_desc"){
      computed.sort((a,b)=> String(b.name||"").localeCompare(String(a.name||""), "ru"));
    }else if(sort === "price_asc"){
      computed.sort((a,b)=> (a.finalPriceRub||0)-(b.finalPriceRub||0));
    }else if(sort === "price_desc"){
      computed.sort((a,b)=> (b.finalPriceRub||0)-(a.finalPriceRub||0));
    }else{
      computed.sort((a,b)=> (a.psRank||999999)-(b.psRank||999999) || String(a.name||"").localeCompare(String(b.name||"")));
    }

    if(!q && sort!=="pop"){
      const groups = new Map();
      for(let i=0;i<computed.length;i++){
        const it = computed[i];
        const key = normKey(baseTitle(it.name||"")) || normKey(it.name||"") || String(it.conceptId||it.id||"");
        const g = groups.get(key) || { firstIndex: i, items: [] };
        g.items.push(it);
        groups.set(key, g);
      }
      const orderedGroups = Array.from(groups.values()).sort((a,b)=> a.firstIndex - b.firstIndex);
      computed = orderedGroups.flatMap(g => {
        const items = g.items;
        if(items.length <= 1) return items;
        return items.slice().sort((a,b)=>{
          const pa = editionPriority(a.name);
          const pb = editionPriority(b.name);
          if(pa !== pb) return pa - pb;
          return String(a.name||"").localeCompare(String(b.name||""));
        });
      });
    }

    if(req.query.view!=='cards')attachPublicEditions(computed);

    const total = computed.length;
    const startIdx = (page - 1) * perPage;
    const items = computed.slice(startIdx, startIdx + perPage);

    res.json({ region, page, perPage, total, updatedAt: nrDoc.updatedAt || null, items });
  }catch(e){
    res.status(500).json({ error: String(e) });
  }
});


app.get("/api/preorders", async (req, res) => {
  try{
    const store = readStore();
    const region = String(req.query.region || "TR").toUpperCase();
    const normKey = normText;
    const sort = String(req.query.sort || "pop");
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
    const perPage = 24;
    const q = String(req.query.q || "").trim();
    const platform = String(req.query.platform || "").trim();
    const players = String(req.query.players || req.query.player || "").trim();
    const genres = String(req.query.genres || req.query.genre || "").split(",").map(x=>x.trim()).filter(Boolean);
    const language = String(req.query.language || req.query.lang || "").trim();

    const popularity=regionalOrder.load(region,'browse').ranks;


    const doc = readJsonCachedPublic(PREORDERS_PATH, { updatedAt:null, items:[] });
    let all = (Array.isArray(doc.items) ? doc.items : []).filter(g=>req.query.productType?productTypePass(req,g):gameOnly(g));
    if (q) all = all.filter(x => smartMatch(x.name || "", q));
    if (platform) all = all.filter(x => platformPass(x, platform));
    if (genres.length) all = all.filter(x => genrePass(x.genres || "", genres));
    if (language) all = all.filter(x => languagePass(x, language, region));

    const rules = store.rates[region] || [];
    const step = store.settings.roundStep || 50;
    const descIndex = req.query.view==="cards"?null:buildDescriptionIndex();
    const conceptIndex = buildConceptIndex();

    let computed = syncPlusPrices(all,region).map(g => {
      const reg = (g.regions && g.regions[region]) ? g.regions[region] : null;
      const storePrice = currentStorePrice(reg);
      if (!Number.isFinite(storePrice) || storePrice <= 0) return null;

      const rub = calcRegionRub(store, region, storePrice);

      const anySub = g.regions?.[region]?.sub || "";

      const base = {
        id: g.id,
        ...(addon(g)?{isAddon:true}:{}),
        name: g.name,
        edition: englishEdition(g),
        ru: gameRuStatus(g, (typeof R !== 'undefined' ? R : (typeof region !== 'undefined' ? region : 'TR'))),
        sub: anySub,
        platform: g.platform || "PS4 / PS5",
        genres: g.genres || "",
        players: g.players || null,
        size: g.size || null,
        rating: (typeof g.rating !== "undefined" ? g.rating : null),
        ratingCount: Number(g.ratingCount||0)||0,
        publisher: g.publisher || "",
        mediaGallery: Array.isArray(g.mediaGallery) ? g.mediaGallery : [],
        cover: g.cover || "",
        description: req.query.view==="cards"?"":descriptionForPublicGame(g, descIndex),
        discPerc: 0,
        discountedUntil: null,
        storePrice: storePrice,
        finalPriceRub: rub,
        ...memberPrice(g,region,storePrice,store,0),
        oldPriceRub: 0,
        conceptId: conceptForGame(g, conceptIndex),
        popRank: g.popRank || 999999,
        releaseDate: g.releaseDate || null,
        isPreorder: isFutureReleaseDateYMD(g.releaseDate),
        psRank: rankOf(popularity,g,region)
      };
      if(q) base._score = relevanceScore(g.name || "", q);
      return base;
    });
    computed = computed.filter(Boolean);
    if (players) computed = computed.filter(x => playersPass(x.players, players));

    if (q) {
      computed.sort((a,b)=> (b._score||0)-(a._score||0));
    } else if (sort === "name_asc") {
      computed.sort((a,b)=> String(a.name||"").localeCompare(String(b.name||""), "ru"));
    } else if (sort === "name_desc") {
      computed.sort((a,b)=> String(b.name||"").localeCompare(String(a.name||""), "ru"));
    } else if (sort === "price_asc") {
      computed.sort((a,b)=> (a.finalPriceRub||0)-(b.finalPriceRub||0));
    } else if (sort === "price_desc") {
      computed.sort((a,b)=> (b.finalPriceRub||0)-(a.finalPriceRub||0));
    } else {
      // Default: PlayStation preorders category order
      computed.sort((a,b)=> (a.psRank||999999)-(b.psRank||999999) || (a.popRank||999999)-(b.popRank||999999));
    }

    // Keep editions together for preorders too
    if(!q && sort!=="pop"){
      const editionPriority = (name)=>{
        const s = String(name||"");
        if(/\bstandard\b/i.test(s) && /\bedition\b/i.test(s)) return 0;
        if(/\bdigital\s+deluxe\b/i.test(s)) return 1;
        if(/\bdeluxe\b/i.test(s) && /\bedition\b/i.test(s)) return 1;
        if(/\bultimate\b/i.test(s) && /\bedition\b/i.test(s)) return 2;
        if(/\bgold\b/i.test(s) && /\bedition\b/i.test(s)) return 3;
        if(/\bcomplete\b/i.test(s) && /\bedition\b/i.test(s)) return 4;
        if(/\bdefinitive\b/i.test(s) && /\bedition\b/i.test(s)) return 5;
        if(/\bcollector'?s\b/i.test(s)) return 6;
        if(/\bbundle\b/i.test(s) || /\bpack\b/i.test(s)) return 8;
        return 9;
      };
      const groups = new Map();
      for(let i=0;i<computed.length;i++){
        const it = computed[i];
        const key = normKey(baseTitleForRank(it.name||"")) || normKey(it.name||"") || String(it.id||"");
        const g = groups.get(key) || { firstIndex: i, items: [] };
        g.items.push(it);
        groups.set(key, g);
      }
      const orderedGroups = Array.from(groups.values()).sort((a,b)=> a.firstIndex - b.firstIndex);
      computed = orderedGroups.flatMap(g => {
        if(g.items.length <= 1) return g.items;
        return g.items.slice().sort((a,b)=>{
          const pa = editionPriority(a.name);
          const pb = editionPriority(b.name);
          if(pa !== pb) return pa - pb;
          const ra = Number(a.psRank||999999);
          const rb = Number(b.psRank||999999);
          if(ra !== rb) return ra - rb;
          return String(a.name||"").localeCompare(String(b.name||""));
        });
      });
    }

    if(req.query.view!=='cards')attachPublicEditions(computed);

    const total = computed.length;
    const startIdx = (page - 1) * perPage;
    const items = computed.slice(startIdx, startIdx + perPage);
    res.json({ region, page, perPage, total, items });
  }catch(e){
    res.status(500).json({ error: String(e) });
  }
});


function isMoreThanOnePlayerValue(v){
  const s = String(v || '').toLowerCase().replace(/[–—]/g,'-').replace(/ё/g,'е').trim();
  if(!s) return false;
  const nums = (s.match(/\d+/g) || []).map(n=>Number(n)).filter(Number.isFinite);
  if(!nums.length) return false;
  return Math.max(...nums) > 1;
}

app.get("/api/multiplayer", (req, res) => {
  try{
    const region = String(req.query.region || "TR").toUpperCase();
    if(req.query.productType==='addon') return res.json({region,page:1,perPage:24,total:0,items:[]});
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
    let perPage = 24;
    if(req.query.perPage){
      const n = parseInt(String(req.query.perPage), 10);
      if(Number.isFinite(n) && n > 0) perPage = Math.min(60, Math.max(1, n));
    }
    const platform = String(req.query.platform || "").trim();
    const players = String(req.query.players || req.query.player || "").trim();
    const genres = String(req.query.genres || req.query.genre || "").split(",").map(x=>x.trim()).filter(Boolean);
    const language = String(req.query.language || req.query.lang || "").trim();

    const cardsOnly = req.query.view === 'cards';
    const withSource = (arr, sourceTab)=> (arr || []).map(x => Object.assign({}, x, { sourceTab: x.sourceTab || sourceTab }));
    let all = [];
    all = all.concat(withSource(buildPublicItemsFromDocForBestsellers(region, PREORDERS_PATH, "preorders", null, cardsOnly), "preorders"));
    all = all.concat(withSource(buildPublicItemsFromDocForBestsellers(region, NEW_RELEASES_PATH, "new", null, cardsOnly), "new"));
    all = all.concat(withSource(buildPublicAllGamesItems(region, cardsOnly), "allgames"));

    if(platform) all = all.filter(x => platformPass(x, platform));
    if(genres.length) all = all.filter(x => genrePass(x.genres || "", genres));
    if(language) all = all.filter(x => languagePass(x, language, region));
    if(players) all = all.filter(x => playersPass(x.players, players));
    all = all.filter(x => isMoreThanOnePlayerValue(x.players));

    // Prevent duplicates across New/All Games while preserving the richer category card.
    // Priority: Preorders > New > All games.
    const priority = { preorders: 0, new: 1, allgames: 2 };
    const seen = new Map();
    const normKey = (x)=> {
      const cid = String(x.conceptId || '').trim();
      if(cid) return `c:${cid}`;
      return `t:${normText(`${x.name || ''} ${x.edition || ''}`)}`;
    };
    for(const it of all){
      const key = normKey(it);
      const prev = seen.get(key);
      if(!prev || (priority[it.sourceTab] ?? 9) < (priority[prev.sourceTab] ?? 9)) seen.set(key, it);
    }
    const popularity=regionalOrder.load(region,"browse").ranks;
    let items = Array.from(seen.values()).sort((a,b)=>
      rankOf(popularity,a,region)-rankOf(popularity,b,region) ||
      (priority[a.sourceTab] ?? 9) - (priority[b.sourceTab] ?? 9) ||
      (a.popRank || 999999) - (b.popRank || 999999) ||
      String(a.name||'').localeCompare(String(b.name||''), 'ru')
    );

    const total = items.length;
    const startIdx = (page - 1) * perPage;
    items = items.slice(startIdx, startIdx + perPage);
    res.json({ ok:true, region, page, perPage, total, items });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e && e.message || e) });
  }
});

app.get("/api/admin/allgames/:id", requireAdmin, (req, res) => {
  try{
    const id = String(req.params.id||"").trim();
    if(!id) return res.status(400).json({ ok:false, error:"id_required" });
    const doc = readJsonCachedPublic(ALL_GAMES_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items : [];
    const g = items.find(x => String(x.id) === id);
    if(!g) return res.status(404).json({ ok:false, error:"not_found" });
    const store = readStore();
    const discounts = readActiveDiscountsIndex();
    const catalogPrices = {};
    for(const code of ['TR','UA','PL','IN','US']){
      const reg = g.regions?.[code];
      const catalogOffer = catalogDiscountRegionFor(g, code);
      const base = (catalogOffer && Number(reg.originalPrice)) || currentStorePrice(reg);
      const indexed = discounts.byId.get(String(g.id)) || discounts.byId.get(g.productIds?.[code]);
      const offer = publicDiscountRegionFor(indexed, code) || catalogOffer;
      const price = offer ? Number(offer.salePrice) || base * (1 - Number(offer.discPerc)/100) : base;
      catalogPrices[code] = {base, price, rub:calcRegionRub(store,code,price), discount: Number(offer?.discPerc || 0)};
    }
    res.json({ ok:true, item: {...g,catalogPrices,eaRegions:eaStatus(g)} });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});

app.post("/api/admin/allgames/add", requireAdmin, (req, res) => {
  try{
    const body = req.body || {};
    const id = String(body.id||"").trim();
    const name = String(body.name||"").trim();
    if(!id) return res.status(400).json({ ok:false, error:"id_required" });
    if(!name) return res.status(400).json({ ok:false, error:"name_required" });

    const doc = readJson(ALL_GAMES_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items : [];

    const idx = items.findIndex(x => String(x.id) === id);

    const normalize = (g) => {
      const next = {};
      next.id = id;
      next.name = name;
      next.cover = g.cover ? String(g.cover) : null;
      next.platform = String(g.platform||"");
      next.edition = (g.edition===null || typeof g.edition==='undefined') ? "Standard Edition" : (String(g.edition||"").trim()||"Standard Edition");
      next.players = normalizeGameMetaField(g.players);
      next.size = normalizeGameMetaField(g.size);
      next.rating = normalizeRatingValue(g.rating);
      next.ratingCount = Number.isFinite(Number(g.ratingCount)) ? Number(g.ratingCount) : null;
      next.publisher = normalizeGameMetaField(g.publisher);
      next.releaseDate = g.releaseDate ? String(g.releaseDate).slice(0,10) : null;
      next.mediaGallery = Array.isArray(g.mediaGallery) ? limitMediaGallery(g.mediaGallery) : [];
      next.description = cleanPsDescriptionText(g.description || "");
      next.mediaGallery = Array.isArray(g.mediaGallery) ? limitMediaGallery(g.mediaGallery) : [];
      next.genres = normalizeGenres(g.genres || "");
      next.vr2 = !!g.vr2;

      // Concept ID groups multiple editions of the same game.
      // It's required for the "Новинки" page (matches PS category -> our library).
      const cid = String(g.conceptId || "").trim();
      next.conceptId = cid || null;

      // PS Store product IDs can differ by region for the same game.
      // Keep them explicitly so we can refresh regional prices later.
      next.productIds = (g.productIds && typeof g.productIds === 'object') ? g.productIds : {};
      const pidTR = next.productIds.TR ? String(next.productIds.TR).trim() : '';
      const pidUA = next.productIds.UA ? String(next.productIds.UA).trim() : '';
      const pidPL = next.productIds.PL ? String(next.productIds.PL).trim() : '';
      const pidIN = next.productIds.IN ? String(next.productIds.IN).trim() : '';
      next.productIds = {
        TR: pidTR || null,
        UA: pidUA || null,
        PL: pidPL || pidTR || pidUA || null,
        IN: pidIN || pidTR || pidUA || null,
      };
      next.regions = (g.regions && typeof g.regions === 'object') ? g.regions : {};
      const mkRegion = (code) => {
        const r = (next.regions[code] && typeof next.regions[code] === 'object') ? next.regions[code] : {};
        const out = {};
        out.salePrice = Number.isFinite(Number(r.salePrice)) ? Number(r.salePrice) : 0;
        try{ out.ru = normalizeRuVal(r.ru || 'none'); }catch(_e){ out.ru = 'none'; }
        out.sub = (typeof r.sub === 'string') ? r.sub : (r.sub ? String(r.sub) : '');
        return out;
      };
      next.regions.TR = mkRegion('TR');
      next.regions.UA = mkRegion('UA');
      next.regions.PL = mkRegion('PL');
      next.regions.IN = mkRegion('IN');
      // unify subscription like скидки
      next.regions.UA.sub = next.regions.TR.sub;
      return next;
    };

    const newItem = psImportRoutes.attachImport(normalize(body),body.psImport,body.psEdits||body.regions);
    if(idx >= 0) items[idx] = newItem;
    else items.unshift(newItem);

    writeJson(ALL_GAMES_PATH, { updatedAt: new Date().toISOString(), items });
    res.json({ ok:true, count: items.length });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});

app.put("/api/admin/allgames/:id", requireAdmin, (req, res) => {
  try{
    const id = String(req.params.id||"").trim();
    if(!id) return res.status(400).json({ ok:false, error:"id_required" });
    const body = req.body || {};

    const doc = readJsonCachedPublic(ALL_GAMES_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items.slice() : [];
    const idx = items.findIndex(x => String(x.id) === id);
    if(idx < 0) return res.status(404).json({ ok:false, error:"not_found" });

    const cur = calendar.copyForEdit(items[idx] || {});
    const next = Object.assign({}, cur);

    if(typeof body.name !== 'undefined') next.name = String(body.name||'').trim();
    if(typeof body.cover !== 'undefined') next.cover = body.cover ? String(body.cover) : null;
    if(typeof body.platform !== 'undefined') next.platform = String(body.platform||'');
    if(typeof body.edition !== 'undefined') next.edition = (body.edition===null) ? null : String(body.edition||'');
    if(typeof body.players !== 'undefined') next.players = normalizeGameMetaField(body.players);
    if(typeof body.size !== 'undefined') next.size = normalizeGameMetaField(body.size);
    if(typeof body.rating !== 'undefined') next.rating = normalizeRatingValue(body.rating);
    if(typeof body.ratingCount !== 'undefined') next.ratingCount = Number.isFinite(Number(body.ratingCount)) ? Number(body.ratingCount) : null;
    if(typeof body.publisher !== 'undefined') next.publisher = normalizeGameMetaField(body.publisher);
    if(typeof body.releaseDate !== 'undefined') next.releaseDate = body.releaseDate ? String(body.releaseDate).slice(0,10) : null;
    if(typeof body.mediaGallery !== 'undefined') next.mediaGallery = Array.isArray(body.mediaGallery) ? limitMediaGallery(body.mediaGallery) : [];
    if(typeof body.description !== 'undefined') next.description = preserveAdminDescriptionText(body.description || '');
    if(typeof body.mediaGallery !== 'undefined') next.mediaGallery = Array.isArray(body.mediaGallery) ? limitMediaGallery(body.mediaGallery) : [];
    if(typeof body.genres !== 'undefined') next.genres = normalizeGenres(body.genres || '');
    if(typeof body.vr2 !== 'undefined') next.vr2 = !!body.vr2;
    if(typeof body.conceptId !== 'undefined') next.conceptId = body.conceptId ? String(body.conceptId).trim() : null;
    if(typeof body.additionalConceptIds !== 'undefined') next.additionalConceptIds = normalizeAdditionalConceptIds(body.additionalConceptIds);

    if(typeof body.productIds !== 'undefined'){
      const p = (body.productIds && typeof body.productIds === 'object') ? body.productIds : {};
      next.productIds = next.productIds && typeof next.productIds === 'object' ? next.productIds : {};
      if(typeof p.TR !== 'undefined') next.productIds.TR = p.TR ? String(p.TR).trim() : null;
      if(typeof p.UA !== 'undefined') next.productIds.UA = p.UA ? String(p.UA).trim() : null;
      if(typeof p.PL !== 'undefined') next.productIds.PL = p.PL ? String(p.PL).trim() : null;
      if(typeof p.IN !== 'undefined') next.productIds.IN = p.IN ? String(p.IN).trim() : null;
      if(typeof p.PL !== 'undefined') next.productIds.PL = p.PL ? String(p.PL).trim() : null;
      if(typeof p.IN !== 'undefined') next.productIds.IN = p.IN ? String(p.IN).trim() : null;
      if(typeof p.PL !== 'undefined') next.productIds.PL = p.PL ? String(p.PL).trim() : null;
      if(typeof p.IN !== 'undefined') next.productIds.IN = p.IN ? String(p.IN).trim() : null;
    }

    next.regions = next.regions && typeof next.regions === 'object' ? next.regions : {};
    for(const reg of Object.values(body.regions || {})){
      if(reg && 'basePrice' in reg && (!Number.isFinite(reg.basePrice) || reg.basePrice < 0))
        return res.status(400).json({ok:false,error:'invalid_base_price'});
    }
    const updRegion = (code)=>{
      const rBody = body.regions && body.regions[code] ? body.regions[code] : null;
      if(!rBody) return;
      const rCur = next.regions[code] && typeof next.regions[code] === 'object' ? next.regions[code] : {};
      const rNext = Object.assign({}, rCur);
      if(typeof rBody.basePrice !== 'undefined'){
        const base = rBody.basePrice;
        const offer = catalogDiscountRegionFor(cur, code);
        if(offer && base <= Number(offer.salePrice)){
          throw new RangeError('Базовая цена должна быть выше действующей акционной цены');
        }
        rNext.originalPrice = base;
        if(!offer){
          rNext.salePrice = base;
          rNext.discPerc = 0;
          rNext.discountedUntil = null;
        }else if(Number(offer.salePrice)>0 && base>0){
          rNext.discPerc = Math.round(100*(1-Number(offer.salePrice)/base));
        }
      }else if(typeof rBody.salePrice !== 'undefined'){
        const n = Number(rBody.salePrice);
        rNext.salePrice = Number.isFinite(n) ? n : (rCur.salePrice||0);
      }
      if(typeof rBody.sub !== 'undefined') rNext.sub = (typeof rBody.sub === 'string') ? rBody.sub : (rBody.sub ? String(rBody.sub) : '');
      if(typeof rBody.ru !== 'undefined'){
        try{ rNext.ru = normalizeRuVal(rBody.ru); }catch(_e){ rNext.ru = 'none'; }
      }
      next.regions[code] = rNext;
    };
    updRegion('TR');
    updRegion('UA');
    updRegion('PL');
    updRegion('IN');
    updRegion('US');
    if(!next.regions.TR) next.regions.TR = { salePrice:0, ru:'none', sub:'' };
    if(!next.regions.UA) next.regions.UA = { salePrice:0, ru:'none', sub:'' };
    if(!next.regions.PL) next.regions.PL = { salePrice:0, ru:'none', sub:'' };
    if(!next.regions.IN) next.regions.IN = { salePrice:0, ru:'none', sub:'' };

    // normalize
    try{ next.regions.TR.ru = normalizeRuVal(next.regions.TR.ru); }catch(_e){}
    try{ next.regions.UA.ru = normalizeRuVal(next.regions.UA.ru); }catch(_e){}
    try{ next.regions.PL.ru = normalizeRuVal(next.regions.PL.ru || next.regions.TR.ru); }catch(_e){}
    try{ next.regions.IN.ru = normalizeRuVal(next.regions.IN.ru || next.regions.TR.ru); }catch(_e){}
    next.regions.UA.sub = next.regions.TR.sub;
    next.regions.PL.sub = next.regions.TR.sub;
    next.regions.IN.sub = next.regions.TR.sub;

    next.id = cur.id;

    saveEaChanges(next,body.eaChanges);
    items[idx] = next;
    commitItemEdit(ALL_GAMES_PATH, items, idx);
    res.json({ ok:true, item: next });
  }catch(e){
    res.status(e instanceof RangeError ? 400 : 500).json({ ok:false, error:String(e) });
  }
});


app.post("/api/admin/allgames/:id/fill-missing", requireAdmin, async (req,res)=>{
  try{
    const id=String(req.params.id||'').trim();
    const doc=readJson(ALL_GAMES_PATH,{updatedAt:null,items:[]});
    const items=Array.isArray(doc.items)?doc.items:[];
    const idx=items.findIndex(x=>String(x.id)===id);
    if(idx<0) return res.status(404).json({ok:false,error:'not_found'});
    const before=JSON.stringify(items[idx].mediaGallery||[]);
    const incoming=await fetchPsMediaForGame(items[idx]);
    const next=Object.assign({},items[idx]);
    if(incoming.length) next.mediaGallery=limitMediaGallery(incoming);
    items[idx]=next;
    writeJson(ALL_GAMES_PATH,{updatedAt:new Date().toISOString(),items});
    return res.json({ok:true,changed:before!==JSON.stringify(next.mediaGallery||[]),item:next});
  }catch(e){ return res.status(500).json({ok:false,error:String(e&&e.message||e)}); }
});
app.post("/api/admin/allgames/fill-missing", requireAdmin, async (req,res)=>{
  try{
    const doc=readJson(ALL_GAMES_PATH,{updatedAt:null,items:[]});
    const items=Array.isArray(doc.items)?doc.items:[];
    const limit=Math.max(1,Math.min(100,Number(req.body&&req.body.limit||20)));
    const start=Math.max(0,Number(req.body&&req.body.start||0));
    let changed=0, processed=0;
    for(let i=start;i<Math.min(items.length,start+limit);i++){
      const g=items[i];
      processed++;
      const before=JSON.stringify(g.mediaGallery||[]);
      try{
        const fresh=await fetchPsMediaForGame(g);
        if(fresh.length){
          const n=Object.assign({},g);
          n.mediaGallery=limitMediaGallery(fresh);
          items[i]=n;
        }
      }catch(_e){}
      if(before!==JSON.stringify(items[i].mediaGallery||[])) changed++;
    }
    writeJson(ALL_GAMES_PATH,{updatedAt:new Date().toISOString(),items});
    return res.json({ok:true,processed,changed,nextStart:Math.min(items.length,start+limit),total:items.length,done:start+limit>=items.length});
  }catch(e){ return res.status(500).json({ok:false,error:String(e&&e.message||e)}); }
});

app.delete("/api/admin/allgames/:id", requireAdmin, (req, res) => {
  try{
    const id = String(req.params.id||"").trim();
    if(!id) return res.status(400).json({ ok:false, error:"id_required" });
    const doc = readJson(ALL_GAMES_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items : [];
    const next = items.filter(g => String(g.id) !== id);
    if(next.length === items.length) return res.status(404).json({ ok:false, error:"not_found" });
    writeJson(ALL_GAMES_PATH, { updatedAt: new Date().toISOString(), items: next });
    res.json({ ok:true, count: next.length });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});



// Admin: list/add/update/delete PREORDERS (admin-only, not shown on public site yet)
app.get("/api/admin/preorders/list", requireAdmin, (req, res) => {
  // Auto-move released titles into "Всё игры"
  try{ moveReleasedPreordersToAllGames(); }catch(_e){}
  const doc = readJson(PREORDERS_PATH, { updatedAt:null, items:[] });
  const items = Array.isArray(doc.items) ? doc.items : [];
  res.json({ updatedAt: doc.updatedAt || null, items });
});

app.get("/api/admin/preorders/:id", requireAdmin, (req, res) => {
  try{
    const id = String(req.params.id||"").trim();
    if(!id) return res.status(400).json({ ok:false, error:"id_required" });
    const doc = readJson(PREORDERS_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items : [];
    const g = items.find(x => String(x.id) === id);
    if(!g) return res.status(404).json({ ok:false, error:"not_found" });
    res.json({ ok:true, item: {...g,eaRegions:eaStatus(g)} });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});

app.post("/api/admin/preorders/add", requireAdmin, (req, res) => {
  try{
    const body = req.body || {};
    const id = String(body.id||"").trim();
    const name = String(body.name||"").trim();
    if(!id) return res.status(400).json({ ok:false, error:"id_required" });
    if(!name) return res.status(400).json({ ok:false, error:"name_required" });

    const doc = readJson(PREORDERS_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items : [];
    const idx = items.findIndex(x => String(x.id) === id);

    const dateOrNull = (v) => {
      const s = String(v||"").trim();
      if(!s) return null;
      const m = s.match(/(20\d{2}-\d{2}-\d{2})/);
      return m ? m[1] : null;
    };

    const normalize = (g) => {
      const next = {};
      next.id = id;
      next.name = name;
      // optional: conceptId (needed for discount matching and global search)
      if(g && (g.conceptId || g.conceptID || g.concept_id)){
        next.conceptId = String(g.conceptId || g.conceptID || g.concept_id).trim();
      }else{
        next.conceptId = null;
      }
      next.cover = g.cover ? String(g.cover) : null;
      next.platform = String(g.platform||"");
      next.edition = (g.edition===null || typeof g.edition==='undefined') ? "Standard Edition" : (String(g.edition||"").trim()||"Standard Edition");
      next.players = normalizeGameMetaField(g.players);
      next.size = normalizeGameMetaField(g.size);
      next.rating = normalizeRatingValue(g.rating);
      next.mediaGallery = Array.isArray(g.mediaGallery) ? limitMediaGallery(g.mediaGallery) : [];
      next.description = cleanPsDescriptionText(g.description || "");
      next.genres = normalizeGenres(g.genres || "");
      next.vr2 = !!g.vr2;
      next.releaseDate = dateOrNull(g.releaseDate);

      next.productIds = (g.productIds && typeof g.productIds === 'object') ? g.productIds : {};
      const pidTR = next.productIds.TR ? String(next.productIds.TR).trim() : '';
      const pidUA = next.productIds.UA ? String(next.productIds.UA).trim() : '';
      const pidPL = next.productIds.PL ? String(next.productIds.PL).trim() : '';
      const pidIN = next.productIds.IN ? String(next.productIds.IN).trim() : '';
      next.productIds = { TR: pidTR || null, UA: pidUA || null, PL: pidPL || null, IN: pidIN || null };

      next.regions = (g.regions && typeof g.regions === 'object') ? g.regions : {};
      const mkRegion = (code) => {
        const r = (next.regions[code] && typeof next.regions[code] === 'object') ? next.regions[code] : {};
        const out = {};
        out.salePrice = Number.isFinite(Number(r.salePrice)) ? Number(r.salePrice) : 0;
        try{ out.ru = normalizeRuVal(r.ru || 'none'); }catch(_e){ out.ru = 'none'; }
        out.sub = (typeof r.sub === 'string') ? r.sub : (r.sub ? String(r.sub) : '');
        return out;
      };
      next.regions.TR = mkRegion('TR');
      next.regions.UA = mkRegion('UA');
      next.regions.PL = mkRegion('PL');
      next.regions.IN = mkRegion('IN');
      // unify subscription like other lists
      next.regions.UA.sub = next.regions.TR.sub;
      return next;
    };

    const newItem = psImportRoutes.attachImport(normalize(body),body.psImport,body.psEdits||body.regions);
    if(idx >= 0) items[idx] = newItem;
    else items.unshift(newItem);

    writeJson(PREORDERS_PATH, { updatedAt: new Date().toISOString(), items });
    res.json({ ok:true, count: items.length });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});

app.put("/api/admin/preorders/:id", requireAdmin, (req, res) => {
  try{
    const id = String(req.params.id||"").trim();
    if(!id) return res.status(400).json({ ok:false, error:"id_required" });
    const body = req.body || {};
    const doc = readJson(PREORDERS_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items : [];
    const idx = items.findIndex(x => String(x.id) === id);
    if(idx < 0) return res.status(404).json({ ok:false, error:"not_found" });

    const cur = items[idx] || {};
    const next = Object.assign({}, cur);

    const dateOrNull = (v) => {
      const s = String(v||"").trim();
      if(!s) return null;
      const m = s.match(/(20\d{2}-\d{2}-\d{2})/);
      return m ? m[1] : null;
    };

    if(typeof body.name !== 'undefined') next.name = String(body.name||'').trim();
    if(typeof body.cover !== 'undefined') next.cover = body.cover ? String(body.cover) : null;
    if(typeof body.platform !== 'undefined') next.platform = String(body.platform||'');
    if(typeof body.edition !== 'undefined') next.edition = (body.edition===null) ? null : String(body.edition||'');
    if(typeof body.players !== 'undefined') next.players = normalizeGameMetaField(body.players);
    if(typeof body.size !== 'undefined') next.size = normalizeGameMetaField(body.size);
    if(typeof body.rating !== 'undefined') next.rating = normalizeRatingValue(body.rating);
    if(typeof body.releaseDate !== 'undefined') next.releaseDate = dateOrNull(body.releaseDate);
    if(typeof body.description !== 'undefined') next.description = preserveAdminDescriptionText(body.description || '');
    if(typeof body.mediaGallery !== 'undefined') next.mediaGallery = Array.isArray(body.mediaGallery) ? limitMediaGallery(body.mediaGallery) : [];
    if(typeof body.genres !== 'undefined') next.genres = normalizeGenres(body.genres || '');
    if(typeof body.vr2 !== 'undefined') next.vr2 = !!body.vr2;
    if(typeof body.conceptId !== 'undefined'){
      const s = String(body.conceptId||'').trim();
      next.conceptId = s || null;
    }

    if(typeof body.productIds !== 'undefined'){
      const p = (body.productIds && typeof body.productIds === 'object') ? body.productIds : {};
      next.productIds = next.productIds && typeof next.productIds === 'object' ? next.productIds : {};
      if(typeof p.TR !== 'undefined') next.productIds.TR = p.TR ? String(p.TR).trim() : null;
      if(typeof p.UA !== 'undefined') next.productIds.UA = p.UA ? String(p.UA).trim() : null;
    }

    next.regions = next.regions && typeof next.regions === 'object' ? next.regions : {};
    const updRegion = (code)=>{
      const rBody = body.regions && body.regions[code] ? body.regions[code] : null;
      if(!rBody) return;
      const rCur = next.regions[code] && typeof next.regions[code] === 'object' ? next.regions[code] : {};
      const rNext = Object.assign({}, rCur);
      if(typeof rBody.salePrice !== 'undefined'){
        const n = Number(rBody.salePrice);
        rNext.salePrice = Number.isFinite(n) ? n : (rCur.salePrice||0);
      }
      if(typeof rBody.sub !== 'undefined') rNext.sub = (typeof rBody.sub === 'string') ? rBody.sub : (rBody.sub ? String(rBody.sub) : '');
      if(typeof rBody.ru !== 'undefined'){
        try{ rNext.ru = normalizeRuVal(rBody.ru); }catch(_e){ rNext.ru = 'none'; }
      }
      next.regions[code] = rNext;
    };
    updRegion('TR');
    updRegion('UA');
    updRegion('PL');
    updRegion('IN');
    if(!next.regions.TR) next.regions.TR = { salePrice:0, ru:'none', sub:'' };
    if(!next.regions.UA) next.regions.UA = { salePrice:0, ru:'none', sub:'' };
    if(!next.regions.PL) next.regions.PL = { salePrice:0, ru:'none', sub:'' };
    if(!next.regions.IN) next.regions.IN = { salePrice:0, ru:'none', sub:'' };

    try{ next.regions.TR.ru = normalizeRuVal(next.regions.TR.ru); }catch(_e){}
    try{ next.regions.UA.ru = normalizeRuVal(next.regions.UA.ru); }catch(_e){}
    try{ next.regions.PL.ru = normalizeRuVal(next.regions.PL.ru || next.regions.TR.ru); }catch(_e){}
    try{ next.regions.IN.ru = normalizeRuVal(next.regions.IN.ru || next.regions.TR.ru); }catch(_e){}
    next.regions.UA.sub = next.regions.TR.sub;
    next.regions.PL.sub = next.regions.TR.sub;
    next.regions.IN.sub = next.regions.TR.sub;

    next.id = cur.id;
    saveEaChanges(next,body.eaChanges);
    items[idx] = next;
    writeJson(PREORDERS_PATH, { updatedAt: new Date().toISOString(), items });
    res.json({ ok:true, item: next });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});


app.post("/api/admin/preorders/:id/fill-missing-media", requireAdmin, async (req,res)=>{
  try{
    const id=String(req.params.id||'').trim();
    const doc=readJson(PREORDERS_PATH,{updatedAt:null,items:[]});
    const items=Array.isArray(doc.items)?doc.items:[];
    const idx=items.findIndex(x=>String(x.id)===id);
    if(idx<0) return res.status(404).json({ok:false,error:'not_found'});
    const before=JSON.stringify(items[idx].mediaGallery||[]);
    const next=Object.assign({},items[idx]);
    const freshMedia=await fetchPsMediaForGame(items[idx]);
    if(freshMedia.length) next.mediaGallery=limitMediaGallery(freshMedia);
    items[idx]=next;
    writeJson(PREORDERS_PATH,{updatedAt:new Date().toISOString(),items});
    return res.json({ok:true,changed:before!==JSON.stringify(next.mediaGallery||[]),item:next});
  }catch(e){ return res.status(500).json({ok:false,error:String(e&&e.message||e)}); }
});

// Adds only missing trailers/screenshots. Existing game metadata, prices and localization are never overwritten.
app.post("/api/admin/media/fill-missing", requireAdmin, async (req,res)=>{
  try{
    const docs=[
      {path:ALL_GAMES_PATH, key:'allgames', doc:readJson(ALL_GAMES_PATH,{updatedAt:null,items:[]})},
      {path:NEW_RELEASES_PATH, key:'newreleases', doc:readJson(NEW_RELEASES_PATH,{updatedAt:null,items:[]})},
      {path:PREORDERS_PATH, key:'preorders', doc:readJson(PREORDERS_PATH,{updatedAt:null,items:[]})}
    ];
    const flat=[];
    for(const d of docs){
      d.items=Array.isArray(d.doc.items)?d.doc.items:[];
      d.items.forEach((g,i)=>flat.push({d,g,i}));
    }
    const limit=Math.max(1,Math.min(50,Number(req.body&&req.body.limit||20)));
    const start=Math.max(0,Number(req.body&&req.body.start||0));
    let processed=0,changed=0;
    for(let p=start;p<Math.min(flat.length,start+limit);p++){
      const e=flat[p], g=e.d.items[e.i];
      processed++;
      const before=JSON.stringify(g.mediaGallery||[]);
      try{
        const fresh=await fetchPsMediaForGame(g);
        if(fresh.length){
          const n=Object.assign({},g);
          n.mediaGallery=limitMediaGallery(fresh);
          e.d.items[e.i]=n;
          if(before!==JSON.stringify(n.mediaGallery||[])) changed++;
        }
      }catch(_e){}
    }
    for(const d of docs) writeJson(d.path,{updatedAt:new Date().toISOString(),items:d.items});
    const nextStart=Math.min(flat.length,start+limit);
    return res.json({ok:true,processed,changed,nextStart,total:flat.length,done:nextStart>=flat.length});
  }catch(e){ return res.status(500).json({ok:false,error:String(e&&e.message||e)}); }
});

app.delete("/api/admin/preorders/:id", requireAdmin, (req, res) => {
  try{
    const id = String(req.params.id||"").trim();
    if(!id) return res.status(400).json({ ok:false, error:"id_required" });
    const doc = readJson(PREORDERS_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items : [];
    const next = items.filter(g => String(g.id) !== id);
    if(next.length === items.length) return res.status(404).json({ ok:false, error:"not_found" });
    writeJson(PREORDERS_PATH, { updatedAt: new Date().toISOString(), items: next });
    res.json({ ok:true, count: next.length });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});

// Admin: import (Playwright)

async function extractRuInfoFromPage(page){
  try{
    const data = await page.evaluate(()=>{
      const isRuToken = (v)=>{
        const s = String(v||"").toLowerCase().trim();
        return s==="ru" || s==="ru-ru" || s==="ru_ru" || s.includes("russian") || s.includes("русск") || s.includes("російс");
      };

      const scan = (node, path, acc)=>{
        if(node==null) return;
        if(Array.isArray(node)){
          for(const it of node) scan(it, path, acc);
          return;
        }
        if(typeof node === "object"){
          for(const k of Object.keys(node)){
            scan(node[k], path ? (path+"."+k) : k, acc);
          }
          return;
        }
        // primitive
        const p = String(path||"").toLowerCase();
        const val = node;
        const add = (arr, v)=>{ if(v!=null) arr.push(String(v)); };

        if(p.includes("audio") || p.includes("voice") || p.includes("dub")){
          add(acc.audio, val);
        }else if(p.includes("subtitle")){
          add(acc.subs, val);
        }else if(p.includes("screen") || p.includes("text") || p.includes("interface")){
          add(acc.screen, val);
        }else if(p.endsWith("language") || p.endsWith("languages")){
          add(acc.other, val);
        }
      };

      // Try __NEXT_DATA__ first (PlayStation Store is Next.js)
      let next = null;
      try{
        const el = document.querySelector('script#__NEXT_DATA__');
        if(el && el.textContent){
          next = JSON.parse(el.textContent);
        }
      }catch(e){}

      const acc = { audio:[], subs:[], screen:[], other:[] };
      if(next) scan(next, "", acc);

      const anyRu = (arr)=>arr.some(isRuToken);
      const ruVoice = anyRu(acc.audio);
      const ruText  = anyRu(acc.subs) || anyRu(acc.screen);

      if(ruVoice || ruText){
        
      const fullText = (document.body && (document.body.innerText||"")) || "";
      const t = fullText.toLowerCase();
      let sub = "";
      const hasEa = /\bea\s*play\b/i.test(fullText);
      const hasPs = /playstation\s*plus|ps\s*plus/i.test(fullText);
      const hasExtra = /\bextra\b/i.test(t);
      if(hasEa) sub = "eaplay";
      else if(hasPs && hasExtra) sub = "psplus_extra";

      return { ruVoice, ruText, ru: (ruVoice ? "voice" : "text"), sub, _src:"next", _audio: acc.audio.slice(0,20).join("|"), _subs: acc.subs.slice(0,20).join("|"), _screen: acc.screen.slice(0,20).join("|") };
      }

      // Fallback: visible text blocks near labels
      const RU_RE = /(Russian|Русск|Русский|Русская|Русское|Російськ|ru-ru|\bru\b)/i;
      const bodyText = (document.body && (document.body.innerText||"")) || "";
      const lines = bodyText.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);

      const findBlock = (labels)=>{
        const lset = labels.map(x=>x.toLowerCase());
        for(let i=0;i<lines.length;i++){
          const t = lines[i].toLowerCase();
          if(lset.some(l=>t===l || t.startsWith(l+":") || t.startsWith(l+" "))){
            const chunk = lines.slice(i, Math.min(lines.length, i+20)).join(" | ");
            return chunk;
          }
        }
        return "";
      };

      const audioBlock = findBlock(["audio languages","voice languages","dub languages","язык озвучки","озвучка","дубляж","ses dilleri","ses dili","seslendirme"]);
      const subBlock   = findBlock(["subtitles","subtitle languages","screen languages","text languages","субтитры","субтитри","текст","altyazı","altyazılar","ekran dilleri","ekran dili"]);

      const ruVoice2 = RU_RE.test(audioBlock);
      const ruText2  = RU_RE.test(subBlock);

            const fullText2 = (document.body && (document.body.innerText||"")) || "";
      const t2 = fullText2.toLowerCase();
      let sub2 = "";
      const hasEa2 = /\bea\s*play\b/i.test(fullText2);
      const hasPs2 = /playstation\s*plus|ps\s*plus/i.test(fullText2);
      const hasExtra2 = /\bextra\b/i.test(t2);
      if(hasEa2) sub2 = "eaplay";
      else if(hasPs2 && hasExtra2) sub2 = "psplus_extra";

return { ruVoice: ruVoice2, ruText: ruText2, ru: (ruVoice2 ? "voice" : (ruText2 ? "text" : "none")), sub: sub2, _src:"fallback", _audio: audioBlock, _subs: subBlock };
    });

    return { ruVoice: !!data.ruVoice, ruText: !!data.ruText, ru: data.ru || "none", sub: data.sub || "", _src: data._src || "", _audio: data._audio || "", _subs: data._subs || "", _screen: data._screen || "" };
  }catch(e){
    return { ruVoice:false, ruText:false, ru:"none", _src:"err" };
  }
}


const psImportRoutes=require('./lib/ps-routes');
psImportRoutes.register(app,{auth:requireAdmin,read:readJson,readCached:readJsonCachedPublic,write:writeJson,files:{all:ALL_GAMES_PATH,new:NEW_RELEASES_PATH,preorder:PREORDERS_PATH,discount:GAMES_PATH}});

app.post("/api/admin/games/add", requireAdmin, async (req, res) => {
  try{
    const g = req.body || {};
    // We no longer take a manually заданную дату скидки from админки/дефолта.
    // discountedUntil must be получена from Store parsing and пришедшая в regions.*.

    if(!g.id || !g.name) return res.status(400).json({ ok:false, error:"id_and_name_required" });
    const doc = readJson(GAMES_PATH, { updatedAt:null, items:[] });
    const items = Array.isArray(doc.items) ? doc.items : [];
    if(items.find(x=>x.id===g.id)) return res.status(409).json({ ok:false, error:"already_exists" });

    // IMPORTANT: popRank scraping must never block the "Add" button.
    // We assign a placeholder rank now and update ranks in the background after the response.
    const psRank = null;

    const next = {
      id: String(g.id),
      name: String(g.name),
      cover: g.cover ? String(g.cover) : null,
      platform: g.platform ? String(g.platform) : "PS4 / PS5",
      edition: g.edition ? String(g.edition) : null,
      players: normalizeGameMetaField(g.players),
      size: normalizeGameMetaField(g.size),
      rating: normalizeRatingValue(g.rating),
      genres: normalizeGenres(g.genres || ""),
      vr2: !!g.vr2,

      // If we found a PS browse rank, use it. Otherwise keep unknown titles at the end.
      popRank: Number.isFinite(psRank) ? psRank : 1000000000,
      regions: {
        TR: g.regions && g.regions.TR ? g.regions.TR : { discPerc:0, discountedUntil:null, salePrice:0, ru:"none", sub:"" },
        UA: g.regions && g.regions.UA ? g.regions.UA : { discPerc:0, discountedUntil:null, salePrice:0, ru:"none", sub:"" },
        PL: g.regions && g.regions.PL ? g.regions.PL : { discPerc:0, discountedUntil:null, salePrice:0, ru:"none", sub:"" },
        IN: g.regions && g.regions.IN ? g.regions.IN : { discPerc:0, discountedUntil:null, salePrice:0, ru:"none", sub:"" }
      }
    };
    
    // Normalize RU fields to canonical values
    try{
      if(next.regions && next.regions.TR) next.regions.TR.ru = normalizeRuVal(next.regions.TR.ru);
      if(next.regions && next.regions.UA) next.regions.UA.ru = normalizeRuVal(next.regions.UA.ru);
      if(next.regions && next.regions.PL) next.regions.PL.ru = normalizeRuVal(next.regions.PL.ru || next.regions.TR.ru);
      if(next.regions && next.regions.IN) next.regions.IN.ru = normalizeRuVal(next.regions.IN.ru || next.regions.TR.ru);
    }catch(e){}

    // Ensure subscription fields exist (editable per-region)
    if(!next.regions.TR) next.regions.TR = { discPerc:0, discountedUntil:null, salePrice:0, ru:"none", sub:"" };
    if(!next.regions.UA) next.regions.UA = { discPerc:0, discountedUntil:null, salePrice:0, ru:"none", sub:"" };
    if(!next.regions.PL) next.regions.PL = { discPerc:0, discountedUntil:null, salePrice:0, ru:"none", sub:"" };
    if(!next.regions.IN) next.regions.IN = { discPerc:0, discountedUntil:null, salePrice:0, ru:"none", sub:"" };
    if(typeof next.regions.TR.sub !== "string") next.regions.TR.sub = next.regions.TR.sub ? String(next.regions.TR.sub) : "";
    if(typeof next.regions.UA.sub !== "string") next.regions.UA.sub = next.regions.UA.sub ? String(next.regions.UA.sub) : "";
    if(typeof next.regions.PL.sub !== "string") next.regions.PL.sub = next.regions.PL.sub ? String(next.regions.PL.sub) : "";
    if(typeof next.regions.IN.sub !== "string") next.regions.IN.sub = next.regions.IN.sub ? String(next.regions.IN.sub) : "";

    // Subscription is not регион-зависимая в нашем проекте:
    // если игра в подписке в Турции, то она же в подписке и в Украине.
    next.regions.UA.sub = next.regions.TR.sub;
    next.regions.PL.ru = next.regions.TR.ru;
    next.regions.IN.ru = next.regions.TR.ru;
    next.regions.PL.sub = next.regions.TR.sub;
    next.regions.IN.sub = next.regions.TR.sub;
    psImportRoutes.attachImport(next,g.psImport,g.psEdits||g.regions);
    items.push(next);

    // Also (re)apply any known PS browse ranks to existing items using the cache.
    // (Cheap operation; uses local cache only.)
    try{ applyPsBrowseRanksToItems(items, UA_LOCALE); }catch(_e){}

    writeJson(GAMES_PATH, { updatedAt: new Date().toISOString(), items });
    res.json({ ok:true, count: items.length });

    // Background: fetch PS browse rank + re-sort without blocking the UI.
    // Fire-and-forget: errors are swallowed.
    // Ranking uses the saved official regional snapshots; no background scrape per added item.
  }catch(e){
    res.status(500).json({ ok:false, error:String(e) });
  }
});


// ---------------- Admin: discount screenshots export ----------------
// Renders selected catalog products in the advertising template in headless Chromium.
// The job runs in the background so a reverse-proxy timeout cannot interrupt a large export.
const DISCOUNT_EXPORT_DIR = path.join(DATA_DIR, "discount_exports");
try{ fs.mkdirSync(DISCOUNT_EXPORT_DIR, { recursive:true }); }catch(_e){}
const discountScreenshotJobs = new Map();

function crc32Buffer(buf){
  if(!crc32Buffer.table){
    const table = new Uint32Array(256);
    for(let n=0;n<256;n++){
      let c=n;
      for(let k=0;k<8;k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      table[n]=c>>>0;
    }
    crc32Buffer.table=table;
  }
  let c=0xFFFFFFFF;
  const table=crc32Buffer.table;
  for(let i=0;i<buf.length;i++) c=table[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function dosZipDateTime(d){
  const dt = d instanceof Date ? d : new Date();
  const year=Math.max(1980, dt.getFullYear());
  const date=((year-1980)<<9) | ((dt.getMonth()+1)<<5) | dt.getDate();
  const time=(dt.getHours()<<11) | (dt.getMinutes()<<5) | Math.floor(dt.getSeconds()/2);
  return {date:date & 0xFFFF, time:time & 0xFFFF};
}

// Rendered JPEGs are already large. Write each local record immediately;
// only the small ZIP directory needs to stay in memory until the end.
async function writePosterZip(fd, files){
  const centralParts=[];
  let offset=0, count=0;
  const stamp=dosZipDateTime(new Date());
  for await (const f of files){
    const nameBuf=Buffer.from(String(f.name || 'image.jpg'), 'utf8');
    const raw=Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data || '');
    const compressed=zlib.deflateRawSync(raw, { level:6 });
    const crc=crc32Buffer(raw);
    const local=Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50,0);
    local.writeUInt16LE(20,4);
    local.writeUInt16LE(0x0800,6); // UTF-8 names
    local.writeUInt16LE(8,8);      // deflate
    local.writeUInt16LE(stamp.time,10);
    local.writeUInt16LE(stamp.date,12);
    local.writeUInt32LE(crc,14);
    local.writeUInt32LE(compressed.length,18);
    local.writeUInt32LE(raw.length,22);
    local.writeUInt16LE(nameBuf.length,26);
    local.writeUInt16LE(0,28);
    for(const part of [local,nameBuf,compressed]) fs.writeFileSync(fd,part);
    count++;

    const central=Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50,0);
    central.writeUInt16LE(20,4);
    central.writeUInt16LE(20,6);
    central.writeUInt16LE(0x0800,8);
    central.writeUInt16LE(8,10);
    central.writeUInt16LE(stamp.time,12);
    central.writeUInt16LE(stamp.date,14);
    central.writeUInt32LE(crc,16);
    central.writeUInt32LE(compressed.length,20);
    central.writeUInt32LE(raw.length,24);
    central.writeUInt16LE(nameBuf.length,28);
    central.writeUInt16LE(0,30);
    central.writeUInt16LE(0,32);
    central.writeUInt16LE(0,34);
    central.writeUInt16LE(0,36);
    central.writeUInt32LE(0,38);
    central.writeUInt32LE(offset,42);
    centralParts.push(central,nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  if(!count) throw new Error('Не удалось создать ни одной рекламной карточки.');
  const centralStart=offset;
  const centralBuf=Buffer.concat(centralParts);
  const end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50,0);
  end.writeUInt16LE(0,4);
  end.writeUInt16LE(0,6);
  end.writeUInt16LE(count,8);
  end.writeUInt16LE(count,10);
  end.writeUInt32LE(centralBuf.length,12);
  end.writeUInt32LE(centralStart,16);
  end.writeUInt16LE(0,20);
  fs.writeFileSync(fd,centralBuf);
  fs.writeFileSync(fd,end);
  return offset + centralBuf.length + end.length;
}

function exportSafeName(v){
  return String(v || 'game').replace(/[\\/:*?"<>|]/g,' ').replace(/\s+/g,' ').trim().slice(0,90) || 'game';
}
// Export catalog: merge only identical product IDs, never concepts or titles.
const EXPORT_REGIONS=['TR','UA','PL','IN','US'];
const EXPORT_MAX_SELECTION=300;
function exportCatalog(){
  const files={all:ALL_GAMES_PATH,preorder:PREORDERS_PATH,new:NEW_RELEASES_PATH,discount:GAMES_PATH};
  const groups=new Set(), bySku=new Map();
  for(const [source,file] of Object.entries(files)){
    for(const game of readJsonCachedPublic(file,{items:[]}).items||[]){
      if(!game?.id)continue;
      const ids=collectExactProductLookupKeys(game,'US').map(x=>String(x).trim().toUpperCase());
      const matches=[...new Set(ids.map(id=>bySku.get(id)).filter(Boolean))];
      const group=matches[0]||{key:source+':'+game.id,rows:[],ids:new Set()};
      groups.add(group);
      for(const other of matches.slice(1)){
        group.rows.push(...other.rows); for(const id of other.ids)group.ids.add(id);
        groups.delete(other);
      }
      group.rows.push({game,source});
      for(const id of ids)group.ids.add(id);
      for(const id of group.ids)bySku.set(id,group);
    }
  }
  return [...groups];
}
function exportCatalogContext(requested,kind){
  const store=readStore();
  const regions=requested==='AUTO'?EXPORT_REGIONS.filter(r=>store.settings.enabledRegions[r]!==false):[requested];
  const ctx={store,conceptIndex:buildConceptIndex(),discountsIndex:readActiveDiscountsIndex()};
  return {regions,ctx,kind};
}
function exportCatalogItem(group,env){
  const rows=group.rows;
  const future=rows.find(x=>isFutureReleaseDateYMD(x.game.releaseDate)) || rows.find(x=>x.source==='preorder'&&!/^20\d{2}-\d{2}-\d{2}/.test(String(x.game.releaseDate||'')));
  const primary=future||rows.find(x=>x.source==='all')||rows.find(x=>x.source==='new')||rows[0];
  const g=primary.game;
  const ordered=[primary,...rows.filter(x=>x!==primary)];
  const value=key=>ordered.map(x=>x.game[key]).find(v=>v!=null && String(v).trim()!=='');
  const meta={id:group.key,name:g.names?.en||g.name||'Игра',edition:rows.some(x=>addon(x.game))?'Add-on':englishEdition(g),
    platform:value('platform')||'',cover:value('cover')||'',players:normalizeGameMetaField(value('players'))||'',
    releaseDate:future?.game.releaseDate||value('releaseDate')||null,isPreorder:!!future,
    isAddon:rows.some(x=>addon(x.game)),isNew:rows.some(x=>x.source==='new')};
  // Use the public cart/detail price calculator, not a separate discount-rate formula.
  let best=null;
  for(const R of env.regions){
    const regional=ordered.filter(x=>Number(x.game.regions?.[R]?.salePrice)>0);
    const active=rows.find(x=>x.source==='discount'&&publicDiscountRegionFor(x.game,R)) || rows.find(x=>catalogDiscountRegionFor(x.game,R));
    // A normal catalog entry is authoritative for regular prices. If it only
    // contains a stale sale price, recover the known original from the same SKU.
    let row=active||regional[0];
    if(!row)continue;
    let raw=row.game,reg=raw.regions?.[R];
    if(!active){
      const expired=regional.find(x=>{
        const r=x.game.regions[R];return Number(r.discPerc)>0 && !isDiscountActiveForRegion(r) && Number(r.originalPrice)>Number(r.salePrice);
      });
      if(expired && Number(reg?.salePrice)===Number(expired.game.regions[R].salePrice)){
        const old=expired.game.regions[R];
        raw={...raw,regions:{...raw.regions,[R]:{...reg,salePrice:old.originalPrice,originalPrice:old.originalPrice,discPerc:0,discountedUntil:null}}};
        reg=raw.regions[R];
      }
      // Never advertise an expired discount-only price if no ordinary price is known.
      if(row.source==='discount' && Number(reg?.discPerc)>0 && !isDiscountActiveForRegion(reg) && !(Number(reg.originalPrice)>Number(reg.salePrice)))continue;
    }
    const offer=buildCurrentPublicCartItem(raw,R,active?.source==='discount'?'discount':'all',env.ctx);
    if(!offer || !(offer.finalPriceRub>0))continue;
    const disc=Number(offer.discPerc)||0;
    const ru=ordered.map(x=>gameRuStatus(x.game,R)).find(v=>v!=='unknown')||'unknown';
    const candidate={region:R,ru,finalPriceRub:offer.finalPriceRub,oldPriceRub:offer.oldPriceRub||0,discPerc:disc,
      discountedUntil:offer.discountedUntil||null,eaPriceRub:disc>0?0:Number(offer.eaPriceRub)||0};
    if(env.kind==='plus' || env.kind==='ea'){
      const plus=offer.plusDeal, ea=Number(offer.eaPriceRub)||0;
      if(env.kind==='plus' && !(plus?.rub>0 && plus.rub<offer.finalPriceRub && plus.until>Date.now()))continue;
      if(env.kind==='ea' && !(ea>0 && offer.eaStorePrice>0))continue;
      candidate.oldPriceRub=offer.finalPriceRub;
      candidate.finalPriceRub=env.kind==='plus'?plus.rub:ea;
      candidate.discPerc=env.kind==='plus'?plus.percent:10;
      candidate.discountedUntil=env.kind==='plus'?new Date(plus.until).toISOString():null;
      candidate.subscription=env.kind;
    }
    if(!best||candidate.finalPriceRub<best.finalPriceRub)best=candidate;
  }
  return Object.assign(meta, best, {available:!!best,hasDiscount:!!best&&best.discPerc>0});
}
function collectDiscountExportGames(region,selected,kind){
  const env=exportCatalogContext(region,kind);
  const groups=new Map(exportCatalog().map(g=>[g.key,g]));
  const items=[],errors=[];
  for(const key of selected){
    const group=groups.get(key);
    if(!group){errors.push(key+': позиция удалена или изменена, обновите список');continue;}
    const item=exportCatalogItem(group,env);
    if(!item.available){errors.push(item.name+': нет цены для выбранного региона');continue;}
    if(!item.cover){errors.push(item.name+': нет обложки');continue;}
    items.push(item);
  }
  return {items,errors};
}

async function launchDiscountExportBrowser(){
  let chromium=null;
  try{ ({ chromium } = require('playwright')); }
  catch(e){ throw new Error('Playwright не установлен. Выполните npm install на сервере.'); }

  const launchCandidates=[
    {},
    {executablePath:'/usr/bin/chromium'},
    {executablePath:'/usr/bin/chromium-browser'},
    {executablePath:'/usr/bin/google-chrome'},
    {executablePath:'/usr/bin/google-chrome-stable'}
  ];
  let lastErr=null;
  for(const extra of launchCandidates){
    if(extra.executablePath && !fs.existsSync(extra.executablePath)) continue;
    try{
      return await chromium.launch({
        headless:true,
        args:['--no-sandbox','--disable-dev-shm-usage','--disable-gpu'],
        ...extra
      });
    }catch(e){ lastErr=e; }
  }
  throw new Error('Не удалось запустить Chromium для настоящих скриншотов. '+String(lastErr && lastErr.message || lastErr || ''));
}

const {createPosterTemplate}=require('./lib/poster-template');
function discountExportTemplate(game){
  return createPosterTemplate(game,{publicDir:path.join(__dirname,'public'),port:PORT});
}

async function prepareDiscountScreenshotPage(context, region){
  const page=await context.newPage();
  await page.setViewportSize({width:1080,height:1080});
  await page.setContent('<!doctype html><html><body></body></html>',{waitUntil:'domcontentloaded'});
  return page;
}

async function renderDiscountCardJpeg(page, game){
  const html=discountExportTemplate(game);
  await page.setViewportSize({width:1080,height:1080});
  await page.setContent(html,{waitUntil:'domcontentloaded',timeout:30000});
  const cover=page.locator('#cover');
  if(await cover.count()){
    const remote=String(game.cover||'').replace(/^\/\//,'https://');
    const retrySrc=isAllowedRemoteImageUrl(remote)
      ? 'http://127.0.0.1:'+PORT+'/api/optimized-image?w=1080&u='+encodeURIComponent(remote):'';
    const loaded=await cover.evaluate(async (img,fallback)=>{
      const wait=()=>img.complete ? Promise.resolve() : new Promise(resolve=>{img.addEventListener('load',resolve,{once:true});img.addEventListener('error',resolve,{once:true});setTimeout(resolve,10000);});
      await wait();
      if(!img.naturalWidth && img.getAttribute('src')){
        const original=img.getAttribute('src');
        img.removeAttribute('src');
        img.src=fallback || original;
        await wait();
      }
      if(!img.naturalWidth) return false;
      if(typeof img.decode==='function') try{await img.decode();}catch(_e){}
      return true;
    },retrySrc);
    if(!loaded) throw new Error('Не удалось загрузить оригинальную обложку.');
  } else throw new Error('В шаблоне отсутствует обложка.');
  await page.evaluate(async()=>{if(document.fonts) await document.fonts.ready; if(typeof fitAll==='function') fitAll();});
  return await page.screenshot({type:'jpeg',quality:95,animations:'disabled',clip:{x:0,y:0,width:1080,height:1080}});
}

async function runDiscountScreenshotJob(jobId, opts){
  const job=discountScreenshotJobs.get(jobId);
  if(!job) return;
  let browser=null;
  let context=null;
  let pages=[];
  try{
    const {items,errors}=collectDiscountExportGames(opts.region,opts.selected,opts.kind);
    job.total=opts.selected.length;
    job.failed=errors.length;
    job.errors.push(...errors);
    job.status='running';
    job.updatedAt=Date.now();
    if(!items.length) throw new Error(errors[0]||'Нет доступных выбранных позиций.');

    browser=await launchDiscountExportBrowser();
    context=await browser.newContext({
      viewport:{width:1080,height:1080},
      deviceScaleFactor:1,
      locale:'ru-RU',
      userAgent:'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36'
    });
    const memoryLimit=process.constrainedMemory?.();
    const pageCount=memoryLimit && memoryLimit<=1024**3 ? 1 : Math.min(2,items.length);
    const initialRegion=(items[0] && items[0].region) ? items[0].region : 'TR';
    for(let i=0;i<pageCount;i++) pages.push(await prepareDiscountScreenshotPage(context,initialRegion));

    const render=async(page,idx)=>{
      const g=items[idx];
      job.currentName=g.name;
      try{
        const data=await renderDiscountCardJpeg(page,g);
        const num=String(idx+1).padStart(3,'0');
        job.done++;
        return {name:num+' - '+exportSafeName(g.name)+' - '+g.region+'.jpg',data};
      }catch(e){
        job.failed++;
        job.errors.push(g.name+': '+(e && e.message ? e.message : e));
        try{ await page.reload({waitUntil:'domcontentloaded',timeout:30000}); }catch(_e){}
      }finally{ job.updatedAt=Date.now(); }
    };
    async function* posters(){
      // Keep selection order and at most one batch in flight.
      for(let i=0;i<items.length;i+=pages.length){
        const batch=pages.slice(0,items.length-i);
        const ready=await Promise.all(batch.map((page,j)=>render(page,i+j)));
        for(const file of ready) if(file) yield file;
      }
      job.status='packing'; job.currentName='Упаковка ZIP'; job.updatedAt=Date.now();
    }
    const date=new Date().toISOString().slice(0,10);
    const filename=`game-posters-${opts.region}-${date}-${jobId.slice(0,6)}.zip`;
    const filePath=path.join(DISCOUNT_EXPORT_DIR,filename);
    const temporary=path.join(DISCOUNT_EXPORT_DIR,'.'+jobId+'.tmp');
    const fd=fs.openSync(temporary,'wx');
    try{
      try{ job.size=await writePosterZip(fd, posters()); }
      finally{ fs.closeSync(fd); }
      fs.renameSync(temporary,filePath);
    }catch(error){
      try{ fs.unlinkSync(temporary); }catch(_e){}
      throw error;
    }
    job.filePath=filePath;
    job.filename=filename;
    job.status='ready';
    job.currentName='';
    job.updatedAt=Date.now();
  }catch(e){
    job.status='error';
    job.error=e && e.message ? e.message : String(e);
    job.updatedAt=Date.now();
  }finally{
    for(const p of pages){ try{ await p.close(); }catch(_e){} }
    try{ if(context) await context.close(); }catch(_e){}
    try{ if(browser) await browser.close(); }catch(_e){}
  }
}

function cleanupDiscountExportJobs(){
  const cutoff=Date.now()-(6*60*60*1000);
  for(const [id,job] of discountScreenshotJobs){
    if((job.updatedAt||job.createdAt||0) < cutoff){
      try{ if(job.filePath && fs.existsSync(job.filePath)) fs.unlinkSync(job.filePath); }catch(_e){}
      discountScreenshotJobs.delete(id);
    }
  }
}

app.get('/api/admin/discount-screenshots/catalog',requireAdmin,(req,res)=>{
  try{
    const region=String(req.query.region||'AUTO').toUpperCase();
    if(!['AUTO',...EXPORT_REGIONS].includes(region))return res.status(400).json({ok:false,error:'Неизвестный регион'});
    const env=exportCatalogContext(region,req.query.kind);
    const groups=exportCatalog();
    const eligible=env.kind==='plus'?groups.filter(group=>group.rows.some(({game})=>
      env.regions.some(r=>game.regions?.[r]?.psPlusOffer?.until>Date.now()))):groups;
    const items=[];
    for (const group of eligible) {
      const row = exportCatalogItem(group, env);
      if (env.kind === 'plus' && row.subscription !== 'plus') continue;
      const {id,name,edition,platform,isPreorder,isAddon,isNew,region,finalPriceRub,discPerc,subscription,available,hasDiscount,cover} = row;
      items.push({id,name,edition,platform,isPreorder,isAddon,isNew,region,finalPriceRub,discPerc,subscription,available,hasDiscount,hasCover:!!cover});
    }
    items.sort((a,b)=>a.name.localeCompare(b.name,'ru')||a.edition.localeCompare(b.edition));
    catalogIO.sendList(res,{ok:true,items,maxSelection:EXPORT_MAX_SELECTION});
  }catch(e){res.status(500).json({ok:false,error:String(e.message||e)});}
});

app.post('/api/admin/discount-screenshots/start', requireAdmin, (req,res)=>{
  try{
    cleanupDiscountExportJobs();
    const region=String(req.body && req.body.region || 'AUTO').toUpperCase();
    if(!['AUTO',...EXPORT_REGIONS].includes(region)) return res.status(400).json({ok:false,error:'Неизвестный регион'});
    const selected=Array.isArray(req.body?.selected)?[...new Set(req.body.selected.filter(x=>typeof x==='string'&&x.length<=300))]:[];
    if(!selected.length || selected.length>EXPORT_MAX_SELECTION)return res.status(400).json({ok:false,error:'Выберите от 1 до '+EXPORT_MAX_SELECTION+' позиций.'});
    const running=Array.from(discountScreenshotJobs.values()).find(j=>j.status==='running'||j.status==='packing'||j.status==='queued');
    if(running) return res.status(409).json({ok:false,error:'Генерация уже запущена',jobId:running.id});
    const id=crypto.randomBytes(8).toString('hex');
    const job={id,region,status:'queued',total:0,done:0,failed:0,errors:[],currentName:'',createdAt:Date.now(),updatedAt:Date.now(),filePath:null,filename:null,size:0,error:null};
    discountScreenshotJobs.set(id,job);
    setImmediate(()=>runDiscountScreenshotJob(id,{region,selected,kind:req.body?.kind}));
    res.json({ok:true,jobId:id,region});
  }catch(e){ res.status(500).json({ok:false,error:String(e)}); }
});

app.get('/api/admin/discount-screenshots/status', requireAdmin, (req,res)=>{
  cleanupDiscountExportJobs();
  const id=String(req.query.id||'');
  const job=discountScreenshotJobs.get(id);
  if(!job) return res.status(404).json({ok:false,error:'Задание не найдено'});
  res.json({ok:true,id:job.id,region:job.region,status:job.status,total:job.total,done:job.done,failed:job.failed,currentName:job.currentName,error:job.error,filename:job.filename,size:job.size,errors:job.errors.slice(-10)});
});

app.get('/api/admin/discount-screenshots/download', requireAdmin, (req,res)=>{
  cleanupDiscountExportJobs();
  const id=String(req.query.id||'');
  const job=discountScreenshotJobs.get(id);
  if(!job || job.status!=='ready' || !job.filePath || !fs.existsSync(job.filePath)) return res.status(404).send('Архив ещё не готов или уже удалён.');
  res.setHeader('Content-Type','application/zip');
  res.setHeader('Content-Disposition',`attachment; filename="${job.filename}"`);
  res.setHeader('Content-Length',String(fs.statSync(job.filePath).size));
  fs.createReadStream(job.filePath).pipe(res);
});

app.get("/ps95_manage", (req, res) => res.sendFile(path.join(__dirname, "public", "admin.html")));
// A read-only alias for the original uploaded collection images. A strict
// filename pattern confines this route to the same existing artwork files.
app.get(/^\/img\/collections\/cover-((?:psplus-)?\d{4}-\d{2}-\d{2})\.(png|jpe?g|webp)$/, (req,res,next)=>{
  const filename='banner-'+req.params[0]+'.'+req.params[1];
  res.sendFile(filename,{root:BANNERS_DIR,maxAge:'1h'},err=>{
    if(err)next(err);
  });
});
// Images are version-stable assets and can be cached by browsers. This reduces
// repeat traffic substantially on mobile while HTML/CSS/JS keep normal ETag checks.
app.use("/img", express.static(path.join(__dirname, "public", "img"), { maxAge: "6h", etag:true }));
app.use("/banners", express.static(path.join(__dirname, "public", "banners"), { maxAge: "1h", etag:true }));
app.use("/", express.static(path.join(__dirname, "public"), { maxAge: 0, etag:true }));

const PORT = Number(process.env.PORT || ENV.PORT || 3000);
// Auto-move released preorders on startup and periodically (no admin visit required)
try{ moveReleasedPreordersToAllGames(); }catch(_e){}
setInterval(() => {
  try{ moveReleasedPreordersToAllGames(); }catch(_e){}
}, 60 * 60 * 1000);

app.listen(PORT, () => console.log("PlayStore95 running on http://localhost:" + PORT));
console.log("PlayStore95 build: DATE_PERSIST_LOCALSTORAGE_RUFORMAT_CJS5 2025-12-22");

//test


// Public: GLOBAL SEARCH across all games + preorders (includes subscription titles)
// Works from any page/tab on the client.
app.get("/api/search", async (req, res) => {
  try{
    const region = String(req.query.region || "TR").toUpperCase();
    const page = Math.max(1, parseInt(String(req.query.page || "1"), 10));
    let perPage = 36;
    if(req.query.perPage){
      const n = parseInt(String(req.query.perPage),10);
      if(Number.isFinite(n) && n>0) perPage = Math.min(60, Math.max(1, n));
    }
    const q = String(req.query.q || "").trim();
    const platform = String(req.query.platform || "").trim();
    const players = String(req.query.players || req.query.player || "").trim();
    const genres = String(req.query.genres || req.query.genre || "").split(",").map(x=>x.trim()).filter(Boolean);
    const language = String(req.query.language || req.query.lang || "").trim();
    const sort = String(req.query.sort || "pop").trim();

    // Base sources: all games + preorders (search must be global).
    // Keep a source marker so the UI can show "Предзаказ" badge in search results.
    const allDoc = readJsonCachedPublic(ALL_GAMES_PATH, { updatedAt:null, items:[] });
    const newDoc = readJsonCachedPublic(NEW_RELEASES_PATH, { updatedAt:null, items:[] });
    const preDoc = readJsonCachedPublic(PREORDERS_PATH, { updatedAt:null, items:[] });
    const itemsFor = doc => Array.isArray(doc.items) ? doc.items : [];
    let items = itemsFor(allDoc).concat(
      itemsFor(newDoc).map(x=>Object.assign({_src:"new"}, x)),
      itemsFor(preDoc).map(x=>Object.assign({_src:"pre"}, x))
    );

    // NOTE: Search must be truly global.
    // Do NOT exclude subscription games here — users expect to find all editions,
    // including those currently available via EA Play / PS Plus tiers.

    // De-duplicate strictly by product id.
    // IMPORTANT: do NOT dedupe by conceptId, because different editions
    // (Standard/Deluxe/Ultimate) often share the same conceptId.
    const keyOf = (g)=>{
      const id = g && (g.id || g.productId || g.productID || (g.productIds && (g.productIds.TR || g.productIds.UA)));
      if(id) return "i:"+String(id);
      const cid = g && (g.conceptId || g.conceptID || g.concept_id);
      if(cid) return "c:"+String(cid)+"|"+normText(String(g.edition||""));
      return "n:"+normText(String(g && g.name || ""))+
        "|"+normText(String(g && g.edition || ""))+
        "|"+normText(String(g && g.platform || ""));
    };
    const seen = new Set();
    const dedup = [];
    for(const g of items){
      const k = keyOf(g);
      if(seen.has(k)) continue;
      seen.add(k);
      dedup.push(g);
    }
    items = dedup;

    // Apply search + platform filters
    // Match by name + edition to make sure queries like "gta premium" work.
    const scores = new Map();
    if(q) items = rankedTitles(items,q,smartMatch,scores);
    else if(!req.query.productType) items = items.filter(gameOnly);
    if(req.query.productType) items=items.filter(g=>productTypePass(req,g));
    if(platform) items = items.filter(x => platformPass(x, platform));
    if(genres.length) items = items.filter(x => genrePass(x.genres || "", genres));
    if(language) items = items.filter(x => languagePass(x, language, region));

    // Build a computed list identical to other catalog endpoints.
    // This guarantees correct language badge, discount price, and preorder badge.
    const store = readStore();
    const rules = (store.rates && store.rates[region]) ? store.rates[region] : [];
    const step = Number(store.settings?.roundStep || 50);
    const discountsIndex = readActiveDiscountsIndex();
    const conceptIndex = buildConceptIndex();
    const newReleaseKeys = buildNewReleaseKeySet();

    let computed = items.map(g => {
      const reg = (g.regions && g.regions[region]) ? g.regions[region] : null;
      const baseStorePrice = currentStorePrice(reg);
      if(!Number.isFinite(baseStorePrice) || baseStorePrice <= 0) return null;

      const dg = (g.id && discountsIndex.byId.get(String(g.id))) || (addon(g) && discountsIndex.byId.get(String(g.productIds?.[region]||''))) || null;

      let discPerc = 0;
      let discountedUntil = null;
      let storePrice = baseStorePrice;
      const dreg=publicDiscountRegionFor(dg,region) || (addon(g)?catalogDiscountRegionFor(g,region):null);
      if(dreg){
        discPerc = Number(dreg.discPerc || 0) || 0;
        discountedUntil = dreg.discountedUntil || null;
        const dPrice = Number(dreg.salePrice || 0);
        if(Number.isFinite(dPrice) && dPrice > 0){
          storePrice = dPrice;
        }else if(discPerc > 0){
          storePrice = Math.max(0, baseStorePrice * (1 - (discPerc/100)));
        }
      }

      const rub = calcRegionRub(store, region, storePrice);
      const anySub = g.regions?.[region]?.sub || "";

      const base = {
        id: g.id,
        name: g.names?.en || g.name,
        isAddon: addon(g),
        edition: englishEdition(g),
        ru: gameRuStatus(g, (typeof R !== 'undefined' ? R : (typeof region !== 'undefined' ? region : 'TR'))),
        sub: anySub,
        platform: g.platform || "PS4 / PS5",
        genres: g.genres || "",
        players: g.players || null,
        size: g.size || null,
        rating: (typeof g.rating !== "undefined" ? g.rating : null),
        ratingCount: Number(g.ratingCount||0)||0,
        publisher: g.publisher || "",
        mediaGallery: Array.isArray(g.mediaGallery) ? g.mediaGallery : [],
        cover: g.cover || "",
        discPerc,
        discountedUntil,
        storePrice,
        finalPriceRub: rub,
        ...(addon(g) && discPerc>0 ? {oldPriceRub:calcRegionRub(store,region,Number(dreg?.originalPrice) || baseStorePrice)} : {}),
        ...memberPrice(g,region,storePrice,store,discPerc),
        conceptId: conceptForGame(g, conceptIndex),
        popRank: g.popRank || 999999,
        isNewRelease: (g._src === "new") || isGameInNewReleases(g, newReleaseKeys, conceptIndex),
        sourceTab: (g._src === "new") ? "new" : ((g._src === "pre") ? "preorders" : "allgames"),
        releaseDate: g.releaseDate || null,
        isPreorder: ((g._src === "pre") || !!g.isPreorder) && isFutureReleaseDateYMD(g.releaseDate)
      };
      if(q) base._score = scores.get(g);
      return base;
    });
    computed = computed.filter(Boolean);
    if (players) computed = computed.filter(x => playersPass(x.players, players));

    // Sorting
    if(q){
      computed.sort((a,b)=> (b._score||0)-(a._score||0));
    }else if(sort === "name"){
      computed.sort((a,b)=>String(a.name||"").localeCompare(String(b.name||"")));
    }else{
      computed.sort((a,b)=>{
        const ra = Number(a.popRank ?? 999999);
        const rb = Number(b.popRank ?? 999999);
        if(ra !== rb) return ra - rb;
        return String(a.name||"").localeCompare(String(b.name||""));
      });
    }

    const total = computed.length;
    const start = (page - 1) * perPage;
    const pageItems = computed.slice(start, start + perPage);
    return res.json({ region, page, perPage, total, items: pageItems });


    // NOTE: response returned above (computed)
  }catch(e){
    res.status(500).json({ error: String(e) });
  }
});
