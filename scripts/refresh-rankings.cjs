'use strict';
// Manual, sequential update. No catalogue prices or discounts are changed.
const fs=require('fs'),path=require('path');
const {download,locales}=require('../lib/official-order');
(async()=>{
  const region=String(process.argv[2]||'').toUpperCase(),kind=process.argv[3]||'best';
  if(!Object.hasOwn(locales,region)||!['best','browse'].includes(kind))throw Error('Usage: node scripts/refresh-rankings.cjs TR best|browse');
  const doc=await download(region,kind);
  const dest=path.join(__dirname,'..','data','rank-'+kind+'-'+region+'.json'),tmp=dest+'.'+process.pid+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(doc));fs.renameSync(tmp,dest);
  console.log('Saved',doc.entries.length,'entries. Restart PM2 to use the new ranking.');
})().catch(err=>{console.error(err.message);process.exitCode=1});
