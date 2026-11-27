/* 缩放后立刻拖拽画布 —— 第一帧必须"即刻响应"，并且【整段拖动】都不许冻结。
   用户原话（1.4.102）：「缩放过程中拖拽画布可以即刻响应，而不是卡住一下再响应。」
   用户原话（1.4.105）：「明明让你修复缩放画板缩放时边界显示问题前，缩放时拖动很丝滑，
                          怎么差」「怎么越改越差」

   历史：
     · 1.4.101：第一帧 `_forceFull` 同步整帧（2000 笔 106.8 / 23.1ms）；
     · 1.4.102：矢量层在场才跳过（板里有文字 ⇒ canUse()=false ⇒ 仍然 100ms）；
     · 1.4.104：无条件跳过首帧，但用 `_panCatchUp` 在【下一帧】补一次重建
                → 卡顿只是从第一帧挪到第二帧，用户照样"拖一下就顿"；
     · 1.4.105：照抄 1.4.95 的语义 —— 拖动期【一帧都不重建】，位移全由合成器
                `zoomPreviewApply()` 表达（0 绘制），精确化只发生在松手之后。

   判定：
     ① 用例前提：确实造出了"刚缩放过"的过渡态
     ② 拖动第一帧 draw 同步耗时 < 8ms（一帧预算内）
     ③ 对照 `__PANUPREC=1`（1.4.104 行为）必须 > 6ms —— 否则说明没覆盖到那条分支
     ④ 新口径比对照快 3 倍以上
     ⑤ 滑行帧画面不空白（贴的是上一帧缓存）
     ⑥ `S.pan` 已生效（位移没有被回滚）
     ⑦ 松手补精确有限（<400ms）且缓存倍率真的对齐了
     ⑧ 没有矢量层（板里有文字/形状）时同样跟手
     ⑨ **拖动期 paint2D 调用次数 = 0**（这是"丝滑"的硬证据：零栅格化）

   用法：node verify/check-pandragfirst.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9782);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 120; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

const PREP = () => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  newBoard("pandragfirst");
  return __sleep(600).then(() => {
    try { closePop && closePop(); } catch (e) { }
    S.objs = []; S.sel = []; S.bg = "#ffffff"; S.grid = "grid"; S.tool = "pen";
    for (let k = 0; k < 2000; k++) {
      const pts = [], x0 = 40 + (k % 40) * 60, y0 = 40 + (Math.floor(k / 40) % 25) * 55;
      for (let i = 0; i < 18; i++) pts.push({ x: x0 + i * 2.2, y: y0 + Math.sin(i / 3) * 8, p: 0.5 });
      S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.6, opacity: 1, z: k + 1 });
    }
    S.zoom = 1; S.pan = { x: 0, y: 0 };
    bumpScene(); _forceFull = true; draw();
    /* paint2D 一定是走全局调用的（多个探针验证过）——用它数"这一帧到底有没有栅格化" */
    if (!window.__p2Bound) {
      window.__p2Bound = 1; window.__P2C = 0;
      const _o = window.paint2D;
      window.paint2D = function () { window.__P2C++; return _o.apply(this, arguments); };
    }
    return { n: S.objs.length };
  });
};

/* 造出"刚缩放过、主画布还不精确"的状态，然后跑拖拽第一帧 + 连续 7 帧 */
const FIRSTFRAME = (arg) => {
  /* Playwright 只允许一个入参 → 统一用对象；兼容老的布尔调用 */
  const ctl = (arg && typeof arg === "object") ? !!arg.ctl : !!arg;   /* 对照：1.4.104 的"下一帧补精确" */
  const noGlx = (arg && typeof arg === "object") ? !!arg.noGlx : false;
  window.__PANUPREC = ctl ? 1 : 0;

  S.zoom = 1; S.pan = { x: 0, y: 0 };
  _forceFull = true; draw();
  try { zoomSettleNow(); } catch (e) { }
  S.zoom = 0.88; S.pan = { x: 30, y: 20 };
  _zoomPending = true;
  zoomPreviewBegin();
  /* 板里有文字/形状 ⇒ wbglx.canUse() 为假 = 用户真实板（没有矢量层顶着的那一路）。
     wbglx 是冻结对象，不能改它，追加一条 text 就够。 */
  if (noGlx) {
    try { wbglx.hide(false); } catch (e) { }
    window.__txtBak = S.objs.slice();
    S.objs = S.objs.concat([{ type: "text", x: 8, y: 8, w: 120, h: 24, text: "x", z: 99999 }]);
  }
  let glxUp = false;
  try { glxUp = !!(wbglx && wbglx.ok && wbglx.canUse() && wbglx.isShown()); } catch (e) { }

  window.__P2C = 0;
  dragMode = "pan";
  const zpBefore = !!_zPrev;          /* 必须在这里读：收尾之后 _zPrev 一定是 null */
  const t0 = performance.now();
  draw();
  const ms = performance.now() - t0;

  /* 连续 7 帧：模拟用户手指还在移动（每帧改 pan，不做任何重建） */
  const frames = [];
  for (let i = 0; i < 7; i++) {
    S.pan.x += 6; S.pan.y += 4;
    const q0 = performance.now();
    draw();
    frames.push(+(performance.now() - q0).toFixed(1));
  }
  const p2 = window.__P2C;

  /* 画面是否还有内容（滑行帧贴的是上一帧缓存，绝不可能是空白） */
  let ink = 0;
  try {
    const im = ctx.getImageData(0, 0, Math.min(400, cv.width), Math.min(400, cv.height));
    const d = im.data;
    for (let i = 0; i < d.length; i += 4) if (d[i] + d[i + 1] + d[i + 2] < 600) ink++;
  } catch (e) { ink = -1; }

  /* 松手：与 pointerup 里的顺序完全一致 —— 先 `dragMode=null`，再 endPanCompose，
     否则 `draw()` 里 `dragMode==="pan"` 还会走滑行分支，永远不重建。 */
  window.__P2C = 0;
  const p0 = performance.now();
  dragMode = null;
  endPanCompose();
  reqDraw();
  drawNow();
  const settleMs = performance.now() - p0;
  const aligned = Math.abs(S.zoom - (typeof _cacheZoom === "number" ? _cacheZoom : 1)) <= 2e-3;
  const settleP2 = window.__P2C;

  try { zoomPreviewEnd(false); } catch (e) { }
  if (noGlx) { try { if (window.__txtBak) { S.objs = window.__txtBak; bumpScene(); } } catch (e) { } }
  window.__PANUPREC = 0;
  return {
    ms: +ms.toFixed(1), frames, p2, settleMs: +settleMs.toFixed(1), aligned, settleP2,
    glxUp, ink, pan: S.pan.x, zp: zpBefore,
  };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-pdf-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const ctx = browser.contexts()[0];
    let win = null;
    while (!win) { const ps = ctx.pages(); if (ps.length) win = ps[0]; else await sleep(200); }
    await sleep(2200);
    const prep = await win.evaluate(PREP);
    await sleep(400);

    const neu = [], ctl = [], ng = [];
    for (let k = 0; k < 3; k++) { neu.push(await win.evaluate(FIRSTFRAME, { ctl: false })); await sleep(300); }
    for (let k = 0; k < 3; k++) { ctl.push(await win.evaluate(FIRSTFRAME, { ctl: true })); await sleep(300); }
    for (let k = 0; k < 3; k++) { ng.push(await win.evaluate(FIRSTFRAME, { ctl: false, noGlx: true })); await sleep(300); }

    const maxN = Math.max(...neu.map(r => r.ms)), minC = Math.min(...ctl.map(r => r.ms));
    const last = neu[neu.length - 1];

    console.log("  板 " + prep.n + " 笔；矢量层在场 " + last.glxUp);
    console.log("  第一帧 draw：新口径 " + neu.map(r => r.ms).join(" / ") + "ms   对照(__PANUPREC=1) " + ctl.map(r => r.ms).join(" / ") + "ms");
    console.log("  连续 7 帧：" + neu.map(r => r.frames.join(",")).join("  |  ") + "ms");
    console.log("  拖动期 paint2D 次数：" + neu.map(r => r.p2).join(" / ") + "   对照：" + ctl.map(r => r.p2).join(" / "));
    console.log("  松手补精确：" + neu.map(r => r.settleMs + "ms/对齐" + r.aligned).join("  "));

    ok(last.zp === true, "① 用例前提：确实造出了缩放过渡态（_zPrev 在）", String(last.zp));
    ok(maxN < 8, "② 拖动第一帧同步耗时 <8ms", maxN + "ms");
    ok(minC > 6, "③ 对照 __PANUPREC=1 必须 >6ms（证明覆盖到那条分支）", minC + "ms");
    ok(maxN * 3 < minC, "④ 新口径比对照快 3 倍以上", (minC / Math.max(0.1, maxN)).toFixed(1) + "×");
    ok(last.ink > 500, "⑤ 滑行帧画面不空白", "深色像素 " + last.ink);
    ok(last.pan === 30 + 7 * 6, "⑥ 位移已生效（S.pan 是逐帧累加后的值）", String(last.pan));

    const maxSettle = Math.max(...neu.map(r => r.settleMs));
    ok(maxSettle < 400 && neu.every(r => r.aligned), "⑦ 松手补精确有限（<400ms）且缓存倍率真的对齐",
      maxSettle + "ms / aligned=" + neu.map(r => r.aligned).join(","));

    /* ⑨ = 用户感知"丝滑"的硬证据：拖动期一次栅格化都没有 */
    const maxP2 = Math.max(...neu.map(r => r.p2), ...ng.map(r => r.p2));
    const minP2Ctl = Math.min(...ctl.map(r => r.p2));
    ok(maxP2 === 0, "⑧ 拖动期 paint2D 调用 = 0（零栅格化，纯合成器滑行）", "新口径 " + maxP2 + " 次");
    ok(minP2Ctl > 0, "⑨ 对照确实栅格化了（>0 次，证明 ⑧ 有分辨力）", "对照 " + minP2Ctl + " 次");

    const maxNG = Math.max(...ng.map(r => r.ms));
    console.log("  无矢量层（板里有文字）：第一帧 " + ng.map(r => r.ms).join(" / ") + "ms   paint2D " + ng.map(r => r.p2).join(" / "));
    ok(maxNG < 8 && Math.max(...ng.map(r => r.p2)) === 0, "⑩ 没有矢量层时同样跟手且零栅格化", maxNG + "ms");

    console.log(`\n  合计 ${pass} PASS / ${fail} FAIL`);
  } finally { try { proc.kill(); } catch (e) { } }
})();
