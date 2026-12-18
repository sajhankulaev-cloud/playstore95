(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const host = $('plusGroups'), msg = $('plusMsg');
  const endpoint = '/api/admin/psplus-sales', banner = '/api/admin/discount-banners';
  const dateLabel = date => date.split('-').reverse().join('.');
  const calendar = new Intl.DateTimeFormat('ru-RU',{day:'numeric', month:'long', year:'numeric', timeZone:'Europe/Moscow'});
  const dateCaption = date => 'До '+calendar.format(new Date(date)).replace(/\s*г\.$/,'');
  const msk = new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Moscow', hour:'2-digit', minute:'2-digit'});
  const html = x => String(x ?? '').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
  const money = n => Number(n).toLocaleString('ru-RU',{maximumFractionDigits:2});
  const regionText = r => r === 'US' ? 'USA' : r;
  const pages = new Map(), expanded = new Set(), perPage = 20;
  let items = [], banners = {}, captions = {}, serial = 0, busy = false;

  async function api(url, method='GET', body) {
    const res = await fetch(url,{method, cache:'no-store', headers:body?{'Content-Type':'application/json'}:{},
      body:body?JSON.stringify(body):undefined});
    const j = await res.json();
    if (!res.ok || !j.ok) throw Error(j.error || 'Ошибка загрузки');
    return j;
  }
  async function refresh() {
    const n = ++serial;
    try {
      const [list,images] = await Promise.all([api(endpoint),api(banner)]);
      if (n !== serial) return;
      items = list.items.sort((a,b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name,'ru'));
      banners = images.banners;
      captions = images.plusCaptions || {};
      render();
    } catch (e) {
      if (n === serial) { msg.textContent=e.message; $('plusCount').textContent='Ошибка загрузки'; }
    }
  }
  async function save(fn) {
    if (busy) return;
    busy = true;
    host.inert = true;
    msg.textContent = 'Сохранение…';
    try {
      await fn();
      msg.textContent = 'Сохранено';
      await refresh();
    } catch (e) {
      msg.textContent = e.message;
      alert(e.message);
    } finally {
      host.inert = false;
      busy = false;
    }
  }
  function rowMarkup(o) {
    return `<div data-row>
      <div class="plusFlex">
        <div class="plusName">
          <b>${regionText(o.region)}</b><strong>${html(o.name)}</strong> ${o.addon?' · Дополнение':''}
          <div class="small">${[o.edition,o.id].filter(Boolean).map(html).join(' · ')} · ${msk.format(o.until)} МСК${o.visible?'':' · На витрине скрыто'}</div>
        </div>
        <div><del>${money(o.base)}</del> → <strong>${money(o.price)} ${html(o.currency)}</strong> <span class="plusPercent">−${Number(o.percent)}%</span></div>
        <button class="btnGhost" type="button" data-edit>Редактировать</button>
        <button class="btnGhost" type="button" data-del>Удалить</button>
      </div>
      <form hidden>
        <label>Цена PS Plus, ${html(o.currency)}<input name="price" type="number" step="0.01" min="0.01" required value="${Number(o.price)}"></label>
        <label>Дата для всех регионов<input name="until" type="date" required value="${o.date}"></label>
        <label>Общее время, МСК<input name="clock" type="time" required value="${msk.format(o.until)}"></label>
        <button class="btnDark" type="submit">Сохранить</button>
        <button class="btnGhost" type="button" data-cancel>Отмена</button>
      </form>
    </div>`;
  }
  function render() {
    const q = $('gamesSearch').value.trim().toLowerCase(), region = $('plusRegion').value, kind = $('plusKind').value;
    const groups = new Map();
    for (const o of items) {
      if (region && region !== o.region || kind && (kind === 'addons') !== o.addon) continue;
      if (q && ![o.id,o.name,o.edition].join(' ').toLowerCase().includes(q)) continue;
      if (!groups.has(o.date)) groups.set(o.date,[]);
      groups.get(o.date).push(o);
    }
    const total = [...groups.values()].reduce((s,a)=>s+a.length,0);
    $('plusCount').textContent = 'Акций: '+groups.size+' · Региональных цен: '+total;
    host.textContent = groups.size ? '' : 'Нет подходящих предложений PS Plus';
    const scope = [regionText(region)||'Все регионы', $('plusKind').selectedOptions[0].textContent, q?'Поиск «'+q+'»':''].filter(Boolean).join(' · ');
    for (const [date,rows] of groups) {
      const key = 'psplus-'+date, img = banners[key] || '';
      const el = document.createElement('details'), count = Math.ceil(rows.length/perPage), p = Math.min(pages.get(date)||1,count);
      pages.set(date,p);
      const slice = rows.slice((p-1)*perPage,p*perPage);
      el.dataset.date = date;
      el.open = expanded.has(date);
      el.ontoggle = () => { if (el.isConnected) el.open ? expanded.add(date) : expanded.delete(date); };
      el.innerHTML = `<summary>${dateCaption(date)} <span class="small">${rows.length} поз.</span></summary>
        <div class="plusBody">
          <div class="plusFlex plusBanner">
            <img class="${img?'':'auto'}" alt="Обложка PS Plus" src="${html(img||'/img/psplus1.png')}">
            <div style="min-width:0;flex:1 1 270px">
              <strong>Обложка для всех регионов этой даты</strong>
              <div class="plusFlex" style="margin:8px 0">
                <label class="btnGhost pickCover"><span>${img?'Заменить обложку':'Выбрать обложку'}</span><input type="file" accept="image/png,image/jpeg,image/webp"></label>
                <label>Подпись под обложкой<input data-caption maxlength="80" placeholder="${dateCaption(date)}" value="${html(captions[key])}"></label>
                <button type="button" class="btnDark" data-upload>Сохранить</button>
                ${img?'<button type="button" class="btnGhost" data-remove>Убрать обложку</button>':''}
              </div>
              <div class="small">Оставьте подпись пустой, чтобы показать дату окончания акции.</div>
            </div>
          </div>
          <div class="plusFlex plusTools">
            <input type="date" value="${date}" aria-label="Новый срок акции">
            <button type="button" class="btnGhost" data-move>Изменить срок (${rows.length})</button>
            <span class="small">${html(scope)} · Все страницы</span>
            <button type="button" class="btnGhost" data-clear>Удалить скидки (${rows.length})</button>
          </div>
          ${count===1?'':`<div class="pager">
            <span class="pagerInfo">Стр. ${p} из ${count} · Показано ${slice.length} из ${rows.length}</span>
            <button type="button" data-page="1" aria-label="Первая" ${p===1?'disabled':''}>«</button>
            <button type="button" data-page="${p-1}" aria-label="Назад" ${p===1?'disabled':''}>‹</button>
            <button type="button" data-page="${p+1}" aria-label="Вперёд" ${p===count?'disabled':''}>›</button>
            <button type="button" data-page="${count}" aria-label="Последняя" ${p===count?'disabled':''}>»</button>
          </div>`}
          ${slice.map(rowMarkup).join('')}
        </div>`;
      const get = s => el.querySelector(s);
      const send = (list,action,params={}) => save(()=>api(endpoint,'POST',{keys:list.map(o=>o.key),action,...params}));
      el.querySelectorAll('[data-page]').forEach(btn => btn.onclick=()=>{ pages.set(date,+btn.dataset.page); render(); });
      const file = get('[type=file]'), preview = get('img');
      file.onchange = () => {
        if (preview.src.startsWith('blob:')) URL.revokeObjectURL(preview.src);
        const f = file.files[0];
        get('.pickCover span').textContent = f ? f.name : (img?'Заменить обложку':'Выбрать обложку');
        preview.classList.toggle('auto',!f && !img);
        preview.src = f ? URL.createObjectURL(f) : img || '/img/psplus1.png';
        if (f) {
          const url = preview.src;
          preview.onload = preview.onerror = () => URL.revokeObjectURL(url);
        }
      };
      get('[data-upload]').onclick = () => save(async()=>{
        const body = {date:key,caption:get('[data-caption]').value.trim()};
        if (file.files[0]) body.dataUrl = await bannerFileToDataUrl(file.files[0]);
        return api(banner,'POST',body);
      });
      if (img) get('[data-remove]').onclick = () => {
        if (confirm('Вернуть стандартную обложку PS Plus для этой даты во всех регионах? Подпись и цены сохранятся.')) save(()=>api(banner+'?date='+key,'DELETE'));
      };
      get('[data-clear]').onclick = () => {
        if (confirm('Удалить скидки PS Plus до '+dateLabel(date)+'?\n'+scope+' · Все страницы. Количество предложений — '+rows.length+'.\nТовары и обычные цены останутся в каталоге.')) send(rows,'delete');
      };
      get('[data-move]').onclick = () => {
        const next = get('[type=date]').value;
        if (!next || next===date) { alert('Выберите другую дату окончания'); return; }
        if (confirm('Установить срок до '+dateLabel(next)+' для всей выборки ('+rows.length+')?\n'+scope+' · Все страницы.\nДата изменится во всех регионах выбранных товаров. Время по Москве сохранится. Обложка останется у прежней даты.')) {
          expanded.add(next);
          send(rows,'edit',{date:next});
        }
      };
      el.querySelectorAll('[data-row]').forEach((row,i)=>{
        const o = slice[i], form = row.querySelector('form');
        row.querySelector('[data-edit]').onclick = () => { form.hidden = !form.hidden; if (!form.hidden) form.elements.price.focus(); };
        row.querySelector('[data-cancel]').onclick = () => { form.reset(); form.hidden=true; };
        row.querySelector('[data-del]').onclick = () => {
          if (confirm('Удалить только скидку PS Plus для '+o.name+' ('+regionText(o.region)+')?\n'+[o.edition,o.id].filter(Boolean).join(' · '))) send([o],'delete');
        };
        form.onsubmit = e => {
          e.preventDefault();
          const fields = form.elements, params = {date:fields.until.value};
          if (fields.price.valueAsNumber !== o.price) params.price = fields.price.valueAsNumber;
          if (fields.clock.value !== msk.format(o.until)) params.time = fields.clock.value;
          if ((params.date!==o.date || params.time) && !confirm('Изменить срок скидки на это издание во всех регионах? Цена изменится только в выбранном регионе, если вы её отредактировали.')) return;
          expanded.add(params.date);
          send([o],'edit',params);
        };
      });
      host.append(el);
    }
  }
  function filter() { pages.clear(); render(); }
  $('plusRefresh').onclick = () => { msg.textContent=''; refresh(); };
  $('gamesSearch').addEventListener('input',filter);
  $('plusRegion').onchange = $('plusKind').onchange = filter;
  window.refreshPlusSales = refresh;
  refresh();
})();
