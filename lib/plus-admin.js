'use strict';

const crypto = require('node:crypto');
const regions = ['TR', 'UA', 'PL', 'IN', 'US'];
const offset = 3 * 3600000;
const day = t => new Date(Number(t) + offset).toISOString().slice(0, 10);
const validDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  Number.isFinite(Date.parse(s)) && day(Date.parse(s)) === s;
const token = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function groups(rows, region) {
  const map = new Map();
  for (const game of rows) {
    const date = day(game.regions[region].psPlusOffer.until);
    if (!map.has(date)) map.set(date, []);
    map.get(date).push(game);
  }
  return [...map].sort(([a],[b]) => a.localeCompare(b));
}

function install({app, requireAdmin, catalog, read, cache, write, addon, visible}) {
  const route = '/api/admin/psplus-sales';
  function offers(doc) {
    const out = [], now = Date.now();
    for (const g of doc.items) for (const r of regions) {
      const reg = g.regions?.[r], d = reg?.psPlusOffer;
      if (!(d?.until > now) || !Number.isFinite(new Date(Number(d.until)+offset).getTime())) continue;
      // Use the exact product, region and offer revision. Editions can share a concept and a name.
      out.push({reg, game:g, key:token([g.id,g.productIds?.[r],r,d]), id:g.productIds?.[r] || g.id,
        name:g.names?.en || g.name || g.id || '', edition:g.edition, addon:addon(g), region:r,
        currency:reg.currency, date:day(d.until), base:d.base, price:d.price, percent:d.percent, until:d.until});
    }
    return out;
  }

  app.get(route, requireAdmin, (req,res) => {
    const doc = cache(catalog,null);
    if (!Array.isArray(doc?.items)) return res.status(500).json({ok:false,error:'Не удалось прочитать каталог'});
    const live = new Map(regions.map(r => [r,new Set(visible(r))]));
    const items = offers(doc).map(({reg,game,...o}) => ({...o, visible:live.get(o.region).has(game)}));
    res.set('Cache-Control','no-store').json({ok:true,items});
  });

  app.post(route, requireAdmin, (req,res) => {
    const bad = (error,status=400) => res.status(status).json({ok:false,error});
    const {keys,action,price,date,time} = req.body || {};
    if (!Array.isArray(keys) || !keys.length || !['delete','edit'].includes(action)) return bad('Проверьте выбор');
    try {
      // Work on an independent snapshot. Invalid requests must never change the public cache.
      const doc = read(catalog), wanted = new Set(keys);
      const rows = offers(doc).filter(o => wanted.has(o.key));
      if (rows.length !== keys.length || new Set(rows.map(o=>o.key)).size !== keys.length) {
        return bad('Предложения изменились. Обновите список.',409);
      }
      if (action === 'edit') {
        if (!validDate(date)) return bad('Проверьте дату');
        if (rows.length !== 1 && (price !== undefined || time !== undefined)) return bad('Укажите один товар');
        if (time !== undefined && (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) {
          return bad('Проверьте время окончания');
        }
        for (const row of rows) {
          const d = row.reg.psPlusOffer;
          const until = time === undefined ? Date.parse(date)+(Number(d.until)+offset)%86400000-offset
            : Date.parse(date+'T'+time+':00+03:00');
          if (until <= Date.now()) return bad('Этот срок уже истёк');
          if (price !== undefined) {
            if (!Number.isFinite(price) || price <= 0 || !(price < d.base) || +price.toFixed(2) !== price) {
              return bad('Укажите цену больше нуля и меньше обычной, до двух знаков после запятой');
            }
            const pct = Math.round((1-price/d.base)*100);
            if (pct < 1 || pct > 99) return bad('Скидка должна быть от 1 до 99 %');
            d.price = price;
            d.percent = pct;
          }
          d.until = until;
        }
      } else {
        for (const row of rows) delete row.reg.psPlusOffer;
      }
      doc.updatedAt = new Date().toISOString();
      write(catalog,doc);
      res.json({ok:true,changed:rows.length});
    } catch (error) {
      console.error('PS Plus',error.message);
      return bad('Не удалось сохранить каталог. Обновите список и повторите попытку.',500);
    }
  });
}
module.exports = {groups,install,day,validDate};
