(async()=>{
  const canvas=document.getElementById('snowCanvas');
  if(!canvas)return;
  canvas.style.cssText='pointer-events:none;display:none!important';
  let config;
  try{config=await (await fetch('/api/season-effects',{cache:'no-store'})).json()}catch{return}
  if(!config.enabled)return;
  const month=Number(new Intl.DateTimeFormat('en',{month:'numeric',timeZone:'Europe/Moscow'}).format(new Date()));
  const automatic=month>=3&&month<=5?'spring':month>=6&&month<=8?'summer':month>=9&&month<=11?'autumn':'winter';
  const season=['winter','spring','summer','autumn'].includes(config.mode)?config.mode:automatic;
  const winter=season==='winter',summer=season==='summer';
  const ctx=canvas.getContext('2d'),reduce=matchMedia('(prefers-reduced-motion: reduce)');
  if(!ctx)return;
  canvas.style.opacity=String((config.opacity??78)/100);
  const crystals=winter?[0,1,2].map(layer=>{
    const path=new Path2D();
    for(let i=0;i<6;i++){
      const angle=i*Math.PI/3, c=Math.cos(angle),s=Math.sin(angle);
      const point=(x,y)=>[c*x-s*y,s*x+c*y];
      path.moveTo(0,0);path.lineTo(...point(1,0));
      for(const sign of [-1,1]){
        path.moveTo(...point(.49,0));path.lineTo(...point(.76,sign*.28));
        if(layer===2){path.moveTo(...point(.74,0));path.lineTo(...point(.92,sign*.17))}
      }
      if(layer>0){path.moveTo(...point(.29,0));path.lineTo(...point(.145,.251))}
    }
    return path;
  }):[];
  // Rasterize glow and focal blur once, keeping the six branches visible.
  const winterPlanes=[
    {diameter:11,fall:19,drift:.40,opacity:.41,blur:0},
    {diameter:21,fall:44,drift:.90,opacity:.76,blur:0},
    {diameter:40,fall:88,drift:1.65,opacity:.63,blur:.80}
  ];
  const planes=winter?winterPlanes:summer?[
    {diameter:7,fall:5,drift:.28,opacity:.40},
    {diameter:12,fall:8,drift:.45,opacity:.77},
    {diameter:19,fall:12,drift:.65,opacity:.59}
  ]:season==='spring'?[
    {diameter:12,fall:18,drift:.48,opacity:.38},
    {diameter:21,fall:29,drift:.86,opacity:.65},
    {diameter:29,fall:42,drift:1.35,opacity:.55}
  ]:[
    {diameter:13,fall:23,drift:.55,opacity:.40},
    {diameter:23,fall:38,drift:.96,opacity:.68},
    {diameter:33,fall:52,drift:1.4,opacity:.56}
  ];
  const dots=winter&&config.shape==='dots';
  // Render each seasonal sprite once. The animation then only draws cached bitmaps.
  function seasonalSprite(i){
    const c=document.createElement('canvas');c.width=c.height=96;
    const g=c.getContext('2d');g.translate(48,48);
    if(summer){
      const p=g.createRadialGradient(0,0,0,0,0,45);
      p.addColorStop(0,'rgba(255,255,219,1)');p.addColorStop(.13,'rgba(255,241,142,.97)');
      p.addColorStop(.28,'rgba(251,218,87,.48)');p.addColorStop(.58,'rgba(240,172,40,.12)');p.addColorStop(1,'rgba(240,172,40,0)');
      g.fillStyle=p;g.fillRect(-48,-48,96,96);
      return c;
    }
    const p=g.createLinearGradient(-24,-31,26,32);
    if(season==='spring'){
      p.addColorStop(0,['#ffe3ef','#ffe4f2','#fff1f4'][i]);p.addColorStop(.62,['#eaa3b5','#ed88aa','#f3b4cf'][i]);p.addColorStop(1,'#bd557f');
      g.beginPath();g.moveTo(-2,33);g.bezierCurveTo(-22,12,-38,-18,-16,-31);
      g.bezierCurveTo(-4,-40,4,-33,8,-27);g.bezierCurveTo(22,-39,40,-20,32,-4);
      g.bezierCurveTo(25,15,12,25,-2,33);g.closePath();g.fillStyle=p;g.fill();
      g.beginPath();g.moveTo(-2,31);g.quadraticCurveTo(4,8,7,-24);g.strokeStyle='rgba(180,74,114,.24)';g.lineWidth=1.6;g.stroke();
    }else{
      p.addColorStop(0,['#f6c361','#ef8e36','#f6a14e'][i]);p.addColorStop(.55,['#dc8b37','#d75b2e','#d98036'][i]);p.addColorStop(1,['#a95b25','#952f23','#ac4c25'][i]);
      g.beginPath();g.moveTo(0,-39);g.lineTo(9,-22);g.lineTo(19,-26);g.lineTo(17,-12);
      g.lineTo(36,-17);g.lineTo(28,-3);g.lineTo(40,5);g.lineTo(22,11);g.lineTo(26,23);
      g.lineTo(7,19);g.lineTo(0,28);g.lineTo(-7,19);g.lineTo(-26,23);g.lineTo(-22,11);
      g.lineTo(-40,5);g.lineTo(-28,-3);g.lineTo(-36,-17);g.lineTo(-17,-12);g.lineTo(-19,-26);g.lineTo(-9,-22);g.closePath();
      g.fillStyle=p;g.fill();
      g.beginPath();g.moveTo(-4,39);g.quadraticCurveTo(0,7,0,-34);g.moveTo(0,8);g.lineTo(24,-6);g.moveTo(0,8);g.lineTo(-24,-6);
      g.strokeStyle='rgba(112,58,25,.5)';g.lineWidth=2;g.lineCap='round';g.stroke();
    }
    return c;
  }
  const strength=(config.wind??20)/100;
  const sprites=!winter?[0,1,2].map(seasonalSprite):dots?[0,1,2].map(layer=>{
    const c=document.createElement('canvas');c.width=c.height=64;
    const g=c.getContext('2d'),p=g.createRadialGradient(32,32,0,32,32,32);
    p.addColorStop(0,'#fff');p.addColorStop(layer===2?.14:.38,'rgba(241,249,255,.86)');
    p.addColorStop(.58,layer===2?'rgba(225,242,255,.36)':'rgba(225,242,255,.13)');
    p.addColorStop(1,'rgba(215,236,255,0)');g.fillStyle=p;g.fillRect(0,0,64,64);return c;
  }):planes.map((p,i)=>{
    const c=document.createElement('canvas'), g=c.getContext('2d');
    const k=3, r=p.diameter*k/2;
    c.width=c.height=Math.ceil(r*2.8);
    g.translate(c.width/2,c.height/2);g.scale(r,r);
    g.lineCap=g.lineJoin='round';g.strokeStyle='#f5fbff';
    g.lineWidth=[.18,.112,.084][i];
    g.shadowColor='rgba(161,208,255,.85)';g.shadowBlur=[1,2,3][i]*k;
    if(p.blur && 'filter' in g)g.filter='blur('+p.blur*k+'px)';
    g.stroke(crystals[i]);
    if(p.blur && !('filter' in g)){
      g.globalAlpha=.22;g.shadowBlur=0;
      for(const offset of [-.04,.04]){
        g.save();g.translate(offset,offset);g.stroke(crystals[i]);g.restore();
      }
    }
    return c;
  });
  let w,h,last=0,frame=0,time=0,interval,flakes=[];
  function resize(){
    const oldW=w,oldH=h;
    w=Math.max(1,innerWidth);h=Math.max(1,innerHeight);
    const small=w<760,scale=Math.min(devicePixelRatio||1,small?1.5:1.75,Math.sqrt(3000000/(w*h)));
    interval=1000/(small?30:60);
    canvas.width=Math.round(w*scale);canvas.height=Math.round(h*scale);
    canvas.style.width=w+'px';canvas.style.height=h+'px';ctx.setTransform(scale,0,0,scale,0,0);
    ctx.imageSmoothingQuality='medium';
    const count=Math.round(Math.min(small?44:135,Math.max(25,w*h/11000))*config.density/100*(winter?1:summer?.52:.64));
    flakes=planes.map((p,i)=>{
      const list=flakes[i]||[];
      for(const f of list){f.x*=w/oldW;f.y*=h/oldH}
      const n=Math.max(1,Math.round(count*[.50,.38,.12][i]));
      while(list.length<n){
        const phase=Math.random()*Math.PI*2;
        list.push({x:Math.random()*w,y:(list.length+Math.random())*h/n,
          phase,vx:0,turn:Math.random()*.42-.21,rate:.78+Math.random()*.52,
          size:dots?([5,9,16][i]*config.size/100*(.85+Math.random()*.3)):Math.max(9+i*3,p.diameter*(.84+Math.random()*.32)*config.size/100)*1.4});
      }
      list.length=n;return list;
    });
  }
  function tick(t){
    frame=requestAnimationFrame(tick);
    if(last&&t-last<interval-1)return;
    const dt=last?Math.min(.09,(t-last)/1000):0;last=t;time+=dt;
    const speed=config.speed/100;
    // Shared gusts reach each depth at a slightly different time.
    ctx.clearRect(0,0,w,h);
    planes.forEach((p,i)=>{
      const tau=time-.18*(2-i);
      const wind=51*Math.sin(tau*.82+.85)+16*Math.sin(tau*1.51)+9*Math.sin(tau*.31);
      for(const f of flakes[i]){
        const sway=time*f.rate+f.phase;
        const target=(wind+14*Math.sin(sway*1.45)+7*Math.cos(sway*.68))*p.drift*strength;
        f.vx+=(target-f.vx)*(1-Math.exp(-dt*(2.2+i*.5)));
        f.x+=(f.vx+(summer?10*Math.sin(sway*.65):winter?0:8*Math.sin(sway)))*dt*speed;
        f.y+=(summer?p.fall*Math.cos(sway*.42):p.fall*f.rate*(1+.13*Math.sin(sway*1.6)))*dt*speed;
        const m=f.size/2;
        if(f.y>h+m){f.y=-m;f.x=Math.random()*w}else if(summer&&f.y< -m){f.y=h+m;f.x=Math.random()*w}
        if(f.x>w+m)f.x=-m;else if(f.x< -m)f.x=w+m;
        ctx.save();
        ctx.globalAlpha=p.opacity*(summer?(.22+.78*Math.pow((1+Math.sin(sway*.85))/2,1.8)):(.93+.07*Math.sin(sway)));
        ctx.translate(f.x,f.y);
        if(!summer)ctx.rotate(f.phase+time*f.turn+.29*Math.sin(sway)+f.vx*.004);
        if(season==='autumn'||season==='spring')ctx.scale(.68+.32*Math.abs(Math.cos(sway*.85)),1);
        ctx.drawImage(sprites[i],-m,-m,f.size,f.size);
        ctx.restore();
      }
    });
  }
  function sync(){
    cancelAnimationFrame(frame);frame=0;last=0;
    let off=document.hidden||reduce.matches;
    try{off=off||localStorage.getItem('ps95_snow')==='0'}catch{}
    canvas.style.setProperty('display',off?'none':'block','important');
    if(!off){resize();frame=requestAnimationFrame(tick)}
  }
  document.addEventListener('visibilitychange',sync);
  window.addEventListener('resize',()=>{if(frame)resize()},{passive:true});
  window.addEventListener('storage',e=>{if(e.key==='ps95_snow')sync()});
  if(reduce.addEventListener)reduce.addEventListener('change',sync);else reduce.addListener(sync);
  sync();
})();
