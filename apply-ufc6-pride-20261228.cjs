'use strict';

// PlayStore95: add only UFC 6: PRIDE FC Expansion to the live Timeweb catalog.
// Data verified in the five official PS Store product pages on 2026-12-28.
// node apply-ufc6-pride-20261228.cjs --preview (no writes)
// node apply-ufc6-pride-20261228.cjs --apply   (backup + atomic replacement)
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {readCatalog, writeCatalog} = require('./lib/catalog-io');

const ID = 'EP0006-PPSA23566_00-UFC6DLC100000001';
const BASE = 'EP0006-PPSA23566_00-BASEUFC6GAME0000';
const ULTIMATE = 'EP0006-PPSA23566_00-ULTIMATEEDITION0';
const NAME = 'EA SPORTS™ UFC® 6: PRIDE FC® Expansion';
const NAME_RU = 'EA SPORTS™ UFC™ 6 — дополнение PRIDE FC®';
const COVER = 'https://image.api.playstation.com/vulcan/ap/rnd/202611/2420/8aeb18379504906962e389e26eb24f7db7c8c6cfa0e3aa0f.png';
const OFFERS = {
  TR: [999, 'TRY'],
  UA: [799, 'UAH'],
  PL: [89, 'PLN'],
  IN: [1599, 'INR'],
  US: [19.99, 'USD'],
};

function ids(row) {
  return [row.id, ...Object.values(row.productIds || {})].filter(Boolean).map(String);
}

function prepare(doc) {
  if (!Array.isArray(doc?.items)) throw Error('Некорректный формат all_games.json.');
  const base = doc.items.filter(row => ids(row).includes(BASE));
  if (base.length !== 1 || !base[0].conceptId) {
    throw Error('В текущей базе нет единственной основной карточки UFC 6 с conceptId. База не изменена.');
  }
  const parents = doc.items.filter(row => ids(row).some(id => id === BASE || id === ULTIMATE));
  const concepts = [...new Set(parents.map(row => String(row.conceptId || '').trim()).filter(Boolean))];
  if (!concepts.length) throw Error('Не найдена связь с UFC 6.');
  const found = doc.items.filter(row => ids(row).includes(ID));
  if (found.length > 1) throw Error('В базе уже есть дубликаты PRIDE FC. Ничего не изменено.');

  if (found.length === 1) {
    const row = found[0];
    if (row.psParentConcepts != null && !Array.isArray(row.psParentConcepts)) {
      throw Error('Некорректный psParentConcepts существующей записи. База не изменена.');
    }
    const previous = (row.psParentConcepts || []).map(String);
    const linked = [...new Set([...previous, ...concepts])];
    const needsLink = concepts.some(c => !previous.includes(c));
    const needsType = row.psProductType !== 'addon';
    if (!needsLink && !needsType) return {changed:false, action:'Дополнение уже есть и привязано', row};
    // Repair only the DLC link/type, not its stored offers or any other fields.
    const updated = {...row, psProductType:'addon', psParentConcepts:linked};
    return {
      changed:true, action:'Исправлена привязка существующего дополнения', row:updated,
      doc:{...doc, updatedAt:new Date().toISOString(), items:doc.items.map(r => r === row ? updated : r)},
    };
  }

  const productIds = Object.fromEntries(Object.keys(OFFERS).map(code => [code, ID]));
  const regions = Object.fromEntries(Object.entries(OFFERS).map(([code, [salePrice, currency]]) => [
    code, {currency, salePrice, originalPrice:salePrice, discPerc:0, discountedUntil:null,
      ru:'unknown', sub:'', languages:[], platforms:['PS5'], eaPlayOffer:{percent:10, until:null}},
  ]));
  const row = {
    id:ID, name:NAME, names:{en:NAME, ru:NAME_RU}, productIds,
    // The parent connection is explicit; do not guess a separate Sony concept ID for the DLC.
    psParentConcepts:concepts, psProductType:'addon', edition:'Add-on',
    platform:'PS5', cover:COVER, releaseDate:'2026-12-11',
    publisher:'EA Swiss Sarl', genres:'Sport', players:'1 - 2 игроков',
    description:'Дополнение возвращает турниры японской организации PRIDE FC, добавляет новый ринг, правила боёв и режим Grand Prix с 20 бойцами. Для запуска требуется UFC 6.',
    regions, importedAt:new Date().toISOString(),
  };
  return {
    changed:true, action:'Добавлено новое дополнение', row,
    doc:{...doc, updatedAt:new Date().toISOString(), items:[...doc.items, row]},
  };
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function run(file, apply) {
  const before = fs.statSync(file);
  const doc = readCatalog(file, true);
  const result = prepare(doc);
  console.log(result.action + ': ' + NAME);
  console.log('Родительские conceptId:', result.row.psParentConcepts?.join(', ') || '—');
  for (const [region, offer] of Object.entries(result.row.regions || {})) {
    console.log(region, offer.salePrice, offer.currency || '', offer.eaPlayOffer ? '(EA Play)' : '');
  }
  console.log('Записей:', doc.items.length, '→', result.doc?.items.length ?? doc.items.length);
  if (!result.changed) return;
  if (!apply) {
    console.log('Предпросмотр: файл не изменён. Для записи запустите с --apply.');
    return;
  }
  const nonce = randomUUID();
  const stage = file + '.' + nonce + '.tmp';
  const backup = file + '.bak-ufc6-pride-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + nonce.slice(0,8);
  try {
    if (!sameFile(before, fs.statSync(file))) throw Error('База изменилась во время чтения. Повторите после окончания импорта.');
    writeCatalog(stage, result.doc, false);
    fs.chmodSync(stage, before.mode & 0o777);
    // Verify the exact original file is still current before backup and replacement.
    if (!sameFile(before, fs.statSync(file))) throw Error('База изменилась во время подготовки. Повторите позже.');
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
    if (!sameFile(before, fs.statSync(file))) throw Error('База изменилась во время резервного копирования. Запись отменена.');
    fs.renameSync(stage, file);
    console.log('Готово. Резервная копия:', backup);
  } finally {
    if (fs.existsSync(stage)) fs.unlinkSync(stage);
  }
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args.some(arg => !['--preview','--apply','--check'].includes(arg)) ||
        (args.includes('--apply') && (args.includes('--preview') || args.includes('--check')))) {
      throw Error('Используйте --preview или --apply.');
    }
    run(path.join(__dirname, 'data', 'all_games.json'), args.includes('--apply'));
  } catch (error) {
    console.error('Ошибка:', error.message);
    process.exitCode = 1;
  }
}

module.exports = {prepare, run};
