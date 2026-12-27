(() => {
  if (location.protocol === 'file:') return;
  const formats = {mac:'-arm64.dmg', win:'.exe', linux:'.AppImage', deb:'_amd64.deb'};
  let busy = false;
  async function refresh() {
    if (busy || document.hidden) return;
    busy = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch('/downloads.json?t=' + Date.now(), {
        cache:'no-store', signal:controller.signal
      });
      if (!response.ok) return;
      const catalog = await response.json();
      for (const [key, suffix] of Object.entries(formats)) {
        const item = catalog?.[key];
        if (!/^\d+\.\d+\.\d+$/.test(item?.version) || !(item.size > 0) ||
            !/^[a-f0-9]{64}$/.test(item.sha256) || typeof item.filename !== 'string' ||
            !/^[A-Za-z0-9][A-Za-z0-9_.+-]+$/.test(item.filename) ||
            !item.filename.endsWith(suffix) || !item.filename.includes(item.version)) continue;
        for (const link of document.querySelectorAll('[data-installer="'+key+'"]')) {
          link.href = 'https://api.shotpad.cn/updates/' + item.filename;
          link.title = 'v' + item.version + ' · ' + Math.round(item.size/1048576) + ' MiB';
          const label = link.querySelector('.dl-ver');
          if (label) label.textContent = 'v' + item.version;
        }
        for (const name of document.querySelectorAll('[data-filename="'+key+'"]')) {
          name.textContent = item.filename;
        }
      }
    } catch {
      // Leave the last working links in place while offline.
    } finally {
      clearTimeout(timer);
      busy = false;
    }
  }
  refresh();
  setInterval(refresh, 30000);
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('pageshow', event => { if (event.persisted) refresh(); });
})();
