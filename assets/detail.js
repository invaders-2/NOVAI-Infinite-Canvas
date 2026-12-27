// All media and the camera share one canvas coordinate system.
const focusTour = (() => {
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  const viewport=document.createElement('div');
  const plane=document.createElement('div');
  viewport.className='detail-window';
  plane.className='detail-plane';
  viewport.append(plane);
  screenBox.prepend(viewport);
  const unit=x=>Math.max(0,Math.min(1,x));
  const smooth=x=>unit(x)**2*(3-2*unit(x));
  const mix=(a,b,t)=>a+(b-a)*t;
  const titles=['素材库','AI 画布助手','脚本与分镜','多维表格','图片精修','连接节点','首尾帧控制','配音与音效','剪辑时间线','预览成片'];
  const cuts=[.38,1.7,2.71,3.69,4.69,5.76,6.71,7.52,8.72,9.55];
  // One unit per chapter. Media finishes before the camera leaves the node.
  // Manual scroll, reverse travel and autoplay use the same time coordinates.
  const chapterMs=6300;
  let width=1,height=1,at=0,active=-1,animation=0,view;
  const grid=document.createElement('div');
  grid.className='tour-grid';
  plane.append(grid);
  const updates=[];
  const warmups=[];
  // Only start loading the first few recordings once the reel is in sight.
  let warmed=false;
  function warm(){
    if(warmed || navigator.connection?.saveData) return;
    warmed=true;
    warmups.forEach((load,i)=>setTimeout(load,180*i));
  }
  // Match the canvas client's edgePathD. The same bezier controls drive
  // the wire highlight and the camera's crossing between the two ports.
  const points=[];
  function cross(start,end,x,y,X,Y,wide,narrow,reveal=null){
    const dx=Math.max(60,(X-x)/2);
    const path='M0 '+(y-Y)+' C'+dx+' '+(y-Y)+' '+(X-x-dx)+' 0 '+(X-x)+' 0';
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.classList.add('tour-edge');
    svg.style.left=x+'px';
    svg.style.top=Y+'px';
    svg.innerHTML='<path d="'+path+'"/><path class="travel" pathLength="1" d="'+path+'"/>';
    plane.append(svg);
    // Fade the entire connection after the menu closes so a paused scroll
    // never leaves a cut-off edge, including during reverse travel.
    if(reveal) updates.push(p=>svg.style.opacity=smooth((p-reveal)/(start-reveal)));
    const light=svg.lastChild;
    let previous=-1;
    updates.push(p=>{
      const t=unit((p-start)/(end-start));
      if(t===previous) return;
      previous=t;
      light.style.strokeDashoffset=.38-1.38*t;
      light.style.opacity=Math.sin(Math.PI*t);
    });
    for(const u of [0,.5,1]){
      const pos=mix(x,X,smooth(u))+3*u*(1-u)*(1-2*u)*dx;
      const z=u===.5?1:.94;
      points.push([mix(start,end,u),pos,mix(y,Y,smooth(u)),wide*z,narrow*z]);
    }
  }
  // Focus on the action, pull out along the wire, then settle into the next edit.
  points.push([0,-9470,5,1730,988],[.32,-9560,-26,1370,647],[.59,-9550,-129,1130,606]);
  cross(.69,.80,-9387,-12,-9069,149,1460,925);
  points.push([.87,-8920,135,1360,871]);
  cross(.94,1.07,-8751,149,-8440,-46,1260,828);
  points.push([1.23,-8270,-47,897,622],[1.58,-8220,-44,853,598],[1.78,-8180,-43,880,600]);
  cross(1.92,2.08,-7983,-46,-7710,162,1360,879);
  points.push([2.22,-7509,111,930,661],[2.61,-7466,151,880,655],[2.78,-7446,159,900,680]);
  cross(2.92,3.08,-7090,162,-6820,-68,1430,933);
  points.push([3.21,-6556,-76,1010,798],[3.57,-6467,-57,940,756],[3.76,-6440,-57,980,760]);
  cross(3.9,4.05,-6180,-68,-5815,123,1700,1140);
  points.push([4.22,-5285,120,1690,1290],[4.52,-5005,77,1390,957],[4.72,-4960,81,1410,988]);
  cross(4.9,5.05,-4625,123,-4242,-67,1850,1220);
  points.push([5.18,-4030,-52,1230,837],[5.39,-3868,-67,1070,729],[5.6,-3578,-39,1180,872],[5.79,-3410,45,1090,788]);
  cross(5.93,6.08,-3520,-67,-2802,59,1630,1090,5.85);
  points.push([6.22,-2450,98,1420,1000],[6.39,-2370,138,1320,981],[6.61,-2180,286,991,824],[6.77,-2147,296,968,803]);
  cross(6.92,7.08,-1964,62,-1419,-103,1390,908);
  points.push([7.21,-1165,-102,984,780],[7.53,-1060,-93,978,789]);
  cross(7.63,7.73,-781,-103,-479,103,1090,735);
  points.push([7.82,-320,95,887,646]);
  cross(7.93,8.07,-161,103,111,-77,1100,761);
  points.push([8.22,367,-89,1030,772],[8.63,443,-69,961,748],[8.78,461,-69,977,751]);
  cross(8.92,9.09,709,-77,1250,0,1690,1060);
  points.push([9.31,1472,-12,1550,820],[9.65,1490,0,1470,757],[9.9,1490,0,1630,890],[10,1490,0,1800,1024]);
  for(const row of points){ row[3]=Math.log(row[3]); row[4]=Math.log(row[4]); }

  // Filmstrips captured locally in the desktop client. Retain the previous
  // decoded frame during seeks, coalescing trackpad events in both directions.
  function node(file,label,x,y,w,h,start,end,pointer){
    const group=document.createElement('figure');
    group.setAttribute('aria-label',label);
    group.className='tour-node';
    Object.assign(group.style,{left:x-w/2+'px',top:y-h/2+'px',width:w+'px',height:h+'px'});
    const url='assets/'+file;
    // Keep the recorded black canvas transparent between native controls.
    group.dataset.capture=file.split('/').pop();
    if(file==='walk/connect') group.classList.add('canvas-fragment');
    const still=start==null;
    const media=document.createElement(still?'img':'video');
    if(still){media.alt=label;media.src=url+'.webp'}
    else{
      media.playsInline=media.muted=true;
      media.preload='none';
      media.setAttribute('aria-label',label);
      media.poster=url+'.webp';
    }
    group.append(media);
    plane.append(group);
    let desired=0;
    function seek(){
      if(media.seeking || !Number.isFinite(media.duration) || media.readyState<1) return;
      const time=desired*Math.max(0,media.duration-.038);
      if(Math.abs(media.currentTime-time)>.015) media.currentTime=time;
    }
    function load(){
      if(media.src) return;
      media.preload='auto';
      media.src=url+'.mp4';
    }
    if(!still){
      media.onloadedmetadata=media.onseeked=seek;
      if(start<3) warmups.push(load);
    }
    const cursor=pointer && document.createElement('img');
    if(cursor){
      cursor.className='native-pointer';
      cursor.src='assets/walk/arrow.png';
      cursor.alt='';
      group.append(cursor);
    }
    updates.push(p=>{
      const distance=Math.abs(view.x-x)-w/2;
      // Keep decoding one scene ahead. Skip offscreen layout and media work.
      if(distance>Math.max(1950,width/(2*view.scale)+150)) return;
      const near=distance<1850;

      group.style.opacity=1-.66*smooth((distance-100)/625);
      if(still || !near) return;
      const t=unit((p-start)/(end-start));
      if(media.src && t===desired) return;
      desired=t;
      load();
      seek();
      if(!cursor) return;
      const frame=t*pointer.at(-1)[0];
      let i=1;
      while(i<pointer.length-1 && frame>pointer[i][0]) i++;
      const a=pointer[i-1],b=pointer[i],u=unit((frame-a[0])/(b[0]-a[0]));
      cursor.style.opacity=smooth(t*12)*smooth((1-t)*8);
      cursor.style.transform='translate3d('+(mix(a[1],b[1],u)*w-6)+'px,'+(mix(a[2],b[2],u)*h-6)+'px,0)';
    });
    return group;
  }
  node('walk/browse','在素材库搜索阶梯',-9560,-12,346,634,.08,.53,
    [[0,.7,.66],[9,.18,.44],[17,.2,.15],[25,.2,.15],[33,.21,.3]]);
  node('walk/i0','阶梯参考图',-8910,138,340,520);
  node('walk/ask','引用图片，写下分镜要求',-8210,-46,478,182,1.17,1.61);
  node('walk/script','写下四个镜头',-7400,162,620,317,2.13,2.64);
  node('walk/sheet','编辑分镜表',-6500,-68,640,320,3.15,3.6,
    [[0,.102,.194],[19,.569,.55],[31,.569,.55],[36,.01,.99]]);
  node('walk/tint','调节预设强度',-5220,123,1190,744,4.14,4.63,
    [[0,.645,.508],[8,.838,.354],[11,.838,.354],[17,.905,.43],[31,.781,.43],[40,.859,.43],[42,.859,.43]]);
  // Single take: drag between the two reference nodes and open the output menu.
  node('walk/connect','连接参考图并选择视频',-3743,-8,1060,584,5.08,5.88,
    [[0,.208,.442],[9,.29,.399],[21,.404,.325],[33,.517,.399],[37,.517,.399],
     [53,.73,.399],[57,.73,.399],[72,.802,.651],[79,.802,.651],[82,.853,.67]]);
  node('walk/pair','依次连接首尾帧，描述镜头运动',-2300,140,1012,430,6.11,6.65,
    [[0,.43,.635],[10,.106,.30],[13,.106,.30],[24,.501,.63],[33,.26,.30],[36,.26,.30],[41,.45,.74],[51,.49,.74]]);

  const audioPanel=node('walk/sound','配音与音效',-1100,-105,656,188,7.12,7.48);
  // Retain the opaque editor surface. Trim the recording to its native rounded bounds.
  audioPanel.classList.add('audio-editor');
  node('walk/wave','原声预览',-320,95,340,222,7.64,7.94);
  node('walk/edit','拖动时间线预览四个镜头',410,-85,620,438,8.1,8.67,
    [[0,.227,.55],[69,.896,.55]]);
  // Registration must match closing.js's staircase anchor at (1490,0).
  node('walk/native','画布内播放成片',1490,0,480,641,9.16,9.95,
    [[0,.01,.537],[10,.5,.5],[22,.5,.5],[32,.88,.68],[148,.88,.68]]);
  function slope(i,k){
    if(!i || i===points.length-1) return 0;
    const a=points[i-1], b=points[i], c=points[i+1];
    const l=(b[k]-a[k])/(b[0]-a[0]),r=(c[k]-b[k])/(c[0]-b[0]);
    return l*r<=0?0:2*l*r/(l+r);
  }
  function sample(t){
    let i=0;
    while(i<points.length-2 && t>points[i+1][0]) i++;
    const a=points[i],b=points[i+1],d=b[0]-a[0],u=unit((t-a[0])/d);
    const value=k=>a[k]+(b[k]-a[k])*smooth(u)+d*u*(1-u)*((1-u)*slope(i,k)-u*slope(i+1,k));

    return [value(1),value(2),mix(value(4),value(3),smooth((width/height-1.25)/.7))];
  }
  // A small symmetric spatial filter rounds speed changes without lag when
  // the user reverses direction. Keep the final panorama registration exact.
  function camera(t){
    const step=Math.min(.038,t/4,(steps.length-t)/4);
    let x=0,y=0,zoom=0;
    for(let j=-4;j<=4;j++){
      const v=sample(t+j*step),k=[1,8,28,56,70,56,28,8,1][j+4]/256;
      x+=v[0]*k; y+=v[1]*k; zoom+=v[2]*k;
    }
    const scale=Math.min(width,height*2)/Math.exp(zoom);
    view={x,y,scale};
    plane.style.transform='translate3d('+(-x*scale)+'px,'+(-y*scale)+'px,0) scale('+scale+')';
    grid.style.opacity=1-smooth((t-9.1)/.72);
  }
  function stop(){
    cancelAnimationFrame(animation);
    animation=0;
    toggle.classList.remove('running');
    toggle.setAttribute('aria-label','自动播放操作演示');
  }
  function play(){
    if(animation){stop();return}
    const start=performance.now(),from=at>steps.length-.02?0:at;
    function step(now){
      const t=Math.min(steps.length,from+(now-start)/chapterMs);
      scrollToFeature(t,true);
      if(t>=steps.length || document.hidden || dialog.open) stop();
      else animation=requestAnimationFrame(step);
    }
    animation=requestAnimationFrame(step);
    toggle.classList.add('running');
    toggle.setAttribute('aria-label','暂停操作演示');
  }
  toggle.onclick=play;
  for(const event of ['wheel','touchstart','pointerdown','keydown']){
    window.addEventListener(event,e=>{
      if(animation && (event==='wheel' || !toggle.contains(e.target))) stop();
    },{passive:true});
  }
  steps.forEach((s,i)=>s.onclick=()=>scrollToFeature(cuts[i]));
  function render(amount,t,visible){
    feature.style.opacity=amount;
    feature.inert=!visible;
    if(!amount) return;
    at=t;
    // Small hysteresis prevents repeated title changes at a scroll boundary.
    let index=Math.min(steps.length-1,Math.floor(t));
    if(!reduced.matches && active>=0 && Math.abs(index-active)===1 &&
       Math.abs(t-Math.max(index,active))<.012) index=active;
    if(index!==active){
      active=index;
      steps.forEach((s,i)=>s.setAttribute('aria-pressed',String(i===active)));
      copy.querySelector('h2').textContent=titles[index];
    }
    steps.forEach((s,i)=>s.style.setProperty('--progress',unit(t-i)));
    const p=reduced.matches && !animation?cuts[index]:t;
    camera(p);
    for(const update of updates) update(p);
  }
  return {render,warm, get view(){return view}, measure(){width=screenBox.clientWidth;height=screenBox.clientHeight}};
})();
function presentDemo(...args){focusTour.render(...args)}
function measureDetail(){focusTour.measure()}
