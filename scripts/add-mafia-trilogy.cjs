const fs = require('node:fs');
const path = require('node:path');
const records = require('./mafia-trilogy.json');
for (const name of ['all_games', 'games']) {
  const entry = records[name];
  const file = path.join(__dirname, '..', 'data', name + '.json');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ids = new Set([entry.id, ...Object.values(entry.productIds)]);
  if (db.items.some(g => [g.id,...Object.values(g.productIds || {})].some(id => ids.has(id)))) {
    console.log(name + ': запись уже существует');
    continue;
  }
  db.items.push(entry);
  db.updatedAt = new Date().toISOString();
  const temp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(db), {flag:'wx', mode:fs.statSync(file).mode});
  fs.renameSync(temp, file);
  console.log(name + ': добавлена Mafia: Trilogy');
}
