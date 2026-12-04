const offers = {
  "UA": {
    "originalPrice": 2449,
    "salePrice": 734.7,
    "discPerc": 70,
    "discountedUntil": "2026-12-14T23:59:00.000Z",
    "currency": "UAH"
  },
  "TR": {
    "originalPrice": 2519.99,
    "salePrice": 755.99,
    "discPerc": 70,
    "discountedUntil": "2026-12-14T23:59:00.000Z",
    "currency": "TRY"
  },
  "US": {
    "originalPrice": 69.99,
    "salePrice": 20.99,
    "discPerc": 70,
    "discountedUntil": "2026-12-15T07:59:00.000Z",
    "currency": "USD"
  },
  "PL": {
    "originalPrice": 349,
    "salePrice": 104.7,
    "discPerc": 70,
    "discountedUntil": "2026-12-14T23:59:00.000Z",
    "currency": "PLN"
  },
  "IN": {
    "originalPrice": 5599,
    "salePrice": 1679,
    "discPerc": 70,
    "discountedUntil": "2026-12-14T23:59:00.000Z",
    "currency": "INR"
  }
};
const fs = require('node:fs');
const path = require('node:path');
const dir = path.join(__dirname, '..', 'data');
const id = 'EP0002-PPSA07950_00-CODMW2CROSSGEN01';
const matches = game => game.id === id || game.productIds?.TR === id;
const file = path.join(dir, 'games.json');
const db = JSON.parse(fs.readFileSync(file, 'utf8'));
const catalog = JSON.parse(fs.readFileSync(path.join(dir, 'all_games.json'), 'utf8'));
const rows = db.items.filter(matches);
if (rows.length > 1) throw Error('Для MWII найдено несколько записей скидок.');
const row = rows[0] || catalog.items.find(matches);
if (!row) throw Error('MWII Cross-Gen отсутствует в каталоге.');
let changed = false;
for (const [region, offer] of Object.entries(offers)) {
  if (Date.parse(offer.discountedUntil) <= Date.now()) continue;
  const previous = row.regions[region] || {};
  if (Object.entries(offer).every(([key, value]) => previous[key] === value)) continue;
  row.regions[region] = {...previous, ...offer};
  changed = true;
}
if (changed) {
  if (!rows.length) db.items.push(row);
  db.updatedAt = new Date().toISOString();
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(db), {flag:'wx', mode:fs.statSync(file).mode});
  fs.renameSync(temp, file);
}
console.log(changed ? 'Скидка MWII Cross-Gen сохранена' : 'Изменений нет');
