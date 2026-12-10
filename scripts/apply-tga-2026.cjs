'use strict';
const fs = require('node:fs');
const path = require('node:path');
const campaign = require('./tga-2026.json');
const dir = path.join(__dirname, '..', 'data');
const summaries = [];
for (const filename of ['all_games.json', 'games.json']) {
  const file = path.join(dir, filename);
  const original = fs.readFileSync(file, 'utf8');
  const doc = JSON.parse(original);
  const byId = new Map(doc.items.map(game => [game.id, game]));
  const byRegion = new Map();
  for (const game of doc.items) {
    for (const [region, id] of Object.entries(game.productIds || {})) {
      if (id) byRegion.set(region + '/' + id, game);
    }
  }
  let added = 0, changed = 0, protected14 = 0;
  for (const {game, offers} of campaign) {
    let row = byId.get(game.id) || byRegion.get('TR/' + game.id);
    if (!row) {
      row = {...game, regions:{}};
      doc.items.push(row);
      byId.set(row.id, row);
      added++;
    }
    row.regions ||= {};
    for (const [region, offer] of Object.entries(offers)) {
      const current = row.regions[region] || {};
      if (String(current.discountedUntil || '').startsWith('2026-12-14') && current.discPerc > 0) {
        protected14++;
        continue;
      }
      const fields = filename === 'games.json' ? offer : {currency:offer.currency,salePrice:offer.originalPrice};
      if (filename === 'all_games.json' && row.regions[region]) continue;
      if (Object.entries(fields).every(([key,value]) => current[key] === value)) continue;
      row.regions[region] = {...current,...fields};
      row.productIds ||= {};
      row.productIds[region] ||= game.id;
      changed++;
    }
  }
  if (added || changed) {
    doc.updatedAt = new Date().toISOString();
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(doc), {flag:'wx',mode:fs.statSync(file).mode});
    if (fs.readFileSync(file,'utf8') !== original) throw Error(filename + ' изменился во время обновления. Повторите запуск.');
    fs.renameSync(temp,file);
  }
  summaries.push({file:filename,added,changed,protected14});
}
console.table(summaries);
