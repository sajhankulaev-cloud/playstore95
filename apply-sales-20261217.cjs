'use strict';
const fs = require('node:fs');
const path = require('node:path');
const dir = [__dirname, path.dirname(__dirname)].map(root=>path.join(root,'data'))
  .find(folder=>fs.existsSync(path.join(folder,'all_games.json')));
if (!dir) throw Error('Запусти файл из папки сайта или scripts');
const offers = require('./sales-20261217.json');
const currency = {TR:'TRY', UA:'UAH', PL:'PLN', IN:'INR', US:'USD'};
const now = Date.now();
if (now >= Date.parse('2027-01-09T08:00:00Z')) throw Error('Подборка устарела');

function openCatalog(name){
  const filename = path.join(dir,name+'.json');
  const stat = fs.statSync(filename);
  const doc = JSON.parse(fs.readFileSync(filename,'utf8'));
  if (!doc.items?.length) throw Error('Пустой каталог '+name);
  const byId = new Map(), bySku = new Map();
  function index(game){
    byId.set(game.id,byId.has(game.id)?null:game);
    for(const region of Object.keys(currency)){
      const key = region+'/'+(game.productIds?.[region] || game.id);
      bySku.set(key,bySku.has(key)?null:game);
    }
  }
  doc.items.forEach(index);
  return {filename,stat,doc,byId,bySku,index,dirty:false};
}
function match(db,region,sku,id){
  const direct = db.byId.get(id);
  const exact = db.bySku.get(region+'/'+sku);
  if(direct===null || exact===null || (direct && exact && direct!==exact)) return null;
  const game = exact || direct;
  if(game?.productIds?.[region] && game.productIds[region]!==sku) return null;
  return game;
}
function change(db,reg,fields){
  if(Object.keys(fields).every(k=>reg[k]===fields[k])) return false;
  Object.assign(reg,fields);
  db.dirty=true;
  return true;
}
const catalog = openCatalog('all_games');
const sales = openCatalog('games');
const stats = Object.fromEntries(Object.keys(currency).map(r=>[r,{games:0,addons:0,expired:0,removed:0,skipped:0}]));
const seen = new Set();
for(const [r,sku,id,originalPrice,salePrice,discPerc,discountedUntil] of offers){
  const key = r+'/'+sku;
  if(seen.has(key) || !currency[r] || !sku || !id || !(salePrice>0 && originalPrice>=salePrice) ||
     (discPerc ? !(discPerc>0 && discPerc<100 && originalPrice>salePrice && Number.isFinite(Date.parse(discountedUntil))) : salePrice!==originalPrice))
    throw Error('Некорректное предложение '+key);
  seen.add(key);
  const count=stats[r];
  if(discPerc && Date.parse(discountedUntil)<=now){count.expired++;continue;}
  const base=match(catalog,r,sku,id);
  let row=match(sales,r,sku,id);
  if(!base || row===null || (base.productIds?.[r]||base.id)!==sku){
    console.warn('Пропуск, проверь ID',key,id);
    count.skipped++;
    continue;
  }
  const regular={currency:currency[r],originalPrice,salePrice:originalPrice,discPerc:0,discountedUntil:null};
  base.regions ||= {};
  const old=base.regions[r];
  if(!old?.salePrice || (!discPerc && old.discPerc>0)){
    base.regions[r]={...old,...regular};
    base.productIds ||= {};
    base.productIds[r]=sku;
    catalog.dirty=true;
  }
  if(!row){
    if(!discPerc) continue;
    row={...base,productIds:{...base.productIds},regions:{}};
    sales.doc.items.push(row);
    sales.index(row);
    sales.dirty=true;
  }
  row.regions ||= {};
  row.productIds ||= {};
  if(!row.productIds[r]){row.productIds[r]=sku;sales.dirty=true;}
  const reg=row.regions[r] ||= {...base.regions[r]};
  if(change(sales,reg,{currency:currency[r],originalPrice,salePrice,discPerc,discountedUntil})){
    if(!discPerc)count.removed++;
    else if(base.psProductType==='addon')count.addons++;
    else count.games++;
  }
}
console.table(stats);
const changed=[catalog,sales].filter(db=>db.dirty);
if(!changed.length){console.log('Изменений нет');process.exit(0);}
if(process.argv.includes('--preview')){console.log('Предпросмотр');process.exit(0);}
const backup=path.join(dir,'backup-sales-'+now);
fs.mkdirSync(backup,{mode:0o700});
function check(db){
  const s=fs.statSync(db.filename);
  if(s.ino!==db.stat.ino || s.mtimeMs!==db.stat.mtimeMs || s.size!==db.stat.size)
    throw Error('Файл изменился, повтори запуск: '+db.filename);
}
try{
  for(const db of changed){
    db.doc.updatedAt=new Date(now).toISOString();
    db.temp=db.filename+'.'+process.pid+'.tmp';
    fs.writeFileSync(db.temp,JSON.stringify(db.doc),{flag:'wx',mode:db.stat.mode});
    fs.copyFileSync(db.filename,path.join(backup,path.basename(db.filename)),fs.constants.COPYFILE_EXCL);
  }
  console.log('Резервная копия:',backup);
  [catalog,sales].forEach(check);
  for(const db of changed){
    check(db);
    fs.renameSync(db.temp,db.filename);
  }
}finally{
  for(const db of changed)if(db.temp)fs.rmSync(db.temp,{force:true});
}
