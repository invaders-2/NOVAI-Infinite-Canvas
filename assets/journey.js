(() => {
  const story = document.querySelector('#home');
  const stage = story.querySelector('.stage');
  const canvas = story.querySelector('canvas');
  const ctx = canvas.getContext('2d', {alpha:false});
  const tools = stage.querySelector('.tools');
  const title = stage.querySelector('.headline');
  const buttons = [...stage.querySelectorAll('[data-at]')];
  const advance = stage.querySelector('.advance');
  const result = stage.querySelector('.result');
  const video = result.querySelector('video');
  const modal = document.querySelector('dialog');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let width, height, ratio, range, limit, cardWidth, cardRadius, narrow, progress=0, target=0, raf, previous=0;
  const clamp = n => Math.max(0,Math.min(1,n));
  const ease = n => n*n*(3-2*n);
  const mix = (a,b,t) => a+(b-a)*t;
  const ramp = (a,b) => ease(clamp((progress-a)/(b-a)));

  const nav=document.querySelector('header');
  const chapters=stage.querySelector('.chapters');
  let velocity=0, userPaused=false, immersive=false, manual=false, started=false;
  // Trace the recorded ports and curved connections in source pixels.
  const track = document.createElementNS('http://www.w3.org/2000/svg','path');
  track.setAttribute('d',`M450 1280 H648
    C784 1280 707 666 844 666 H1781
    C1880 666 1960 566 2041 566 H2508
    C2642 566 2632 303 2768 303 H3700
    C3820 303 3910 390 4037 390 H4301`);
  const length=track.getTotalLength();
  // Sample by distance, rounding tight turns across the camera's field of view.
  const samples=Array.from({length:1001},(_,i)=>track.getPointAtLength(length*i/1000));
  const rail=samples.map((_,i)=>{
    let x=0,y=0,total=0;
    const radius=Math.min(61,i,1000-i);
    for(let k=-radius;k<=radius;k++){
      const w=1+Math.cos(Math.PI*k/(radius+1));
      x+=samples[i+k].x*w;
      y+=samples[i+k].y*w;
      total+=w;
    }
    return {x:x/total,y:y/total};
  });
  function camera(t){
    const i=Math.min(999,Math.floor(t*1000)), f=t*1000-i;
    return {x:mix(rail[i].x,rail[i+1].x,f),y:mix(rail[i].y,rail[i+1].y,f)};
  }
  // A soft lead-in and lead-out with a constant travelling speed in between.
  function glide(t,inTime,outTime){
    const speed=1/(1-(inTime+outTime)/2);
    if(t<inTime) return speed*t*t/(2*inTime);
    if(t>1-outTime) return 1-speed*(1-t)*(1-t)/(2*outTime);
    return speed*(t-inTime/2);
  }
  const dots=document.createElement('canvas');
  dots.width=dots.height=48;
  const pen=dots.getContext('2d');
  pen.fillStyle='#242427';
  pen.beginPath();pen.arc(24,24,1.4,0,Math.PI*2);pen.fill();
  const pattern=ctx.createPattern(dots,'repeat');
  const matrix=new DOMMatrix();

  function load(name) {
    const img = new Image();
    img.onload = request;
    img.src = 'assets/canvas/'+name+'.webp';
    return img;
  }
  const original = load('motion');
  const board = load('board');
  const outputs = load('outputs');
  const last=cards.at(-1);
  let reelStart, reelEnd, demoStart, finishStart, stride, chapter, screenWidth, screenX;
  function resize(){
    width=stage.clientWidth;
    height=stage.clientHeight;
    narrow=width<=800 && !(height<=580 && width>height);
    ratio=Math.min(devicePixelRatio,2,3000/width);
    canvas.width=Math.round(width*ratio);
    canvas.height=Math.round(height*ratio);
    const total=story.offsetHeight-height;
    reelStart=document.querySelector('#work').offsetTop;
    reelEnd=document.querySelector('#bridge').offsetTop;
    demoStart=document.querySelector('#canvas').offsetTop;
    stride=(reelEnd-reelStart)/cards.length;
    finishStart=document.querySelector('#finish').offsetTop;
    chapter=(finishStart-demoStart)/steps.length;
    closing.measure(width,height,ratio);
    range=reelStart-parseFloat(getComputedStyle(story,'::after').height);
    limit=total/range;
    const style=getComputedStyle(result);
    cardWidth=parseFloat(style.width);
    cardRadius=parseFloat(getComputedStyle(cards[1]).borderTopLeftRadius);
    screenWidth=screenBox.offsetWidth;
    measureDetail();
    screenX=screenBox.offsetLeft+screenWidth/2-feature.offsetWidth/2;
    measure();
    velocity=0;
    progress=target;
    request();
  }
  function measure(){
    const next=Math.min(limit,Math.max(0,scrollY/range));
    if(next===target && next===progress){
      if(next===limit) updateNav()
      return;
    }
    target=next;
    request();
  }
  function request(){
    if(!raf){previous=performance.now();raf=requestAnimationFrame(tick)}
  }
  function tick(now){
    raf=0;
    // Critically damped response preserves momentum across wheel and touch events.
    const dt=Math.min(.05,Math.max(0,(now-previous)/1000));
    previous=now;
    const rate=17, error=progress-target, c=velocity+rate*error;
    const decay=Math.exp(-rate*dt);
    progress=Math.max(0,Math.min(limit,target+(error+c*dt)*decay));
    velocity=(velocity-rate*c*dt)*decay;
    if(reduced.matches || (Math.abs(progress-target)<.00004 && Math.abs(velocity)<.001)){
      progress=target;
      velocity=0;
    }
    draw();
    if(progress!==target || velocity) raf=requestAnimationFrame(tick);
  }
  function syncVideo(){
    // Reserve the last three seconds for the push-in even if scrolling stops on a node.
    const holding=!manual && !started && video.currentTime>1.85;
    if(result.hidden || blocked() || scrollY>range*limit+height*.8 || (landed && !result.matches('[aria-current="true"]')) || userPaused || holding){
      video.pause();
    } else if(!video.ended && video.paused) video.play().catch(()=>{});
  }
  function timeline(y,ready,fan,alignment,controls){
    // Dwell briefly on each image without intercepting scroll or locking the page.
    const raw=clamp((y-reelStart-stride*.5)/(stride*7))*7;
    const base=Math.floor(raw);
    const index=base+ease(clamp((raw-base-.055)/.89));
    const t=clamp((y-reelEnd)/(demoStart-reelEnd));
    // Move beyond the eighth portrait to the landscape recording on the same rail.
    // Keep a fixed gap between their projected edges, even on narrow screens.
    if(index>=4) focusTour.warm();
    const shift=ease(t);
    const exit=ease(clamp(t/.49));
    const reveal=ease(clamp((t-.03)/.66));
    const caption=ease(clamp((t-.51)/.46));
    reelStage.style.setProperty('--controls',controls*(1-exit));
    reelStage.classList.toggle('bridging',t>0);
    setReel(fan,ready,alignment,index,exit);
    if(t>0){
      const scale=.76+.24*shift;
      const gap=Math.max(20,width*.036);
      const offset=(1-shift)*(cardWidth/2 + gap + screenWidth*.38-screenX);
      const right=screenX+offset-screenWidth*scale/2;
      const shrink=1-.18*shift;
      const x=right-gap-cardWidth*shrink/2;
      last.style.transform=`translate3d(calc(-50% + ${x}px),${shift*4}%,0) rotate(${-5*shift}deg) scale(${shrink})`;
      last.style.opacity=1-ease(clamp((t-.51)/.42));
      reel.inert=true;
      screenBox.style.transform=`translate3d(${offset}px,0,0) scale(${scale})`;
      copy.style.opacity=steps[0].parentElement.style.opacity=caption;
      toggle.style.opacity=caption;
    }else{
      reel.inert=!ready && progress<.68;
    }
    const tour=steps.length*clamp((y-demoStart)/(steps.length*chapter));
    const ending=clamp((y-finishStart)/(limit*range-finishStart));
    if(ending>0) copy.style.opacity=steps[0].parentElement.style.opacity=toggle.style.opacity=1-ease(clamp(ending/.10));
    const exitFade=reduced.matches ? Number(ending>=.33) : ease(clamp((ending-.105)/.025));
    presentDemo(reveal*(1-exitFade),tour,t>.76 && ending<.03);
    closing.render(ending,focusTour.view);
  }
  function draw(){
    const p=progress;
    const retreat=clamp((p-1)/(reelStart/range-1)*1.12);
    const pull=ease(retreat);
    const fan=ease(clamp((retreat-.18)/.82));
    const controls=ease(clamp((retreat-.84)/.16));
    const ready=retreat===1;
    reelStage.style.setProperty('--back',clamp((p-.94)/.05));

    // Return from a different selection before the card starts to fill the screen.
    const alignment=ease(clamp((retreat-.63)/.37));
    timeline(p*range,ready,fan,alignment,controls);
    // Avoid redrawing the opening canvas and video once the reel owns the frame.
    const docked=ready && !result.hidden && title.inert && chapters.inert;
    if(docked){
      result.style.borderRadius='';
      updateNav();
      return;
    }
    const opening=ramp(0,.275), end=ramp(.725,.94);
    const introScale=Math.min(width*(narrow?.66:.318)/396,height*(narrow?.45:.65)/630);
    const branchScale=Math.min(width/(narrow?1460:2110),height/1820);
    const wideScale=Math.min(width/(narrow?1780:4050),height/1980);
    const nodeScale=Math.min(width*.71/528,height*.6/706);
    const cover=Math.max((width+4)/528,(height+4)/706);
    // Interpolate magnification in log space so apparent zoom speed stays even.
    const zoom=mix(Math.log(introScale),Math.log(branchScale),opening)
      + Math.log(wideScale/branchScale)*ramp(.18,.47)
      + Math.log(nodeScale/wideScale)*ramp(.47,.837)
      + Math.log(cover/nodeScale)*ramp(.728,.94);
    const scale=Math.exp(zoom);
    const focus=camera(glide(clamp((p-.042)/.755),.19,.24));
    const framing=240*ramp(.13,.256)-80*ramp(.256,.39)+200*ramp(.36,.57)-360*ramp(.584,.795);
    const headroom=clamp((width/height-.75)/1.02)*.095;
    const left=width*mix(narrow?.5:.712,.5,opening)-focus.x*scale;
    const top=height*mix(narrow?.598:.51,.5,opening)
      -(focus.y+framing-706*headroom*end)*scale;

    if(p<.995){
      ctx.setTransform(ratio,0,0,ratio,0,0);
      ctx.fillStyle='black';
      ctx.fillRect(0,0,width,height);
      // The canvas continues beyond the recorded nodes.
      const pitch=30*scale+12;
      matrix.a=matrix.d=pitch/48;
      matrix.e=left%pitch;
      matrix.f=top%pitch;
      pattern.setTransform(matrix);
      ctx.fillStyle=pattern;
      ctx.fillRect(0,0,width,height);
      ctx.save();
      ctx.translate(left,top);
      ctx.scale(scale,scale);
      ctx.imageSmoothingQuality='medium';
      // Coordinates in the stitched recording. Scatter and connectors remain together.
      const reveal=650+1250*ramp(.055,.31)+2136*ramp(.245,.545);
      // Reveal wiring between columns; fade complete photo nodes at their original positions.
      function wire(start,stop,top=160){
        const w=Math.min(stop,reveal)-start;
        if(w<=0) return;
        ctx.globalAlpha=dim;
        ctx.drawImage(board,start-224,top,w,1590-top,start,top,w,1590-top);
        // Lift only the original wiring near the travelling focus.
        ctx.save();
        ctx.globalCompositeOperation='screen';
        ctx.globalAlpha=dim*.8*clamp(1-Math.abs(focus.x-start-w/2)/900);
        ctx.drawImage(board,start-224,top,w,1590-top,start,top,w,1590-top);
        ctx.restore();
      }
      function column(start,stop,top,from,to){
        const opacity=ramp(from,to);
        if(!opacity) return;
        ctx.globalAlpha=opacity*dim;
        ctx.drawImage(board,start-224,top,stop-start,1590-top,start,top,stop-start,1590-top);
      }
      const dim=1-.84*ramp(.695,.878);
      if(board.naturalWidth){
        ctx.globalAlpha=dim*ramp(.13,.235);
        ctx.drawImage(board,0,180,426,750,224,180,426,750);
        ctx.globalAlpha=dim;
        ctx.drawImage(board,0,930,426,660,224,930,426,660);
        wire(650,844);
        column(844,1244,335,.127,.215);
        wire(1244,1380);
        column(1380,1782,335,.205,.29);
        wire(1782,2040);
        column(2040,2508,245,.334,.417);
        wire(2508,2766);
        column(2766,3167,0,.406,.482);
        wire(3167,3303);
        column(3303,3702,0,.445,.526);
        wire(3702,4036);
      }
      if(original.naturalWidth && p<.3){
        ctx.save();
        ctx.beginPath();
        ctx.roundRect(251,985,397,592,22);
        ctx.clip();
        ctx.globalAlpha=1-ramp(.10,.30);
        ctx.drawImage(original,251,985,397,592);
        ctx.restore();
      }
      if(outputs.naturalWidth && p>.47){
        ctx.globalAlpha=ramp(.47,.59)*dim;
        ctx.drawImage(outputs,4036,0);
        ctx.globalAlpha=ramp(.55,.655);
        ctx.drawImage(outputs,0,36,530,708,4036,36,530,708);
      }
      ctx.restore();
    }
    const out=ramp(.005,.14);
    title.style.opacity=1-out;
    tools.style.opacity=narrow?1-out:1-ramp(.61,.78);
    title.inert=out>.92;
    title.style.transform='translateY('+((narrow?0:-50)-10*out)+'%)';
    const active=p<.155?0:p<.435?1:p<.74?2:3;
    if(buttons[active].getAttribute('aria-current')!=='true'){
      buttons.forEach((button,i)=>button.setAttribute('aria-current',String(i===active)));
    }
    if(advance.dataset.last!==String(p>.84)){
      advance.dataset.last=String(p>.84);
      advance.textContent=p>.84?'浏览镜头 ↓':'向下滚动 ↓';
      advance.setAttribute('aria-label',p>.84?'浏览镜头':'向下滚动展开画布');
    }
    if(p>.4 && video.preload==='none' && !navigator.connection?.saveData){
      video.preload='auto';
    }
    if(p>.845) started=true;
    const show=p>.68;
    if(show && !ready){
      // Scale about the subject, letting the crop relax back to the card's centre.
      const full=528*scale/cardWidth;
      const magnification=Math.exp(Math.log(full)*(1-pull));
      const dx=(left+4301*scale-width/2)*(1-pull);
      const dy=(top+390*scale-height/2)*(1-pull);
      const offset=-distance(position)*alignment;
      result.style.visibility=Math.abs(offset)>3.5?'hidden':'visible';
      const side=Math.abs(offset);
      result.style.transform=`translate3d(calc(-50% + ${dx}px + ${offset*103}%),calc(${dy}px + ${Math.min(26,4*side*side)}%),0) rotate(${offset*4}deg) scale(${magnification*(1-.055*side)})`;
      result.style.setProperty('--shade',Math.min(.52,.15*side));
      result.style.borderRadius=mix(22*cardWidth/528*(1-end),cardRadius,pull)+'px';
      result.style.opacity=ramp(.68,.746);
    } else if(ready){
      result.style.borderRadius='';
    }
    if(show===result.hidden){
      result.hidden=!show;
      if(!show){
        if(video.currentTime) video.currentTime=0;
        manual=started=false;
        userPaused=!autoplayAllowed;
      }
    }
    const fade=1-ramp(.775,.906);
    chapters.style.opacity=advance.style.opacity=fade;
    chapters.inert=advance.inert=fade<.04;
    updateNav();
    syncVideo();
  }
  function updateNav(){
    const hide=(progress>.867 && progress<1+(reelStart/range-1)*.56) || progress*range>finishStart+height*.09;
    if(immersive!==hide){
      immersive=hide;
      nav.classList.toggle('immersive',hide);
    }
  }
  function go(at){
    window.scrollTo({top:story.offsetTop+range*at,behavior:reduced.matches?'instant':'smooth'});
  }
  scrollToClip=(index,instant=false)=>{
    // Invert the eased track while dragging so release starts at the exact pointer position.
    const part=index-Math.floor(index);
    const raw=instant && part ? Math.floor(index)+.12+.76*(.5-Math.sin(Math.asin(1-2*part)/3)) : index;
    const top=reelStart+stride*(raw+.5);
    if(instant){
      velocity=0;
      progress=target=top/range;
      scrollTo({top,behavior:'instant'});
    }else {
      // A drag already placed the viewport on this track.
      if(Math.abs(scrollY-top)<1) request();
      else go(top/range);
    }
  };
  scrollToFeature=(at,instant=false)=>{
    const top=demoStart+at*chapter;
    if(instant) window.scrollTo({top,behavior:'instant'});
    else go(top/range);
  };
  buttons.forEach(button=>button.onclick=()=>go(+button.dataset.at));
  advance.onclick=()=>{
    const next=buttons.find(button=>+button.dataset.at>progress+.08);
    if(next) go(+next.dataset.at);
    else document.querySelector('#work').scrollIntoView();
  };
  userPaused=!autoplayAllowed;
  video.addEventListener('timeupdate',()=>{
    if(!started && !manual && video.currentTime>1.85) syncVideo();
  });
  const openClip=result.onclick;
  result.onclick=event=>{
    if(landed) return openClip(event);
    manual=true;
    userPaused=!video.paused;
    if(video.ended) video.currentTime=0;
    syncVideo();
  };
  video.onplay=()=>result.setAttribute('aria-label','暂停阶梯裙摆视频');
  video.onpause=()=>result.setAttribute('aria-label','播放阶梯裙摆视频');
  new MutationObserver(()=>{
    if(landed && result.matches('[aria-current="true"]') && video.ended && autoplayAllowed){
      video.currentTime=0;
      userPaused=false;
    }
    syncVideo();
  }).observe(result,{attributes:true,attributeFilter:['aria-current']});
  modal.addEventListener('close',syncVideo);
  new MutationObserver(syncVideo).observe(modal,{attributes:true,attributeFilter:['open']});
  document.addEventListener('visibilitychange',syncVideo);
  addEventListener('resize',resize);
  addEventListener('scroll',measure,{passive:true});
  resize();
})();
