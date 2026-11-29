// Run with the storefront stopped so admin writes cannot overlap the migration.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const verified = require('../data/vr-support.json');

for (const section of ['all_games', 'games', 'newreleases', 'preorders']) {
  const file = path.join(__dirname, '..', 'data', section + '.json');
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  let changed = 0;
  for (const game of doc.items) {
    if (game.psProductType === 'addon') continue;
    const ids = [game.id, ...Object.values(game.productIds || {})];
    const id = ids.find(value => Object.hasOwn(verified, value));
    if (!id) continue;
    const support = { ...verified[id], ...game.vrSupport };
    if (Object.keys(support).every(key => support[key] === game.vrSupport?.[key])) continue;
    game.vrSupport = support;
    changed++;
  }
  if (changed) {
    doc.updatedAt = new Date().toISOString();
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporary, JSON.stringify(doc), {flag:'wx', mode:fs.statSync(file).mode});
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, {force:true});
    }
  }
  console.log(section + ': ' + changed);
}
