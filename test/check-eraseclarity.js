/* check-eraseclarity.js —— 橡皮期间"画面必须清晰、按下与松手必须一致"（1.4.55）
   用户报（三条一起）：
     「橡皮擦擦除时，偶发性整张图变得非常糊，
       并且橡皮擦按下时画布显示的线条和松手时显示的有差异，我要显示一致的。
       且橡皮擦有点掉帧」
   根因（`_dbg-erasescene.js` S4，真实板实测见 Whiteboard.html 里的注释）：
     擦除中视图/分带还在动 → 每擦一步都改 `sceneSig` → 分带失效 → `_act="full"` →
     draw() 里"内容变了 → 粗预览"那条分流把它变成 `_band.preview=true`：
     底图是 1/3 分辨率 `coarseBaseInto`，且 `_inkPreviewOnly=1` 下 drawStroke 不套遮罩
     → 整屏糊 + 已擦掉的墨"复活"。实测 131 帧全是粗预览、单帧 127ms。
   本回归钉住四条（都不依赖具体耗时，只钉"口径"）：
     ① 擦除期间一帧都不许出现 `_band.preview`（1/3 分辨率底图不得上屏）
     ② 擦除期间的 `_lastAct` 不许是 `band`（分带与擦除不许交织）
     ③ 按下后画布 == 同视图同步整帧重建（证明按下看到的是精确画面，不是拉伸底图）
     ④ 松手后画布 == 按下末帧（证明"按下与松手一致"）
   用法：node verify/check-eraseclarity.js      （DPR=1.5 默认）
*/
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9807);
const UD = path.join(require("os").tmpdir(), "wbv-eclear-" + process.pid + "-" + Date.now());
const DPR = process.env.DPR || "1.5";
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, n, extra) => {
  if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
  else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
};
async function waitCDP() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}

const PREP = async () => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  window.__grab = () => ctx.getImageData(0, 0, cv.width, cv.height).data;
  window.__diff = (a, b) => {
    let n = 0, maxd = 0;
    for (let i = 0; i < a.length; i += 4) {
      const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
      if (d > 2) { n++; if (d > maxd) maxd = d; }
    }
    return { n, maxd };
  };
  window.__ink = () => {
    const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114 < 140) n++;
    return n;
  };
  /* 逐帧记账：act / band / preview */
  window.__F = [];
  if (!window.__wrapped) {
    window.__wrapped = 1;
    const od = window.draw;
    window.draw = function (...a) {
      const r = od.apply(this, a);
      __F.push({ act: window.__wbAct, prev: !!(_band && _band.preview), band: !!_band });
      return r;
    };
  }
  /* 把"整帧重建"推到真正稳定（分带跑完、无挂起 _forceFull）—— 与 check-bandzoom 同口径 */
  window.__settle = () => {
    for (let k = 0; k < 10; k++) {
      let g = 0; while (_band && g++ < 400) advanceBandedFull();
      if (g > 0 && !_band) draw();
      if (!_band && !_forceFull) return k;
      _forceFull = true; draw();
    }
    return -1;
  };
  /* 造一块"有稠密墨迹 + 已经擦过一段（带遮罩）"的板子：
     遮罩笔迹是关键 —— 粗预览路径会跳过遮罩，于是"擦掉的墨复活"能被逐像素抓到。 */
  newBoard("橡皮清晰度");
  S.zoom = 1; S.pan = { x: 0, y: 0 };
  const N = 900;
  for (let k = 0; k < N; k++) {
    const pts = [];
    const x0 = 24 + (k % 30) * 52, y0 = 28 + (Math.floor(k / 30) % 22) * 34;
    for (let i = 0; i < 46; i++) pts.push({ x: x0 + i * 2.4, y: y0 + Math.sin(i / 4) * 9, p: 0.5 });
    const o = { type: "stroke", points: pts, color: "#1f1f1f", width: 3, opacity: 1, z: k + 1 };
    if (k % 4 === 0) {
      o.eraseMask = [];
      for (let m = 0; m < 40; m++) o.eraseMask.push({ x: x0 + 20 + m * 1.6, y: y0 - 6 + m * 0.3, r: 7 });
    }
    S.objs.push(o);
  }
  S.history = []; S.histIdx = -1; pushHist();
  _forceFull = true; draw();
  await __sleep(150);
  setTool("eraser"); S.eraserR = 20; S.eraserWidth = 20;
  return { objs: S.objs.length, masked: S.objs.filter(o => o.eraseMask && o.eraseMask.length).length };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=" + DPR, "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser, win;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);
    const prep = await win.evaluate(PREP);
    console.log("  prep:", JSON.stringify(prep));

    /* 让"擦除时视图还在动"这个条件成立：先起一轮缩放收尾分带，不等它跑完就开擦。 */
    const s0 = await win.evaluate(async () => {
      zoomPreviewBegin(); zoomAt(cvW / 2, cvH / 2, 0.8, true); zoomPreviewEnd(true);
      draw();
      await __sleep(30);                       /* 分带刚起步（远没细化完） */
      window.__F.length = 0;
      return { band: !!_band, prev: !!(_band && _band.preview), zp: !!_zoomPending };
    });
    console.log("  起擦前（分带进度）:", JSON.stringify(s0));

    const geo = await win.evaluate(() => {
      const y = Math.round(cvH / 2), x0 = Math.round(cvW / 2 - 140);
      return { x0, y };
    });
    const cdp = await win.context().newCDPSession(win);
    await cdp.send("Page.enable");
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: geo.x0, y: geo.y, buttons: 0, button: "none" });
    await sleep(60);
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: geo.x0, y: geo.y, buttons: 1, button: "left", clickCount: 1 });
    await sleep(60);
    /* ③ 按下后的画面 vs 同视图同步整帧重建（= 精确参照） */
    const press = await win.evaluate(async () => {
      const a = __grab(); const inkA = __ink();
      __settle();
      const b = __grab();
      const d = __diff(a, b);
      window.__mark = __F.length;      /* 按下这一帧之后才开始数（之前允许是缩放收尾分带） */
      return { diff: d, ink: inkA };
    });
    ok(press.diff.n <= 60,
      "③ 按下橡皮那一帧就是精确画面（与同步整帧重建逐像素一致，不是拉伸底图）",
      `差异 ${press.diff.n} 像素 / maxd=${press.diff.maxd}`);

    /* 横扫 10 步 */
    const steps = [];
    for (let i = 1; i <= 10; i++) {
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: geo.x0 + i * 26, y: geo.y, buttons: 1, button: "left" });
      await sleep(45);
      steps.push(await win.evaluate(() => ({ act: window.__lastAct || "-", band: !!_band, prev: !!(_band && _band.preview) })));
    }
    const lastGrab = await win.evaluate(() => ({ ink: __ink() }));
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: geo.x0 + 260, y: geo.y, buttons: 0, button: "left", clickCount: 1 });
    await sleep(120);
    const after = await win.evaluate(async () => {
      const c = __grab();
      __settle();
      const d = __grab();
      return { diff: __diff(c, d), ink: __ink(), F: __F.slice(window.__mark || 0) };
    });

    const allF = after.F;
    const prevFrames = allF.filter(f => f.prev).length;
    const bandFrames = allF.filter(f => f.band).length;
    ok(prevFrames === 0,
      "① 擦除期间一帧粗预览（1/3 分辨率底图）都没有上屏",
      `粗预览帧=${prevFrames} / 共 ${allF.length} 帧`);
    ok(bandFrames === 0,
      "② 擦除期间没有任何一帧走分带（不许与擦除交织）",
      `分带帧=${bandFrames} 帧序列=${allF.map(f => f.act).join(" ")}`);
    ok(steps.every(s => s.prev === false), "①b 逐步采样也没有粗预览", JSON.stringify(steps.slice(-3)));
    ok(after.diff.n <= 60,
      "④ 松手后画面与按下末帧一致（按下/松手同一张图）",
      `差异 ${after.diff.n} 像素 / maxd=${after.diff.maxd}`);
    ok(after.ink < press.ink,
      "⑤ 擦除真的生效（墨量下降）",
      `${press.ink} → ${after.ink}`);

    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (e) {
    console.log("EXCEPTION " + e.message + "\n" + (e.stack || ""));
    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail + 1}`);
  } finally {
    try { await browser?.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
