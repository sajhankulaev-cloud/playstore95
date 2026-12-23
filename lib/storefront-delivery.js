'use strict';
// Only public static resources are combined. Live prices and store settings
// are never stored in this cache, including for wholesale users.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const publicDir = path.join(__dirname, '..', 'public');
function pack(names, separator) {
  const raw = Buffer.from(names.map(name =>
    fs.readFileSync(path.join(publicDir, name), 'utf8')
  ).join(separator));
  return {
    identity: raw,
    gzip: zlib.gzipSync(raw, {level: 7}),
    br: zlib.brotliCompressSync(raw, {
      params: {[zlib.constants.BROTLI_PARAM_QUALITY]: 5}
    })
  };
}

// Send a fresh public catalog response with inexpensive asynchronous compression.
// No cache of regional/user prices. A failed compression sends the original bytes.
function sendList(req,res,payload){
  const data=Buffer.from(JSON.stringify(payload));
  res.vary('Accept-Encoding');
  res.set('Content-Type','application/json; charset=utf-8');
  const encoding=req.acceptsEncodings('gzip','identity');
  if(!encoding)return res.sendStatus(406);
  if(encoding!=='gzip' || (data.length<1400 && req.acceptsEncodings('identity')))return res.send(data);
  zlib.gzip(data,{level:3},(err,compressed)=>{
    if(res.destroyed || res.writableEnded)return;
    if(err)return res.send(data);
    res.set('Content-Encoding','gzip').send(compressed);
  });
  return res;
}
function install(app, readStore) {
  function asset(url, type, variants) {
    app.get(url, (req, res) => {
      const encoding = req.acceptsEncodings('br','gzip','identity');
      if (!encoding) return res.sendStatus(406);
      res.vary('Accept-Encoding');
      res.set('Cache-Control', (type === 'text/html' ? 'private' : 'public') + ', max-age=0, must-revalidate');
      if (encoding !== 'identity') res.set('Content-Encoding', encoding);
      res.type(type).send(variants[encoding]);
    });
  }
  // One compression per PM2 start. Browser revalidation uses Express ETags.
  asset(['/', '/index.html', '/ps95_optovik'], 'text/html', pack(['index.html'], ''));
  const scripts=pack(['product-caption.js','ps95-art.js','game-page.js','storefront.js'], '\n;\n');
  asset('/ps95-ui.js', 'application/javascript', scripts);
  asset('/ps95-ui.css', 'text/css', pack([
    'styles.css','game-page.css','storefront-theme.css','subscriptions.css'
  ], '\n'));
  // Front page does not need the full catalog, genre index or offer counts
  // to choose a region or display the current subscription prices.
  app.get('/api/storefront-start', (req, res) => {
    const store = readStore();
    res.set('Cache-Control','private, no-store');
    sendList(req,res,{
      settings: store.settings,
      discountRates: store.discountRates,
      topupCards: store.topupCards,
      subscriptionsPrices: store.subscriptionsPrices
    });
  });
  // The compact catalog is independent of both UI bundles and the settings API.
  // Only include the names of enabled regions, never prices, in its HTML.
  const lite = fs.readFileSync(path.join(publicDir, 'lite.html'), 'utf8');
  const regions = {TR:'Турция',UA:'Украина',PL:'Польша',IN:'Индия',US:'США'};
  app.get(['/lite.html','/ps95_optovik/lite'], (req,res)=>{
    const flags = readStore().settings.enabledRegions || {};
    const visible = Object.keys(regions).filter(r=>flags[r]!==false);
    if (!visible.length) visible.push('TR');
    const options = visible.map(r=>'<option value="'+r+'">'+regions[r]+'</option>').join('');
    res.set('Cache-Control','private, no-store').type('html').send(lite.replace('<!--regions-->',options));
  });
  return scripts.identity;
}
function liteItem(g){
  const {id,name,platform,edition,discPerc,finalPriceRub,storePrice,plusDeal,eaStorePrice,eaPriceRub,isAddon}=g;
  return {id,name,platform,edition,discPerc,finalPriceRub,storePrice,plusDeal,eaStorePrice,eaPriceRub,isAddon};
}
module.exports = {install,liteItem,sendList};

// Optional local check before restarting the running PM2 process.
if(require.main===module){
  const vm=require('node:vm');
  const code=install({get(){}});
  new vm.Script(code.toString(),{filename:'ps95-ui.js'});
  const shell=fs.readFileSync(path.join(publicDir,'index.html'),'utf8');
  const lite=fs.readFileSync(path.join(publicDir,'lite.html'),'utf8');
  if(!shell.includes('/ps95-ui.js') || !shell.includes('/ps95-ui.css') || !lite.includes('<!--regions-->'))
    throw Error('Проверьте обновление файлов в папке public');
  for(const html of [shell,lite]){
    for(const [,code] of html.matchAll(/<script>([\s\S]*?)<\/script>/gi))new vm.Script(code);
  }
  for(const id of ['essential','extra','deluxe','eaplay','multiplayer']){
    fs.accessSync(path.join(publicDir,'img','hero-'+id+'.webp'),fs.constants.R_OK);
  }
  console.log('Файлы витрины PS95 проверены.');
}
