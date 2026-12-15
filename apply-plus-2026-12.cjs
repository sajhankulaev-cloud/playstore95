'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {game, rows} = require('./plus-2026-12.json');
const file = path.resolve(__dirname, '../data/all_games.json');
const firstWave = Date.parse('2026-12-15T17:00:00Z');
const secondWave = Date.parse('2026-12-22T17:00:00Z');
const delayed = new Set([
  'EP1470-PPSA29629_00-MARVELADOTEMUPS5',
  'EP4829-PPSA21219_00-TOTSGAME0000SIEE',
  'EB1794-PPSA29141_00-LEGOPARTYSIEE000'
]);

// The US release was not yet on sale when the other stores opened.
async function usClassic(){
  const url = new URL('https://web.np.playstation.com/api/graphql/v1/op');
  url.search = new URLSearchParams({
    operationName:'productRetrieveForCtasWithPrice',
    variables:JSON.stringify({productId:game.id}),
    extensions:JSON.stringify({persistedQuery:{version:1,sha256Hash:'911a43f47dbbf7b2f3d513d6237dedfd679e57af3f34787667a22ecad6a249cd'}})
  });
  const response = await fetch(url,{headers:{'content-type':'application/json','x-psn-store-locale-override':'en-US'},signal:AbortSignal.timeout(12000)});
  const product = (await response.json()).data?.productRetrieve;
  if(product?.id !== game.id) throw Error('Sony не вернула товар');
  const offer = product.webctas.map(c=>c.price).find(p=>p?.currencyCode==='USD' && p.tierLabel==='TIER_30' && p.isTiedToSubscription && p.discountedValue===0 && p.basePriceValue>0);
  if(!offer) throw Error('Sony ещё не подтвердила Premium');
  const value = offer.basePriceValue/100;
  return {currency:'USD',salePrice:value,originalPrice:value,ru:'unknown',platforms:['PS4','PS5']};
}

function updatePlans(reg, row){
  const plans = new Set([reg.sub,...(reg.subscriptions || [])].filter(Boolean));
  if(row.remove){
    if(!plans.delete(row.tier)) return;
    reg.subscriptions = [...plans];
  }else{
    plans.delete(row.tier);
    reg.subscriptions = [row.tier,...plans];
  }
  reg.sub = reg.subscriptions[0] || '';
}

async function apply(){
  const now = Date.now();
  if(now >= Date.parse('2027-01-01T00:00:00Z')) throw Error('Обновление предназначено для декабря 2026 г.');
  if(now >= firstWave){
    try{ rows.find(row=>row.id===game.id).missing.US = await usClassic(); }
    catch(e){ console.warn('US Ratchet & Clank пропущена:',e.message); }
  }
  const stat = fs.statSync(file);
  const doc = JSON.parse(fs.readFileSync(file,'utf8'));
  const stats = {};
  for(const row of rows){
    const matches = doc.items.filter(x=>x.id===row.id || Object.entries(row.ids).some(([r,id])=>x.productIds?.[r]===id));
    if(matches.length>1) throw Error('Несколько записей для '+row.name);
    if(!matches.length && row.remove) continue;
    if(!matches.length && row.id===game.id) doc.items.push(game);
    const item = matches[0] || (row.id===game.id ? game : null);
    if(!item || item.psProductType==='addon') throw Error('Проверь ID '+row.name);
    item.productIds ||= {};
    for(const [region,id] of Object.entries(row.ids)){
      if(region==='US' && row.name!=='The Alters' && now < (delayed.has(row.id)?secondWave:firstWave)) continue;
      if(item.productIds[region] && item.productIds[region]!==id) throw Error('Другой ID '+row.name+' '+region);
      const old = item.regions[region];
      if(!old && row.remove) continue;
      if(!old && !row.missing[region]){
        if(region==='US' && row.id===game.id) continue;
        throw Error('Нет данных '+row.name+' '+region);
      }
      const before = JSON.stringify(old);
      const reg = item.regions[region] ||= {...row.missing[region]};
      if(!row.remove) item.productIds[region] = id;
      updatePlans(reg,row);
      if(before!==JSON.stringify(reg)){
        const counts = stats[region] ||= {extra:0,deluxe:0,removed:0};
        counts[row.remove?'removed':row.tier.slice(7)]++;
      }
    }
  }
  if(now<firstWave) console.log('Повтори запуск после 20:00 МСК 15 декабря для США.');
  if(now<secondWave) console.log('Повтори запуск после 20:00 МСК 22 декабря для трёх игр США.');
  if(!Object.keys(stats).length) return console.log('Изменений нет.');
  const temp = file+'.'+process.pid+'.tmp';
  const backup = file+'.before-plus-'+Date.now()+'.bak';
  doc.updatedAt = new Date().toISOString();
  try{
    fs.writeFileSync(temp, JSON.stringify(doc), {flag:'wx',mode:stat.mode});
    fs.copyFileSync(file,backup,fs.constants.COPYFILE_EXCL);
    const current = fs.statSync(file);
    if(current.ino!==stat.ino || current.mtimeMs!==stat.mtimeMs || current.size!==stat.size) throw Error('Каталог изменился, повтори запуск.');
    fs.renameSync(temp,file);
  }finally{fs.rmSync(temp,{force:true});}
  console.log('Резервная копия:',backup);
  console.table(stats);
}
apply().catch(e=>{console.error(e.message);process.exitCode=1;});
