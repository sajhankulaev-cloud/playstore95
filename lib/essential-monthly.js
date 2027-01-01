'use strict';
const {standard,addon}=require('./catalog-visibility');
const start='2027-01-05',end='2027-02-01';
const games=[
  {key:'ghost',name:'Ghost of Yōtei: Legends',titles:['ghost of yotei legends']},
  {key:'kena',name:'Kena: Bridge of Spirits',productIds:['EP4609-PPSA01802_00-KENAEUST00000005'],titles:['kena bridge of spirits']},
  {key:'party',name:'Party Animals',productIds:['HP6415-PPSA20635_00-0291765651398973'],titles:['party animals']},
  {key:'tails',name:'Tails of Iron 2: Whiskers of Winter',productIds:['EP6960-PPSA20369_00-0394830631031516','UP6965-PPSA20370_00-0067671375077899'],titles:['tails of iron 2 whiskers of winter','tails of iron ii whiskers of winter']}
];
function titleKey(value){
 return String(value||'').replace(/[™®©]/g,'').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase()
   .replace(/[^a-z0-9]+/g,' ').trim().replace(/\s+(?:for\s+)?ps[45](?:\s+(?:and\s+)?ps[45])?$/,'')
   .replace(/\s+standard edition$/,'').replace(/\s+ps[45](?:\s+ps[45])?$/,'').trim();
}
function ids(row){return [row.id,...Object.values(row.productIds||{})].filter(Boolean).map(String)}
function select(rows){
 return games.map(entry=>{
   const known=entry.productIds||[];
   let row=rows.find(g=>!addon(g)&&ids(g).some(id=>known.includes(id)));
   if(!row) row=rows.find(g=>(entry.key==='ghost'||standard(g))&&entry.titles.includes(titleKey(g.names?.en||g.name)));
   return {key:entry.key,name:entry.name,id:row?.id||null,cover:row?.cover||null};
 });
}
function dateKey(date=new Date()){
 const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(date);
 const value=k=>parts.find(p=>p.type===k).value;
 return value('year')+'-'+value('month')+'-'+value('day');
}
function period(date=new Date()){
 const d=dateKey(date);return d<start?'upcoming':d<=end?'active':'expired';
}
function register(app,{readCached,files}){
 const cache=new WeakMap();
 app.get('/api/essential-monthly',(req,res)=>{
   const status=period();
   if(status==='expired')return res.set('Cache-Control','no-store').json({ok:true,status,start,end,items:[]});
   const doc=readCached(files.all,{items:[]});
   const source=doc&&typeof doc==='object'?doc:{};
   let items=cache.get(source);
   if(!items){items=select(Array.isArray(source.items)?source.items:[]);cache.set(source,items)}
   res.set('Cache-Control','no-store').json({ok:true,status,start,end,items});
 });
}
module.exports={register,select,titleKey,period,games};
