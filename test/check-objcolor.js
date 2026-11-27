/* check-objcolor.js —— 1.4.26：右键「更改颜色」从"一句提示"变成真的能改
   背景：旧版右键菜单里的「更改颜色」只弹一句 toast（点了没反应），选中栏的调色盘也只改笔画。
   现在按类型落到正确字段：笔画/文本/贴纸/表格/连接线 → color；形状 → 有填充改 fill、纯描边改 color；
   便签 → 吸附到官方便签色板；组递归；锁定对象不动。
   用法：node verify/check-objcolor.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9653;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-objcolor-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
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
      const mk = (x, y) => ({ type: "shape", kind: "rect", x, y, w: 60, h: 50, color: "#1f1f1f", width: 2, fill: "#ffffff", lineStyle: 0, opacity: 1, z: Date.now() });
      window.__A = mk(100, 100);                 /* 有填充的形状 */
      window.__B = mk(260, 100); __B.fill = "transparent";   /* 纯描边形状 */
      window.__C = { type: "text", x: 400, y: 160, text: "文字", color: "#1f1f1f", fontSize: 22, fontFamily: "Segoe UI", z: 3 };
      window.__D = { type: "note", x: 500, y: 100, w: 180, h: 140, color: "yellow", text: "便签", fontSize: 16, z: 4 };
      window.__E = { type: "shape", kind: "rect", x: 100, y: 300, w: 60, h: 50, color: "#1f1f1f", width: 2, fill: "#ffffff", lineStyle: 0, opacity: 1, locked: true, z: 5 };
      S.objs.push(__A, __B, __C, __D, __E);
      S.history = []; S.histIdx = -1; pushHist();
      setTool("select", true);
      bumpScene(); _forceFull = true; draw();
    });

    /* ① 有填充形状：改 fill，边框不变 */
    const a = await win.evaluate(() => {
      S.sel = [__A]; applySelColor("#ff3b30");
      return { fill: __A.fill, color: __A.color };
    });
    ok(a.fill === "#ff3b30" && a.color === "#1f1f1f", "有填充的形状：改的是填充色（边框不动）", JSON.stringify(a));

    /* ② 纯描边形状：改 color */
    const b = await win.evaluate(() => {
      S.sel = [__B]; applySelColor("#0078d7");
      return { fill: __B.fill, color: __B.color };
    });
    ok(b.color === "#0078d7" && b.fill === "transparent", "纯描边形状：改的是描边色（不会填成实心）", JSON.stringify(b));

    /* ③ 文本 / 便签 */
    const c = await win.evaluate(() => {
      S.sel = [__C]; applySelColor("#02a556");
      S.sel = [__D]; const n = applySelColor("#ffd34d");
      return { text: __C.color, note: __D.color, n };
    });
    ok(c.text === "#02a556", "文本对象改成指定颜色", c.text);
    ok(typeof c.note === "string" && /^[a-z]+$/.test(c.note), "便签吸附到官方便签色板（存命名键而非任意 hex）", c.note);

    /* ④ 锁定对象不动 */
    const d = await win.evaluate(() => {
      S.sel = [__E]; const n = applySelColor("#111111");
      return { n, fill: __E.fill, color: __E.color };
    });
    ok(d.n === 0 && d.fill === "#ffffff" && d.color === "#1f1f1f", "锁定对象不参与改色", JSON.stringify(d));

    /* ⑤ 组递归 */
    const g = await win.evaluate(() => {
      const grp = { type: "group", children: [__A, __B], x: 0, y: 0, w: 10, h: 10, z: 9 };
      S.objs = [grp]; S.sel = [grp];
      const n = applySelColor("#123456");
      return { n, a: __A.fill, b: __B.color };
    });
    ok(g.n === 2 && g.a === "#123456" && g.b === "#123456", "组：递归改到子对象", JSON.stringify(g));

    /* ⑥ 右键菜单「更改颜色」真的弹出取色板 */
    await win.evaluate(() => {
      S.objs = [{ type: "shape", kind: "rect", x: 200, y: 200, w: 120, h: 90, color: "#1f1f1f", width: 2, fill: "#ffffff", lineStyle: 0, opacity: 1, z: 1 }];
      S.sel = []; setTool("select", true); bumpScene(); _forceFull = true; draw();
    });
    const hr = await win.evaluate(() => document.getElementById("canvas-holder").getBoundingClientRect().toJSON());
    await win.mouse.click(hr.x + 260, hr.y + 245, { button: "right" });
    await sleep(260);
    await win.evaluate(() => document.querySelector('#ctx-menu [data-a="color"]').click());
    await sleep(240);
    const p = await win.evaluate(() => ({
      show: document.getElementById("lasso-pal").classList.contains("show"),
      n: document.querySelectorAll("#lasso-pal .lp-c").length,
      sel: S.sel.length,
    }));
    ok(p.show && p.n >= 8, "右键「更改颜色」弹出取色板（不再是空提示）", JSON.stringify(p));
    ok(p.sel >= 1, "右键选中仍保留（取色板要有对象可改）", "sel=" + p.sel);

    /* ⑦ 点色块真的落到对象上 */
    const q = await win.evaluate(() => {
      const d = document.querySelector("#lasso-pal .lp-c");
      const want = d.style.background;
      d.click();
      const o = S.objs[0];
      return { want, fill: o.fill, pal: document.getElementById("lasso-pal").classList.contains("show"), toast: document.getElementById("toast").textContent };
    });
    ok(q.fill && q.fill !== "#ffffff" && !q.pal, "点色块后对象颜色被改、面板收起", JSON.stringify(q));
    ok(/颜色/.test(q.toast), "改色有反馈提示", q.toast);

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
