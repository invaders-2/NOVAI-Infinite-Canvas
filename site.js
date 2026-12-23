const one = (s, parent = document) => parent.querySelector(s);
const all = (s, parent = document) => Array.from(parent.querySelectorAll(s));
const icon = name => '<svg class="icon" aria-hidden="true"><use href="#nv-' + name + '"/></svg>';
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const clips = [
  ['aurora','极夜来信','./aurora.mp4','./aurora-0.jpg'],
  ['eclipse','蚀光','./images/market/showcase-kling.mp4','./images/market/showcase-kling.jpg'],
  ['ruby','绯红','./images/market/showcase-seedance.mp4','./images/market/showcase-seedance.jpg']
];
const viewer = one('#viewer');
const content = one('.content', viewer);
const nav = one('nav');
const menu = one('#menu');
const pause = one('#motion');
const scene = one('.scene');
const canvas = one('.canvas video');
const slider = one('.comparison input');
const comparison = one('.comparison video');
const sampleNote = '本地渲染动画 · 非 AI 模型生成';
const captureNote = '桌面客户端界面实录 · 使用预先导入的示例素材';
let stopped = reduced.matches;
let currentFilm = 0;

all('[data-icon]').forEach(el => el.outerHTML = icon(el.dataset.icon));
function setMenu(open) {
  menu.setAttribute('aria-expanded',String(open));
  menu.innerHTML = icon(open ? 'close' : 'list');
  nav.classList.toggle('shown',open);
}
menu.onclick = () => setMenu(!nav.classList.contains('shown'));
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && nav.classList.contains('shown')) {
    setMenu(false);
    menu.focus();
  }
});
const header = one('header');
function updateHeader() { header.classList.toggle('solid',window.scrollY > 36); }
window.addEventListener('scroll',updateHeader,{passive:true});
updateHeader();

// Only the background film and the real canvas recording play automatically.
const visible = new Set();
function updateVideos() {
  const run = !stopped && !document.hidden && !one('dialog[open]');
  for (const video of [scene,canvas]) {
    if (run && visible.has(video)) video.play().catch(()=>{});
    else video.pause();
  }
}
const observer = new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (entry.isIntersecting) visible.add(entry.target);
    else visible.delete(entry.target);
  }
  updateVideos();
});
observer.observe(scene);
observer.observe(canvas);
document.addEventListener('visibilitychange',updateVideos);
function setPaused(value) {
  stopped = value;
  pause.setAttribute('aria-label',stopped?'播放页面动画':'暂停页面动画');
  pause.innerHTML = icon(stopped?'play':'pause');
  updateVideos();
}
reduced.onchange = () => setPaused(reduced.matches);
pause.onclick = () => setPaused(!stopped);
setPaused(stopped);

function chooseFilm(index) {
  if (index === currentFilm) return;
  currentFilm = index;
  const [,title,src,poster] = clips[index];
  one('#film-title').textContent = title;
  all('.frames button').forEach((b,i)=>b.setAttribute('aria-pressed',String(i===index)));
  scene.poster = poster;
  scene.src = src;
  updateVideos();
}

function showMedia(media,caption,switches) {
  const note = document.createElement('p');
  note.textContent = caption;
  content.replaceChildren(media,...(switches?[switches]:[]),note);
  if (!viewer.open) viewer.showModal();
  else one('[aria-pressed=true]',switches)?.focus({preventScroll:true});
  if (media.tagName === 'VIDEO') {
    media.controls = media.playsInline = media.loop = true;
    media.play().catch(()=>{});
  }
}

function playClip(id) {
  const clip = clips.find(c => c[0] === id);
  const player = document.createElement('video');
  player.src = clip[2];
  player.poster = clip[3];
  player.setAttribute('aria-label',clip[1]);
  const switches = document.createElement('div');
  switches.className = 'switches';
  clips.forEach(([key,title]) => {
    const button = document.createElement('button');
    button.textContent = title;
    button.dataset.watch = key;
    button.setAttribute('aria-pressed',String(key === id));
    switches.append(button);
  });
  showMedia(player,sampleNote,switches);
}

all('dialog').forEach(dialog => {
  one('.close',dialog).onclick = () => dialog.close();
  dialog.onclick = event => {
    const rect = dialog.getBoundingClientRect();
    if (event.target === dialog && (event.clientX < rect.left || event.clientX > rect.right ||
      event.clientY < rect.top || event.clientY > rect.bottom)) dialog.close();
  };
  dialog.onclose = () => {
    if (dialog === viewer) content.replaceChildren();
    updateVideos();
  };
});

document.addEventListener('click', event => {
  if (!event.composedPath().includes(menu) && nav.classList.contains('shown')) setMenu(false);
  const button = event.target.closest('button');
  if (!button) return;
  const data = button.dataset;
  if ('contact' in data) {
    one('.copy-result').textContent = '';
    one('#contact').showModal();
  }
  if (data.doc) {
    const notice = document.getElementById(data.doc);
    notice.showModal();
    notice.scrollTop = 0;
  }
  if (data.watch) playClip(data.watch);
  if ('recording' in data) {
    const player = canvas.cloneNode(false);
    player.setAttribute('aria-label','极夜来信画布实录');
    showMedia(player,captureNote);
  }
  if ('screen' in data) {
    const current = one('.capture img.active',button.closest('.panel'));
    const screen = new Image();
    screen.src = current ? current.src : './split.webp';
    screen.alt = current ? current.alt : 'Shotpad 深色界面 · 对比原图';
    showMedia(screen,'桌面客户端界面截图 · 使用预先导入的示例素材');
  }
  if (one('dialog[open]')) updateVideos();
});
one('[data-copy]').onclick = async () => {
  try {
    await navigator.clipboard.writeText(one('#contact .email').textContent);
    one('.copy-result').textContent = '邮箱已复制';
  } catch {
    one('.copy-result').textContent = '请选中上方邮箱地址手动复制';
  }
};

clips.forEach(([id,name,src,poster],index) => {
  const frame = document.createElement('button');
  frame.setAttribute('aria-label','切换至'+name);
  frame.setAttribute('aria-pressed',String(index===0));
  frame.innerHTML = '<img alt="" src="'+poster+'">';
  frame.onclick = () => chooseFilm(index);
  one('.frames').append(frame);

  const card = document.createElement('button');
  card.dataset.watch = id;
  card.innerHTML = '<span class="reel"><img loading="lazy" alt="" src="'+poster+'">'+icon('play')+
    '</span><span class="title">'+name+'<small>本地渲染 · 00:08</small></span>';
  card.onpointerenter = e => {
    if (e.pointerType !== 'mouse' || stopped || one('video',card)) return;
    const video = document.createElement('video');
    video.muted = video.loop = video.playsInline = true;
    video.src = src;
    one('img',card).after(video);
    video.play().then(()=>{if(video.isConnected)card.classList.add('preview')}).catch(()=>{});
  };
  card.onpointerleave = () => {
    card.classList.remove('preview');
    one('video',card)?.remove();
  };
  one('#reels').append(card);
});

// Seek the recording of the actual drag gesture, from 8% to 92%.
function moveDivider() {
  slider.setAttribute('aria-valuetext', '原图 ' + slider.value + '%');
  if (comparison.readyState && Number.isFinite(comparison.duration)) {
    comparison.currentTime = (Number(slider.value)-8)/84*(comparison.duration-1/24);
  }
}
comparison.onloadedmetadata = moveDivider;
slider.oninput = moveDivider;
moveDivider();

all('.steps button').forEach(button=>{
  button.onclick = () => {
    const id = button.getAttribute('aria-controls');
    all('.steps button').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
    all('.panel').forEach(panel=>panel.hidden = panel.id !== id);
    if (id==='compare') moveDivider();
  };
});
all('.choices').forEach(group=>{
  const buttons = all('button',group);
  const frames = all('.capture img',group.closest('.panel'));
  function select(index) {
    buttons.forEach((b,i)=>b.setAttribute('aria-pressed',String(i===index)));
    frames.forEach((frame,i)=>{
      frame.classList.toggle('active',i===index);
      frame.setAttribute('aria-hidden',String(i!==index));
    });
  }
  buttons.forEach((b,i)=>b.onclick=()=>select(i));
  select(0);
});

// Only version numbers and mirror availability come from the local catalog.
// Keep both download hosts and filenames fixed here, even if the catalog is malformed.
const formats = {
  mac: ['DMG', v => 'Shotpad-' + v + '-arm64.dmg'],
  win: ['EXE', v => 'Shotpad-Electron-Setup-' + v + '.exe'],
  linux: ['AppImage', v => 'Shotpad-' + v + '.AppImage'],
  deb: ['DEB', v => 'shotpad-desktop_' + v + '_amd64.deb']
};
const releaseStatus = one('#release-status');
function renderDownloads(catalog) {
  for (const row of all('[data-package]')) {
    const key = row.dataset.package;
    const item = catalog?.[key];
    if (!item || !/^\d+\.\d+\.\d+$/.test(item.version) || !Number.isSafeInteger(item.size) ||
        item.size <= 0 || !/^[a-f0-9]{64}$/.test(item.sha256)) {
      if (!row.firstChild) row.textContent = key === 'deb' ? '' : '暂未获取到安装包';
      continue;
    }
    const [format,filename] = formats[key];
    const mirror = item.mirror === true;
    const base = mirror ? 'https://modelscope.cn/models/bllack/Shotpad-releases/resolve/master/electron-release/'
      : 'https://github.com/invaders-2/Shotpad-Infinite-Canvas/releases/download/v' + item.version + '/';
    const href = base + filename(item.version);
    if (one('a',row)?.href === href) continue;
    const link = document.createElement('a');
    link.href = href;
    link.rel = 'noopener noreferrer';
    link.className = key === 'deb' ? 'alternate' : 'glass';
    link.innerHTML = '下载 ' + format + icon('download');
    link.setAttribute('aria-label','下载 ' + one('h3',row.parentElement).textContent + ' ' + format + ' ' + item.version);
    const info = document.createElement('small');
    info.textContent = 'v' + item.version + ' · ' + Math.round(item.size / 1048576) + ' MiB · ' +
      (mirror ? 'ModelScope' : 'GitHub');
    if (key === 'deb') {
      link.append(info);
      row.replaceChildren(link);
    } else row.replaceChildren(link,info);
  }
  const count = all('[data-package] a').length;
  releaseStatus.textContent = count ? '正式版 · 如果下载缓慢，可前往「全部版本」。' : '暂时无法获取安装包，请查看「全部版本」。';
}
async function refreshDownloads() {
  const controller = new AbortController();
  const timer = setTimeout(()=>controller.abort(),10000);
  try {
    const res = await fetch('./downloads.json',{cache:'no-store',signal:controller.signal});
    if (!res.ok) throw Error('catalog');
    renderDownloads(await res.json());
  } catch {
    if (!one('[data-package] a')) renderDownloads({});
  } finally { clearTimeout(timer); }
}
if (location.protocol === 'file:') {
  renderDownloads(JSON.parse(one('#offline-downloads')?.textContent || '{}'));
} else {
  refreshDownloads();
  setInterval(()=>{if (!document.hidden) refreshDownloads();}, 15*60*1000);
  document.addEventListener('visibilitychange',()=>{if (!document.hidden) refreshDownloads();});
}
