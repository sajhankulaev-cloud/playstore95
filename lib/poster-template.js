const fs=require('fs');
const path=require('path');
const esc=v=>String(v??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
const rub=v=>new Intl.NumberFormat('ru-RU').format(Math.round(Number(v)||0))+' ₽';
function date(v){
  const raw=String(v||'').slice(0,10), m=raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if(!m)return '';
  const d=new Date(raw+'T12:00:00Z');
  if(!Number.isFinite(+d))return '';
  return new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'long',year:'numeric',timeZone:'UTC'}).format(d).replace(/\s*г\.$/,'');
}
let assetsCache;
function assets(dir){
  if(assetsCache?.dir===dir)return assetsCache;
  const css=['styles.css','storefront-theme.css'].map(f=>fs.readFileSync(path.join(dir,f),'utf8')).join('\n');
  const flagCss=(css.match(/^\.regionFlag(?:Icon|TR|CIS|PL|IN|US)(?:::(?:before|after))?\s*\{[^}]*\}/gm)||[]).join('\n');
  const data=(file,type)=>`data:${type};base64,${fs.readFileSync(path.join(dir,file)).toString('base64')}`;
  return assetsCache={dir,flagCss,logo:data('img/playstation_logo.png','image/png'),font:data('fonts/orbitron-latin.woff2','font/woff2'),plus:data('img/psplus1.png','image/png'),ea:data('img/ea1.png','image/png')};
}
function createPosterTemplate(game,{publicDir,port}){
  const {flagCss,logo,font,plus,ea}=assets(publicDir);
  const R=['TR','UA','PL','IN','US'].includes(game.region)?game.region:'TR';
  const flag=R==='UA'?'CIS':R;
  const raw=String(game.cover||'').trim();
  const cover=esc(raw.startsWith('//')?'https:'+raw:raw.startsWith('/')?`http://127.0.0.1:${port}${raw}`:raw);
  const title=esc(game.name||'Игра'),edition=esc(game.edition||'Standard Edition');
  const platforms=String(game.platform||'').split(/\s*[/,|+]\s*/).filter(Boolean);
  const plat=platforms.map(p=>`<span class="platform">${esc(p)}</span>`).join('');
  const ru={voice:'Русская озвучка',text:'Русский текст',none:'Русский отсутствует',unknown:'Русский: неизвестно'}[game.ru]||'Русский: неизвестно';
  const meta=[ru,game.players].filter(Boolean).map(esc).join(' <span class="dot">·</span> ');
  const discount=Number(game.discPerc)>0;
  const old=discount&&Number(game.oldPriceRub)>Number(game.finalPriceRub)?`<span class="old">${esc(rub(game.oldPriceRub))}</span>`:'';
  const release=date(game.releaseDate);
  const until=game.subscription==='plus' && game.discountedUntil
    ? new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow',day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}).format(new Date(game.discountedUntil))+' МСК'
    : date(game.discountedUntil);
  const member=game.subscription?`<span class="member"><img src="${game.subscription==='plus'?plus:ea}" alt="">${game.subscription==='plus'?'PS Plus':'EA Play'}</span>`:'';
  const badges=(discount?`<span class="badge discount">−${esc(Math.round(game.discPerc))}%</span>`:'')+(game.isPreorder?'<span class="badge preorder">Предзаказ</span>':'');
  const dates=[game.isPreorder&&release?'Выход: '+release:'',discount&&until?'До '+until:''].filter(Boolean).map(v=>`<span>${esc(v)}</span>`).join('');
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><style>
  @font-face{font-family:Orbitron;src:url('${font}') format('woff2');font-weight:400 900}
  *{box-sizing:border-box}html,body{margin:0;width:1080px;height:1080px;overflow:hidden;background:#151515;color:#f7f7f7;font-family:Arial,"Liberation Sans",sans-serif}
  .poster{position:relative;width:1080px;height:1080px;overflow:hidden;background:#151515}
  .cover{position:absolute;inset:0 0 auto;height:810px;width:100%;object-fit:cover;object-position:center top}
  .shade{position:absolute;inset:0;background:linear-gradient(180deg,rgba(0,0,0,.43) 0%,transparent 17%,transparent 39%,rgba(21,21,21,.18) 51%,rgba(21,21,21,.78) 65%,#151515 75%,#151515 100%)}
  .header{position:absolute;top:34px;left:52px;right:52px;display:flex;align-items:center;justify-content:space-between;gap:30px;text-shadow:0 2px 8px #0009}
  .brand{display:flex;align-items:center;gap:12px;font:900 36px Orbitron,Arial,sans-serif;letter-spacing:.1px;white-space:nowrap}
  .brand img{width:55px;height:47px;object-fit:contain;filter:grayscale(1) brightness(0) invert(1)}.brand b{color:#ff8946}
  .region{display:flex;align-items:center;gap:13px;font-size:25px;font-weight:600;padding:9px 13px;border-radius:12px;background:#151515a0}
  ${flagCss}
  .flagWrap{width:44px;height:30px;display:flex;align-items:center;justify-content:center}.flagWrap .regionFlagIcon{transform:scale(2);flex:0 0 22px}
  .info{position:absolute;left:52px;right:52px;bottom:185px;height:270px;display:flex;flex-direction:column;justify-content:flex-end;gap:13px}
  .editionRow{display:flex;align-items:center;gap:15px;min-height:47px;max-height:58px;overflow:hidden;flex:none}.platform{font-size:29px;font-weight:700;line-height:1;padding:9px 12px;border:1px solid #888;border-radius:9px;background:#171717a0;white-space:nowrap}.edition{font-size:27px;color:#ff9b63;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .title{font-size:68px;font-weight:750;letter-spacing:-1.8px;line-height:1.02;margin:0;max-height:145px;overflow:hidden;overflow-wrap:anywhere;flex:none}
  .meta{color:#c4c4c4;font-size:24px;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:none}.dot{padding:0 5px}
  .bottom{position:absolute;left:52px;right:52px;bottom:43px;height:120px;border-top:1px solid #555;display:flex;align-items:center;justify-content:space-between;gap:17px;padding-top:16px}
  .prices{display:flex;align-items:center;gap:15px;min-width:0;flex:1;flex-wrap:wrap;align-content:center;max-height:104px}.price{font-size:72px;font-weight:750;letter-spacing:-2px;white-space:nowrap;line-height:1}.old{color:#a7a7a7;text-decoration:line-through;font-size:39px;white-space:nowrap}.badge{white-space:nowrap;font-size:27px;font-weight:700;border-radius:12px;padding:12px 17px;background:linear-gradient(110deg,#f87918,#e32837);line-height:1.1}.preorder{font-size:25px}.dates{display:flex;flex-direction:column;align-items:flex-end;gap:8px;max-width:270px;flex:0 0 auto;color:#d3d3d3;font-size:22px;text-align:right;white-space:nowrap}.ea{white-space:nowrap;font-size:23px;color:#ff9b63;font-weight:600}
  .member{display:inline-flex;align-items:center;gap:8px;font-size:25px;font-weight:700;white-space:nowrap}.member img{width:34px;height:34px;object-fit:contain}
  </style></head><body><main class="poster"><img class="cover" id="cover" src="${cover}" alt=""><div class="shade"></div><header class="header"><div class="brand"><img src="${logo}" alt=""><span>PLAYSTORE <b>95</b></span></div><div class="region"><span class="flagWrap"><span class="regionFlagIcon regionFlag${flag}"></span></span>${R==='US'?'USA':R}</div></header><section class="info"><div class="editionRow">${plat}<span class="edition">${edition}</span></div><h1 class="title">${title}</h1><div class="meta">${meta}</div></section><footer class="bottom"><div class="prices"><span class="price">${esc(rub(game.finalPriceRub))}</span>${old}${badges}${member}</div>${dates?`<div class="dates">${dates}</div>`:''}</footer></main><script>
  function fitAll(){
    const title=document.querySelector('.title');title.style.fontSize='68px';
    for(let n=68;n>=32 && (title.scrollHeight>title.clientHeight+3||title.scrollWidth>title.clientWidth+3);n--)title.style.fontSize=(n-1)+'px';
    const row=document.querySelector('.prices'),price=row.querySelector('.price'),old=row.querySelector('.old');
    price.style.fontSize='72px';if(old)old.style.fontSize='39px';
    for(let n=72;n>=42 && (row.scrollHeight>104||row.scrollWidth>row.clientWidth+1);n--){price.style.fontSize=(n-1)+'px';if(old)old.style.fontSize=Math.max(25,Math.round(n*.54))+'px';}
  }
  fitAll();
  </script></body></html>`;
}
module.exports={createPosterTemplate};
