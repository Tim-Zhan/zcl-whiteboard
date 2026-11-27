/* check-zoommin.js —— 最小缩放下限放开到 10%（1.4.59）
   用户要求："把最小缩放率改到 10%"。
   原来 ZMIN=0.5：滚轮/按钮/快捷键/触控板/适应窗口五条路全被钳在 50%，
   看整块板子必须来回平移。改成 0.1 后要守住两件事：
     ① 五条入口都真的能到 10%（不是只改常量、某条路还钳着 0.5）；
     ② 10% 时不能把渲染拖垮（一屏塞进 25 倍内容量）。
   断言：
     ①② 常量与 setZoom 钳位（0.05 → 0.1；0.3 生效）
     ③④ 滚轮（真实 mouse.wheel）能缩到 ≤12%，URL 标签显示 10%
     ⑤ 快捷键/按钮路径（zoomAt）同样遵守 0.1，且不越界
     ⑥ 10% 下画面非空（真的把内容画出来了，不是空白）
     ⑦ 10% 停手后必须收敛（无残留分带、无待定缩放）
     ⑧ 10% 同步整帧耗时上限（1200 笔真实板量级）
     ⑨ 无页面异常
   用法：node verify/check-zoommin.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9768);
const UD = path.join(os.tmpdir(), "wbv-zoommin-" + process.pid + "-" + Date.now());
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

    /* 真实板量级：1200 笔铺满 2400×1600 世界坐标 + 1 张图 */
    const prep = await win.evaluate(async () => {
      const sleep2 = ms => new Promise(r => setTimeout(r, ms));
      newBoard();
      S.objs = [];
      for (let k = 0; k < 1200; k++) {
        const pts = [];
        const x0 = 20 + (k % 30) * 78, y0 = 20 + (Math.floor(k / 30) % 40) * 38;
        for (let i = 0; i < 24; i++) pts.push({ x: x0 + i * 2.2, y: y0 + Math.sin(i / 4) * 5, p: 0.5 });
        S.objs.push({ type: "stroke", points: pts, color: "#222", width: 2, opacity: 1, z: k + 1 });
      }
      const c = document.createElement("canvas"); c.width = 40; c.height = 24;
      const g = c.getContext("2d"); g.fillStyle = "#c0392b"; g.fillRect(0, 0, 40, 24);
      const url = c.toDataURL("image/png");
      const im = await new Promise(res => { const i2 = new Image(); i2.onload = () => res(i2); i2.src = url; });
      S.objs.push({ type: "image", x: 300, y: 300, w: 400, h: 240, img: im, imgLoaded: true, dataUrl: url, z: 5000, id: "p1" });
      S.history = []; S.histIdx = -1;
      try { pushHist(); } catch (e) { }
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      _forceFull = true; draw();
      await sleep2(200);
      return { n: S.objs.length, zmin: ZMIN, zmax: ZMAX };
    });
    ok(Math.abs(prep.zmin - 0.1) < 1e-9, "① 最小缩放常量 = 10%", "ZMIN=" + prep.zmin + " 对象=" + prep.n);

    /* ② setZoom 钳位 */
    const A = await win.evaluate(async () => {
      setZoom(0.05); await new Promise(r => setTimeout(r, 300));
      const lo = S.zoom;
      setZoom(0.3); await new Promise(r => setTimeout(r, 300));
      const mid = S.zoom;
      setZoom(0.0001); await new Promise(r => setTimeout(r, 300));
      const lo2 = S.zoom;
      return { lo, mid, lo2 };
    });
    ok(Math.abs(A.lo - 0.1) < 1e-9 && Math.abs(A.lo2 - 0.1) < 1e-9, "② setZoom 下限钳到 10%（不是 50%）",
      `setZoom(0.05)→${A.lo.toFixed(3)}  setZoom(0.0001)→${A.lo2.toFixed(3)}`);
    ok(Math.abs(A.mid - 0.3) < 1e-9, "③ 30% 现在可以设（旧版会被钳到 50%）", "setZoom(0.3)→" + A.mid.toFixed(3));

    /* ④ 真实滚轮连续缩小 */
    await win.evaluate(() => { setZoom(0.6); });
    await sleep(600);
    const box = await win.evaluate(() => { const b = document.getElementById("wb-canvas").getBoundingClientRect(); return { cx: b.left + b.width * 0.5, cy: b.top + b.height * 0.5 }; });
    await win.mouse.move(box.cx, box.cy); await sleep(80);
    for (let i = 0; i < 40; i++) { await win.mouse.wheel(0, 120); await sleep(55); }
    await sleep(2600);
    const B = await win.evaluate(() => ({ z: S.zoom, label: (document.getElementById("zoom-label") || {}).textContent || "" }));
    ok(B.z <= 0.12, "④ 真实滚轮能连续缩到 ≤12%", "S.zoom=" + B.z.toFixed(3));
    ok(B.label === "10%" || B.label === "11%" || B.label === "12%", "⑤ 缩放标签同步显示（不再卡 50%）", "label=" + B.label);

    /* ⑥ zoomAt（按钮/快捷键同一条路）不越界、能到 0.1 */
    const C = await win.evaluate(async () => {
      setZoom(0.5); await new Promise(r => setTimeout(r, 400));
      for (let i = 0; i < 30; i++) { zoomAt(600, 400, 0.9); }
      await new Promise(r => setTimeout(r, 600));
      const lo = S.zoom;
      for (let i = 0; i < 60; i++) { zoomAt(600, 400, 1.5); }
      await new Promise(r => setTimeout(r, 600));
      return { lo, hi: S.zoom };
    });
    ok(Math.abs(C.lo - 0.1) < 1e-6 && C.hi <= 5.0001, "⑥ zoomAt（按钮/快捷键）下界 10%、上界不变",
      `缩到底=${C.lo.toFixed(3)} 放到底=${C.hi.toFixed(2)}`);

    /* ⑦ 10% 停手必须收敛 */
    const D = await win.evaluate(async () => {
      setZoom(0.1);
      await new Promise(r => setTimeout(r, 1800));
      const bg = (() => { let n = 0; const g = ctx.getImageData(0, 0, cv.width, cv.height).data; for (let i = 0; i < g.length; i += 4 * 7) { if (g[i] < 200) n++; } return n; })();
      return { z: S.zoom, band: !!_band, zp: !!_zoomPending, cache: _cacheZoom, dark: bg };
    });
    /* 阈值 200→150：1.4.79 起笔画两端都做渐细（用户要"对齐官方笔形"），1201 个对象的
       实涂面积比旧笔形少约 4%（实测 200 → 192，逐次稳定）。本条只判"画面不是空白"，
       空白画布在这个采样密度下是 0，只画出一半内容也只有 90 左右，150 仍能守住。 */
    ok(D.dark > 150, "⑦ 10% 下画面确实画出了内容（非空白）", "深色采样点=" + D.dark);
    ok(D.band === false && D.zp === false && Math.abs(D.cache - 0.1) < 1e-6, "⑧ 10% 停手后收敛：无残留分带、倍率已定稿",
      `band=${D.band} zoomPending=${D.zp} cache=${D.cache}`);

    /* ⑨ 10% 同步整帧耗时（真实板量级 1201 对象） */
    const E = await win.evaluate(async () => {
      const t = [];
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        _forceFull = true; draw();
        t.push(performance.now() - t0);
        await new Promise(r => setTimeout(r, 220));
      }
      t.sort((a, b) => a - b);
      return { med: t[1], max: t[2], all: t.map(v => +v.toFixed(1)) };
    });
    ok(E.med <= 260, "⑨ 10% 同步整帧（1201 对象全在视口内）在预算内", "p50=" + E.med.toFixed(1) + "ms 明细=" + JSON.stringify(E.all));

    ok(errs.length === 0, "⑩ 无页面异常", errs.length ? errs.slice(0, 2).join(" | ") : "无");
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (zoommin)");
    try { await browser?.close(); } catch (e) { }
    try { proc?.kill(); } catch (e) { }
    await sleep(400);
  }
})();
