'use strict';
// One-time import against the live PS95 database, not the Git snapshot.
// Only verified, purchasable preorder products; existing rows are never overwritten.
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const {readCatalog, writeCatalog} = require('../lib/catalog-io');

const productId = /^[A-Z]{2}\d{4}-[A-Z0-9]{9}_\d{2}-[A-Z0-9]{16}$/;
const excludedConcepts = new Set(['10009461', '10009337']);
const excludedName = /god\s*of\s*war[\s:™®-]*laufey|laufey|лаувей|лауфей|metro\s*2039|метро\s*2039/i;
const excludedId = /PPSA19249|PPSA18995|LAUFEY|METRO039|GOZO0000000PS5WW/i;
const ids = g => [...new Set([g?.id, ...Object.values(g?.productIds || {})].filter(Boolean).map(String))];
const excluded = g => excludedConcepts.has(String(g?.conceptId)) ||
  [g?.name, g?.names?.en, g?.names?.ru].some(n => excludedName.test(n || '')) || ids(g).some(i => excludedId.test(i));
const label = g => `${g.name || g.id} [${g.productIds?.UA || g.id}]`;
const today = () => new Intl.DateTimeFormat('sv-SE', {timeZone:'Europe/Amsterdam', year:'numeric', month:'2-digit', day:'2-digit'}).format(new Date());
const hasPrice = g => Object.values(g.regions || {}).some(r => Number.isFinite(r?.salePrice) && r.salePrice > 0);

function index(doc) {
  if (!Array.isArray(doc?.items)) throw Error('Некорректный формат каталога');
  const map = new Map();
  for (const row of doc.items) for (const id of ids(row)) {
    if (!map.has(id)) map.set(id, row);
    else if (map.get(id) !== row) map.set(id, null);
  }
  return map;
}
function find(map, keys) {
  const hits = new Set();
  for (const key of keys) if (map.has(key)) {
    if (!map.get(key)) throw Error('В базе дублируется ID ' + key);
    hits.add(map.get(key));
  }
  if (hits.size > 1) throw Error('Несколько карточек с одним региональным ID: ' + keys.join(', '));
  return [...hits][0];
}
function check(game, requestId, day) {
  if (!game?.id || !game.conceptId || game.productIds?.UA !== requestId || !ids(game).includes(requestId))
    throw Error('PS Store не подтвердил точный украинский ID');
  if (excluded(game)) return 'исключение';
  if (!/^20\d{2}-\d{2}-\d{2}$/.test(game.releaseDate || '') || game.releaseDate <= day)
    throw Error('Не подтверждена будущая дата выхода: ' + (game.releaseDate || 'нет даты'));
  if (!hasPrice(game)) return 'нет доступной цены в пяти регионах';
  if (!game.name || !game.cover || !game.platform) throw Error('Неполная карточка PS Store');
  return null;
}

async function enumerate(catalogPage) {
  const rows = new Map();
  let offset = 0;
  // The official category currently contains product IDs (individual editions).
  for (let pageNum = 0; ; pageNum++) {
    if (pageNum >= 100) throw Error('Не завершена пагинация предзаказов');
    let page;
    for (const size of [24, 8, 1]) {
      try { page = await catalogPage('preorder', offset, size); break; }
      catch (e) { if (size === 1) throw e; await delay(1200); }
    }
    if (!Array.isArray(page?.items)) throw Error('Нет списка предзаказов');
    for (const row of page.items) {
      const u = new URL(row.url);
      const m = u.pathname.match(/^\/ru-ua\/product\/([^/]+)$/);
      if (u.hostname !== 'store.playstation.com' || !m || !productId.test(m[1]))
        throw Error('Не подтверждён точный ID позиции: ' + row.url);
      rows.set(m[1], {id:m[1], name:row.name, url:row.url});
    }
    if (page.next == null) break;
    if (!Number.isInteger(page.next) || page.next <= offset || !page.items.length) throw Error('Некорректная пагинация');
    offset = page.next;
    await delay(200);
  }
  if (!rows.size) throw Error('Официальная категория пуста — импорт отменён');
  return [...rows.values()];
}

async function discover(preDoc, importer, day = today()) {
  const preIndex = index(preDoc), rows = await enumerate(importer.catalogPage);
  const products = [], skipped = [], errors = [];
  console.log('Позиции в официальной категории UA:', rows.length);
  for (const row of rows) {
    try {
      if (excluded(row)) { skipped.push({name:row.name, reason:'исключение'}); continue; }
      if (find(preIndex, [row.id])) { skipped.push({name:row.name, reason:'уже в предзаказах'}); continue; }
      const {game} = await importer.importGame(row.url);
      const reason = check(game, row.id, day);
      if (reason) { skipped.push({name:row.name, reason}); continue; }
      if (find(preIndex, ids(game))) { skipped.push({name:row.name, reason:'уже в предзаказах (региональный ID)'}); continue; }
      products.push({requestId:row.id, game});
      console.log('Подтверждён:', label(game));
    } catch (e) { errors.push(`${row.name} [${row.id}]: ${e.message}`); }
    finally { await delay(150); }
  }
  return {products, skipped, errors};
}

function plan(preDoc, allDoc, entries, day = today()) {
  const p = index(preDoc), a = index(allDoc), added = [], errors = [], skipped = [];
  let allAdded = 0;
  for (const {requestId, game} of entries) {
    try {
      const reason = check(game, requestId, day);
      if (reason) { skipped.push({name:game.name, reason}); continue; }
      const keys = ids(game);
      if (find(p, keys)) { skipped.push({name:game.name, reason:'уже в предзаказах'}); continue; }
      const existing = find(a, keys);
      if (existing && excluded(existing)) { skipped.push({name:game.name, reason:'исключение'}); continue; }
      if (existing && existing.conceptId && String(existing.conceptId) !== String(game.conceptId))
        throw Error('Несовпадение conceptId существующей карточки');
      if (existing?.productIds?.UA && existing.productIds.UA !== requestId)
        throw Error('Несовпадение украинского ID существующей карточки');
      // Reuse the canonical ID, existing manual artwork and descriptions. Do not edit the existing all-games row.
      let row = {...game};
      if (existing) {
        const regions = {...game.regions};
        for (const [region, offer] of Object.entries(existing.regions || {})) {
          // Keep manual data and confirmed original regional IDs when present. A missing price is filled only from the verified offer.
          regions[region] = {...offer, ...regions[region]};
          if (Number(offer?.salePrice) > 0) regions[region] = {...regions[region], ...offer};
        }
        row = {...game, ...existing, id:existing.id, regions, releaseDate:game.releaseDate,
          productIds:{...game.productIds, ...Object.fromEntries(Object.entries(existing.productIds || {}).filter(([,v])=>v))},
          conceptId:game.conceptId, psProductType:game.psProductType};
      }
      if (excluded(row)) { skipped.push({name:game.name, reason:'исключение'}); continue; }
      if (find(p, ids(row))) { skipped.push({name:game.name, reason:'уже в предзаказах'}); continue; }
      if (!existing) { allDoc.items.push({...row}); allAdded++; for (const id of ids(row)) a.set(id,row); }
      preDoc.items.push(row);
      for (const id of ids(row)) p.set(id,row);
      added.push(row);
    } catch (e) { errors.push(`${game.name} [${requestId}]: ${e.message}`); }
  }
  return {preDoc, allDoc, added, allAdded, skipped, errors};
}

function sameFile(a,b) { return a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mtimeMs===b.mtimeMs && a.ctimeMs===b.ctimeMs; }
function readStable(file) {
  const stat = fs.statSync(file), doc = readCatalog(file,true);
  if (!sameFile(stat,fs.statSync(file))) throw Error('База меняется во время чтения: ' + file);
  return {file, stat, doc};
}
function saveTogether(records) {
  const stamp = randomUUID();
  const prepared = records.map(r=>({...r, tmp:r.file+'.'+stamp+'.tmp', backup:r.file+'.bak-preorders-202701-'+stamp}));
  const unchanged = () => { for (const r of prepared) if (!sameFile(r.stat,fs.statSync(r.file))) throw Error('База изменилась во время импорта: '+r.file+'. Повторите после завершения других импортов.'); };
  try {
    unchanged();
    for (const r of prepared) {
      r.doc.updatedAt = new Date().toISOString();
      writeCatalog(r.tmp,r.doc,false);
      fs.chmodSync(r.tmp,r.stat.mode&0o777);
      fs.copyFileSync(r.file,r.backup,fs.constants.COPYFILE_EXCL);
    }
    unchanged();
    // All-games first: a partial failure cannot leave a preorder pointing to a missing all-games row.
    for (const r of prepared) {
      if (!sameFile(r.stat,fs.statSync(r.file))) throw Error('База изменилась: '+r.file);
      fs.renameSync(r.tmp,r.file);
      console.log('Обновлено:',r.file,'Резервная копия:',r.backup);
    }
  } finally { for (const r of prepared) if (fs.existsSync(r.tmp)) fs.unlinkSync(r.tmp); }
}

async function run(apply) {
  const dir = path.join(__dirname,'..','data');
  const preFile = path.join(dir,'preorders.json'), allFile = path.join(dir,'all_games.json');
  const discovered = await discover(readStable(preFile).doc,require('../lib/ps-import'));
  // Fresh snapshots immediately before writing, preserving live updates during network fetches.
  const pre = readStable(preFile), all = readStable(allFile);
  const result = plan(pre.doc,all.doc,discovered.products);
  const errors = [...discovered.errors,...result.errors], skipped = [...discovered.skipped,...result.skipped];
  console.log('\nНовые карточки предзаказов:',result.added.length,'Новые в общей базе:',result.allAdded);
  for (const game of result.added) console.log(' +',label(game),game.releaseDate,game.psProductType);
  for (const {name,reason} of skipped) console.log('Пропуск:',name,'—',reason);
  for (const error of errors) console.warn('Не подтверждено:',error);
  if (apply && result.added.length) saveTogether([...(result.allAdded?[all]:[]),pre]);
  else if (!apply) console.log('Предпросмотр — файлы не изменены.');
  else console.log('Новых подтверждённых позиций нет.');
  if (errors.length) {console.warn('Ошибок:',errors.length,'— неподтверждённые записи не добавлены.');process.exitCode=2;}
}

if (require.main === module) {
  const args=process.argv.slice(2);
  if (args.length!==1 || !['--preview','--apply'].includes(args[0])) {
    console.error('Использование: node scripts/import-missing-preorders-2027-01.cjs --apply'); process.exitCode=1;
  } else run(args[0]==='--apply').catch(e=>{console.error(e.message);process.exitCode=1;});
}
module.exports = {excluded, enumerate, discover, plan, check};
