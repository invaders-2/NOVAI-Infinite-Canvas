#!/usr/bin/env node
'use strict';
/* 2026-12-23 剪辑时间线：全屏 → 弹窗 的浏览器探针（自己起独立端口 + 临时数据目录，不碰 3000/3931）
   NOVAI_PROBE_PORT 可指定，默认随机；用法：node tests/timeline_dialog_probe.cjs */
const fs=require('fs'), path=require('path'), net=require('net'), os=require('os'), { spawn }=require('child_process');
const { chromium } = require('playwright');
const ROOT=path.join(__dirname,'..');
const OUT=path.join(__dirname,'artifacts','timeline-dialog');
const SHOTS=OUT;
let passed=0; const failed=[];
function check(name, ok, detail){ if(ok){passed++; console.log('PASS  '+name);} else { failed.push(name); console.log('FAIL  '+name+(detail===undefined?'':'  :: '+JSON.stringify(detail))); } }
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
async function settled(page,sel,tries=40){ let last=null; for(let i=0;i<tries;i++){ const r=await page.evaluate((s)=>{const e=document.querySelector(s); if(!e) return null; const b=e.getBoundingClientRect(); return {x:b.x,y:b.y,w:b.width,h:b.height};},sel); if(!r) return null; if(last && Math.abs(r.x-last.x)<0.05&&Math.abs(r.y-last.y)<0.05&&Math.abs(r.w-last.w)<0.05&&Math.abs(r.h-last.h)<0.05) return r; last=r; await sleep(120); } return last; }

/* 量六个区域（顶栏 → 预览 → 播放条 → 工具条 → 时间尺 → 轨道区）是否都在弹窗内且上下不重叠。
   注：.tle-ruler 在 .tle-lanes 里面（滚动容器包含标尺），所以「轨道区」取 ruler 以下的那一段。 */
async function geometry(page){
  return await page.evaluate(()=>{
    const d=document.querySelector('.ie-dialog.tl'); if(!d) return null;
    const b=(e)=>{ if(!e) return null; const r=e.getBoundingClientRect(); return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:r.width,height:r.height}; };
    const rect=b(d);
    const top=b(d.querySelector('.tle-top')); const mon=b(d.querySelector('.tle-mon')); const ctl=b(d.querySelector('.tle-ctl'));
    const tools=b(d.querySelector('.tle-tools')); const ruler=b(d.querySelector('.tle-ruler'));
    const lanesEl=d.querySelector('.tle-lanes'); const lanes=b(lanesEl);
    const sideEl=d.querySelector('.tle-side'); const side=b(sideEl);
    const tracks=lanes&&ruler?{left:lanes.left,right:lanes.right,top:Math.max(lanes.top,ruler.bottom),bottom:lanes.bottom,width:lanes.width,height:Math.max(0,lanes.bottom-Math.max(lanes.top,ruler.bottom))}:null;
    const inside=(x)=>!!x&&x.left>=rect.left-1&&x.right<=rect.right+1&&x.top>=rect.top-1&&x.bottom<=rect.bottom+1;
    const seq=[['top',top],['mon',mon],['ctl',ctl],['tools',tools],['ruler',ruler],['tracks',tracks]];
    const inD={}; seq.forEach(([k,v])=>{inD[k]=inside(v);});
    const nonover=[]; for(let i=1;i<seq.length;i++) nonover.push([seq[i-1][0]+'→'+seq[i][0], !!seq[i-1][1]&&!!seq[i][1]&&seq[i-1][1].bottom<=seq[i][1].top+1]);
    const rulerInLanes=!!(lanes&&ruler&&ruler.left>=lanes.left-1&&ruler.right<=lanes.right+1&&ruler.top>=lanes.top-1&&ruler.top<=lanes.top+2);
    const laneScroll=!!lanesEl&&lanesEl.scrollHeight>lanesEl.clientHeight;
    let laneScrollable=false;
    if(laneScroll){ const s0=lanesEl.scrollTop; lanesEl.scrollTop=s0+40; laneScrollable=lanesEl.scrollTop>s0; lanesEl.scrollTop=s0; }
    const sideScroll=!!sideEl&&sideEl.scrollHeight>sideEl.clientHeight+1;
    let sideScrollable=false;
    if(sideScroll){ const s0=sideEl.scrollTop; sideEl.scrollTop=s0+40; sideScrollable=sideEl.scrollTop>s0; sideEl.scrollTop=s0; }
    return {rect,inD,nonover,rulerInLanes,laneScroll,laneScrollable,sideScroll,sideScrollable,sideInside:inside(side),
      viewportOk:rect.left>=0&&rect.top>=0&&rect.right<=innerWidth+1&&rect.bottom<=innerHeight+1,
      rects:seq.map(([k,v])=>({k,top:v&&v.top,bottom:v&&v.bottom,left:v&&v.left,right:v&&v.right}))};
  });
}

function freePort(){ return new Promise((res,rej)=>{ const s=net.createServer(); s.once('error',rej); s.listen(0,'127.0.0.1',()=>{const p=s.address().port; s.close(()=>res(p));}); }); }
async function startServer(){
  const port=await freePort(); const dir=fs.mkdtempSync(path.join(os.tmpdir(),'novai-timeline-dialog-'));
  const child=spawn('python3',['main.py'],{cwd:ROOT, env:{...process.env, NOVAI_PORT:String(port), NOVAI_DATA_DIR:dir, NOVAI_LAN_AUTH:'0'}, stdio:['ignore','pipe','pipe']});
  let log=''; child.stdout.on('data',d=>log+=String(d)); child.stderr.on('data',d=>log+=String(d));
  const base='http://127.0.0.1:'+port;
  for(let i=0;i<200;i++){ await sleep(300); if(child.exitCode!==null) throw new Error('server exit '+child.exitCode+'\n'+log.slice(-1000)); try{ const r=await fetch(base+'/api/cloud/me'); if(r.status===200) return {child,base,dir,log:()=>log}; }catch(e){} }
  child.kill('SIGTERM'); throw new Error('server timeout\n'+log.slice(-2000));
}
async function stopServer(s){ if(!s) return; try{ s.child.kill('SIGTERM'); }catch(e){} await sleep(200); try{ if(s.child.exitCode===null) s.child.kill('SIGKILL'); }catch(e){} try{ fs.rmSync(s.dir,{recursive:true,force:true}); }catch(e){} }

(async()=>{
  fs.mkdirSync(OUT,{recursive:true});
  let S=null, browser=null;
  try{
    S=await startServer(); const BASE=S.base;
    const cr=await fetch(BASE+'/api/canvases',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({title:'timeline dialog 1223 probe'})});
    const cid=(await cr.json()).canvas.id;
    browser=await chromium.launch({headless:true});
    const page=await browser.newPage({viewport:{width:1680,height:963}});
    const errs=[]; page.on('pageerror',e=>errs.push(String(e)));
    await page.goto(BASE+'/static/canvas.html?id='+cid,{waitUntil:'domcontentloaded'});
    await page.waitForFunction(()=>window.__cn&&window.__cn.state&&window.__cn.state.loaded,null,{timeout:60000});
    await sleep(800);
    await page.evaluate(()=>window.__cn.setUI({agentOpen:false}));
    const ids=await page.evaluate(()=>{
      const s=window.__cn;
      const cv=document.createElement('canvas'); cv.width=640; cv.height=480; const g=cv.getContext('2d'); g.fillStyle='#2f6f8f'; g.fillRect(0,0,640,480); g.fillStyle='#fff'; g.font='bold 60px sans-serif'; g.fillText('STILL',200,270); const imgUrl=cv.toDataURL('image/png');
      const sr=8000, n=sr*2; const buf=new ArrayBuffer(44+n*2); const dv=new DataView(buf);
      const ws=(o,z)=>{for(let i=0;i<z.length;i++)dv.setUint8(o+i,z.charCodeAt(i));};
      ws(0,'RIFF'); dv.setUint32(4,36+n*2,true); ws(8,'WAVE'); ws(12,'fmt '); dv.setUint32(16,16,true); dv.setUint16(20,1,true); dv.setUint16(22,1,true); dv.setUint32(24,sr,true); dv.setUint32(28,sr*2,true); dv.setUint16(32,2,true); dv.setUint16(34,16,true); ws(36,'data'); dv.setUint32(40,n*2,true);
      for(let i=0;i<n;i++) dv.setInt16(44+i*2, Math.sin(i/sr*2*Math.PI*220)*0.6*32767, true);
      let bin=''; const bs=new Uint8Array(buf); for(let i=0;i<bs.length;i++) bin+=String.fromCharCode(bs[i]); const wav='data:audio/wav;base64,'+btoa(bin);
      const img=s.newNode('image', 20, 20, {title:'静帧', uploaded:true, hist:[{url:imgUrl,w:640,h:480}]});
      const aud=s.newNode('audio', 20, 220, {title:'配乐', uploaded:true, hist:[{url:wav,dur:2}]});
      const clips=[
        {id:'c-video', sourceNodeId:img.id, url:'/static/images/templates/product-video.mp4', mediaKind:'video', inPoint:0, outPoint:4, order:0, title:'主视频'},
      ];
      clips.push({id:'c-overlay', sourceNodeId:img.id, url:imgUrl, mediaKind:'image', inPoint:0, outPoint:3, order:1, title:'画中画', layer:'overlay'});
      clips.push({id:'c-audio', sourceNodeId:aud.id, url:wav, mediaKind:'audio', inPoint:0, outPoint:2, order:2, title:'配乐'});
      clips.push({id:'c-sub', type:'subtitle', text:'字幕一条', start:0.2, end:1.5, sourceNodeId:'', url:'', mediaKind:'audio', inPoint:0, outPoint:1.3, order:3, title:'字幕'});
      const sug=(i)=>({id:'sug-'+i, kind:'scenes', label:'建议 '+i, from:0.1*i, to:0.1*i+0.4, state:'pending', payload:{points:[]}});
      const tl={id:'tl-probe', kind:'timeline', x:380, y:30, w:760, h:600, text:'剪辑时间线', clips, ratio:'16:9', data:{ tlSugs: Array.from({length:12},(_,i)=>sug(i)) }};
      s.addNodes([img,aud,tl],[],{select:false});
      s.setView({x:20,y:20,k:0.62});
      return {img:img.id,aud:aud.id,tl:tl.id};
    });
    await sleep(800);
    await page.evaluate((id)=>window.__cn.setUI({sel:new Set([id])}), ids.tl);
    await sleep(500);
    check('内嵌工具条出现「放大剪辑」按钮', await page.locator('.cn-root [data-tl="fullmode"]').count() >= 1);
    await page.locator('.cn-root [data-tl="fullmode"]').first().click();
    await page.waitForSelector('.ie-dialog.tl', {timeout:15000}); await sleep(600);
    let r=await page.evaluate(()=>{
      const d=document.querySelector('.ie-dialog.tl'); const b=d.getBoundingClientRect(); const sc=document.querySelector('.ie-scrim.tle-scrim'); const top=d.querySelector('.tle-top'); const first=top.firstElementChild;
      return {x:b.x,y:b.y,w:b.width,h:b.height, scrim:!!sc, scrimZ:getComputedStyle(sc).zIndex, title:(d.querySelector('.tle-dialog-title')||{}).textContent||'', firstTl:first&&first.dataset&&first.dataset.tl, firstTitle:first&&first.title, firstAria:first&&first.getAttribute('aria-label'), tleFull:document.querySelectorAll('.tle-full').length, role:d.getAttribute('role'), modal:d.getAttribute('aria-modal'), aria:d.getAttribute('aria-label'), topFirstClose: !!(first&&first.dataset&&first.dataset.tl==='fullmode'&&first.title==='关闭（Esc）'),
        mon:(document.querySelector('.ie-dialog.tl .tle-mon')||{getBoundingClientRect:()=>({height:0})}).getBoundingClientRect().height, lanesScroll: (()=>{const l=document.querySelector('.ie-dialog.tl .tle-lanes');return l?{h:l.clientHeight,sh:l.scrollHeight}:null})() };
    });
    check('弹窗外壳 .ie-scrim.tle-scrim + .ie-dialog.tl 存在', r.scrim && r.role==='dialog' && r.modal==='true' && r.aria==='剪辑时间线', r);
    check('1680×963 弹窗 1280×800、居中留边', Math.abs(r.w-1280)<=1 && Math.abs(r.h-800)<=1 && r.x>0 && r.y>0, r);
    check('顶栏最左是 data-tl=fullmode 关闭按钮，title 关闭（Esc）', r.topFirstClose && r.firstTl==='fullmode' && r.firstTitle==='关闭（Esc）', r);
    check('顶栏有「剪辑时间线」标题', r.title==='剪辑时间线', r.title);
    check('旧 .tle-full 已不存在', r.tleFull===0, r.tleFull);
    check('tle-scrim z-index=50（< #pop 60）', r.scrimZ==='50', r.scrimZ);
    check('预览还可见（.tle-mon 高度>60）', r.mon>60, r.mon);
    check('多轨时轨道区内部滚动（scrollHeight>clientHeight）', !!r.lanesScroll && r.lanesScroll.sh>r.lanesScroll.h, r.lanesScroll);
    const trk=await page.evaluate(()=>{ const d=document.querySelector('.ie-dialog.tl').getBoundingClientRect(); const labels=[...document.querySelectorAll('.ie-dialog.tl .tle-track')].map(e=>(e.querySelector('.tle-lab-n')||{}).textContent||''); const mon=document.querySelector('.ie-dialog.tl .tle-mon').getBoundingClientRect(); const tools=document.querySelector('.ie-dialog.tl .tle-tools').getBoundingClientRect(); const lanes=document.querySelector('.ie-dialog.tl .tle-lanes').getBoundingClientRect(); const inD=(b)=>b.left>=d.left-1&&b.right<=d.right+1&&b.top>=d.top-1&&b.bottom<=d.bottom+1; return {labels, monIn:inD(mon), toolsIn:inD(tools), lanesIn:inD(lanes), overlap: mon.bottom>tools.top+1 || tools.bottom>lanes.top+1}; });
    check('有 画面/原声/画中画/音频/字幕/建议 六条轨', ['画面','原声','画中画','音频','字幕','建议'].every(x=>trk.labels.includes(x)), trk.labels);
    check('预览/工具条/轨道在弹窗内且不重叠', trk.monIn && trk.toolsIn && trk.lanesIn && !trk.overlap, trk);
    const g1680=await geometry(page);
    check('1680×963 六区全部在弹窗内（顶栏/预览/播放条/工具条/时间尺/轨道区）', !!g1680 && Object.values(g1680.inD).every(Boolean) && g1680.rulerInLanes && g1680.viewportOk, g1680&&g1680.inD);
    check('1680×963 六区上下严格不重叠（prev.bottom<=next.top+1）', !!g1680 && g1680.nonover.every(x=>x[1]), g1680&&g1680.nonover.filter(x=>!x[1]));
    const moreBtn=page.locator('.ie-dialog.tl [data-sug-more]');
    check('12 条建议时有「+N 更多」按钮', await moreBtn.count()>=1, await moreBtn.count());
    if(await moreBtn.count()){ await moreBtn.first().click(); await sleep(250); const mm=await page.evaluate(()=>{const e=document.querySelector('.tle-sug-more-pop'); if(!e) return null; const b=e.getBoundingClientRect(); return {z:getComputedStyle(e).zIndex, top:!!document.elementFromPoint(b.x+20,b.y+20)?.closest('.tle-sug-more-pop')};}); check('「+N 更多」建议浮层在弹窗上面、能点中', !!mm && Number(mm.z)>50 && mm.top, mm); await page.keyboard.press('Escape'); await sleep(250); check('Esc 先收「+N 更多」，弹窗还在', await page.locator('.ie-dialog.tl').count()===1); }
    await page.evaluate(()=>window.__cn.toast('toast 在弹窗上面吗')); await sleep(150);
    const tst=await page.evaluate(()=>{ const t=document.querySelector('#toasts'); if(!t) return null; return {z:getComputedStyle(t).zIndex, text:t.textContent.slice(0,40), n:t.children.length}; });
    check('toast 显示且 z-index 80 高于弹窗', !!tst && Number(tst.z)>50 && tst.n>0, tst);
    await page.screenshot({path:path.join(SHOTS,'timeline-dialog-1680-dark.png')});
    await page.keyboard.press('Escape'); await sleep(300); await page.waitForSelector('.ie-dialog.tl',{state:'detached',timeout:5000}).catch(()=>{});
    await page.evaluate((id)=>window.dispatchEvent(new CustomEvent('cn:editor',{detail:{kind:'adjust',id}})), ids.img);
    await page.waitForSelector('.ie-dialog.ca',{timeout:10000});
    const rc=await settled(page,'.ie-dialog.ca');
    check('1680×963 调色弹窗与剪辑弹窗 rect 一致（≤1px）', ['x','y','w','h'].every(k=>Math.abs(rc[k]-r[k])<=1), {rc,r});
    await page.screenshot({path:path.join(SHOTS,'color-dialog-1680.png')});
    await page.keyboard.press('Escape'); await sleep(300);
    for (const [W,H] of [[1440,900],[900,600]]) {
      await page.setViewportSize({width:W,height:H}); await sleep(300);
      await page.evaluate((id)=>window.__cn.setUI({sel:new Set([id])}), ids.tl); await sleep(300);
      await page.locator('.cn-root [data-tl="fullmode"]').first().click(); await page.waitForSelector('.ie-dialog.tl',{timeout:10000}); await sleep(300);
      const rt=await settled(page,'.ie-dialog.tl');
      const gv=await geometry(page);
      check(W+'×'+H+' 六区在弹窗内且上下不重叠', !!gv && Object.values(gv.inD).every(Boolean) && gv.nonover.every(x=>x[1]) && gv.rulerInLanes && gv.viewportOk, gv&&{inD:gv.inD,nonover:gv.nonover.filter(x=>!x[1]),view:gv.viewportOk});
      if (W===900) {
        check('900×600 轨道区可内部滚动', !!gv && gv.laneScroll && gv.laneScrollable, gv&&{laneScroll:gv.laneScroll,laneScrollable:gv.laneScrollable});
        check('900×600 右侧属性栏在弹窗内且可内部滚动（不被底边裁死）', !!gv && gv.sideInside && gv.sideScroll && gv.sideScrollable, gv&&{sideInside:gv.sideInside,sideScroll:gv.sideScroll,sideScrollable:gv.sideScrollable});
      }
      await page.keyboard.press('Escape'); await sleep(200);
      await page.evaluate((id)=>window.dispatchEvent(new CustomEvent('cn:editor',{detail:{kind:'adjust',id}})), ids.img); await page.waitForSelector('.ie-dialog.ca',{timeout:10000}); await sleep(500);
      const rd=await settled(page,'.ie-dialog.ca');
      check(W+'×'+H+' 两者 rect 一致（≤1px）', ['x','y','w','h'].every(k=>Math.abs(rd[k]-rt[k])<=1), {rt,rd});
      check(W+'×'+H+' 四周有边不裁', rt.x>0 && rt.y>0 && rt.x+rt.w<=W+1 && rt.y+rt.h<=H+1, rt);
      await page.keyboard.press('Escape'); await sleep(200);
    }
    /* ---------- 系统模态框（#modal / .modal-bg）叠在时间线弹窗上方：Esc / 空格 不穿透，点外部不连带关 ---------- */
    await page.setViewportSize({width:1680,height:963}); await sleep(200);
    await page.evaluate((id)=>window.__cn.setUI({sel:new Set([id])}), ids.tl); await sleep(200);
    await page.locator('.cn-root [data-tl="fullmode"]').first().click(); await page.waitForSelector('.ie-dialog.tl'); await sleep(300);
    async function openSystemModal(){
      await page.evaluate(()=>{ const b=document.getElementById('help'); if(b) b.click(); }); await sleep(200);
      await page.evaluate(()=>{ const b=[...document.querySelectorAll('#pop button')].find(x=>String(x.textContent||'').includes('快捷键')); if(b) b.click(); });
      await page.waitForSelector('#modal',{timeout:5000}); await sleep(250);
    }
    await openSystemModal();
    const mm=await page.evaluate(()=>{ const m=document.querySelector('#modal'); const bg=document.querySelector('.modal-bg'); if(!m) return null; const r=m.getBoundingClientRect(); const el=document.elementFromPoint(r.left+r.width/2, r.top+Math.min(r.height/2,40)); return {bg:!!bg, z:getComputedStyle(bg||m).zIndex, hit:!!el&&!!el.closest('#modal'), hitTag:el?el.tagName:''}; });
    check('系统 modal 叠在时间线弹窗上方（.modal-bg z-index>50 且 elementFromPoint 命中 #modal）', !!mm && Number(mm.z)>50 && mm.hit, mm);
    const playerBefore=await page.evaluate(()=>document.querySelector('.ie-dialog.tl [data-tl="play"]').getAttribute('aria-label'));
    await page.keyboard.press(' '); await sleep(250);
    const playerAfter=await page.evaluate(()=>document.querySelector('.ie-dialog.tl [data-tl="play"]').getAttribute('aria-label'));
    check('#modal 打开时按空格：底层时间线不会开始播放', playerAfter===playerBefore && (await page.locator('.ie-dialog.tl').count())===1, {playerBefore,playerAfter});
    await page.keyboard.press('Escape'); await sleep(400);
    check('Esc 先关 #modal，时间线弹窗仍在', (await page.locator('#modal').count())===0 && (await page.locator('.ie-dialog.tl').count())===1);
    await openSystemModal();
    await page.mouse.click(5, 500); await sleep(400);
    const outs=await page.evaluate(()=>({modal:!!document.querySelector('#modal'), dialog:!!document.querySelector('.ie-dialog.tl')}));
    check('点系统 modal 外部：只关系统 modal，底层时间线不连带关', !outs.modal && outs.dialog, outs);
    for(let i=0;i<2 && await page.locator('.ie-dialog.tl').count();i++){ await page.keyboard.press('Escape'); await sleep(300); }
    check('系统 modal 流程收尾：时间线弹窗已关闭', await page.locator('.ie-dialog.tl').count()===0);
    await page.setViewportSize({width:1680,height:963}); await sleep(200);
    await page.evaluate((id)=>window.__cn.setUI({sel:new Set([id])}), ids.tl); await sleep(200);
    await page.locator('.cn-root [data-tl="fullmode"]').first().click(); await page.waitForSelector('.ie-dialog.tl'); await sleep(300);
    // 添加素材（含二级菜单）
    await page.click('[data-tl="add"]'); await sleep(250);
    const add1=await page.evaluate(()=>{ const p=document.querySelector('#pop'); if(!p) return null; const b=p.getBoundingClientRect(); return !!document.elementFromPoint(b.x+30,b.y+30)?.closest('#pop'); });
    check('添加素材菜单在弹窗上面能点中', !!add1);
    await page.locator('#pop [data-add]').first().click(); await sleep(250);
    const add2=await page.evaluate(()=>{ const p=document.querySelector('#pop'); if(!p) return false; const b=p.getBoundingClientRect(); return !!document.elementFromPoint(b.x+30,b.y+30)?.closest('#pop'); });
    check('添加素材二级菜单也显示在弹窗上面', !!add2);
    await page.keyboard.press('Escape'); await sleep(300);
    check('Esc 收二级菜单后弹窗还在', await page.locator('.ie-dialog.tl').count()===1);
    // AI 剪辑菜单
    await page.click('[data-tl="ai"]'); await sleep(250);
    const aim=await page.evaluate(()=>{ const e=document.querySelector('#pop [data-ai="scenes"]'); if(!e) return null; const b=e.getBoundingClientRect(); return {inside:!!document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)?.closest('#pop')}; });
    check('AI 剪辑菜单在弹窗上面能点中', !!aim && aim.inside, aim);
    await page.keyboard.press('Escape'); await sleep(250);
    // 片段右键菜单
    await page.locator('.ie-dialog.tl .tle-clip').first().click({button:'right'}); await sleep(250);
    let cm=await page.evaluate(()=>{ const e=document.querySelector('#pop [data-clipmenu]'); if(!e) return {ok:false,pop:!!document.querySelector('#pop'), selOn:document.querySelectorAll('.ie-dialog.tl .tle-clip.on').length, cid:(document.querySelector('.ie-dialog.tl .tle-clip')||{}).dataset?.clip}; const b=e.getBoundingClientRect(); return {ok:!!document.elementFromPoint(b.x+10,b.y+b.height/2)?.closest('#pop'), hit:(document.elementFromPoint(b.x+10,b.y+b.height/2)||{}).className||''}; });
    if(!cm.ok){ await page.locator('.ie-dialog.tl .tle-clip').first().click(); await sleep(150); await page.locator('.ie-dialog.tl .tle-clip').first().click({button:'right'}); await sleep(250); cm=await page.evaluate(()=>{ const e=document.querySelector('#pop [data-clipmenu]'); if(!e) return {ok:false,pop:!!document.querySelector('#pop')}; const b=e.getBoundingClientRect(); return {ok:!!document.elementFromPoint(b.x+10,b.y+b.height/2)?.closest('#pop')}; }); }
    if(!cm.ok){ await page.evaluate(()=>{ const el=document.querySelector('.ie-dialog.tl .tle-clip'); const b=el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:b.x+b.width/2,clientY:b.y+b.height/2})); }); await sleep(250); cm=await page.evaluate(()=>{ const e=document.querySelector('#pop [data-clipmenu]'); if(!e) return {ok:false,pop:!!document.querySelector('#pop')}; const b=e.getBoundingClientRect(); return {ok:!!document.elementFromPoint(b.x+10,b.y+b.height/2)?.closest('#pop'), synthetic:true}; }); }
    check('片段右键菜单在弹窗上面能点中', !!cm.ok);
    if(await page.evaluate(()=>!!document.querySelector('#pop'))) { await page.keyboard.press('Escape'); await sleep(250); }
    await page.click('[data-tl="export"]'); await sleep(200);
    const menu1=await page.evaluate(()=>{ const p=document.querySelector('#pop'); if(!p) return null; const b=p.getBoundingClientRect(); return {z:getComputedStyle(p).zIndex, inside: !!document.elementFromPoint(b.x+b.width/2,b.y+b.height/2)?.closest('#pop')};});
    check('导出菜单 #pop 显示在弹窗上面可点中（z 60）', !!menu1 && menu1.z==='60' && menu1.inside, menu1);
    await page.screenshot({path:path.join(SHOTS,'timeline-dialog-menu-1680.png')});
    await page.mouse.click(10, 500); await sleep(300);
    let afterMenu=await page.evaluate(()=>({dialog:!!document.querySelector('.ie-dialog.tl'), pop:!!document.querySelector('#pop')}));
    check('菜单开着点暗处：只收菜单、弹窗还在', afterMenu.dialog && !afterMenu.pop, afterMenu);
    let boxd=await page.locator('.ie-dialog.tl').boundingBox();
    await page.mouse.move(boxd.x+boxd.width/2, boxd.y+30); await page.mouse.down(); await page.mouse.move(5,5); await page.mouse.up(); await sleep(200);
    check('从弹窗内按下拖到外面松手不关弹窗', await page.locator('.ie-dialog.tl').count()===1);
    const vb=await page.evaluate(()=>JSON.stringify(window.__cn.state.view));
    await page.mouse.move(5,500); await page.mouse.wheel(0,-240); await sleep(200);
    await page.evaluate(()=>{ const el=document.querySelector('.tle-scrim'); el.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,cancelable:true,clientX:5,clientY:500})); }); await sleep(200);
    await page.mouse.click(5,500,{button:'right'}); await sleep(200);
    const va=await page.evaluate(()=>({v:JSON.stringify(window.__cn.state.view), pop:!!document.querySelector('#pop'), dialog:!!document.querySelector('.ie-dialog.tl')}));
    check('暗处滚轮/双击/右键：画布 view 不变、不弹菜单', va.v===vb && !va.pop && va.dialog, {before:vb,after:va.v});
    check('暗处双击后弹窗还在', va.dialog);
    for(let i=0;i<3 && await page.locator('.ie-dialog.tl').count();i++){ await page.keyboard.press('Escape'); await sleep(200); }
    await page.evaluate((id)=>window.__cn.setUI({sel:new Set([id])}), ids.tl); await sleep(200);
    await page.locator('.cn-root [data-tl="fullmode"]').first().click(); await page.waitForSelector('.ie-dialog.tl'); await sleep(300);
    await page.locator('.ie-dialog.tl .tle-clip[data-clip="c-overlay"]').click(); await sleep(200);
    await page.locator('.ie-dialog.tl [data-tl="retake"]').first().click(); await sleep(400);
    const rtk=await page.evaluate(()=>{ const e=document.querySelector('.tle-rt-bg .tle-rt'); if(!e) return null; const b=e.getBoundingClientRect(); const bg=document.querySelector('.tle-rt-bg'); return {z:bg?getComputedStyle(bg).zIndex:null, top:!!document.elementFromPoint(b.x+b.width/2,b.y+20)?.closest('.tle-rt')}; });
    check('片段重拍弹窗在时间线弹窗上面（z-index 58）', !!rtk && rtk.z==='58' && rtk.top, rtk);
    await page.keyboard.press('Escape'); await sleep(250);
    const rtAfter=await page.evaluate(()=>({dialog:!!document.querySelector('.ie-dialog.tl'), rt:!!document.querySelector('.tle-rt-bg')}));
    check('Esc 先关重拍弹窗，时间线弹窗还在', rtAfter.dialog && !rtAfter.rt, rtAfter);
    await page.locator('.ie-dialog.tl .tle-clip').first().click(); await sleep(200);
    await page.keyboard.press('Escape'); await sleep(200);
    let l1=await page.evaluate(()=>({dialog:!!document.querySelector('.ie-dialog.tl'), on:document.querySelectorAll('.ie-dialog.tl .tle-clip.on').length}));
    check('Esc 第一层：先取消选中片段，弹窗还在', l1.dialog && l1.on===0, l1);
    await page.keyboard.press('Escape'); await sleep(300);
    check('Esc 第二层：关弹窗', await page.locator('.ie-dialog.tl').count()===0);
    await page.evaluate((id)=>window.__cn.setUI({sel:new Set([id])}), ids.tl); await sleep(200);
    await page.locator('.cn-root [data-tl="fullmode"]').first().click(); await page.waitForSelector('.ie-dialog.tl'); await sleep(200);
    await page.mouse.click(8, 500); await sleep(300);
    check('点暗处关闭弹窗', await page.locator('.ie-dialog.tl').count()===0);
    await page.evaluate((id)=>window.__cn.setUI({sel:new Set([id])}), ids.tl); await sleep(200);
    await page.locator('.cn-root [data-tl="fullmode"]').first().click(); await page.waitForSelector('.ie-dialog.tl'); await sleep(200);
    await page.locator('.ie-dialog.tl [data-tl="fullmode"]').click(); await sleep(200);
    check('顶栏 X 关闭弹窗', await page.locator('.ie-dialog.tl').count()===0);
    await page.evaluate((id)=>window.__cn.setUI({sel:new Set([id])}), ids.tl); await sleep(200);
    await page.locator('.cn-root [data-tl="fullmode"]').first().click(); await page.waitForSelector('.ie-dialog.tl'); await sleep(300);
    const nodesBefore=await page.evaluate(()=>window.__cn.state.doc.nodes.length);
    const selKey=await page.evaluate(()=>[...window.__cn.state.ui.sel].map(String).sort().join(','));
    check('焦点在 body 前：画布仍选中时间线节点（ui.sel 预期）', selKey===String(ids.tl), selKey);
    await page.evaluate(()=>{ (document.activeElement).blur(); document.body.focus(); });
    await page.keyboard.press(' '); await sleep(200);
    let sp=await page.evaluate(()=>document.querySelector('.ie-dialog.tl [data-tl="play"]').getAttribute('aria-label'));
    check('焦点在 body 按空格：开启播放（剪辑器收到）', sp==='暂停', sp);
    const selAfterSpace=await page.evaluate(()=>[...window.__cn.state.ui.sel].map(String).sort().join(','));
    check('焦点在 body 按空格后：画布 ui.sel 与节点数不变', selAfterSpace===selKey && (await page.evaluate(()=>window.__cn.state.doc.nodes.length))===nodesBefore, {selAfterSpace});
    await page.keyboard.press(' '); await sleep(200);
    const selAfterStop=await page.evaluate(()=>[...window.__cn.state.ui.sel].map(String).sort().join(','));
    check('暂停后 ui.sel 仍不变', selAfterStop===selKey, selAfterStop);
    const clipsBefore=await page.evaluate(()=>window.__cn.node('tl-probe').clips.length);
    await page.locator('.ie-dialog.tl .tle-clip').first().click(); await sleep(200);
    await page.evaluate(()=>{ (document.activeElement).blur(); document.body.focus(); });
    await page.keyboard.press('Delete'); await sleep(200);
    const clipsAfter=await page.evaluate(()=>window.__cn.node('tl-probe').clips.length);
    const nodesAfter=await page.evaluate(()=>window.__cn.state.doc.nodes.length);
    const selAfterDelete=await page.evaluate(()=>[...window.__cn.state.ui.sel].map(String).sort().join(','));
    check('焦点在 body 按 Delete：删的是剪辑片段，不是画布节点', clipsAfter===clipsBefore-1 && nodesAfter===nodesBefore, {clipsBefore,clipsAfter,nodesBefore,nodesAfter});
    check('焦点在 body 按 Delete 后：画布 ui.sel 不变', selAfterDelete===selKey, selAfterDelete);
    await page.evaluate(()=>{ (document.activeElement).blur(); document.body.focus(); });
    await page.keyboard.press('Escape'); await sleep(200);
    const selAfterEsc=await page.evaluate(()=>[...window.__cn.state.ui.sel].map(String).sort().join(','));
    check('焦点在 body 按 Esc：关弹窗，画布节点不变', (await page.locator('.ie-dialog.tl').count())===0 && (await page.evaluate(()=>window.__cn.state.doc.nodes.length))===nodesBefore);
    check('焦点在 body 按 Esc 后：画布 ui.sel 不变', selAfterEsc===selKey, selAfterEsc);
    await page.evaluate((id)=>window.__cn.setUI({sel:new Set([id])}), ids.tl); await sleep(200);
    await page.locator('.cn-root [data-tl="fullmode"]').first().click(); await page.waitForSelector('.ie-dialog.tl'); await sleep(400);
    const beforeCut=await page.evaluate(()=>window.__cn.node('tl-probe').clips.length);
    const ruler=await page.locator('.ie-dialog.tl .tle-ruler').boundingBox();
    const cb0=await page.locator('.ie-dialog.tl .tle-clip').first().boundingBox();
    await page.mouse.click(cb0.x + cb0.width/2, ruler.y + ruler.height/2); await sleep(200);
    await page.locator('.ie-dialog.tl .tle-clip').first().click(); await sleep(200);
    await page.keyboard.press('c'); await sleep(300);
    const afterCut=await page.evaluate(()=>window.__cn.node('tl-probe').clips.length);
    await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await sleep(300);
    const inline=await page.locator('.ie-dialog.tl').count();
    const inlineClips=await page.locator('.node[data-id="tl-probe"] .tle-clip').count();
    check('弹窗里剪一刀（clips 增加）→ 关闭后内嵌编辑器同样结果', afterCut===beforeCut+1 && inline===0 && inlineClips===afterCut, {beforeCut,afterCut,inlineClips});
    await page.screenshot({path:path.join(SHOTS,'timeline-inline-after-cut.png')});
    for (const theme of ['dark','light']) {
      await page.evaluate((t)=>{ window.__cn.setUI({themePref:t, theme:t}); }, theme); await sleep(200);
      await page.evaluate((id)=>window.__cn.setUI({sel:new Set([id])}), ids.tl); await sleep(200);
      await page.locator('.cn-root [data-tl="fullmode"]').first().click(); await page.waitForSelector('.ie-dialog.tl'); await sleep(400);
      await page.screenshot({path:path.join(SHOTS,'timeline-dialog-1680-'+theme+'.png')});
      await page.keyboard.press('Escape'); await sleep(200);
      await page.evaluate(()=>window.__cn.setUI({sel:new Set()})); await sleep(100);
    }
    await page.setViewportSize({width:900,height:600}); await sleep(200);
    await page.evaluate(()=>window.__cn.setUI({themePref:'dark', theme:'dark'}));
    await page.evaluate((id)=>window.__cn.setUI({sel:new Set([id])}), ids.tl); await sleep(200);
    await page.locator('.cn-root [data-tl="fullmode"]').first().click(); await page.waitForSelector('.ie-dialog.tl'); await sleep(400);
    await page.screenshot({path:path.join(SHOTS,'timeline-dialog-900x600.png')});
    await page.keyboard.press('Escape'); await sleep(200);
    /* ---------- busy 态：长导出中 点暗处 / Esc 不关，顶栏 X 仍可关 ---------- */
    await page.setViewportSize({width:1680,height:963}); await sleep(200);
    await page.evaluate(()=>window.__cn.setUI({themePref:'dark', theme:'dark'}));
    // 前面 Delete 删掉了原视频片段 → 补一个视频片段，工程包导出才会真的 fetch 素材
    await page.evaluate((imgId)=>{ const s=window.__cn; const n=s.node('tl-probe'); if(!n.clips.some(c=>c.id==='c-video-busy')) s.updateNode('tl-probe', x=>({...x, clips:[...x.clips, {id:'c-video-busy', sourceNodeId:imgId, url:'/static/images/templates/product-video.mp4', mediaKind:'video', inPoint:0, outPoint:4, order:99, title:'主视频'}]}), {history:false}); }, ids.img);
    await page.evaluate((id)=>window.__cn.setUI({sel:new Set([id])}), ids.tl); await sleep(200);
    await page.locator('.cn-root [data-tl="fullmode"]').first().click(); await page.waitForSelector('.ie-dialog.tl'); await sleep(300);
    // 把 fetch 延迟 4s → 工程包导出把 busy 挂住（探针内可复现，不依赖真实网速）
    await page.evaluate(()=>{ const orig=window.fetch.bind(window); window.__probeRealFetch=orig; window.fetch=(...a)=>new Promise(res=>setTimeout(()=>res(orig(...a)),4000)); });
    await page.click('[data-tl="export"]'); await sleep(200);
    await page.locator('#pop [data-exp="project"]').click(); await sleep(300);
    const busyText=await page.evaluate(()=>{ const b=document.querySelector('.ie-dialog.tl [data-tl-busy]'); return b?b.textContent.trim():null; });
    check('导出中 busy 态出现（data-tl-busy）', !!busyText, busyText);
    await page.mouse.click(5,500); await sleep(250);
    check('busy 时点暗处不关', await page.locator('.ie-dialog.tl').count()===1);
    await page.keyboard.press('Escape'); await sleep(250);
    check('busy 时按 Esc 不关', await page.locator('.ie-dialog.tl').count()===1);
    await page.locator('.ie-dialog.tl [data-tl="fullmode"]').click(); await sleep(300);
    check('busy 时点顶栏 X 仍可关', await page.locator('.ie-dialog.tl').count()===0);
    await page.evaluate(()=>{ if(window.__probeRealFetch) window.fetch=window.__probeRealFetch; });
    await sleep(4500);
    check('页面没有 JS 报错', errs.length===0, errs.slice(0,3));

    console.log('\n'+(failed.length?'FAILED: '+failed.join(' | '):'ALL PASS')+'  ('+passed+' passed, '+failed.length+' failed)');
  } finally { if(browser) await browser.close().catch(()=>{}); await stopServer(S); }
  process.exitCode=failed.length?1:0;
})().catch(e=>{ console.error(e); process.exit(1); });
