'use strict';
const path=require('node:path');
const modes=['auto','winter','spring','summer','autumn'];
const defaults={enabled:true,mode:'auto',density:100,size:100,speed:100,wind:20,shape:'flakes',opacity:78};
function valid(c){
  return typeof c.enabled==='boolean' && modes.includes(c.mode) &&
    ['flakes','dots'].includes(c.shape) &&
    ['density','size','speed'].every(k=>Number.isInteger(c[k])&&c[k]>=25&&c[k]<=200) &&
    Number.isInteger(c.wind)&&c.wind>=0&&c.wind<=100 &&
    Number.isInteger(c.opacity)&&c.opacity>=10&&c.opacity<=100;
}
function normalize(input){
  const cfg={...defaults};
  for(const key of Object.keys(defaults)){
    const candidate={...cfg,[key]:input?.[key]};
    if(valid(candidate))cfg[key]=candidate[key];
  }
  return cfg;
}
function register(app,{auth,read,write,files}){
  const dir=path.dirname(files.all),file=path.join(dir,'season-effects.json');
  const config=()=>normalize(read(file,null)??read(path.join(dir,'snow.json'),{}));
  app.get('/api/season-effects',(req,res)=>res.set('Cache-Control','no-store').json(config()));
  app.put('/api/admin/season-effects',auth,(req,res)=>{
    const next={...config()};
    for(const key of Object.keys(defaults))if(Object.hasOwn(req.body||{},key))next[key]=req.body[key];
    if(!valid(next))return res.status(400).json({error:'invalid_season_settings'});
    write(file,next);res.set('Cache-Control','no-store').json(next);
  });
}
module.exports={register,normalize,valid};
