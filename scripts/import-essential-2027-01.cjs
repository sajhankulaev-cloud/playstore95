'use strict';
// A single, explicit import of the January 2027 product families.
// Run on the catalog server; it uses the real local database and the existing PS Store importer.
// No network request is performed by site visitors.
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {readCatalog,writeCatalog}=require('../lib/catalog-io');
const {select}=require('../lib/essential-monthly');
const {addon}=require('../lib/catalog-visibility');
const roots=[
 {label:'Ghost of Yōtei — родительская серия Legends',locale:'en-us',id:'UP9000-PPSA26344_00-GHOST2CE00000000'},
 {label:'Kena: Bridge of Spirits',locale:'ru-ua',id:'EP4609-PPSA01802_00-KENAEUST00000005'},
 {label:'Party Animals',locale:'ru-ua',id:'HP6415-PPSA20635_00-0291765651398973'},
 {label:'Tails of Iron 2: Whiskers of Winter',locale:'en-us',id:'UP6965-PPSA20370_00-0067671375077899'}
];
const validId=/^[A-Z]{2}\d{4}-[A-Z0-9]{9}_\d{2}-[A-Z0-9]{16}$/;
const url=(locale,id)=>'https://store.playstation.com/'+locale+'/product/'+id;
const ids=g=>[g.id,...Object.values(g.productIds||{})].filter(Boolean).map(String);
const delay=ms=>new Promise(r=>setTimeout(r,ms));
function index(doc){
 if(!Array.isArray(doc?.items))throw Error('Некорректный формат all_games.json');
 const map=new Map();
 for(const row of doc.items)for(const id of ids(row)) {
   if(!map.has(id))map.set(id,row);
   else if(map.get(id)!==row)map.set(id,null);
 }
 return map;
}
function find(map,keys){
 const hits=new Set();
 for(const key of keys){
   if(map.has(key)&&!map.get(key))throw Error('В базе дублируется ID '+key);
   if(map.has(key))hits.add(map.get(key));
 }
 if(hits.size>1)throw Error('Несколько карточек с одним региональным продуктом: '+keys.join(', '));
 return [...hits][0];
}
function mergeRelated(existing,discovered){
 const result=new Map();
 for(const item of [...(existing||[]),...(discovered||[])])if(item?.id)result.set(item.id,{...result.get(item.id),...item});
 return [...result.values()];
}
function applyProducts(doc,products){
 const byId=index(doc);let added=0,linked=0;const failures=[];
 for(const entry of products){
  try{
   const keys=[...new Set([entry.requestId,...(entry.game?ids(entry.game):[])])];
   let row=find(byId,keys);
   if(!row){
    if(!entry.game){failures.push(entry.requestId+': запись исчезла во время импорта');continue;}
    row={...entry.game,regions:{...entry.game.regions}};
    doc.items.push(row);added++;
   }
   for(const id of ids(row))byId.set(id,row);
   const before=JSON.stringify([row.psParentConcepts,row.editions,row.addons,row.psFamilyComplete,row.psProductType]);
   if(entry.parent&&String(row.conceptId||'')!==String(entry.parent))row.psParentConcepts=[...new Set([...(row.psParentConcepts||[]),String(entry.parent)])];
   // Only the confirmed Store classification and relationship are patched on existing cards;
   // manually edited offers, artwork, translations and description are never replaced.
   if(entry.role==='addon'&&row.psProductType!=='addon')row.psProductType='addon';
   if(entry.family){
    row.editions=mergeRelated(row.editions,entry.family.editions);
    row.addons=mergeRelated(row.addons,entry.family.addons);
    row.psFamilyComplete=true;
   }
   if(before!==JSON.stringify([row.psParentConcepts,row.editions,row.addons,row.psFamilyComplete,row.psProductType]))linked++;
  }catch(e){failures.push(entry.requestId+': '+e.message)}
 }
 return {doc,added,linked,failures};
}
function sameFile(a,b){return a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs}
async function discover(doc,{importGame,family}){
 const map=index(doc),products=[],failures=[],queued=new Map();
 const push=entry=>products.push(entry);
 for(const root of roots){
   console.log('\nСемейство:',root.label);
   try{
     const {game}=await importGame(url(root.locale,root.id));
     if(!game?.id||!ids(game).includes(root.id)||!game.conceptId)throw Error('Не подтверждён исходный ID продукта');
     const entry={requestId:root.id,game,role:'root'};
     push(entry);
     try{
       const related=await family(game);
       if(!Array.isArray(related.editions)||!Array.isArray(related.addons))throw Error('Не получен полный список связанных продуктов');
       entry.family=related;
       console.log('Изданий:',related.editions.length,'Дополнений:',related.addons.length);
       const own=new Set(ids(game));
       for(const [role,list] of [['edition',related.editions],['addon',related.addons]])for(const child of list){
         if(!validId.test(child.id)||own.has(child.id))continue;
         const k=child.id+'|'+game.conceptId;
         if(!queued.has(k)||role==='addon')queued.set(k,{requestId:child.id,role,parent:String(game.conceptId),name:child.name||child.id});
       }
     }catch(e){failures.push(root.label+': семейство не подтверждено — '+e.message)}
   }catch(e){failures.push(root.label+': '+e.message)}
   await delay(200);
 }
 const downloaded=new Map();
 for(const entry of queued.values()){
   const id=entry.requestId;
   try{
     const existing=find(map,[id]);
     if(existing){push(entry);console.log('Уже в базе:',entry.name);continue;}
     let game=downloaded.get(id);
     if(!game){
       const result=await importGame(url('ru-ua',id));game=result.game;
       if(!game?.id||!ids(game).includes(id))throw Error('Не подтверждён ID связанного товара');
       if(entry.role==='addon'&&!addon(game))throw Error('PS Store не подтвердил тип дополнения');
       downloaded.set(id,game);
       for(const key of ids(game))map.set(key,game);
       console.log('Получено:',game.name);
       await delay(200);
     }
     push({...entry,game});
   }catch(e){failures.push(entry.name+' ('+id+'): '+e.message)}
 }
 // If the same downloaded product belongs to more than one family, attach its data
 // on every reference so it can safely be re-merged after a concurrent catalog change.
 for(const p of products)if(!p.game&&downloaded.has(p.requestId))p.game=downloaded.get(p.requestId);
 return {products,failures};
}
async function run(apply){
 const file=path.join(__dirname,'..','data','all_games.json');
 let initial=readCatalog(file,true);
 const result=await discover(initial,require('../lib/ps-import'));
 initial=null;
 // Re-read the live database after network imports, preserving any changes made meanwhile.
 const before=fs.statSync(file),latest=readCatalog(file,true);
 const plan=applyProducts(latest,result.products);
 const errors=[...result.failures,...plan.failures];
 const monthly=select(plan.doc.items);
 console.log('\nЯнварская подборка:');
 for(const g of monthly)console.log(g.id?'OK':'НЕ НАЙДЕН',g.name,g.id||'');
 console.log('Добавится:',plan.added,'Обновлено связей:',plan.linked,'Ошибок:',errors.length);
 for(const error of errors)console.warn(error);
 if(apply&&(plan.added||plan.linked)){
   plan.doc.updatedAt=new Date().toISOString();
   const uuid=randomUUID(),tmp=file+'.'+uuid+'.tmp',backup=file+'.bak-essential-202701-'+uuid;
   try{
     if(!sameFile(before,fs.statSync(file)))throw Error('База изменилась во время подготовки. Повторите после завершения других импортов.');
     writeCatalog(tmp,plan.doc,false);fs.chmodSync(tmp,before.mode&0o777);
     if(!sameFile(before,fs.statSync(file)))throw Error('База изменилась. Запись отменена.');
     fs.copyFileSync(file,backup,fs.constants.COPYFILE_EXCL);
     if(!sameFile(before,fs.statSync(file)))throw Error('База изменилась. Запись отменена.');
     fs.renameSync(tmp,file);
     console.log('База обновлена. Резервная копия:',backup);
   }finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp)}
 }else if(!apply)console.log('Предпросмотр — база не изменена.');
 if(errors.length||monthly.some(g=>!g.id)){console.warn('Не всё подтверждено PS Store. Неподтверждённые записи не создавались.');process.exitCode=2}
}
if(require.main===module){
 const args=process.argv.slice(2);
 if(args.length!==1||!['--preview','--apply'].includes(args[0])){console.error('Использование: node scripts/import-essential-2027-01.cjs --apply');process.exitCode=1}
 else run(args[0]==='--apply').catch(e=>{console.error(e.message);process.exitCode=1});
}
module.exports={applyProducts,discover};
