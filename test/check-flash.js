/* check-flash.js —— "画布偶尔会整体闪一下"（1.4.101 新增）
   用户报：「画布偶尔会整体闪一下，修复这个 bug。」
   取证结论（`_audit/_probe-flash.js`）：
     ① 【换层跳变】同一视图下把 GPU 过渡层撤掉退回 2D，逐像素差 1.999%（max 224），
        差异全部是每条笔迹边缘 1px 的灰阶 —— 两个光栅化器不可能逐像素相同。
        修复：静止画面上换层走 90ms 交叉淡化（运动中仍硬切）。
     ② 【resize 白屏】`wbglx.sizefit()` 会给过渡层的 canvas 重设尺寸，WebGL 缓冲被清空，
        而它正盖在 `visibility:hidden` 的主画布上 → 0~80ms 纯空白；
        同时 `cv.width=…` 清空主画布后整帧重建被 80ms 节流挡着 → 也是纯背景。
        修复：resize 时先硬撤过渡层 + 用旧缓存垫一帧。
   用法：node verify/check-flash.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9731);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}
let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

const PREP = () => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  newBoard("zflash");
  return __sleep(600).then(() => {
    resize(); closePop && closePop();
    S.zoom = 1; S.pan = { x: 40, y: 40 }; S.objs = []; S.sel = []; S.history = []; S.histIdx = -1;
    S.bg = "#ffffff"; S.grid = "grid"; S.tool = "pen";
    for (let k = 0; k < 200; k++) {
      const pts = [], x0 = 40 + (k % 14) * 90, y0 = 40 + (Math.floor(k / 14) % 9) * 80;
      for (let i = 0; i < 24; i++) pts.push({ x: x0 + i * 2.1, y: y0 + Math.sin(i / 4) * 9, p: 0.5 });
      S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.6, opacity: 1, z: k + 1 });
    }
    bumpScene(); _forceFull = true; draw(); _cacheN = S.objs.length; _cacheRev = _objsRev;
    return { cvW: cv.clientWidth, cvH: cv.clientHeight };
  });
};
/* 页内：读这一层与主画布当下的呈现状态 + 主画布上的"墨"量 */
const STATE = () => ({
  shown: (() => { try { return wbglx.isShown(); } catch (e) { return null; } })(),
  fading: (() => { try { return wbglx.isFading(); } catch (e) { return null; } })(),
  glxVis: (() => { try { return document.getElementById("wbglx").style.visibility; } catch (e) { return "?"; } })(),
  glxOp: (() => { try { return document.getElementById("wbglx").style.opacity; } catch (e) { return "?"; } })(),
  cvVis: (() => { try { return document.getElementById("wb-canvas").style.visibility; } catch (e) { return "?"; } })(),
  ink: (() => {
    try {
      const d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4 * 97) if (d[i] < 200) n++;
      return n;
    } catch (e) { return -1; }
  })()
});

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-flashck-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  let browser = null;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const ctx = browser.contexts()[0];
    let win = null;
    while (!win) { const ps = ctx.pages(); if (ps.length) win = ps[0]; else await sleep(200); }
    await sleep(2200);
    const prep = await win.evaluate(PREP);
    console.log(`板 200 笔 / ${prep.cvW}x${prep.cvH}`);

    /* ---------- ① 淡入：期间主画布必须还看得见 ---------- */
    await win.evaluate(() => { try { _glxHold = true; } catch (e) { } });
    await win.evaluate(() => { wbglx.show(true); });
    const s1 = await win.evaluate(STATE);
    ok(s1.shown === true && s1.cvVis !== "hidden", "① 淡入期间不藏主画布（否则会闪白一帧）", `shown=${s1.shown} cvVis=${s1.cvVis || "visible"} op=${s1.glxOp}`);
    ok(s1.fading === true || s1.glxOp === "0" || s1.glxOp === "1", "① 淡入被登记为过渡中", `fading=${s1.fading} op=${s1.glxOp}`);

    /* ---------- ② 淡入结束后才藏主画布 ---------- */
    await sleep(180);
    const s2 = await win.evaluate(STATE);
    ok(s2.cvVis === "hidden", "② 淡入完成后主画布才隐藏", `cvVis=${s2.cvVis}`);
    ok(s2.fading === false && (s2.glxOp === "" || s2.glxOp === "1"), "② 淡入结束后清理内联样式", `fading=${s2.fading} op=${s2.glxOp || "空"}`);

    /* ---------- ③ 淡出：立刻恢复主画布，再淡掉这一层 ---------- */
    await win.evaluate(() => { wbglx.hide(true); });
    const s3 = await win.evaluate(STATE);
    ok(s3.cvVis === "" && s3.fading === true, "③ 淡出立刻恢复主画布可见 + 登记过渡中", `cvVis=${s3.cvVis || "visible"} fading=${s3.fading} op=${s3.glxOp}`);
    await sleep(180);
    const s4 = await win.evaluate(STATE);
    ok(s4.glxVis === "hidden" && !s4.fading, "③ 淡出结束后这一层才真正隐藏", `vis=${s4.glxVis} fading=${s4.fading}`);

    /* ---------- ④ 硬切（运动中/预热）不能留残影 ---------- */
    await win.evaluate(() => { wbglx.show(false); });
    const s5 = await win.evaluate(STATE);
    ok(s5.cvVis === "hidden" && s5.fading === false, "④ 硬切立刻藏主画布、不挂过渡", `cvVis=${s5.cvVis} fading=${s5.fading}`);
    await win.evaluate(() => { wbglx.hide(false); });
    const s6 = await win.evaluate(STATE);
    ok(s6.glxVis === "hidden" && s6.cvVis !== "hidden", "④ 硬切立刻隐藏该层", `vis=${s6.glxVis} cvVis=${s6.cvVis || "visible"}`);

    /* ---------- ⑤ 淡出中途被硬切打断 ---------- */
    await win.evaluate(() => { wbglx.show(false); wbglx.hide(true); });
    await win.evaluate(() => { wbglx.hide(false); });
    const s7 = await win.evaluate(STATE);
    ok(s7.glxVis === "hidden" && !s7.fading, "⑤ 硬切能打断正在跑的淡出（不留 90ms 残影）", `vis=${s7.glxVis} fading=${s7.fading}`);

    /* ---------- ⑥ resize 期间不许有一帧空白 ---------- */
    /* 制造"这一层正盖着 + 连续两次 resize（第二次落进 80ms 节流窗口）"的时序 */
    await win.evaluate(() => {
      _glxHold = true; _forceFull = true; draw();
      try { wbglx.show(false); } catch (e) { }
      if (!wbglx.isShown()) { try { wbglx.show(false); } catch (e) { } }
    });
    const before = await win.evaluate(STATE);
    const after = await win.evaluate(() => {
      try { resize(); } catch (e) { }     /* 第一次：可能同步 draw */
      try { resize(); } catch (e) { }     /* 第二次：落进节流窗口，画布此刻是空的 */
      return { shown: wbglx.isShown(), cvVis: document.getElementById("wb-canvas").style.visibility || "visible" };
    });
    const s8 = await win.evaluate(STATE);
    ok(after.shown === false && after.cvVis !== "hidden", "⑥ resize 期间过渡层必须撤下来 + 主画布可见（否则整屏空白）", `resize 前 shown=${before.shown} → 后 ${after.shown} cvVis=${after.cvVis}`);
    ok(s8.ink > 20, "⑥ resize 清空后画布已经有旧画面（不是纯背景）", `墨点采样 ${s8.ink}（<20 = 空白）`);

    /* ---------- ⑦ 静止换层不是"一帧跳变"：过渡期间必须存在中间不透明度 ---------- */
    await win.evaluate(() => { _glxHold = false; if (wbglx.isShown()) wbglx.hide(false); _forceFull = true; draw(); });
    await sleep(200);
    const fade = await win.evaluate(async () => {
      const el = document.getElementById("wbglx");
      wbglx.show(true);
      const vals = [];
      const t0 = performance.now();
      while (performance.now() - t0 < 160) {
        vals.push(+getComputedStyle(el).opacity);
        await new Promise(r => setTimeout(r, 8));
      }
      return vals;
    });
    const mids = fade.filter(v => v > 0.05 && v < 0.95).length;
    ok(mids >= 1, "⑦ 静止换层是渐变而非一帧跳变（采到中间不透明度）",
      `采样 ${fade.length} 次，中间值 ${mids} 个（${fade.map(v => v.toFixed(2)).join(",")}）`);
  } catch (e) {
    fail++; console.log("  FAIL 执行异常: " + (e && e.message));
  } finally {
    try { await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
  console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
})();
