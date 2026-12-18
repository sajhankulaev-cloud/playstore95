'use strict';
// Run next to server.js. --check is read only. No network or third-party modules.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const snapshot=fs.readFileSync(path.join(__dirname,'psplus-20261218.json'));
if(hash(snapshot)!=='dce9f31c7bfc402d065a94a67eea1f572207452104074e4a902912d53446dec7')throw Error('Файл данных PS Plus повреждён или относится к другой версии.');
const rows=JSON.parse(snapshot),now=Date.now(),dry=process.argv.includes('--check');
if(process.argv.slice(2).some(a=>a!=='--check'))throw Error('Допустимый параметр — --check');
const ymd=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Amsterdam'}).format(now);
function read(file){
  const filename=path.join(__dirname,'data',file),data=fs.readFileSync(filename),doc=JSON.parse(data);
  if(!Array.isArray(doc.items)||(!doc.items.length&&file==='all_games.json'))throw Error('Проверьте '+filename);
  const index=new Map();
  function add(g){
    for(const k of new Set([g.id,...Object.values(g.productIds||{})])){
      if(!k)continue;
      if(!index.has(k))index.set(k,new Set());
      index.get(k).add(g);
    }
  }
  doc.items.forEach(add);
  return {filename,doc,hash:hash(data),index,add,changed:false};
}
const catalog=read('all_games.json'), sales=read('games.json');
function active(q){
  if(!(q?.discPerc>0))return false;
  const end=String(q.discountedUntil||'').trim();
  if(!end)return true;
  if(/^\d{4}-\d{2}-\d{2}$/.test(end))return end>=ymd;
  return !(Date.parse(end)<=now);
}
function copiedOldOffer(q,v){
  return !!(q && v.undated && !q.discountedUntil && q.currency===v.currency &&
    q.salePrice===v.undated[0] && q.originalPrice===v.undated[1] && q.discPerc===v.undated[2] &&
    q.originalPrice===v.offer.base && q.salePrice<q.originalPrice);
}
const stats=Object.fromEntries(['TR','UA','PL','IN','US'].map(r=>[r,{games:0,addons:0,updated:0,unchanged:0,expired:0,skipped:0}]));
let added=0,stale=0;
const warnings=[];
for(const row of rows){
  const matches=new Set();
  for(const id of [row.id,...Object.values(row.regions).map(v=>v.id)])
    for(const g of catalog.index.get(id)||[])matches.add(g);
  let g=matches.size===1?[...matches][0]:null,fresh=false;
  if(!matches.size && row.new){g=structuredClone(row.new);fresh=true;}
  for(const [r,v] of Object.entries(row.regions)){
    const s=stats[r],a=v.offer,skip=msg=>{s.skipped++;warnings.push(r+' '+v.id+' — '+msg);};
    if(a.until<=now){s.expired++;continue;}
    if(!g){skip(matches.size?'неоднозначный ID':'нет товара в каталоге');continue;}
    if(g.productIds?.[r] && g.productIds[r]!==v.id){skip('другой ID региона');continue;}
    if(g.id!==v.id && !g.productIds?.[r] && g.id!==row.id){skip('не удалось подтвердить издание');continue;}
    const old=g.regions?.[r],prev=old?.psPlusOffer;
    if(old?.currency && old.currency!==v.currency){skip('другая валюта');continue;}
    if(prev?.until>now && (Number(old.salePrice)!==a.base || ['until','base','price','percent'].some(k=>prev[k]!==a[k]))){skip('уже есть другое предложение PS Plus');continue;}
    const others=new Set([...(sales.index.get(v.id)||[]),...(sales.index.get(g.id)||[])]);
    const saleRows=[...others].map(item=>({item,q:item.regions?.[r]})).filter(e=>active(e.q));
    // Only the exact stale, undated PS Store copies in the original snapshot
    // are eligible for cleanup. Respect newer dates and admin discounts.
    const staleCat=copiedOldOffer(old,v);
    if((active(old)&&!staleCat) || saleRows.some(({item,q})=>!staleCat ||
        (item.productIds?.[r]||item.id)!==v.id || !copiedOldOffer(q,v))){
      skip('действующая обычная скидка или ручная правка');continue;
    }
    const normalized={originalPrice:a.base,salePrice:a.base,discPerc:0,discountedUntil:null};
    const next={...(old || v.defaultData || {ru:'unknown'}),currency:v.currency,...normalized,psPlusOffer:a};
    if(fresh){catalog.doc.items.push(g);catalog.add(g);fresh=false;added++;}
    if(g.productIds?.[r]!==v.id || JSON.stringify(old)!==JSON.stringify(next)){
      (g.productIds??={})[r]=v.id;
      (g.regions??={})[r]=next;
      catalog.add(g);catalog.changed=true;s.updated++;
    }else s.unchanged++;
    for(const {q} of saleRows){Object.assign(q,normalized);sales.changed=true;stale++;}
    s[row.addon?'addons':'games']++;
  }
}
console.table(stats);
console.log('Новых товаров:',added,' | Устаревших копий цен без даты в games.json:',stale);
for(const line of warnings)console.warn('Пропуск:',line);
const files=[catalog,sales].filter(db=>db.changed);
if(dry){console.log('Проверка завершена. Файлы не изменены.');process.exit(0);}
if(!files.length){console.log('Изменений нет.');process.exit(0);}
const committed=[],pending=[];
const check=db=>{if(hash(fs.readFileSync(db.filename))!==db.hash)throw Error('Файл изменился. Повторите запуск: '+db.filename);};
try{
  for(const db of files){
    db.doc.updatedAt=new Date(now).toISOString();
    db.bak=db.filename+'.before-psplus-'+now+'.bak';
    db.tmp=db.filename+'.'+process.pid+'.'+now+'.tmp';
    fs.writeFileSync(db.tmp,JSON.stringify(db.doc),{flag:'wx',mode:fs.statSync(db.filename).mode});
    pending.push(db);check(db);
    fs.copyFileSync(db.filename,db.bak,fs.constants.COPYFILE_EXCL);
    if(hash(fs.readFileSync(db.bak))!==db.hash)throw Error('Каталог обновился во время копирования');
    console.log('Резервная копия:',db.bak);
  }
  check(catalog);check(sales);
  for(const db of files){check(db);fs.renameSync(db.tmp,db.filename);committed.push(db);}
  console.log('PS Plus обновлён.');
}catch(e){
  for(const db of committed.reverse())fs.copyFileSync(db.bak,db.filename);
  throw e;
}finally{for(const db of pending)if(fs.existsSync(db.tmp))fs.unlinkSync(db.tmp);}
