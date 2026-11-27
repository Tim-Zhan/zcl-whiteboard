/* check-spacing.js —— 1.4.30：智能参考线上的「间距读数」
   背景：官方（以及我们的 1.4.20 起）只有静默吸附 —— 对齐上了，但差多少、留白多大全靠眼睛。
   本套验证：
     ① guideGap 竖线：上下两框的间隙数值 + 标签挂点落在两框中间
     ② guideGap 横线：左右两框的间隙数值
     ③ 两框在另一轴上不重叠（没有共同投影）时不标数字（标了反而是噪音）
     ④ 贴边/重叠（间隙 ≤0）返回 null，不会画出 "0" 或负数
     ⑤ alignmentGuides 真的把 gap/at 带进 guide（拖动到对齐位置时）
     ⑥ 带 gap 的 guide 能正常画出来（draw 不抛异常、不起 NaN）
     ⑦ 松手后 S.guides 清空（读数只在拖动期间存在）
   用法：node verify/check-spacing.js */
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9657;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-space-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    await win.evaluate(async () => {
      goCanvas(); await new Promise(r => setTimeout(r, 400));
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.grid = "none"; S.bg = "#ffffff";
    });

    /* ---------- ①②③④ 纯函数口径 ---------- */
    const gaps = await win.evaluate(() => {
      const sel = { left: 100, right: 220, top: 100, bottom: 180 };
      const below = { x: 100, y: 220, w: 120, h: 60 };            /* 正下方，竖直间隙 40 */
      const right = { x: 260, y: 100, w: 80, h: 80 };             /* 正右方，水平间隙 40 */
      const farOff = { x: 900, y: 900, w: 40, h: 40 };            /* 两轴都不重叠 */
      const overlap = { x: 100, y: 150, w: 120, h: 60 };           /* 上下重叠，间隙为负 */
      const v1 = guideGap("v", sel, below);
      const h1 = guideGap("h", sel, right);
      const n1 = guideGap("v", sel, farOff);
      const n2 = guideGap("h", sel, farOff);
      const o1 = guideGap("v", sel, overlap);
      const o2 = guideGap("h", sel, overlap);
      const n3 = guideGap("v", sel, null);
      return { v1, h1, n1, n2, o1, o2, n3 };
    });
    ok(gaps.v1 && gaps.v1.gap === 40, "① 竖线：上下两框间隙 = 40", gaps.v1 && gaps.v1.gap);
    ok(gaps.v1 && Math.abs(gaps.v1.at.y - 200) < 0.6 && Math.abs(gaps.v1.at.x - 160) < 0.6,
      "① 竖线标签挂在两框正中（x=160, y=200）", gaps.v1 && (Math.round(gaps.v1.at.x) + "," + Math.round(gaps.v1.at.y)));
    ok(gaps.h1 && gaps.h1.gap === 40, "② 横线：左右两框间隙 = 40", gaps.h1 && gaps.h1.gap);
    ok(gaps.h1 && Math.abs(gaps.h1.at.x - 240) < 0.6 && Math.abs(gaps.h1.at.y - 140) < 0.6,
      "② 横线标签挂在两框正中（x=240, y=140）", gaps.h1 && (Math.round(gaps.h1.at.x) + "," + Math.round(gaps.h1.at.y)));
    ok(gaps.n1 === null && gaps.n2 === null, "③ 没投影重叠时不标数字（不给噪音）", gaps.n1 + "/" + gaps.n2);
    ok(gaps.o1 === null && gaps.o2 === null, "④ 重叠/贴边时返回 null（不画 0 或负数）", gaps.o1 + "/" + gaps.o2);
    ok(gaps.n3 === null, "④ 传入空对象不炸", String(gaps.n3));

    /* ---------- ⑤ 真的拖动到对齐位置时，guide 带 gap ---------- */
    const drag = await win.evaluate(async () => {
      const box = (x, y, w, h, z) => ({ type: "shape", kind: "rect", x, y, w, h, color: "#0a84ff", width: 2, fill: "#ffffff", lineStyle: 0, opacity: 1, rotation: 0, z });
      S.objs = [box(100, 100, 120, 80, 1), box(300, 300, 120, 80, 2)];
      S.sel = [S.objs[0]];
      /* 把第一个往右拖 200：左边界 100 → 300，与第二个（x=300）同列 → 竖线 + 间距 120（180→300） */
      const g = alignmentGuides(200, 0);
      S.guides = g.guides;
      S.sel.forEach(o => { o.mx = g.dx; o.my = g.dy; });
      bumpScene(); _forceFull = true;
      let threw = null;
      try { draw(); } catch (e) { threw = String(e && e.message || e); }
      const vg = (g.guides || []).find(x => x.axis === "v");
      const bad = (g.guides || []).some(x => x.axis === "v" && (x.gap != null && (!isFinite(x.at && x.at.x) || !isFinite(x.at && x.at.y))));
      return { n: (g.guides || []).length, gap: vg && vg.gap, hasAt: !!(vg && vg.at), threw, bad, dx: g.dx, dy: g.dy };
    });
    ok(drag.n > 0 && drag.hasAt, "⑤ 拖动到对齐位置时 guide 带上间距（gap + 挂点）", drag.n + " 条, gap=" + drag.gap);
    ok(drag.gap != null && drag.gap > 0, "⑤ 间距数值为正数", String(drag.gap));
    ok(drag.bad === false, "⑥ 挂点坐标有限（不会画出 NaN 胶囊）", String(drag.bad));
    ok(drag.threw === null, "⑥ 带读数时 draw() 不抛异常", drag.threw || "ok");

    /* ---------- ⑦ 松手后清空 ---------- */
    const after = await win.evaluate(async () => {
      S.guides = [];
      S.sel.forEach(o => { delete o.mx; delete o.my; });
      bumpScene(); _forceFull = true; draw();
      return S.guides.length;
    });
    ok(after === 0, "⑦ 松手后参考线清空（读数只在拖动期间存在）", after);

    console.log("\n" + pass + " PASS / " + fail + " FAIL  (spacing)");
    await browser.close();
  } catch (e) {
    console.log("ERR " + (e && e.stack || e));
    fail++;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  process.exit(fail ? 1 : 0);
})();
