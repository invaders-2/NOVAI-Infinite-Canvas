'use strict';
const { chromium } = require('/Users/wepingli/node_modules/playwright');
const lib = require('./bench_fixture.cjs');
const CAND='http://127.0.0.1:3941', BASE='http://127.0.0.1:3942';
async function getJson(base,p){const r=await fetch(base+p); if(!r.ok) throw new Error(p+' '+r.status); return r.json();}
function sumf(a){ const s=a.filter(x=>Number.isFinite(x)&&x>0).sort((x,y)=>x-y); if(!s.length) return {samples:0}; const q=p=>+s[Math.min(s.length-1,Math.floor((s.length-1)*p))].toFixed(2); return {samples:s.length,p50:q(.5),p95:q(.95),p99:q(.99),max:+s[s.length-1].toFixed(2),fps:+((s.length)/(s.reduce((a,b)=>a+b,0)/1000)).toFixed(1)}; }

(async()=>{
  const orig={profile:await getJson(CAND,'/api/community/profile'),promptLibrary:await getJson(CAND,'/api/prompt-libraries'),catalog:await getJson(CAND,'/api/store/catalog')};
  const fx=lib.makeFixtures(orig);
  const dpr=Number(process.env.DPR||'2'), rounds=Number(process.env.ROUNDS||'2');
  const browser=await chromium.launch({headless:false,channel:'chrome'});
  const rows=[];
  for (let r=0; r<rounds; r++) {
    const seq = r%2 ? [['cand',CAND],['base',BASE]] : [['base',BASE],['cand',CAND]];
    for (const [name,url] of seq) {
      const context=await browser.newContext({viewport:{width:1440,height:900},deviceScaleFactor:dpr,locale:'zh-CN'});
      await context.addInitScript(()=>{try{localStorage.setItem('novai_cloud_byok_gate_dismissed','1')}catch(e){} window.__perfProbe={long:[]}; try{new PerformanceObserver(l=>{for(const e of l.getEntries())window.__perfProbe.long.push(e.duration)}).observe({entryTypes:['longtask']})}catch(e){}});
      await lib.installRoutes(context,fx);
      const page=await context.newPage();
      await page.goto(url+'/',{waitUntil:'domcontentloaded',timeout:120000});
      await page.waitForSelector('.hp',{timeout:120000});
      await page.waitForTimeout(500);
      await page.evaluate(()=>{const b=[...document.querySelectorAll('.tb-nav-item')].find(x=>x.getAttribute('aria-label')==='我的'); if(!b) throw new Error('me nav not found'); b.click();});
      await page.waitForFunction(()=>{const e=document.querySelector('.mp'),r=document.querySelector('.mp .mp-head'); return !!e && e.offsetParent!==null && !!r;},{timeout:180000,polling:'raf'});
      await page.waitForTimeout(800);
      const bf=await page.evaluate(()=>{let n=0; for(const e of document.querySelectorAll('*')){const c=getComputedStyle(e); if(c.backdropFilter&&c.backdropFilter!=='none')n++;} return n;});
      await page.evaluate(()=>new Promise(resolve=>{
        const p=window.__perfProbe; p.frames=[]; let last=performance.now();
        const tick=now=>{ p.frames.push(now-last); last=now; requestAnimationFrame(tick); };
        requestAnimationFrame(tick);
        const el=document.querySelector('.mp'); el.scrollTop=0; let i=0; const start=performance.now();
        const step=()=>{ el.scrollTop=i*120; i++; if(performance.now()-start<2200) requestAnimationFrame(step); else resolve(); };
        requestAnimationFrame(step);
      }));
      const frames=await page.evaluate(()=>window.__perfProbe.frames.slice(2));
      const h=await page.evaluate(()=>{const el=document.querySelector('.mp'); return {scrollH:el.scrollHeight,clientH:el.clientHeight,cards:document.querySelectorAll('.mp-card').length,dom:document.getElementsByTagName('*').length};});
      rows.push({r,name,dpr,bfcount:bf,...h,...sumf(frames)}); console.log(JSON.stringify(rows[rows.length-1]));
      await context.close();
    }
  }
  console.log('SUMMARY',JSON.stringify(rows.map(x=>({r:x.r,name:x.name,p95:x.p95,fps:x.fps}))));
  require('fs').writeFileSync('/tmp/novai-ab-me-'+(process.env.LABEL||'dpr'+dpr)+'.json',JSON.stringify({dpr,rounds,rows},null,2));
  await browser.close();
})().catch(e=>{console.error(e.stack||e);process.exit(1)});
