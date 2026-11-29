const seed = require('../data/vr-support.json');
const hardware = {VR1:'PS4', VR2:'PS5'};

function productVr(product) {
  const result = {};
  function read(notices, platform) {
    for (const notice of notices || []) {
      const value = String(notice.value).toUpperCase();
      let headset, mode;
      if (notice.type === 'CAESAR_HEADSET' && ['REQUIRED','OPTIONAL'].includes(value)) {
        headset = 'VR2';
        mode = value.toLowerCase();
      } else if (value === 'TRUE' && ['PLAYSTATION_VR_REQUIRED','PLAYSTATION_VR_ENABLED'].includes(notice.type)) {
        headset = 'VR1';
        mode = notice.type === 'PLAYSTATION_VR_REQUIRED' ? 'required' : 'optional';
      } else continue;
      const target = hardware[headset];
      if (platform && platform !== target) continue;
      if (notice.targetPlatforms?.length && !notice.targetPlatforms.includes(target)) continue;
      if (product.platforms?.length && !product.platforms.includes(target)) continue;
      if (result[headset] !== 'required') result[headset] = mode;
    }
  }
  const grouped = product.compatibilityNoticesByPlatform;
  if (grouped) {
    for (const platform of ['PS4','PS5']) read(grouped[platform], platform);
    read(grouped.Common);
  } else read(product.compatibilityNotices);
  return result;
}

function gameVr(game) {
  if (game.vrSupport) return game.vrSupport;
  for (const id of [game.id,...Object.values(game.productIds || {})]) {
    if (Object.hasOwn(seed,id)) return seed[id];
  }
  return {};
}
module.exports = {productVr, gameVr};
