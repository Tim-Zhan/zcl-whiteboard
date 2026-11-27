/* check-rotate.js —— 1.4.27：旋转手柄被浮动栏挡住，导致"根本没法旋转"
   用户原话：「浮动工具栏会挡住旋转按钮，导致没法旋转」。
   根因：#lasso-tb 原来定位在选区上沿 -46px（高 38 → 占 -46..-8），而旋转手柄长在
   上沿 -26..-14（#sel-box .hnd.rot + 8px 竖杆）→ 两者必然重叠，且浮动栏 z-index 85 >
   选中框 z-index 4，点手柄命中的是工具栏上的按钮。
   本套验证（真鼠标，不靠截图）：
     ① 手柄中心点最上层元素必须是 .hnd.rot（不是 ltb-btn）
     ② 浮动栏底边必须让出手柄通道（≥ 手柄顶边 - 8）
     ③ 真拖手柄能旋转（15° 步进吸附），且可撤销
     ④ 选区贴近顶部时浮动栏改到选区下方，仍然不遮手柄
   用法：node verify/check-rotate.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9681;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-rotate-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    const setup = async (px, py) => win.evaluate(async (pos) => {
      const px = pos.x, py = pos.y;
      goCanvas(); await new Promise(r => setTimeout(r, 260));
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.grid = "none"; S.bg = "#ffffff";
      S.objs.push({ type: "shape", kind: "rect", x: px, y: py, w: 200, h: 120, color: "#0a84ff", width: 2, fill: "#ffffff", lineStyle: 0, opacity: 1, rotation: 0, z: Date.now() });
      S.history = []; S.histIdx = -1; pushHist();
      setTool("select", true);
      S.sel = S.objs.slice();
      bumpScene(); _forceFull = true; draw(); updateSelBox();
      /* 1.4.80：浮动栏有了 240ms 的入场过渡（`.pop` 基础态带 translate + scale），
         只等两帧就量位置，量到的是"正在飞过去"的中间态（实测差 2.6px，直接把
         ③ "栏底 ≤ 手柄顶 -8" 判红）。这里等到过渡落地再交出去。 */
      await new Promise(r => setTimeout(r, 340));
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    }, { x: px, y: py });

    const geom = () => win.evaluate(() => {
      const rot = document.querySelector("#sel-box .hnd.rot");
      const tb = document.querySelector("#lasso-tb");
      const r = rot.getBoundingClientRect(), t = tb.getBoundingClientRect();
      const cx = Math.round(r.x + r.width / 2), cy = Math.round(r.y + r.height / 2);
      const under = document.elementFromPoint(cx, cy);
      return {
        rot: { x: r.left, y: r.top, w: r.width, h: r.height, cx, cy },
        tb: { x: t.left, y: t.top, w: t.width, h: t.height, bottom: t.bottom },
        hit: under ? (under.id || under.className || under.tagName) : null,
        selTop: +document.getElementById("sel-box").style.top.replace("px", ""),
      };
    });

    /* ---------- ① 普通位置：选区在画布中间 ---------- */
    await setup(320, 320);
    let g = await geom();
    ok(g.hit === "hnd rot", "旋转手柄中心点最上层是手柄本身（没被浮动栏盖住）", g.hit);
    ok(g.tb.bottom <= g.rot.y - 8, "浮动栏完全让出手柄通道（底边 ≤ 手柄顶 -8）",
      "栏底=" + g.tb.bottom.toFixed(1) + " 手柄顶=" + g.rot.y.toFixed(1));

    /* ---------- ② 真拖手柄：从"正上方"拖到"正右侧"（= 选区中心的正右方）→ 应吸附 90° ---------- */
    const boxRect = await win.evaluate(() => { const b = document.getElementById("sel-box").getBoundingClientRect(); return { cx: b.x + b.width / 2, cy: b.y + b.height / 2 }; });
    const before = await win.evaluate(() => S.objs.map(o => o.rotation));
    await win.mouse.move(g.rot.cx, g.rot.cy);
    await win.mouse.down();
    await win.mouse.move(boxRect.cx + 130, boxRect.cy, { steps: 12 });
    await win.mouse.up();
    await sleep(250);
    const after = await win.evaluate(() => S.objs.map(o => ({ r: o.rotation })));
    /* o.rotation 是弧度（drawObj 里直接 ctx.rotate），90° = π/2 */
    const rad = after[0].r, deg = rad * 180 / Math.PI;
    ok(before[0] === 0 && Math.abs(deg - 90) <= 15.01 && Math.abs(deg / 15 - Math.round(deg / 15)) < 1e-6,
      "拖旋转手柄后对象旋转 90°（15° 步进吸附）", "rotation=" + deg.toFixed(1) + "°");

    const undo = await win.evaluate(() => { undo(); return S.objs.map(o => o.rotation); });
    ok(Math.abs(undo[0]) < 0.001, "旋转可 Ctrl+Z 撤销回 0°", "rotation=" + undo[0]);

    /* ---------- ③ 选区贴近顶部：浮动栏必须改到下方，且仍不遮手柄 ---------- */
    await setup(320, 4);
    g = await geom();
    ok(g.hit === "hnd rot", "选区贴顶时手柄翻到框下方且仍可点", g.hit + " y=" + g.rot.y.toFixed(1));
    ok(g.rot.y > g.selTop, "手柄确实翻到了框下方（否则它在屏幕外，拖不到）",
      "手柄 y=" + g.rot.y.toFixed(1) + " 框顶=" + g.selTop);
    ok(g.tb.y > g.rot.y, "上方放不下 → 浮动栏自动改到选区下方",
      "栏顶=" + g.tb.y.toFixed(1) + " 手柄底=" + (g.rot.y + g.rot.h).toFixed(1));
    const selBottom = await win.evaluate(() => {
      const b = document.getElementById("sel-box").getBoundingClientRect();
      return b.bottom;
    });
    ok(g.tb.y >= selBottom, "改到下方后不与选区重叠（也让开了底部缩放手柄）",
      "栏顶=" + g.tb.y.toFixed(1) + " 选区底=" + selBottom.toFixed(1));

    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    await browser.close();
  } finally { try { proc.kill(); } catch (e) { } }
})();
