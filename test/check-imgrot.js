/* check-imgrot.js —— 旋转过的图片，在 GPU 过渡层与拖动中必须保持角度（1.4.141 新增）
   ── 用户报的两个现象 ──────────────────────────────────────────────────────
   ①「图片导入画布后旋转 90°，再缩放画布，明明转好的角度又回到转前」
   ②「拖动图片有残影」
   ── 同一个根因 ────────────────────────────────────────────────────────────
   `objBounds()` / `imgBox()` 返回的是【没转】的矩形（这是对的：2D 的旋转只有
   `drawObj()` 一处，绕 bbox 中心 `ctx.rotate`，选中框也要用它）。但凡是
   「按屏幕像素裁切/清区」的路径都直接拿它当"图的占屏范围"：
     · `wbglx.drawImgs()` 只写轴对齐四边形 → 缩放过渡期这一层盖在主画布上，
       图以 0° 出现；过渡结束它撤走，主画布又是对的 → 只在缩放期间看得到"角度回去"
     · `buildDragSnap()` 的快照画布 / `dragRect()` 的脏矩形按未旋转 bbox 算 →
       转 90° 后占屏是 h×w，快照被裁掉一半、旧位置清不干净 → 拖动残影
   修法：新增 `visBox(o)`（旋转后 AABB，中心不变），上面四处统一改用它；
   GL 层把四个角点绕中心转过去（四边形本来就任意，UV 不变即正确）。
   ── 为什么用「左红右蓝」而不是四象限 ──────────────────────────────────────
   两色分界只有一条，旋转 90° 后从"左右"变"上下" —— 判据是一句话、抗锯齿不影响
   采样点（都取在色块正中）。四象限要同时判四个方位，任一象限读错都说不清是
   旋转方向问题还是裁切问题。
   ── 判据为什么是确定性的 ──────────────────────────────────────────────────
   ③④ 直接劫持 `WebGLRenderingContext.prototype.bufferData`，取长度 24 的那条
   （drawImgs 的 quad：6 顶点 × pos2+uv2），算 X/Y 跨度 —— 世界坐标，与缩放/抗锯齿无关。
   转 90° 后必须【宽高互换】（200×120 → 120×200）。
   ⑧⑨ 是像素判据，但只看「这块颜色还在不在原处」，不看边缘，稳定。
   用法：node verify/check-imgrot.js */

const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9791);
const UD = path.join(os.tmpdir(), "wbv-imgrot-" + process.pid + "-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitCDP() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}
let pass = 0, fail = 0;
const ok = (c, n, extra) => {
  if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
  else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
};

const RED = [255, 0, 0], BLUE = [0, 0, 255];
const near = (p, c, tol) => p && Math.abs(p[0] - c[0]) <= tol && Math.abs(p[1] - c[1]) <= tol && Math.abs(p[2] - c[2]) <= tol;

/* 劫持 GL 顶点上传：记录长度 24 的 quad（drawImgs 的图片四边形） */
const QUAD_HOOK = `(function(){
  window.__quad=[];
  function hook(P){
    if(!P||P.__qHooked)return;P.__qHooked=1;
    var ob=P.bufferData;
    P.bufferData=function(t,d,u){
      try{ if(d&&d.length===24){ window.__quad.push(Array.prototype.slice.call(d)); if(window.__quad.length>12)window.__quad.shift(); } }catch(e){}
      return ob.apply(this,arguments);
    };
  }
  try{hook(window.WebGLRenderingContext&&WebGLRenderingContext.prototype);}catch(e){}
  try{hook(window.WebGL2RenderingContext&&WebGL2RenderingContext.prototype);}catch(e){}
})();`;

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser, win;
  const errs = [];
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    win.on("pageerror", e => errs.push(String(e && e.message || e)));
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);

    /* 布置：一张 600×150 的「左红右蓝」，世界 (200,300)，zoom 0.5，pan 0
       旋转 90° 后占屏 75×300 —— 颜色从上到下变成 红 / 蓝。
       为什么故意用 4:1：拖动快照带 pad=26/zoom 的外扩，正方形图会被 pad 掩盖住裁剪，
       只有长宽差得远（旋转后 600 高 > 150+104）才复现得出「拖动残影」。 */
    const prep = await win.evaluate(async (HOOK) => {
      const sleep2 = ms => new Promise(r => setTimeout(r, ms));
      newBoard();
      const c2 = document.createElement("canvas"); c2.width = 600; c2.height = 150;
      const g = c2.getContext("2d");
      g.fillStyle = "rgb(255,0,0)"; g.fillRect(0, 0, 300, 150);
      g.fillStyle = "rgb(0,0,255)"; g.fillRect(300, 0, 300, 150);
      const url = c2.toDataURL("image/png");
      const im = await new Promise(res => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = url; });
      S.objs = [{ type: "image", x: 200, y: 300, w: 600, h: 150, rotation: 0, img: im, imgLoaded: true, dataUrl: url, opacity: 1, z: 10, id: "rotimg" }];
      S.sel = []; S.zoom = 0.5; S.pan = { x: 0, y: 0 }; S.grid = "none"; S.bg = "#ffffff";
      try { setTool("select", true); } catch (e) { }
      window.__GLX_KEEP_LOWZ = 1;
      bumpScene(); _forceFull = true; draw();
      await sleep2(300);
      try { eval(HOOK); } catch (e) { }
      return { n: S.objs.length, gl: !!(window.wbglx && wbglx.canUse()) };
    }, QUAD_HOOK);
    ok(prep.n === 1 && prep.gl, "① 一张旋转候选图就位，GPU 层可用", "GL=" + prep.gl);

    const quadSpan = async () => win.evaluate(() => {
      const q = (window.__quad || []).slice(-1)[0];
      if (!q) return null;
      const xs = [q[0], q[4], q[8], q[16], q[20]], ys = [q[1], q[5], q[9], q[17], q[21]];
      return { w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
    });

    /* 触发 GL 过渡层：真实缩放路径（0.62 → 0.5），_glxHold 会留住它 */
    const glxOn = async () => {
      await win.evaluate(() => { window.__GLX_KEEP_LOWZ = 1; setZoom(0.62); });
      await sleep(900);
      await win.evaluate(() => { setZoom(0.5); });
      await sleep(1400);
      return win.evaluate(() => ({
        shown: (window.wbglx && wbglx.isShown) ? (wbglx.isShown() ? 1 : 0) : -1,
        quads: (window.__quad || []).length
      }));
    };

    /* 先量未旋转基准：顶点必须是轴对齐的 200×120 */
    const g0 = await glxOn();
    const sp0 = await quadSpan();
    ok(g0.shown === 1, "② 前提：缩放后 GPU 过渡层确实在显示", "isShown=" + g0.shown + " quads=" + g0.quads);
    ok(sp0 && Math.abs(sp0.w - 600) < 1.5 && Math.abs(sp0.h - 150) < 1.5,
      "③ 未旋转：GL 四边形 = 600×150（轴对齐基准）", sp0 ? (sp0.w.toFixed(1) + "×" + sp0.h.toFixed(1)) : "无顶点");

    /* 旋转 90° 后再缩放一次：顶点必须宽高互换（120×200） */
    await win.evaluate(() => {
      S.objs[0].rotation = Math.PI / 2;
      window.__quad = [];
      bumpScene(); draw();
    });
    await sleep(200);
    const g1 = await glxOn();
    const sp1 = await quadSpan();
    ok(g1.shown === 1, "④ 旋转 90° 后 GPU 层仍在场（复现窗口成立）", "isShown=" + g1.shown);
    ok(sp1 && Math.abs(sp1.w - 150) < 1.5 && Math.abs(sp1.h - 600) < 1.5,
      "⑤ GL 四边形跟着旋转：跨度 150×600（宽高互换，不再是轴对齐）",
      sp1 ? (sp1.w.toFixed(1) + "×" + sp1.h.toFixed(1)) : "无顶点");

    /* 像素：GL 层上必须「上红下蓝」（左红右蓝顺时针转 90°） */
    const shotPix = async pts => {
      const png = PNG.sync.read(await win.screenshot());
      return pts.map(([x, y]) => {
        const ix = Math.round(x), iy = Math.round(y);
        if (ix < 0 || iy < 0 || ix >= png.width || iy >= png.height) return null;
        const i = (iy * png.width + ix) * 4;
        return [png.data[i], png.data[i + 1], png.data[i + 2]];
      });
    };
    const geom = await win.evaluate(() => {
      const r = document.getElementById("wb-canvas").getBoundingClientRect();
      return { l: r.left, t: r.top, z: S.zoom, pan: [S.pan.x, S.pan.y], rot: S.objs[0].rotation };
    });
    const cx = geom.l + (200 + 300) * geom.z + geom.pan[0];
    const cy = geom.t + (300 + 75) * geom.z + geom.pan[1];
    /* 旋转后屏幕高 = 600*0.5 = 300 → 上下各 100px 采样，稳稳落在红/蓝区 */
    const gPix = await shotPix([[cx, cy - 100], [cx, cy + 100]]);
    try { require("fs").writeFileSync(path.join(__dirname, "..", "_imgrot-glx.png"), await win.screenshot()); } catch (e) { }
    ok(near(gPix[0], RED, 70) && near(gPix[1], BLUE, 70),
      "⑥ GPU 层实际显示：上红下蓝（角度保住了）",
      (gPix[0] && gPix[0].join(",")) + " / " + (gPix[1] && gPix[1].join(",")));

    /* 主画布对照：关掉 GPU 层，同一判据必须一致 */
    await win.evaluate(() => { S.glx = false; try { wbglx.hide(); } catch (e) { } setZoom(0.52); });
    await sleep(700);
    await win.evaluate(() => { S.glx = false; setZoom(0.5); });
    await sleep(1500);
    const glxHidden = await win.evaluate(() => (window.wbglx && wbglx.isShown) ? wbglx.isShown() : false);
    const cPix = await shotPix([[cx, cy - 100], [cx, cy + 100]]);
    ok(!glxHidden && near(cPix[0], RED, 70) && near(cPix[1], BLUE, 70),
      "⑦ 主画布对照：同样上红下蓝（两条路径不许分歧）",
      "glxShown=" + glxHidden + " " + (cPix[0] && cPix[0].join(",")) + " / " + (cPix[1] && cPix[1].join(",")));
    await win.evaluate(() => { S.glx = true; });

    /* 拖动快照必须装得下旋转后的图（结构判据：不等整张图重画一遍） */
    const snap = await win.evaluate(() => {
      S.sel = [S.objs[0]]; dragMode = "move"; S.objs[0].mx = 0; S.objs[0].my = 0;
      const built = buildDragSnap();
      const vb = visBox(S.objs[0]);
      const out = {
        built: built,
        box: _dragImgBox ? { x: _dragImgBox.x, y: _dragImgBox.y, w: _dragImgBox.w, h: _dragImgBox.h } : null,
        imgW: _dragImg ? _dragImg.width / (window.devicePixelRatio || 1) : 0,
        vis: { x: vb.x, y: vb.y, w: vb.w, h: vb.h },
        zoom: S.zoom
      };
      return out;
    });
    ok(snap.built && snap.box && snap.box.w + 1e-6 >= snap.vis.w && snap.box.h + 1e-6 >= snap.vis.h,
      "⑧ 拖动快照覆盖旋转后的视觉范围（150×600，不再是 600×150）",
      snap.box ? ("box=" + snap.box.w.toFixed(0) + "×" + snap.box.h.toFixed(0) + " vis=" + snap.vis.w.toFixed(0) + "×" + snap.vis.h.toFixed(0)) : "无快照");

    /* 脏矩形必须同时盖住「旋转后的旧位置」和「新位置」 */
    const dr = await win.evaluate(() => {
      S.objs[0].mx = 300; S.objs[0].my = 0;
      const r = dragRect();
      const vb = visBox(S.objs[0]);
      return { r: r, vis: vb };
    });
    ok(dr.r && dr.r.x <= dr.vis.x + 0.01 && dr.r.w >= 300 + dr.vis.w - 0.5 && dr.r.h + 1e-6 >= dr.vis.h,
      "⑨ 拖动脏矩形 = 旧位置 ∪ 新位置（按旋转后 AABB，宽 300+150）",
      dr.r ? ("x=" + dr.r.x.toFixed(0) + " w=" + dr.r.w.toFixed(0) + " h=" + dr.r.h.toFixed(0)) : "null");

    /* 真实拖动：原位置不许留残影，新位置必须有图 */
    await win.evaluate(() => {
      S.objs[0].mx = 0; S.objs[0].my = 0; delete S.objs[0].mx; delete S.objs[0].my;
      S.sel = []; dragMode = null; dragSnapClear();
      S.zoom = 0.5; S.pan = { x: 0, y: 0 }; bumpScene(); _forceFull = true; draw();
    });
    await sleep(500);
    const before = await shotPix([[cx, cy - 20], [cx, cy + 100]]);
    await win.mouse.move(cx, cy);
    await win.mouse.down(); await win.mouse.up();
    await sleep(150);
    await win.mouse.move(cx, cy);
    await win.mouse.down();
    for (let k = 1; k <= 6; k++) { await win.mouse.move(cx + k * 25, cy); await sleep(40); }
    await sleep(160);
    const dragPix = await shotPix([[cx, cy], [cx, cy - 100], [cx, cy + 100], [cx + 150, cy]]);
    /* 留档：拖动中的整屏，便于人眼核对（也方便下次回归对照） */
    try { require("fs").writeFileSync(path.join(__dirname, "..", "_imgrot-drag.png"), await win.screenshot()); } catch (e) { }
    await win.mouse.up();
    await sleep(400);
    ok(near(before[0], RED, 70) && near(before[1], BLUE, 70), "⑩ 拖动前：原位置确实是图（上红下蓝）", (before[0] && before[0].join(",")) + " / " + (before[1] && before[1].join(",")));
    /* 残影的定义是「图的颜色还留在原处」，不是「必须纯白」——
       画布上可能有网格/投影/UI 覆盖（采到 111,116,125 这种中性灰是允许的）。 */
    const white = p => near(p, [255, 255, 255], 26);
    const isImg = p => near(p, RED, 80) || near(p, BLUE, 80);
    ok(!isImg(dragPix[0]) && !isImg(dragPix[1]) && !isImg(dragPix[2]),
      "⑪ 拖动后：原位置（中/上/下）没有图的颜色残留",
      [dragPix[0], dragPix[1], dragPix[2]].map(p => p && p.join(",")).join(" | ") + "  白=" + [white(dragPix[0]), white(dragPix[1]), white(dragPix[2])].join(","));
    ok(!white(dragPix[3]), "⑫ 拖动后：新位置有图（不是整块消失）",
      dragPix[3] && dragPix[3].join(","));

    /* 反向覆盖：未旋转的图片拖动同样不许留残影（用户报的是"拖动图片有残影"，
       不排除他对普通图也见过 —— 同一条快照/脏矩形链路的另一个入口） */
    await win.evaluate(() => {
      S.objs[0].rotation = 0; S.objs[0].x = 200; S.objs[0].y = 300;
      delete S.objs[0].mx; delete S.objs[0].my;
      S.sel = []; dragMode = null; dragSnapClear();
      S.zoom = 0.5; S.pan = { x: 0, y: 0 }; bumpScene(); _forceFull = true; draw();
    });
    await sleep(500);
    /* 采样点避开拖动时的「Δ 位移标签」（它贴在对象中心，是一块半透明黑底）：
       取原位置左侧 1/3 处（红），这块新位置也压不到 */
    const b0 = await shotPix([[cx - 100, cy - 20]]);
    await win.mouse.move(cx, cy); await win.mouse.down(); await win.mouse.up(); await sleep(150);
    await win.mouse.move(cx, cy); await win.mouse.down();
    for (let k = 1; k <= 6; k++) { await win.mouse.move(cx + k * 25, cy); await sleep(40); }
    await sleep(160);
    const d0 = await shotPix([[cx - 100, cy - 20], [cx - 40, cy - 20], [cx + 150, cy - 20]]);
    try { require("fs").writeFileSync(path.join(__dirname, "..", "_imgrot-drag0.png"), await win.screenshot()); } catch (e) { }
    await win.mouse.up(); await sleep(350);
    const isRed = p => near(p, RED, 90);
    ok(isRed(b0[0]) && !isRed(d0[0]) && !isRed(d0[1]) && !isRed(d0[2]),
      "⑬ 未旋转的图拖动也不留残影（同一条链路）",
      (b0[0] && b0[0].join(",")) + " -> " + [d0[0], d0[1], d0[2]].map(p => p && p.join(",")).join(" | ") + "  新位置=" + (d0[2] && d0[2].join(",")));

    ok(errs.length === 0, "⑭ 全程无页面异常", errs.slice(0, 2).join(" | "));
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常: " + (e && e.stack || e));
  } finally {
    try { if (browser) await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
    console.log("\n合计 " + (pass + fail) + " 条，通过 " + pass + "，失败 " + fail);
    process.exit(fail ? 1 : 0);
  }
})();
