const header = document.querySelector('header');
const dialog = document.querySelector('dialog');
const player = dialog.querySelector('video');
const steps = [...document.querySelectorAll('[data-demo]')];
const autoplayAllowed = !matchMedia('(prefers-reduced-motion: reduce)').matches && !navigator.connection?.saveData;
const media = 'assets/canvas/';

function updateHeader() {
  header.classList.toggle('solid', scrollY > 25);
}
addEventListener('scroll', updateHeader, {passive:true});
updateHeader();

const gallery = document.querySelector('.gallery');
const cards = [...gallery.children];
const transport = document.querySelector('.transport');
const reel = document.querySelector('.reel');
const reelStage = reel.parentElement;
let landed=false, spread=0, alignment=0;
const clips = cards.map(card => {
  if(card.classList.contains('result')) return card.querySelector('video');
  const clip = document.createElement('video');
  clip.muted = clip.playsInline = true;
  clip.setAttribute('aria-hidden','true');
  clip.onplaying=()=>{if(!clip.paused) clip.style.opacity=1};
  // Preserve the outgoing frame through the dissolve, even on a quick reversal.
  clip.addEventListener('transitionend',e=>{
    if(e.propertyName==='opacity' && clip.paused && clip.style.opacity==='0' && clip.currentTime)
      clip.currentTime=0;
  });
  card.append(clip);
  return clip;
});
let target = -1, position = 0, dragging = null;
let scrollToClip,scrollToFeature;
let bridge=0;
const wrap = n => (n % cards.length + cards.length) % cards.length;
const distance = n => wrap(n + 4) - 4;
const blocked = () => dialog.open || document.hidden;
let galleryVisible = false;

function draw() {
  cards.forEach((card,i) => {
    const d = distance(i-distance(position)*alignment), a = Math.abs(d);
    if(i===0 && !landed) return;
    const x = d*(103+20*(1-spread)) - 50, y = Math.min(26, 4*a*a)+14*(1-spread);
    card.style.opacity=String(spread*(i===cards.length-1?1:1-bridge));
    card.inert=!landed;
    card.style.transform = `translate3d(${x}%,${y}%,0) rotate(${d*4}deg) scale(${1-.055*a})`;
    card.style.setProperty('--shade', Math.min(.52,.15*a));
    card.style.visibility = a > 3.5 ? 'hidden' : 'visible';
  });
}
function setReel(amount,ready,align,index,exit) {
  if(dragging && ready) return;
  if(amount===spread && landed===ready && index===position && bridge===exit && target>=0) return;
  bridge=exit;
  position=index;
  activate(Math.round(position));
  spread=amount;
  alignment=align;
  if(landed!==ready){
    cards[0].setAttribute('aria-label',ready?'播放镜头 · 阶梯上的裙摆':'播放或暂停阶梯裙摆视频');
    cards[0].tabIndex=ready && wrap(target)!==0 ? -1 : 0;
  }
  landed=ready;
  reelStage.classList.toggle('landed',ready);
  transport.inert=!ready;
  if(!ready && dragging){
    dragging=null;
    gallery.classList.remove('dragging');
    suppress=false;
  }
  draw();
  playCenter();
}
function playCenter() {
  const i=wrap(target), clip=clips[i];
  if(i===0) return; // The scroll controller owns the continuous video.
  if(!landed || !galleryVisible || blocked() || !autoplayAllowed || bridge>=.99 && reelStage.classList.contains('bridging')) return clip.pause();
  if(!clip.src) clip.src = media + cards[i].dataset.clip + '.mp4';
  if(clip.ended && clip.style.opacity==='0') clip.currentTime=0;
  if(clip.paused && !clip.ended) clip.play().catch(()=>{});
}
function move(next) {
  scrollToClip(Math.max(0,Math.min(cards.length-1,next)));
}
function activate(next) {
  if(next===target) return;
  target=next;
  const active=wrap(next);
  cards.forEach((card,i)=>{
    card.tabIndex = i===active ? 0 : -1;
    card.setAttribute('aria-current',String(i===active));
    if(i!==active && i!==0){
      clips[i].pause();
      clips[i].style.opacity=0;

    }
  });
  const output=transport.querySelector('output');
  const count=document.createElement('small');
  count.textContent='0'+(active+1)+' / 08';
  output.replaceChildren(count,cards[active].textContent);
  if(autoplayAllowed && galleryVisible){
    for(const i of [active-1,active+1]){
      if(i>0 && i<clips.length && !clips[i].src){
        clips[i].preload='auto';
        clips[i].src=media+cards[i].dataset.clip+'.mp4';
      }
    }
  }
  transport.firstElementChild.disabled=active===0;
  transport.lastElementChild.disabled=active===cards.length-1;
}
transport.inert=true;
draw();
activate(0);
transport.firstElementChild.onclick=()=>move(target-1);
transport.lastElementChild.onclick=()=>move(target+1);
reel.onkeydown=e=>{
  if(!landed) return;
  if(!['ArrowLeft','ArrowRight'].includes(e.key)) return;
  e.preventDefault();
  const next=Math.max(0,Math.min(7,target+(e.key==='ArrowLeft'?-1:1)));
  move(next);
  if(gallery.contains(e.target)) cards[next].focus({preventScroll:true});
};
let suppress=false;
gallery.onpointerdown=e=>{
  if(!landed || bridge>0 || !e.isPrimary || e.button!==0) return;
  suppress=false;
  dragging={x:e.clientX,start:position,width:cards[0].offsetWidth,id:e.pointerId};
};
gallery.onpointermove=e=>{
  if(!dragging || dragging.id!==e.pointerId) return;
  const dx=dragging.x-e.clientX;
  if(!suppress && Math.abs(dx)<6) return;
  suppress=true;
  gallery.setPointerCapture(e.pointerId);
  gallery.classList.add('dragging');
  position=Math.max(0,Math.min(7,dragging.start+dx/dragging.width));
  activate(Math.round(position));
  draw();
  playCenter();
  scrollToClip(position,true);
};
gallery.onpointercancel=gallery.onpointerup=e=>{
  if(dragging?.id!==e.pointerId) return;
  gallery.classList.remove('dragging');
  const shift=position-dragging.start;
  dragging=null;
  if(suppress) move(Math.round(position+Math.sign(shift)*.24));
};
cards.forEach((card,i)=>card.onclick=e=>{
  if(!landed || (e.detail && suppress)) return;
  const delta=i-target;
  if(delta) move(target+delta);
  else watch(card.dataset.clip,card.textContent);
});

const screenBox=document.querySelector('.screen');
const toggle=screenBox.querySelector('button');
const feature=document.querySelector('.feature');
const copy=feature.querySelector('.feature-copy');
function sync(){ playCenter() }
const observer=new IntersectionObserver(entries=>{
  for(const entry of entries){
    if(entry.target===gallery) galleryVisible=entry.intersectionRatio>.25;

  }
  sync();
},{threshold:[0,.25,.5]});
observer.observe(gallery);

document.addEventListener('visibilitychange',sync);
dialog.addEventListener('close',sync);
function watch(name, title) {
  dialog.setAttribute('aria-label', title);
  dialog.showModal();
  sync();
  player.src = media + name + '.mp4';
  player.play().catch(() => {});
}
document.querySelector('#film').onclick = () => watch('shotpad', 'Shotpad 宣传片');
dialog.querySelector('button').onclick = () => dialog.close();
dialog.onclick = event => { if (event.target === dialog) dialog.close(); };
dialog.onclose = () => {
  player.pause();
  player.removeAttribute('src');
  player.load();
};

// Horizontal trackpad gestures move the reel without trapping vertical page scroll.
let wheelSum=0, lastWheel=0, wheelLocked=false;
gallery.addEventListener('wheel',event=>{
  if(!landed || event.ctrlKey || dragging || Math.abs(event.deltaX)<=Math.abs(event.deltaY)) return;
  event.preventDefault();
  if(event.timeStamp-lastWheel>140) { wheelSum=0;wheelLocked=false; }
  lastWheel=event.timeStamp;
  if(wheelLocked) return;
  wheelSum+=event.deltaX;
  if(Math.abs(wheelSum)>25){
    move(target+Math.sign(wheelSum));
    wheelLocked=true;
  }
},{passive:false});
