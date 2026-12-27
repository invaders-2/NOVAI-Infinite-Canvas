// Official Shotpad-Symbol-White.svg, in the same viewBox as the first glyph of wordmark.svg.
const closing=(()=>{
  const symbol=new Path2D("M400.50 561.63C339.13 543.89 298.49 529.41 288.95 521.87C277.25 512.62 273.94 503.88 273.25 480.39C272.67 460.92 273.88 452.50 278.62 443.03C284.23 431.81 290.90 426.93 310.50 419.70C336.73 410.03 386.31 394.02 405.36 389.08C428.81 382.99 441.98 386.19 451.55 400.31C463.64 418.15 469.20 469.81 463.46 510.97C460.22 534.18 454.73 549.24 446.50 557.52C440.24 563.81 436.00 565.43 425.00 565.71C416.37 565.94 414.13 565.57 400.50 561.63Z");
  const surface=document.querySelector('#closing');
  const ctx=surface.getContext('2d');
  const panel=document.querySelector('.download-panel');
  const mark=panel.querySelector('h2');
  const buttons=[...panel.querySelectorAll('[data-platform]')];
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const sheet=new Image();
  sheet.src='assets/detail/panorama.webp';
  const mix=(a,b,t)=>a+(b-a)*t;
  const smooth=(t,a,b)=>{
    const n=Math.min(1,Math.max(0,(t-a)/(b-a)));
    return n*n*(3-2*n);
  };
  // The full board starts at (224,0) in the original stitched recording.
  const tiles=[];
  for(const [x,y,w,h] of [[252,302,396,593],[846,400,396,530],[1383,400,396,530],[2770,37,394,528],[3306,37,394,528]]){
    const below=x===252?985:x<2000?1016:666;
    tiles.push([x,y,w,h],[x,below,w,h]);
  }
  for(let i=0;i<4;i++) tiles.push([4037+561*i,37,528,706],[4037+561*i,763,528,706]);
  const plane=document.querySelector('.detail-plane');
  const smoother=(t,a,b)=>{
    const n=Math.max(0,Math.min(1,(t-a)/(b-a)));
    return n*n*n*(n*(n*6-15)+10);
  };
  let width,height,dpr,markW,markY,sourceY,last=-1,view;
  function measure(w,h,r){
    width=w;height=h;dpr=r;
    last=-1;
    surface.width=Math.round(w*r);
    surface.height=Math.round(h*r);
    markW=mark.getBoundingClientRect().width;
    markY=(height-panel.offsetHeight)/2+mark.offsetHeight/2;
    sourceY=height*(height<=620?.56:.53)-feature.offsetHeight/2+screenBox.offsetTop+screenBox.offsetHeight/2;
  }
  function glyph(x,y,size,clip){
    ctx.save();
    ctx.translate(x,y);
    ctx.scale(size/196,size/196);
    ctx.translate(-369,-476);
    if(clip){
      const path=new Path2D();
      path.addPath(symbol,ctx.getTransform());
      ctx.restore();
      ctx.resetTransform();
      ctx.clip(path);
      ctx.setTransform(dpr,0,0,dpr,0,0);
    }else{
      ctx.fill(symbol);
      ctx.restore();
    }
  }
  function paint(t){
    ctx.setTransform(dpr,0,0,dpr,0,0);
    ctx.clearRect(0,0,width,height);
    if(!t) return;
    const cx=width/2, cy=height/2;
    const fit=Math.min(width*.9/6040,height*.65/1590);
    const size=Math.min(width*.49,height*.31,330);
    const dock=smoother(t,.66,.859);
    const sx=mix(cx,cx-markW*(.5-98/1135),dock);
    const sy=mix(cy,markY+(92-100)*markW/1135,dock);
    const sw=mix(size,markW*196/1135,dock);
    if(t<.686 && sheet.naturalWidth && view){
      const pull=smooth(t,0,.352);
      const scale=Math.exp(mix(Math.log(view.scale*480/528),Math.log(fit),pull));
      // Keep the preview's staircase node pinned during the change to the panorama.
      const anchorX=mix(4301+(view.x-1490)*528/480,3244,pull);
      const anchorY=mix(390+view.y*528/480,795,pull);
      const px=cx-anchorX*scale;
      const py=mix(sourceY,cy,pull)-anchorY*scale;
      // Match motion, scale and the node centre while both sources are visible.
      if(t<.13){
        const liveScale=scale*528/480;
        const u=px+4301*scale-cx-1490*liveScale;
        const v=py+390*scale-sourceY;
        plane.style.transform=`translate3d(${u}px,${v}px,0) scale(${liveScale})`;
      }
      const fade=smooth(t,.012,.105);
      ctx.globalAlpha=smooth(t,.1,.16)*(1-smooth(t,.52,.685));
      ctx.fillStyle='#070708';
      ctx.fillRect(0,0,width,height);
      ctx.globalAlpha=fade*(1-smooth(t,.305,.39));
      ctx.drawImage(sheet,px+224*scale,py,6040*scale,1590*scale);
      if(t>.30){
        ctx.save();
        // Close a wide aperture onto the brand silhouette as the last gaps disappear.
        const aperture=smoother(t,.428,.598);
        if(aperture>0) glyph(cx,cy,size*Math.exp((1-aperture)*Math.log(4.8)),true);
        ctx.globalAlpha=smooth(t,.30,.322);
        for(const [i,[x,y,w,h]] of tiles.entries()){
          // Keep upper and lower rows in order. The narrow tip takes two tiles.
          const col=Math.floor((i+2)/4);
          const row=col===0?i+1:((i-2)%4<2?i%2:2+i%2);
          const lag=.019*(1-Math.abs(col-2)/2)+.003*row;
          const pack=smoother(t,.349+lag,.568+lag);
          const u=mix(px+(x+w/2)*scale,cx+(col-2)*size*.2,pack);
          const v=mix(py+(y+h/2)*scale,cy+(row-1.5)*size*.247,pack);
          const a=mix(w*scale,size*.202,pack),b=mix(h*scale,size*.249,pack);
          const zoom=Math.max(a/w,b/h);
          const cropW=a/zoom,cropH=b/zoom;
          ctx.save();
          ctx.beginPath();
          ctx.roundRect(u-a/2,v-b/2,a,b,Math.max(0,(1-pack)*fit*19));
          ctx.clip();
          ctx.drawImage(sheet,(x-224+(w-cropW)/2)*sheet.width/6040,(y+(h-cropH)/2)*sheet.height/1590,
            cropW*sheet.width/6040,cropH*sheet.height/1590,u-a/2,v-b/2,a,b);
          ctx.restore();
        }
        ctx.restore();
      }
    }
    const white=smoother(t,.579,.682);
    if(white>0 && t<.89){
      ctx.globalAlpha=white*(1-smooth(t,.864,.89));
      ctx.fillStyle='#fff';
      glyph(sx,sy,sw,false);
    }
    ctx.globalAlpha=1;
  }
  function render(time,focus){
    const t=reduced.matches?(time<.33?0:1):time;
    if(t===last) return;
    last=t;
    view=focus;
    surface.hidden=t===0 || t>=.89;
    if(!surface.hidden) paint(t);
    const reveal=smoother(t,.76,.893);
    // A soft leading edge keeps letterforms complete when scrolling stops.
    const edge=18+118*reveal;
    mark.style.maskImage=t>=.90?'none':`linear-gradient(90deg,black ${edge-36}%,transparent ${edge}%)`;
    mark.style.opacity=reveal;
    mark.style.clipPath=t>=.862?'none':'inset(0 0 0 18%)';
    mark.style.translate=(1-smooth(t,.76,.856))*10+'px 0';
    buttons.forEach((button,i)=>{
      const a=smooth(t,.838+i*.022,.936+i*.022);
      button.style.opacity=a;
      button.style.translate='0 '+(16*(1-a))+'px';
    });
    panel.inert=t<.933;
  }
  sheet.onload=()=>{if(last>0 && last<.89) paint(last)};
  return {measure,render};
})();
