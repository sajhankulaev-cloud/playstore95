'use strict';
// Targeted artwork-only updates. No changes to prices, catalog IDs, or other fields.
// Run at the Timeweb project root: node apply-fighting-artwork.cjs --preview or --apply.
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const {readCatalog,writeCatalog}=require('./lib/catalog-io');
const manifest=require('./data/fighting-artwork-overrides.json');
const FILES=['all_games.json','games.json','newreleases.json','preorders.json'];
const origin='https://playstore95.ru';
function sourceKey(src){
  try{
    const u=new URL(String(src).replace(/&amp;/g,'&'));
    if(u.protocol!=='https:' || u.hostname!=='image.api.playstation.com')return '';
    return u.hostname+u.pathname;
  }catch{return ''}
}
const mappings=new Map(manifest.images.map(x=>[sourceKey(x.source),x]));
function validate(root){
  if(mappings.size!==manifest.images.length || mappings.has(''))throw Error('Некорректная или повторяющаяся ссылка в карте замен.');
  for(const x of manifest.images){
    if(!['cover','gallery'].includes(x.kind) || !/^\/img\/covers\/fighting-[a-z0-9-]+\.webp$/.test(x.target))throw Error('Недопустимый путь изображения');
    const buf=fs.readFileSync(path.join(root,'public',x.target.slice(1)));
    if(buf.toString('ascii',0,4)!=='RIFF'||buf.toString('ascii',8,12)!=='WEBP'||createHash('sha256').update(buf).digest('hex')!==x.sha256)throw Error('Файл не совпадает с проверенным изображением: '+x.target);
  }
}
function prepare(doc){
  if(!Array.isArray(doc?.items))throw Error('Некорректный формат каталога.');
  let count=0,rows=0;
  const replaced=new Map();
  function record(x){count++;replaced.set(x.target,(replaced.get(x.target)||0)+1);}
  const items=doc.items.map(row=>{
    let next=row;
    const c=mappings.get(sourceKey(row?.cover));
    if(c?.kind==='cover'){next={...next,cover:c.target};record(c)}
    if(Array.isArray(row?.mediaGallery)){
      let changed=false;
      const mediaGallery=row.mediaGallery.map(m=>{
        if(String(m?.type).toLowerCase()!=='image')return m;
        const x=mappings.get(sourceKey(m?.url));
        if(x?.kind!=='gallery')return m;
        changed=true;record(x);
        return {...m,url:origin+x.target};
      });
      if(changed)next={...next,mediaGallery};
    }
    if(next!==row)rows++;
    return next;
  });
  return {doc:count?{...doc,items}:doc,count,rows,replaced};
}
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;
function check(file,before){if(!same(before,fs.statSync(file)))throw Error('Файл изменился параллельно: '+file+'. Запустите после импорта.')}
function run({root=__dirname,apply=false}={}){
  validate(root);
  const nonce=randomUUID(),stages=[],total=new Map();
  let changed=0;
  try{
    for(const name of FILES){
      const file=path.join(root,'data',name);
      if(!fs.existsSync(file)){if(name==='all_games.json')throw Error('Нет актуального all_games.json');continue}
      const before=fs.statSync(file),r=prepare(readCatalog(file,true));
      check(file,before);
      console.log(name+': '+r.rows+' записей, '+r.count+' ссылок к замене');
      changed+=r.count;
      for(const [k,v] of r.replaced)total.set(k,(total.get(k)||0)+v);
      if(apply&&r.count){
        const stage=file+'.'+nonce+'.artwork.tmp',backup=file+'.bak-fighting-artwork-'+nonce;
        stages.push({file,before,stage,backup});
        writeCatalog(stage,r.doc,false);fs.chmodSync(stage,before.mode&0o777);
      }
    }
    for(const x of manifest.images)console.log(x.name+': '+(total.get(x.target)||0)+' ссылок к замене (0 = уже заменено или источник отсутствует)');
    if(!apply){console.log('Предпросмотр: файлы не изменены.');return}
    if(!changed){console.log('Нет новых замен.');return}
    for(const {file,before} of stages)check(file,before);
    for(const {file,before,backup} of stages){fs.copyFileSync(file,backup,fs.constants.COPYFILE_EXCL);check(file,before)}
    for(const {file,before} of stages)check(file,before);
    for(const {file,before,stage,backup} of stages){check(file,before);fs.renameSync(stage,file);console.log('Обновлено: '+file+'; резервная копия: '+backup)}
    console.log('Готово: '+changed+' ссылок. Цены, описания и остальные поля не изменены.');
  }finally{for(const {stage} of stages)if(fs.existsSync(stage))fs.unlinkSync(stage)}
}
if(require.main===module){
  try{
    const args=process.argv.slice(2);
    if(args.length>1||args.some(a=>!['--preview','--apply'].includes(a)))throw Error('Используйте --preview или --apply');
    run({apply:args.includes('--apply')});
  }catch(e){console.error('Ошибка:',e.message);process.exitCode=1}
}
module.exports={prepare,run,sourceKey};
