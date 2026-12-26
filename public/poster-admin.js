(()=>{
  'use strict';
  const $=id=>document.getElementById(id);
  if(!$('posterPicker'))return;
  const region=$('discountScreensRegion'),btn=$('makeDiscountScreens'),status=$('discountScreensStatus'),dl=$('downloadDiscountScreens');
  const selection=new Set(),productType=$('posterProductType');
  let rows=[],page=1,loaded=false,loading=false,busy=false,max=300,serial=0,timer;
  const pageSize=30;
  const esc=v=>String(v??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
  const rub=v=>new Intl.NumberFormat('ru-RU').format(v)+' ₽';
  const typeMatches=r=>!productType||productType.value==='all'||(productType.value==='addon'?r.isAddon:!r.isAddon);
  const ruLabel={voice:'Русская озвучка',text:'Русский текст',none:'Русский отсутствует',unknown:'Русский: неизвестно'};
  function filtered(){
    const q=$('posterSearch').value.trim().toLowerCase(), kind=$('posterFilter').value;
    return rows.filter(r=>typeMatches(r)&&[r.name,r.edition,r.id].some(x=>String(x||'').toLowerCase().includes(q)) && (
      kind==='all'||kind==='plus'&&r.subscription==='plus'||kind==='ea'&&r.subscription==='ea'||kind==='discount'&&r.hasDiscount||kind==='preorder'&&r.isPreorder||kind==='regular'&&!r.hasDiscount&&!r.isPreorder||kind==='new'&&r.isNew||kind==='selected'&&selection.has(r.id)));
  }
  const available=r=>r.available&&r.hasCover;
  function pruneSelection(){
    const valid=new Set(rows.filter(r=>available(r)&&typeMatches(r)).map(r=>r.id));
    let removed=0;
    for(const id of selection)if(!valid.has(id)){selection.delete(id);removed++;}
    if(removed)status.textContent='Снято отметок: '+removed+' (не подходят под выбранный регион или тип товара).';
  }
  function count(){
    $('posterCount').textContent=`Выбрано: ${selection.size} из ${max} максимум${loaded?` · Каталог: ${rows.length}`:''}`;
    btn.textContent=`Сделать скрины (${selection.size})`;
    btn.disabled=busy||loading||!loaded||!selection.size;
  }
  function render(){
    count();
    const list=filtered(),pages=Math.max(1,Math.ceil(list.length/pageSize));page=Math.max(1,Math.min(page,pages));
    const current=list.slice((page-1)*pageSize,page*pageSize);
    $('posterPage').textContent=`Страница ${page} из ${pages} · Найдено ${list.length}`;
    $('posterPrev').disabled=page<=1;$('posterNext').disabled=page>=pages;
    $('posterSelectPage').disabled=loading||!current.some(available);
    if(loading){$('posterList').textContent='Загрузка каталога…';return;}
    if(!list.length){$('posterList').textContent='Нет подходящих позиций.';return;}
    $('posterList').innerHTML='<table style="width:100%"><thead><tr><th>Выбор</th><th>Игра / издание</th><th>Платформа</th><th>Цена / статус</th></tr></thead><tbody>'+current.map(r=>{
      const labels=[r.isPreorder?'Предзаказ':'',r.isAddon?'Дополнение':'',r.discPerc>0?'−'+r.discPerc+'%':''].filter(Boolean).join(' · ');
      const language=r.available?'<div class="small">'+esc(ruLabel[r.ru]||ruLabel.unknown)+'</div>':'';
      return `<tr><td><input type="checkbox" data-poster-id="${esc(r.id)}" aria-label="Выбрать ${esc(r.name)}" ${selection.has(r.id)?'checked':''} ${!available(r)&&!selection.has(r.id)?'disabled':''}></td><td><strong>${esc(r.name)}</strong><div class="small">${esc(r.edition)}</div></td><td>${esc(r.platform||'—')}</td><td>${r.available?esc(rub(r.finalPriceRub)+' · '+(r.region==='US'?'USA':r.region)):'Нет цены'}${language}${labels?'<div class="small">'+esc(labels)+'</div>':''}${r.hasCover?'':'<div class="small">Нет обложки</div>'}</td></tr>`;
    }).join('')+'</tbody></table>';
  }
  async function load(){
    const id=++serial;loading=true;render();
    try{
      const r=await fetch('/api/admin/discount-screenshots/catalog?region='+encodeURIComponent(region.value)+'&kind='+encodeURIComponent(['plus','ea'].includes($('posterFilter').value)?$('posterFilter').value:'all'),{cache:'no-store'});
      const j=await r.json();if(!r.ok||!j.ok)throw new Error(j.error||'HTTP '+r.status);
      if(id!==serial)return;rows=j.items||[];max=j.maxSelection||300;loaded=true;pruneSelection();
    }catch(e){if(id!==serial)return;loaded=false;rows=[];status.textContent='Ошибка загрузки каталога: '+e.message;}
    finally{if(id===serial){loading=false;render();}}
  }
  function select(id,yes){
    if(!yes){selection.delete(id);return;}
    if(selection.size>=max&&!selection.has(id)){status.textContent=`За один раз можно создать до ${max} карточек.`;return;}
    selection.add(id);
  }
  $('posterOpen').onclick=()=>{
    const picker=$('posterPicker');picker.hidden=!picker.hidden;$('posterOpen').textContent=picker.hidden?'Выбрать игры':'Скрыть выбор';
    if(!picker.hidden&&!loaded&&!loading)load();
  };
  $('posterSearch').oninput=()=>{page=1;render();};let lastKind='all';$('posterFilter').onchange=()=>{page=1;const next=['plus','ea'].includes($('posterFilter').value)?$('posterFilter').value:'all';if(next!==lastKind){selection.clear();lastKind=next;load();}else render();};
  if(productType)productType.onchange=()=>{page=1;pruneSelection();render();};
  $('posterReload').onclick=()=>load();region.onchange=()=>{page=1;if(loaded||loading||!$('posterPicker').hidden)load();};
  $('posterPrev').onclick=()=>{page--;render();};$('posterNext').onclick=()=>{page++;render();};
  $('posterClear').onclick=()=>{selection.clear();render();};
  $('posterSelectPage').onclick=()=>{filtered().slice((page-1)*pageSize,page*pageSize).filter(available).forEach(r=>select(r.id,true));render();};
  $('posterList').onchange=e=>{const box=e.target;if(box.matches('[data-poster-id]')){select(box.dataset.posterId,box.checked);if($('posterFilter').value==='selected')render();else{box.checked=selection.has(box.dataset.posterId);count();}}};
  function finish(){busy=false;count();}
  async function poll(id){
    try{
      const r=await fetch('/api/admin/discount-screenshots/status?id='+encodeURIComponent(id),{cache:'no-store'}),j=await r.json();
      if(!r.ok||!j.ok)throw new Error(j.error||'HTTP '+r.status);
      const total=Number(j.total||0),done=Number(j.done||0),failed=Number(j.failed||0);
      $('discountScreensProgress').style.width=(total?Math.min(100,Math.round((done+failed)*100/total)):0)+'%';
      $('posterErrors').textContent=(j.errors||[]).join('\n');
      if(j.status==='ready'){
        status.textContent=`Готово: ${done} из ${total}${failed?' · Ошибок: '+failed:''}`;dl.href='/api/admin/discount-screenshots/download?id='+encodeURIComponent(id);dl.style.display='inline-flex';finish();return;
      }
      if(j.status==='error')throw new Error(j.error||'Ошибка генерации');
      status.textContent=j.status==='packing'?'Упаковка ZIP…':j.status==='queued'?'Подготовка…':`Обработано ${done+failed} из ${total}${j.currentName?' · '+j.currentName:''}`;
      timer=setTimeout(()=>poll(id),1200);
    }catch(e){status.textContent='Ошибка: '+e.message;finish();}
  }
  btn.onclick=async()=>{
    if(!selection.size||busy||loading||!loaded)return;
    if(timer)clearTimeout(timer);busy=true;count();dl.style.display='none';dl.removeAttribute('href');$('posterErrors').textContent='';
    $('discountScreensProgressWrap').style.display='block';$('discountScreensProgress').style.width='0%';status.textContent='Запуск генерации…';
    try{
      const r=await fetch('/api/admin/discount-screenshots/start',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({region:region.value,kind:$('posterFilter').value,productType:productType?.value||'all',selected:[...selection]})});
      const j=await r.json();if(!r.ok||!j.ok)throw new Error(j.error||'HTTP '+r.status);
      poll(j.jobId);
    }catch(e){status.textContent='Ошибка запуска: '+e.message;finish();}
  };
  count();
})();
