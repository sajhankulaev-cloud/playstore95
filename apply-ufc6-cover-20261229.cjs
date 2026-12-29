'use strict';

// Change artwork only. Run at the PlayStore95 Timeweb repository root.
// --preview (default): inspect changes; --apply: save with backups.
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {readCatalog, writeCatalog} = require('./lib/catalog-io');

const ID = 'EP0006-PPSA23566_00-BASEUFC6GAME0000';
const COVER = '/img/covers/ufc6-standard-20261229.webp';
const FILES = ['all_games.json','games.json','newreleases.json','preorders.json'];

function isStandard(row) {
  return row?.id === ID || Object.values(row?.productIds || {}).includes(ID);
}
function prepare(doc) {
  if (!Array.isArray(doc?.items)) throw Error('Некорректный формат каталога.');
  let matches = 0, changed = 0;
  const items = doc.items.map(row => {
    if (!isStandard(row)) return row;
    matches++;
    if (row.cover === COVER) return row;
    changed++;
    return {...row,cover:COVER};
  });
  return {matches,changed,doc:changed ? {...doc,items} : doc};
}
function equalStat(a,b) {
  return a.dev===b.dev && a.ino===b.ino && a.size===b.size &&
    a.mtimeMs===b.mtimeMs && a.ctimeMs===b.ctimeMs;
}
function stat(file) { return fs.statSync(file); }
function ensureUnchanged(file,before) {
  if (!equalStat(before, stat(file))) throw Error('Файл изменился параллельно: '+file+'. Запустите после окончания импорта.');
}
function run({root=__dirname,apply=false}={}) {
  const artwork = path.join(root,'public',COVER.slice(1));
  const image = fs.readFileSync(artwork);
  if (image.length < 20 || image.toString('ascii',0,4)!=='RIFF' ||
      image.toString('ascii',8,12)!=='WEBP') throw Error('Не найдена корректная локальная обложка WebP.');
  const data = path.join(root,'data');
  const nonce = randomUUID();
  const stages = [];
  let total = 0, changed = 0;
  try {
    for (const name of FILES) {
      const file = path.join(data,name);
      if (!fs.existsSync(file)) {
        if (name==='all_games.json') throw Error('Отсутствует актуальная база all_games.json.');
        continue;
      }
      const before = stat(file);
      const result = prepare(readCatalog(file,true));
      ensureUnchanged(file,before);
      total += result.matches;
      changed += result.changed;
      console.log(name+': найдено '+result.matches+', обложек к замене '+result.changed);
      if (name==='all_games.json' && !result.matches)
        throw Error('UFC 6 Standard не найден в актуальной базе. Ничего не изменено.');
      if (apply && result.changed) {
        const stage = file+'.'+nonce+'.cover.tmp';
        const backup = file+'.bak-ufc6-cover-'+nonce;
        stages.push({file,before,stage,backup});
        writeCatalog(stage,result.doc,false);
        fs.chmodSync(stage,before.mode & 0o777);
      }
    }
    if (!changed) {
      console.log('Обложка уже установлена. Ничего не изменено.');
      return;
    }
    if (!apply) {
      console.log('Предпросмотр: '+changed+' из '+total+' записей. Файлы не изменены.');
      return;
    }
    for (const {file,before} of stages) ensureUnchanged(file,before);
    for (const {file,backup,before} of stages) {
      fs.copyFileSync(file,backup,fs.constants.COPYFILE_EXCL);
      ensureUnchanged(file,before);
    }
    for (const {file,before} of stages) ensureUnchanged(file,before);
    for (const {file,stage,backup,before} of stages) {
      ensureUnchanged(file,before);
      fs.renameSync(stage,file);
      console.log('Обновлено: '+file+'; резервная копия: '+backup);
    }
    console.log('Готово: '+changed+' записей UFC 6 Standard.');
  } finally {
    for (const {stage} of stages) if (fs.existsSync(stage)) fs.unlinkSync(stage);
  }
}
if (require.main===module) {
  try {
    const args=process.argv.slice(2);
    if (args.some(arg=>!['--preview','--apply','--check'].includes(arg)) ||
        (args.includes('--apply') && args.some(arg=>arg!=='--apply')))
      throw Error('Используйте --preview или --apply.');
    run({apply:args.includes('--apply')});
  } catch (error) {
    console.error('Ошибка:',error.message);
    process.exitCode=1;
  }
}
module.exports={prepare,run};
