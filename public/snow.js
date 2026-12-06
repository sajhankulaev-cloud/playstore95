(async()=>{
  const canvas=document.getElementById('snowCanvas');
  if(!canvas)return;
  canvas.style.cssText='pointer-events:none;display:none!important';
  let config;
  try{config=await (await fetch('/api/snow',{cache:'no-store'})).json()}catch{return}
  if(!config.enabled)return;
  const ctx=canvas.getContext('2d'),reduce=matchMedia('(prefers-reduced-motion: reduce)');
  if(!ctx)return;
  const sprites=[0,1,2].map(layer=>{
    const c=document.createElement('canvas');c.width=c.height=64;
    const g=c.getContext('2d'),p=g.createRadialGradient(32,32,0,32,32,32);
    p.addColorStop(0,'#fff');p.addColorStop(layer===2?.14:.38,'rgba(241,249,255,.86)');
    p.addColorStop(.58,layer===2?'rgba(225,242,255,.36)':'rgba(225,242,255,.13)');
    p.addColorStop(1,'rgba(215,236,255,0)');g.fillStyle=p;g.fillRect(0,0,64,64);return c;
  });
  let w,h,last=0,frame=0,time=0,interval,flakes=[];
  function resize(){
    const oldW=w,oldH=h;
    w=innerWidth;h=innerHeight;
    const small=w<760,scale=Math.min(devicePixelRatio||1,small?1.25:1.5,Math.sqrt(3000000/(w*h)));
    interval=1000/(small?30:45);
    canvas.width=Math.round(w*scale);canvas.height=Math.round(h*scale);
    canvas.style.width=w+'px';canvas.style.height=h+'px';ctx.setTransform(scale,0,0,scale,0,0);
    for(const f of flakes){f.x*=w/oldW;f.y*=h/oldH}
    const count=Math.round(Math.min(small?42:125,Math.max(24,w*h/12000))*config.density/100);
    while(flakes.length<count){
      const z=Math.random(),layer=z<.52?0:z<.9?1:2;
      flakes.push({x:Math.random()*w,y:Math.random()*h,phase:Math.random()*6.28,layer,
        size:(3+z*z*9+(layer===2?5:0))*config.size/100,vy:17+z*41,alpha:layer===2?.48:.6+z*.4});
    }
    flakes.length=count;
  }
  function tick(t){
    frame=requestAnimationFrame(tick);
    if(last&&t-last<interval-1)return;
    const dt=Math.min(.075,(t-last)/1000)*config.speed/100;last=t;time+=dt;
    const wind=12*Math.sin(time*.34)+6*Math.cos(time*.71);
    ctx.clearRect(0,0,w,h);
    for(const f of flakes){
      f.y+=f.vy*dt;
      f.x+=dt*(wind*(.65+.3*f.layer)+8*Math.sin(time*.92+f.phase));
      if(f.y>h+18){f.y=-18;f.x=Math.random()*w}
      if(f.x>w+18)f.x=-18;else if(f.x< -18)f.x=w+18;
      ctx.globalAlpha=f.alpha;
      ctx.drawImage(sprites[f.layer],f.x-f.size/2,f.y-f.size/2,f.size,f.size);
    }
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
