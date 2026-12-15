'use strict';
const { chromium } = require('/Users/wepingli/node_modules/playwright');
const lib = require('./bench_fixture.cjs');
const CAND='http://127.0.0.1:3941', BASE='http://127.0.0.1:3942';
const ROOTS={home:'.hp',canvas:'.cl',store:'.mk','asset-manager':'.am',community:'.cm',me:'.mp'};
const READY={home:'.hp',canvas:'.cl-in',store:'.mk .mk-head','asset-manager':'.am .am-cols',community:'.cm .cm-head',me:'.mp .mp-head'};
const NAVL={home:'首页',canvas:'画布',store:'应用市场','asset-manager':'素材库',community:'社区',me:'我的'};
const ORDER=['canvas','store','asset-manager','community','me','home'];
async function getJson(base,p){const r=await fetch(base+p); if(!r.ok) throw new Error(p+' '+r.status); return r.json();}
function sumf(a){ const s=a.filter(x=>Number.isFinite(x)&&x>0).sort((x,y)=>x-y); if(!s.length) return {samples:0}; const q=p=>+s[Math.min(s.length-1,Math.floor((s.length-1)*p))].toFixed(2); return {samples:s.length,p50:q(.5),p95:q(.95),p99:q(.99),max:+s[s.length-1].toFixed(2),fps:+((s.length)/(s.reduce((a,b)=>a+b,0)/1000)).toFixed(1)}; }
(async()=>{
  const orig={profile:await getJson(CAND,'/api/community/profile'),promptLibrary:await getJson(CAND,'/api/prompt-libraries'),catalog:await getJson(CAND,'/api/store/catalog')};
  const fx=lib.makeFixtures(orig);
  const dpr=Number(process.env.DPR||'2'), rounds=Number(process.env.ROUNDS||'2');
  const browser=await chromium.launch({headless:false,channel:'chrome'});
  const rows=[];
  for (let r=0; r<rounds; r++) {
    const seq=r%2?[['cand',CAND],['base',BASE]]:[['base',BASE],['cand',CAND]];
    for (const [name,url] of seq) {
      const context=await browser.newContext({viewport:{width:1440,height:900},deviceScaleFactor:dpr,locale:'zh-CN'});
      await context.addInitScript(()=>{try{localStorage.setItem('novai_cloud_byok_gate_dismissed','1')}catch(e){}});
      await lib.installRoutes(context,fx);
      const page=await context.newPage();
      await page.goto(url+'/',{waitUntil:'domcontentloaded',timeout:120000});
      await page.waitForSelector('.hp',{timeout:120000}); await page.waitForTimeout(700);
      for (const id of ORDER) {
        await page.evaluate(l=>{[...document.querySelectorAll('.tb-nav-item')].find(x=>x.getAttribute('aria-label')===l)?.click();},NAVL[id]);
        await page.evaluate(({root,ready})=>new Promise(res=>{const chk=()=>{const e=document.querySelector(root),q=document.querySelector(ready); if(e&&e.offsetParent!==null&&q) res(true); else requestAnimationFrame(chk)}; requestAnimationFrame(chk)}),{root:ROOTS[id],ready:READY[id]});
        await page.waitForTimeout(200);
      }
      for (const id of ORDER) {
        const res=await page.evaluate(async ({root,ready,label})=>{
          const btn=[...document.querySelectorAll('.tb-nav-item')].find(x=>x.getAttribute('aria-label')===label);
          const p=window.__perfProbe||(window.__perfProbe={});
          const frames=[]; const t0=performance.now(); let last=t0; let readyAt=null;
          btn.click();
          await new Promise(resolve=>{
            const chk=()=>{const now=performance.now(); frames.push(now-last); last=now;
              if(readyAt===null && document.querySelector(root)?.offsetParent!==null && document.querySelector(ready)) readyAt=now-t0;
              if(readyAt!==null && now-t0>=readyAt+350) resolve(); else requestAnimationFrame(chk);
            };
            requestAnimationFrame(chk);
          });
          const top=frames.map((f,i)=>({f:+f.toFixed(1),i})).sort((a,b)=>b.f-a.f).slice(0,5);
          return {readyMs:+readyAt.toFixed(1),frames,top};
        },{root:ROOTS[id],ready:READY[id],label:NAVL[id]});
        const row={r,name,id,readyMs:res.readyMs,...sumf(res.frames),top:res.top};
        rows.push(row); console.log(JSON.stringify(row));
        await page.waitForTimeout(250);
      }
      await context.close();
    }
  }
  require('fs').writeFileSync('/tmp/novai-ab-switch2-'+(process.env.LABEL||'dpr'+dpr)+'.json',JSON.stringify({dpr,rounds,rows},null,2));
  console.log('DONE'); await browser.close();
})().catch(e=>{console.error(e.stack||e);process.exit(1)});
