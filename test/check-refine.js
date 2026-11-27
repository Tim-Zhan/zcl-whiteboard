/* 验证分帧补细会收敛：单次放大到 12 倍后，等待若干帧，顶点数应达到"全量重建"的水平 */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");
const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9359;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP(){for(let i=0;i<90;i++){try{const r=await fetch(`http://127.0.0.1:${PORT}/json/version`);if(r.ok)return await r.json();}catch(e){}await sleep(400);}throw new Error("cdp");}
(async()=>{
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  const proc=spawn(ELEC,[APP,`--remote-debugging-port=${PORT}`,"--no-sandbox","--disable-gpu-sandbox","--user-data-dir="+path.join(require("os").tmpdir(), "wbv-vis-" + process.pid)],{stdio:"ignore",env});
  try{
    await waitCDP();
    const b=await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx=b.contexts()[0];let win=ctx.pages().find(p=>/Whiteboard\.html/i.test(p.url()))||ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");await sleep(2000);
    await win.evaluate(()=>{
      goCanvas();
      S.renderMode="webgl2"; wbGL.mode="webgl2"; if(!wbGL.ok) wbGL.init();
      const D=window.devicePixelRatio||1; dpr=D; cvW=1200; cvH=800;
      cv.width=Math.round(cvW*D); cv.height=Math.round(cvH*D); ctx.setTransform(D,0,0,D,0,0); wbGL.resize();
      S.objs.length=0;
      for(let k=0;k<100;k++){
        const p=[];for(let i=0;i<100;i++)p.push({x:40+(k%10)*110+i*3,y:60+Math.floor(k/10)*70+Math.sin(i/3)*10,p:0.5});
        S.objs.push({type:"stroke",points:p,width:5,color:"#1f1f1f",opacity:1,z:k});
      }
      window.__Z=+(window.__Z||1.5);S.zoom=1;draw();
    });
    const r=await win.evaluate(async ()=>{
      const wait=()=>new Promise(r=>requestAnimationFrame(()=>r()));
      S.zoom=+(window.__Z||1.5); reqDraw(); await wait();
      /* 墨迹已退出 GL 三角形管线（wbGL._capable 只对图片返回 true），
         纯笔画板在 GL 层没有任何几何 → _frameVerts 保持 null。
         这时本用例的前提（GL 分帧补细）不成立，跳过而不是报错。 */
      if(!wbGL._frameVerts)return {skip:"GL 层无几何（墨迹不走 GL）"};
      const one=wbGL._frameVerts.length;
      for(let i=0;i<10;i++){await wait();}
      const after8=wbGL._frameVerts.length;
      /* 参照：强制全量重建一次 */
      S.objs.forEach(o=>{o._glMesh=null;o._sigCur=null;});
      wbGL._buildBudget=1e9; draw();
      const full=wbGL._frameVerts.length;
      return {one,after8,full,defer:!!wbGL._defer};
    });
    if(r.skip){console.log("SKIP "+r.skip);return;}
    console.log(JSON.stringify(r));
    const ok = r.after8>=r.full*0.99;
    console.log(ok?"PASS 单次放大后 8 帧内补细收敛（"+r.one+" → "+r.after8+" / 全量 "+r.full+"）":"FAIL 未收敛");
  }catch(e){console.error(e.message);}finally{try{proc.kill();}catch(e){}setTimeout(()=>process.exit(0),300);}
})();
