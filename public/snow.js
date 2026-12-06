(async()=>{
  const canvas=document.getElementById('snowCanvas');
  if(!canvas)return;
  canvas.style.cssText='pointer-events:none;display:none!important';
  let config;
  try{config=await (await fetch('/api/snow',{cache:'no-store'})).json()}catch{return}
  if(!config.enabled)return;
  const ctx=canvas.getContext('2d'),reduce=matchMedia('(prefers-reduced-motion: reduce)');
  if(!ctx)return;
  canvas.style.opacity='0.78';
  const crystals=[0,1,2].map(layer=>{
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
  });
  // Rasterize glow and focal blur once, keeping the six branches visible.
  const planes=[
    {diameter:11,fall:19,drift:.40,opacity:.41,blur:0},
    {diameter:21,fall:44,drift:.90,opacity:.76,blur:0},
    {diameter:40,fall:88,drift:1.65,opacity:.63,blur:.80}
  ];
  const dots=config.shape==='dots';
  const strength=(config.wind??20)/100;
  const sprites=dots?[0,1,2].map(layer=>{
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
    const count=Math.round(Math.min(small?44:135,Math.max(25,w*h/11000))*config.density/100);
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
        f.x+=f.vx*dt*speed;
        f.y+=p.fall*f.rate*(1+.13*Math.sin(sway*1.6))*dt*speed;
        const m=f.size/2;
        if(f.y>h+m){f.y=-m;f.x=Math.random()*w}
        if(f.x>w+m)f.x=-m;else if(f.x< -m)f.x=w+m;
        ctx.save();
        ctx.globalAlpha=p.opacity*(.93+.07*Math.sin(sway));
        ctx.translate(f.x,f.y);
        ctx.rotate(f.phase+time*f.turn+.29*Math.sin(sway)+f.vx*.004);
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
