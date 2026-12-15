'use strict';
const { chromium } = require('/Users/wepingli/node_modules/playwright');
const lib = require('./bench_fixture.cjs');
const CAND='http://127.0.0.1:3941', BASE='http://127.0.0.1:3942';
const P=['home','canvas','store','asset-manager','community','me'];
const ROOTS={home:'.hp',canvas:'.cl',store:'.mk','asset-manager':'.am',community:'.cm',me:'.mp'};
const READY={home:'.hp',canvas:'.cl-in',store:'.mk .mk-head','asset-manager':'.am .am-cols',community:'.cm .cm-head',me:'.mp .mp-head'};
const NAVL={home:'首页',canvas:'画布',store:'应用市场','asset-manager':'素材库',community:'社区',me:'我的'};
async function j(base,p){const r=await fetch(base+p);return r.json();}
(async()=>{
  const orig={profile:await j(CAND,'/api/community/profile'),promptLibrary:await j(CAND,'/api/prompt-libraries'),catalog:await j(CAND,'/api/store/catalog')};
  const fx=lib.makeFixtures(orig); const browser=await chromium.launch({headless:false,channel:'chrome'});
  for (const [name,base] of [['base',BASE],['cand',CAND]]) {
    const ctx=await browser.newContext({viewport:{width:1440,height:900},deviceScaleFactor:2,locale:'zh-CN'});
    await ctx.addInitScript(()=>{try{localStorage.setItem('novai_cloud_byok_gate_dismissed','1')}catch(e){}});
    await lib.installRoutes(ctx,fx); const page=await ctx.newPage();
    await page.goto(base+'/',{waitUntil:'domcontentloaded',timeout:120000}); await page.waitForSelector('.hp',{timeout:120000}); await page.waitForTimeout(700);
    for (const id of P) {
      if (id!=='home') { await page.evaluate(l=>{[...document.querySelectorAll('.tb-nav-item')].find(x=>x.getAttribute('aria-label')===l)?.click()},NAVL[id]); await page.waitForFunction(r=>{const e=document.querySelector(r);return !!e&&e.offsetParent!==null},READY[id],{timeout:180000,polling:'raf'}); }
      await page.waitForTimeout(500);
      await page.evaluate(()=>{ if(window.dispatchEvent) window.dispatchEvent(new CustomEvent('nv-motion-busy',{detail:{ms:2000}})); });
      await page.waitForTimeout(80);
      await page.screenshot({path:'/tmp/novai-visual-'+name+'-'+id+'.png'});
      console.log('shot',name,id);
    }
    await ctx.close();
  }
  await browser.close();
})().catch(e=>{console.error(e.stack||e);process.exit(1)});
