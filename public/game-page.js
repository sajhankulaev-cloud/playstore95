let detailRequest=0;
let disposeDetailDescription=null;
function detailArtwork(url,width){
  return url ? '<img loading="lazy" decoding="async" alt="" src="'+escapeHtml(optimizedPsImageUrl(url,width))+'">' : '';
}
function detailPlatformPanel(platform){
  const platforms=[...new Set(String(platform||'').split(/\s*(?:\/|,|&|\+|·)\s*/).map(s=>s.trim()).filter(Boolean))];
  if(!platforms.length)return '';
  return '<div class="detailPlatform"><span class="detailPlatformLabel">Платформа</span><div class="detailPlatformValues">'+platforms.map(platform=>'<strong class="detailPlatformBadge">'+escapeHtml(platform)+'</strong>').join('')+'</div></div>';
}
function bindDetailDescription(host){
  const expand=host.querySelector('.detailExpand'),desc=host.querySelector('.detailDescription');
  if(!expand||!desc)return;
  const update=()=>{
    if(desc.classList.contains('expanded'))return;
    // Measure with the normal collapsed rule, even if the previous measurement hid the button.
    expand.hidden=false;
    expand.hidden=desc.scrollHeight<=desc.clientHeight+1;
  };
  expand.onclick=()=>{
    const open=desc.classList.toggle('expanded');
    expand.setAttribute('aria-expanded',String(open));
    expand.textContent=open?'Свернуть описание':'Показать всё описание';
    if(!open){
      update();
      const rect=expand.getBoundingClientRect();
      if(!expand.hidden&&(rect.top<0||rect.bottom>window.innerHeight))expand.scrollIntoView({block:'center',behavior:'auto'});
    }
  };
  window.addEventListener('resize',update);
  disposeDetailDescription=()=>window.removeEventListener('resize',update);
  update();
}
function detailPriceRow(item){
  const inRubles=item.finalPriceRub>0;
  const available=inRubles || (state.region==='US' && item.storePrice>0);
  const current=available?gamePriceText(item):'Нет в продаже';
  const plus=activePlus(item);
  if(plusSameRub(item,plus))return '<span class="detailPriceRow"><b>'+escapeHtml(current)+'</b></span>';
  if(plus && available)return '<span class="detailPriceRow"><b>'+escapeHtml(plus.rub>0?fmtRub(plus.rub):formatStoreCurrency(plus.price,state.region))+'</b><del class="detailOldPrice">'+escapeHtml(current)+'</del></span>';
  let sale='';
  if(available && item.discPerc>0){
    sale='<span class="discount">−'+escapeHtml(String(item.discPerc))+'%</span>';
    const old=inRubles?item.oldPriceRub:item.oldStorePrice;
    if(old>(inRubles?item.finalPriceRub:item.storePrice)){
      const text=inRubles?fmtRub(old):formatStoreCurrency(old,'US');
      sale+='<del class="detailOldPrice" aria-label="Цена до скидки: '+escapeHtml(text)+'">'+escapeHtml(text)+'</del>';
    }
  }
  return '<span class="detailPriceRow"><b>'+escapeHtml(current)+'</b>'+sale+'</span>';
}
// Regional price and clipboard are presentation only, using the existing game response.
function personalCatalogQuote(item,region){
  const amount=Number(item.storePrice);
  const currency={TR:'TL',UA:'UAH',PL:'PLN',IN:'INR',US:'USD'}[region];
  if(!currency||!Number.isFinite(amount)||amount<=0)return null;
  const price=currency+' '+amount.toFixed(2).replace('.',',');
  const caption=productCaption(item);
  const edition=item.isAddon||/^add[ -]?on$/i.test(caption.edition)?'':caption.edition;
  const name=[caption.name,edition].filter(Boolean).join(' ');
  return {price,text:name+' - '+price};
}
const personalCopyIcon='<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>';
const personalCopiedIcon='<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4 4L19 6"/></svg>';
function personalPurchasePrice(item,quote){
  const regular=detailPriceRow(item);
  if(!quote)return regular;
  return '<span class="personalPriceLine">'+regular+'<span class="personalNativePrice">'+
    '<span>'+escapeHtml(quote.price)+'</span><button type="button" class="personalCopy" aria-label="Копировать название и цену">'+personalCopyIcon+'</button></span></span>';
}
async function copyPersonalQuote(value){
  if(navigator.clipboard?.writeText){
    try{await navigator.clipboard.writeText(value);return true}catch(_){}
  }
  const input=document.createElement('textarea');
  input.value=value;input.setAttribute('readonly','');
  input.style.cssText='position:fixed;left:0;top:0;opacity:0;pointer-events:none';
  const previous=document.activeElement;
  document.body.append(input);input.select();input.setSelectionRange(0,input.value.length);
  try{return document.execCommand('copy')}catch(_){return false}
  finally{input.remove();previous?.focus()}
}
function bindPersonalCopy(host,quote){
  const button=host.querySelector('.personalCopy');
  if(!button||!quote)return;
  let timeout;
  button.onclick=async()=>{
    if(!await copyPersonalQuote(quote.text))return;
    button.innerHTML=personalCopiedIcon;
    button.classList.add('copied');
    clearTimeout(timeout);
    timeout=setTimeout(()=>{button.innerHTML=personalCopyIcon;button.classList.remove('copied')},1000);
  };
}
function detailProductCard(item,currentId){
  const selected=item.id===currentId;
  const name=currentId?(productCaption(item).edition||item.name):item.name;
  return '<a class="detailProduct" '+(selected?'aria-current="page" ':'')+'href="'+escapeHtml(gameLink(item.id))+'">'+detailArtwork(item.cover,480)+saleDeadlineHtml(item)+'<div><strong title="'+escapeHtml(name||'')+'">'+escapeHtml(name||'')+'</strong>'+detailPriceRow(item)+eaPriceHtml(item)+'</div></a>';
}
function productRail(title,items,currentId){
  if(!items.length)return '';
  return '<section class="detailSection productPanel editionPanel"><div class="editionHeading"><h2>'+escapeHtml(title)+'</h2><div class="homeRowTools editionTools"><button type="button" data-row-step="-1" aria-label="Предыдущие издания">‹</button><button type="button" data-row-step="1" aria-label="Следующие издания">›</button></div></div><div class="productRail">'+items.map(item=>detailProductCard(item,currentId)).join('')+'</div></section>';
}
let disposeEditionRail=null;
function bindEditionRail(host){
  const panel=host.querySelector('.editionPanel');
  if(!panel)return;
  const rail=panel.querySelector('.productRail'),tools=panel.querySelector('.editionTools');
  const prev=tools.querySelector('[data-row-step="-1"]'),next=tools.querySelector('[data-row-step="1"]');
  const update=()=>{
    const max=Math.max(0,rail.scrollWidth-rail.clientWidth);
    tools.hidden=max<=1;
    prev.disabled=rail.scrollLeft<=1;
    next.disabled=rail.scrollLeft>=max-1;
  };
  const move=direction=>{
    const first=rail.children[0],second=rail.children[1];
    if(!first||!second)return;
    const step=second.getBoundingClientRect().left-first.getBoundingClientRect().left;
    if(!(step>0))return;
    const count=Number(getComputedStyle(rail).getPropertyValue('--edition-cols'))||1;
    const max=Math.max(0,rail.scrollWidth-rail.clientWidth);
    const target=Math.max(0,Math.min(max,(Math.round(rail.scrollLeft/step)+direction*count)*step));
    rail.scrollTo({left:target,behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});
  };
  prev.onclick=()=>move(-1);
  next.onclick=()=>move(1);
  bindHorizontalDrag(rail);
  rail.addEventListener('scroll',update,{passive:true});
  if(typeof ResizeObserver==='function'){
    const observer=new ResizeObserver(update);
    observer.observe(rail);
    disposeEditionRail=()=>observer.disconnect();
  }else{
    window.addEventListener('resize',update);
    disposeEditionRail=()=>window.removeEventListener('resize',update);
  }
  update();
}
function addonPanel(items){
  if(!items?.length)return '';
  const more=items.length>4?'<button type="button" class="addonMore'+(items.length>5?'':' addonMoreMobile')+'" aria-haspopup="dialog">Показать больше</button>':'';
  return '<section class="detailSection productPanel addonPanel"><h2>Дополнения</h2><div class="addonGrid addonPreview">'+items.slice(0,5).map(item=>detailProductCard(item,null)).join('')+'</div>'+more+'</section>';
}
let closeAddonDialog=null;
function openAddonDialog(host,items,trigger){
  closeAddonDialog?.();
  const dialog=document.createElement('dialog');
  dialog.className='addonDialog';
  dialog.setAttribute('aria-labelledby','addonDialogTitle');
  dialog.innerHTML='<header class="addonDialogHead"><h2 id="addonDialogTitle">Дополнения</h2><button class="addonClose" type="button" aria-label="Закрыть дополнения">×</button></header><div class="addonDialogBody"><div class="addonGrid">'+items.map(item=>detailProductCard(item,null)).join('')+'</div></div>';
  const y=window.scrollY,root=document.documentElement;
  const cleanup=()=>{
    if(closeAddonDialog!==cleanup)return;
    closeAddonDialog=null;
    if(dialog.open && typeof dialog.close==='function')dialog.close();
    dialog.remove();
    root.classList.remove('addonDialogOpen');
    trigger.focus({preventScroll:true});
    if(Math.abs(window.scrollY-y)>1)window.scrollTo(0,y);
  };
  closeAddonDialog=cleanup;
  dialog.addEventListener('close',cleanup,{once:true});
  dialog.addEventListener('cancel',e=>{e.preventDefault();cleanup();});
  const close=dialog.querySelector('.addonClose');
  close.onclick=cleanup;
  host.append(dialog);
  if(typeof dialog.showModal==='function')dialog.showModal();
  else{
    dialog.setAttribute('open','');
    dialog.setAttribute('aria-modal','true');
    dialog.addEventListener('keydown',e=>{if(e.key==='Escape')cleanup();});
  }
  root.classList.add('addonDialogOpen');
  close.focus({preventScroll:true});
}
async function renderGamePage(){
  disposeEditionRail?.();
  disposeEditionRail=null;
  disposeDetailDescription?.();
  disposeDetailDescription=null;
  closeAddonDialog?.();
  const request=++detailRequest,host=document.getElementById('gamePage');
  host.hidden=false;
  const back='<a class="detailBack" href="'+escapeHtml(__storefrontBasePath+'?tab=home&region='+state.region)+'">Главная</a>';
  host.innerHTML=back+'<p role="status">Загрузка игры…</p>';
  const url=new URL(location.href);url.searchParams.set('region',state.region);history.replaceState(null,'',url);
  try{
    const g=await fetchJson('/api/game-page/'+encodeURIComponent(gamePageId)+'?region='+encodeURIComponent(state.region),{cache:'no-store'},14000,0);
    if(request!==detailRequest)return;
    document.title=g.name+' — PlayStore 95';
    const esc=v=>escapeHtml(String(v??''));
    const languages=g.languages||[];
    const status=g.ru==='voice'||languages.some(l=>l.voice===true)?'voice':
      g.ru==='text'||languages.some(l=>l.text===true)?'text':
      g.ru==='none'||(languages.length && languages.every(l=>l.voice===false && l.text===false))?'none':'unknown';
    const language={voice:'Русская озвучка',text:'Русский текст',none:'Русский отсутствует',unknown:'Не указано'}[status];
    const discount=g.discPerc>0 && (g.finalPriceRub>0 || (state.region==="US" && g.storePrice>0));
    const plus=activePlus(g);
    const until=plus?'<p class="until">Скидка действует до '+esc(plusDeadline(plus.until))+'</p>':discount && g.discountedUntil?'<p class="until">Скидка действует до '+esc(formatDateDMY(String(g.discountedUntil).slice(0,10)))+'</p>':'';
    const access=g.subscriptions?.length?'<p class="detailAccess">Входит в подписку <strong>'+g.subscriptions.map(esc).join(' · ')+'</strong></p>':'';
    const rating=Number(g.rating)>0?Number(g.rating).toFixed(2):'—';
    const genre=Array.isArray(g.genres)?g.genres.join(', '):g.genres;
    const facts=[['Платформа',g.platform],['Жанр',genre],['Язык',language],['Дата релиза',g.releaseDate?formatDateDMY(g.releaseDate):''],['Игроков на одном экране',g.players],['Издание',productCaption(g).edition]];
    for(const [key, label] of [['VR1','PS VR (PS4)'],['VR2','PS VR2 (PS5)']]){
      const mode=g.vrSupport?.[key];
      if(mode==='required')facts.push([label,'Требуется шлем']);
      if(mode==='optional')facts.push([label,'Шлем поддерживается, можно играть без него']);
    }
    const editions=g.isAddon?g.editions:[g,...g.editions];
    const quote=__isPersonalCatalog?personalCatalogQuote(g,state.region):null;
    host.innerHTML=back+'<article><header class="detailHero"><div class="detailMain"><div class="detailCover">'+detailArtwork(g.cover,720)+'</div><div class="detailTitle"><h1>'+esc(productCaption(g).name)+(g.isAddon?'<span class="detailAddonBadge">Аддон</span>':'')+'</h1><div class="detailRating"><b>'+rating+'</b>Рейтинг в PS Store</div></div>'+
      (g.description?'<div class="detailSummary"><p class="detailDescription" id="detailText">'+esc(g.description)+'</p><button type="button" class="detailExpand" aria-controls="detailText" aria-expanded="false">Показать всё описание</button></div>':'')+'</div>'+
      '<aside class="detailAside"><div class="detailPurchase">'+until+personalPurchasePrice(g,quote)+eaPriceHtml(g)+access+'<div>'+(g.finalPriceRub?'<button id="detailBuy" class="buyBtn" type="button">Добавить в корзину</button>':'')+'<button id="detailWish" class="detailWish" type="button"></button></div></div>'+detailPlatformPanel(g.platform)+'</aside></header>'+
      productRail('Издания',editions,g.id)+
      '<section class="detailSection mediaSection" id="gmMediaSection"><div class="mediaHeading"><h2>Скриншоты</h2><div><button type="button" aria-label="Прокрутить назад">‹</button><button type="button" aria-label="Прокрутить вперёд">›</button></div></div><div class="gmv2MediaRail" id="gmMediaRail"></div></section>'+
      (g.isAddon?'':'<section class="detailSection infoPanel"><h2>Информация</h2><dl>'+facts.filter(([,v])=>v).map(([k,v])=>'<div><dt>'+esc(k)+':</dt><dd>'+esc(v)+'</dd></div>').join('')+'</dl></section>')+
      (g.isAddon?'':addonPanel(g.addons))+'</article>';
    bindPersonalCopy(host,quote);
    bindEditionRail(host);
    const more=host.querySelector('.addonMore');
    if(more)more.onclick=()=>openAddonDialog(host,g.addons,more);
    bindDetailDescription(host);
    host.querySelectorAll('.mediaHeading button').forEach((button,i)=>button.onclick=()=>{
      const rail=document.getElementById('gmMediaRail');rail.scrollBy({left:(i?1:-1)*(rail.firstElementChild?.offsetWidth+16||rail.clientWidth),behavior:'smooth'});
    });
    const buy=document.getElementById('detailBuy'),wish=document.getElementById('detailWish');
    function buttons(){
      if(buy){buy.dataset.cartGame=g.id;buy.dataset.cartLabel='Добавить в корзину';buy.dataset.cartLabelIn='В корзине';setBuyBtnState(buy,isInCart(g.id,state.region))}
      const liked=isInWishlist(g.id,state.region);wish.textContent=liked?'♥':'♡';wish.setAttribute('aria-label',liked?'Убрать из желаемого':'Добавить в желаемое');wish.setAttribute('aria-pressed',String(liked));
    }
    if(buy)buy.onclick=()=>{if(isInCart(g.id,state.region))removeFromCart(g.id);else addToCart(g);buttons()};
    wish.onclick=()=>{toggleWishlist(g);buttons()};buttons();
    // Locally edited artwork is served from the same origin as the storefront,
    // including the Render mirror. Keep HTTPS URLs in the stored media catalog.
    const mediaGallery=Array.isArray(g.mediaGallery)?g.mediaGallery.map(m=>{
      if(m?.type==='image' && typeof m.url==='string' && /^https:\/\/playstore95\.ru\/img\/covers\/fighting-[a-z0-9-]+\.webp$/.test(m.url)){
        return {...m,url:m.url.slice('https://playstore95.ru'.length)};
      }
      return m;
    }):g.mediaGallery;
    gmRenderMedia({...g,mediaGallery});
  }catch(e){
    if(request!==detailRequest)return;
    host.innerHTML=back+'<div class="detailFailure"></div>';
    connectionIssue(host.querySelector('.detailFailure'),renderGamePage,e.status===404?'Игра не найдена.':'Не удалось загрузить страницу игры.');
  }
}
