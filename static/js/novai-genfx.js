/* 旧画布（smart-canvas / legacy-canvas）里 <novai-generating> 的适配：
 * 主题跟随当前主题 class；radius = 内容区圆角 px / 短边（读真实尺寸）。
 * 新画布走 React 的 GeneratingFx；这里只为旧画布的字符串模板服务。 */
(function () {
  if (window.NovaiGenFx) return;
  var ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(function (entries) {
    entries.forEach(function (entry) { measure(entry.target); });
  }) : null;

  function themeOf() {
    var h = document.documentElement, b = document.body;
    var dark = (h && (h.classList.contains('theme-dark') || h.classList.contains('studio-theme-dark')))
      || (b && (b.classList.contains('theme-dark') || b.classList.contains('studio-theme-dark')));
    return dark ? 'dark' : 'light';
  }

  function measure(el) {
    var host = el.parentElement;
    if (!host) return;
    var w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    var rpx = parseFloat(getComputedStyle(host).borderTopLeftRadius) || 0;
    var r = Math.max(0, Math.min(0.5, rpx / Math.min(w, h))).toFixed(4);
    if (el.getAttribute('radius') !== r) el.setAttribute('radius', r);
    var t = themeOf();
    if (el.getAttribute('theme') !== t) el.setAttribute('theme', t);
  }

  function prepare(el) {
    if (el.__novaiGenFx) return;
    el.__novaiGenFx = 1;
    measure(el);
    if (ro) ro.observe(el);
  }

  function sync(root) {
    (root || document).querySelectorAll('novai-generating').forEach(function (el) { prepare(el); measure(el); });
  }

  var queued = 0;
  function queue() {
    if (queued) return;
    queued = requestAnimationFrame(function () { queued = 0; sync(); });
  }

  var mo = new MutationObserver(function (records) {
    var relevant = false;
    for (var i = 0; i < records.length && !relevant; i++) {
      var rec = records[i];
      if (rec.type === 'attributes') { relevant = true; break; }
      for (var j = 0; j < rec.addedNodes.length; j++) {
        var n = rec.addedNodes[j];
        if (n.nodeType === 1 && (n.tagName === 'NOVAI-GENERATING' || (n.querySelector && n.querySelector('novai-generating')))) { relevant = true; break; }
      }
    }
    if (relevant) queue();
  });
  mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { sync(); });
  else sync();
  window.NovaiGenFx = { sync: sync, measure: measure };
})();
