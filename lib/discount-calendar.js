'use strict';

// Ordinary promotions use the calendar date supplied by the store. Subscription
// deadlines are stored as instants and shown in Moscow time throughout PS95.
const regions = ['TR', 'UA', 'PL', 'IN', 'US'];
const DAY = 86400000;
const dayPlus = t => new Date(Number(t) + 10800000).toISOString().slice(0, 10);
const dateOnly = /^\d{4}-\d{2}-\d{2}$/;
const changes = new WeakMap();
const redirects = new WeakMap();

function endOf(value, plus) {
  if (!value) return null;
  let time, date;
  if (plus) {
    time = Number(value);
    if (!Number.isFinite(new Date(time+10800000).getTime())) return null;
    date = dayPlus(time);
  } else {
    date = String(value).slice(0,10);
    if (!dateOnly.test(date) || !Number.isFinite(Date.parse(date)) ||
        new Date(Date.parse(date)).toISOString().slice(0,10)!==date) return null;
    time = date===value ? Date.parse(date)+DAY-1 : Date.parse(value);
    if (!Number.isFinite(time)) return null;
  }
  return {time, date, value};
}

function project(doc) {
  if (!Array.isArray(doc?.items) || redirects.has(doc)) return doc;
  const aliases = new Map(), normal = [], plus = [];
  redirects.set(doc,aliases);
  for (const game of doc.items) {
    const regular = [], member = [];
    for (const code of regions) {
      const offer = game?.regions?.[code];
      if (!offer) continue;
      if (offer.discPerc>0 && offer.discountedUntil) add(regular,code,offer,'discountedUntil',false);
      if (offer.psPlusOffer?.until) add(member,code,offer.psPlusOffer,'until',true);
    }
    if (regular.length) normal.push(regular);
    if (member.length) plus.push(member);
  }
  align(normal,'',aliases);
  align(plus,'psplus-',aliases);
  return doc;
}

function add(list,code,offer,field,plus) {
  const end=endOf(offer[field],plus);
  if (!end) return;
  const campaign=offer.campaignId || offer.promotionId || '';
  list.push({offer,field,end,campaign,slot:JSON.stringify([campaign,code,end.time])});
}

function align(products,prefix,aliases) {
  const evidence = new Map();
  // Compare only the regional entries of a single edition. Old and new sales
  // often coexist in one record. Do not mix different campaigns or stale dates.
  for (const rows of products) {
    rows.sort((a,b)=>a.end.time-b.end.time);
    for (const row of rows) {
      const first=rows.find(other => other.campaign===row.campaign &&
        (row.campaign || Math.abs(Date.parse(other.end.date)-Date.parse(row.end.date))<=DAY));
      row.first=first.end;
      if (row.first.time===row.end.time && row.first.date===row.end.date) continue;
      // A regional exclusive has no other date to compare. Learn the mapping
      // from matching regional deadlines on multiple other products.
      const prev=evidence.get(row.slot);
      if (!prev) evidence.set(row.slot,{end:row.first,count:1});
      else if (prev.end.time!==row.first.time || prev.end.date!==row.first.date) prev.conflict=true;
      else prev.count++;
    }
  }
  for (const rows of products) for (const row of rows) {
    const proof=evidence.get(row.slot);
    const target=proof && !proof.conflict && proof.count>=2 && proof.end.time<row.first.time
      ? proof.end : row.first;
    const from=prefix+row.end.date, to=prefix+target.date;
    aliases.set(from,aliases.has(from) && aliases.get(from)!==to ? null : to);
    if (row.end.value===target.value) continue;
    changes.set(row.offer,{field:row.field,original:row.end.value,display:target.value});
    row.offer[row.field]=target.value;
  }
}

// A read never modifies the files. Preserve source timestamps on unrelated
// writes, so a simple price edit cannot rewrite unrelated campaigns.
function forSave(doc, detachOffers = false) {
  if (!Array.isArray(doc?.items)) return doc;
  return {...doc,items:doc.items.map(game=>{
    let regions;
    for(const [code,reg] of Object.entries(game?.regions||{})){
      if(!reg)continue;
      let saved=original(reg);
      if(reg.psPlusOffer){
        const plus=original(reg.psPlusOffer);
        if(plus!==reg.psPlusOffer)saved={...saved,psPlusOffer:plus};
      }
      // A new projection may change other rows in the same campaign.
      // Detach every offer it could touch before replacing the cached snapshot.
      if (detachOffers && ((saved.discPerc > 0 && saved.discountedUntil) || saved.psPlusOffer?.until)) {
        saved = {...saved};
        if (saved.psPlusOffer?.until) saved.psPlusOffer = {...saved.psPlusOffer};
      }
      if(saved===reg)continue;
      if(!regions)regions={...game.regions};
      regions[code]=saved;
    }
    return regions?{...game,regions}:game;
  })};
}
function original(offer) {
  const entry=changes.get(offer);
  return entry && offer[entry.field]===entry.display ? {...offer,[entry.field]:entry.original} : offer;
}
// Single-item editors operate on a private copy. Transfer the date metadata
// as well, so unrelated regional dates survive a price-only edit.
function copyForEdit(game) {
  const copy = structuredClone(game);
  for (const [region, original] of Object.entries(game.regions || {})) {
    const target = copy.regions[region];
    if (changes.has(original)) changes.set(target, changes.get(original));
    if (changes.has(original?.psPlusOffer)) changes.set(target.psPlusOffer, changes.get(original.psPlusOffer));
  }
  return copy;
}
function setEnd(offer,field,value) {
  changes.delete(offer);
  offer[field]=value;
}
function alias(doc,key) {
  return redirects.get(doc)?.get(key)||key;
}
module.exports={project,forSave,copyForEdit,setEnd,alias,dayPlus};
