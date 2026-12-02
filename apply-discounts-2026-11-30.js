'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const catalog = read('data/all_games.json');
const sales = read('data/games.json');
const batch = read('updates/discounts-2026-11-30.json');
if (![catalog.items, sales.items, batch.items].every(Array.isArray)) throw Error('Неверный формат базы');
const catalogById = new Map(catalog.items.map(row => [row.id, row]));
const salesById = new Map(sales.items.map(row => [row.id, row]));
const currencies = {TR:'TRY', UA:'UAH', PL:'PLN', IN:'INR', US:'USD'};
const now = Date.now();
let added = 0, changed = 0, skipped = 0;
for (const {id, offers} of batch.items) {
  const game = catalogById.get(id);
  if (!game) { skipped++; continue; }
  const existing = salesById.get(id);
  const row = existing || {...game, regions:{}};
  let dirty = false;
  for (const [region, offer] of Object.entries(offers)) {
    const {productId, salePrice, originalPrice, discPerc, discountedUntil} = offer;
    if (productId !== (game.productIds?.[region] || game.id)) continue;
    if (!currencies[region] || !(Date.parse(discountedUntil) > now)) continue;
    if (!(salePrice > 0 && originalPrice > salePrice && discPerc > 0 && discPerc <= 100)) throw Error('Неверная цена для ' + id);
    const price = {salePrice, originalPrice, discPerc, discountedUntil, currency:currencies[region]};
    const previous = row.regions?.[region];
    if (previous && Object.entries(price).every(([key,value]) => previous[key] === value)) continue;
    row.regions ||= {};
    row.regions[region] = {...game.regions?.[region], ...previous, ...price};
    dirty = true;
  }
  if (!dirty) continue;
  if (existing) { changed++; continue; }
  sales.items.push(row);
  salesById.set(id,row);
  added++;
}
if (added || changed) {
  sales.updatedAt = new Date().toISOString();
  const dest = path.join(root,'data/games.json');
  const temp = dest + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(sales), {flag:'wx', mode:fs.statSync(dest).mode});
    fs.renameSync(temp,dest);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}
console.log('Добавлено: %d · Обновлено: %d · Отсутствует в каталоге: %d', added, changed, skipped);
