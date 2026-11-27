/* check-align.js —— 1.4.26：选中浮动栏的「对齐 / 分布」
   背景：白板里做流程图/看板时，对象之间只能靠肉眼摆。新加 6 种对齐 + 2 种等距分布。
   本套验证（全部用数据断言，不靠截图）：
     ① 选中 <2 个对象时按钮隐藏（不给"点了没反应"的机会）
     ② 左/右/水平居中、顶/底/垂直居中 6 种对齐结果精确
     ③ 水平/垂直等距：两端对象不动，中间间距相等
     ④ 笔画对齐必须连 eraseMask 一起搬（半深擦的遮罩是绝对世界坐标）
     ⑤ 锁定对象不参与（既不移动也不当基准）
     ⑥ 对齐可撤销（走 commit）
   用法：node verify/check-align.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9651;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };
const near = (a, b, tol = 0.6) => Math.abs(a - b) <= tol;

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-align-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    /* ---------- 准备：三个不同尺寸的矩形 + 一条带 eraseMask 的笔画 ---------- */
    await win.evaluate(async () => {
      goCanvas(); await new Promise(r => setTimeout(r, 400));
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.grid = "none"; S.bg = "#ffffff";
      const box = (x, y, w, h, c) => ({ type: "shape", kind: "rect", x, y, w, h, color: c, width: 2, fill: "#ffffff", lineStyle: 0, opacity: 1, rotation: 0, z: Date.now() });
      window.__A = { x: 100, y: 100, w: 120, h: 80 };
      window.__B = { x: 320, y: 240, w: 60, h: 40 };
      window.__C = { x: 560, y: 160, w: 90, h: 130 };
      S.objs.push(box(100, 100, 120, 80, "#ff3b30"));
      S.objs.push(box(320, 240, 60, 40, "#0a84ff"));
      S.objs.push(box(560, 160, 90, 130, "#30c060"));
      S.history = []; S.histIdx = -1; pushHist();   /* 基准快照：撤销才有东西可回 */
      setTool("select", true);
      S.sel = S.objs.slice();
      bumpScene(); _forceFull = true; draw(); updateSelBox();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    const boxes = () => win.evaluate(() => S.objs.map(o => { const b = objBounds(o); return { x: +b.x.toFixed(2), y: +b.y.toFixed(2), w: +b.w.toFixed(2), h: +b.h.toFixed(2) }; }));

    /* ① 按钮显隐 */
    const vis2 = await win.evaluate(() => {
      updateSelBox();
      const al = document.getElementById("ltb-align");
      return { d: getComputedStyle(al).display, tb: document.getElementById("lasso-tb").classList.contains("show") };
    });
    ok(vis2.tb && vis2.d !== "none", "选中 3 个对象时出现「对齐」按钮", JSON.stringify(vis2));
    /* 1.4.27：用户反馈"对齐功能找不到" —— 单个选中时不再隐藏按钮，而是置灰（.dim）。
       隐藏等于把入口删掉，置灰 + 点击给原因才找得到。 */
    const vis1 = await win.evaluate(() => {
      S.sel = [S.objs[0]]; updateSelBox();
      const al = document.getElementById("ltb-align");
      return { d: getComputedStyle(al).display, dim: al.classList.contains("dim"),
        op: +getComputedStyle(al).opacity, title: al.title };
    });
    ok(vis1.d !== "none" && vis1.dim, "只选中 1 个对象时「对齐」按钮仍在，但置灰（可发现性）", JSON.stringify(vis1));
    /* 置灰状态下点了不应该弹出面板，而是给一句提示 */
    const dimClick = await win.evaluate(() => {
      const r = document.getElementById("ltb-align").getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    await win.mouse.click(dimClick.x, dimClick.y);
    await sleep(200);
    const dimRes = await win.evaluate(() => ({
      show: document.getElementById("align-menu").classList.contains("show"),
      toast: (document.getElementById("toast") || {}).textContent || "",
    }));
    ok(!dimRes.show && /2 个以上/.test(dimRes.toast), "置灰时点击只提示「先选 2 个以上」，不弹面板", JSON.stringify(dimRes));
    await win.evaluate(() => { S.sel = S.objs.slice(); updateSelBox(); });

    /* ② 对齐面板能弹出（真鼠标点按钮） */
    const btn = await win.evaluate(() => { const r = document.getElementById("ltb-align").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    await win.mouse.click(btn.x, btn.y);
    await sleep(220);
    const pop = await win.evaluate(() => ({
      show: document.getElementById("align-menu").classList.contains("show"),
      parent: document.getElementById("align-menu").parentNode === document.body,
      n: document.querySelectorAll("#align-menu button").length,
      sel: S.sel.length,
    }));
    ok(pop.show && pop.n === 8, "点「对齐」弹出 8 项面板", JSON.stringify(pop));
    ok(pop.parent, "面板挂在 body 顶层（切页也不会被 display:none 吃掉）");
    ok(pop.sel === 3, "弹出面板不会清掉选区", "sel=" + pop.sel);

    const runAlign = async (mode) => {
      const r = await win.evaluate(async (m) => {
        /* 撤销会清选区（undo 的正确行为），所以每次对齐前重新全选 */
        S.sel = S.objs.slice(); updateSelBox();
        document.querySelector(`#align-menu button[data-am="${m}"]`).click();
        await new Promise(r => requestAnimationFrame(r));
        return S.objs.map(o => { const b = objBounds(o); return { x: +b.x.toFixed(2), y: +b.y.toFixed(2), w: +b.w.toFixed(2), h: +b.h.toFixed(2) }; });
      }, mode);
      return r;
    };

    /* ③ 左对齐 */
    let r = await runAlign("left");
    ok(r.every(b => near(b.x, 100)), "左对齐：三个对象左边缘都在 x=100", r.map(b => b.x).join(","));
    /* 撤销回到原位置 */
    await win.evaluate(() => { undo(); });
    const afterUndo = await boxes();
    ok(near(afterUndo[1].x, 320) && near(afterUndo[2].x, 560), "对齐可撤销（撤回原位）", afterUndo.map(b => b.x).join(","));

    /* ④ 右对齐：右边缘都等于 maxX=650 */
    r = await runAlign("right");
    ok(r.every(b => near(b.x + b.w, 650)), "右对齐：右边缘都在 x=650", r.map(b => (b.x + b.w).toFixed(1)).join(","));
    await win.evaluate(() => undo());

    /* ⑤ 水平居中：中心都等于 (100+650)/2 = 375 */
    r = await runAlign("hcenter");
    ok(r.every(b => near(b.x + b.w / 2, 375)), "水平居中：中心都在 x=375", r.map(b => (b.x + b.w / 2).toFixed(1)).join(","));
    await win.evaluate(() => undo());

    /* ⑥ 顶对齐 / 底对齐 / 垂直居中 */
    r = await runAlign("top");
    ok(r.every(b => near(b.y, 100)), "顶对齐：上边缘都在 y=100", r.map(b => b.y).join(","));
    await win.evaluate(() => undo());
    r = await runAlign("bottom");
    ok(r.every(b => near(b.y + b.h, 290)), "底对齐：下边缘都在 y=290", r.map(b => (b.y + b.h).toFixed(1)).join(","));
    await win.evaluate(() => undo());
    r = await runAlign("vcenter");
    ok(r.every(b => near(b.y + b.h / 2, 195)), "垂直居中：中心都在 y=195", r.map(b => (b.y + b.h / 2).toFixed(1)).join(","));
    await win.evaluate(() => undo());

    /* ⑦ 水平等距：两端不动，中间间距相等（间隙 = (550 - 270)/2 = 140） */
    r = await runAlign("hdist");
    const hs = r.slice().sort((a, b) => a.x - b.x);
    const g1 = hs[1].x - (hs[0].x + hs[0].w), g2 = hs[2].x - (hs[1].x + hs[1].w);
    ok(near(g1, g2, 1) && g1 > 0, "水平等距：相邻间隙相等", "g1=" + g1.toFixed(1) + " g2=" + g2.toFixed(1));
    ok(near(hs[0].x, 100) && near(hs[2].x + hs[2].w, 650), "水平等距：两端对象不动", hs.map(b => b.x.toFixed(1)).join(","));
    await win.evaluate(() => undo());

    /* ⑧ 垂直等距（先把高度改小，否则 250 > 190 本来就没空间，等距会正确地拒绝） */
    await win.evaluate(() => { S.objs[0].h = 20; S.objs[2].h = 30; bumpScene(); draw(); });
    r = await runAlign("vdist");
    const vs = r.slice().sort((a, b) => a.y - b.y);
    const v1 = vs[1].y - (vs[0].y + vs[0].h), v2 = vs[2].y - (vs[1].y + vs[1].h);
    ok(near(v1, v2, 1), "垂直等距：相邻间隙相等", "v1=" + v1.toFixed(1) + " v2=" + v2.toFixed(1));
    await win.evaluate(() => undo());

    /* ⑨ 笔画：对齐时 points 与 eraseMask 必须同步平移 */
    const strokeRes = await win.evaluate(async () => {
      S.objs = []; S.history = []; S.histIdx = -1; pushHist();
      const st = { type: "stroke", points: [{ x: 300, y: 300, p: .6 }, { x: 360, y: 300, p: .6 }, { x: 420, y: 300, p: .6 }], color: "#1f1f1f", width: 8, opacity: 1, z: 1, eraseMask: [{ x: 380, y: 300, r: 6 }] };
      const bx = { type: "shape", kind: "rect", x: 100, y: 500, w: 40, h: 40, color: "#000", width: 2, fill: "#fff", lineStyle: 0, opacity: 1, z: 2 };
      S.objs.push(st, bx);
      S.sel = [st, bx];
      bumpScene(); _forceFull = true; draw(); updateSelBox();
      const b0 = objBounds(st);
      window.__maskX0 = st.eraseMask[0].x; window.__ptX0 = st.points[0].x;
      alignSel("left");
      const b1 = objBounds(st);
      return { x0: b0.x, x1: b1.x, dx: b1.x - b0.x, maskDx: st.eraseMask[0].x - window.__maskX0, ptDx: st.points[0].x - window.__ptX0 };
    });
    ok(near(strokeRes.x1, 100, 1), "笔画左对齐：包围盒左边缘对齐到基准线 x=100", "x=" + strokeRes.x1.toFixed(1));
    ok(near(strokeRes.maskDx, strokeRes.dx, 0.01), "笔画对齐时 eraseMask 同步平移（半深擦不会错位）", "maskDx=" + strokeRes.maskDx.toFixed(1) + " dx=" + strokeRes.dx.toFixed(1));

    /* ⑩ 锁定对象不参与 */
    const lockRes = await win.evaluate(async () => {
      S.objs = []; S.history = []; S.histIdx = -1; pushHist();
      const mk = (x, y, w) => ({ type: "shape", kind: "rect", x, y, w, h: 40, color: "#000", width: 2, fill: "#fff", lineStyle: 0, opacity: 1, z: Date.now() });
      const a = mk(100, 100, 60), b = mk(300, 100, 60), c = mk(500, 100, 60);
      c.locked = true;
      S.objs.push(a, b, c); S.sel = [a, b, c];
      bumpScene(); _forceFull = true; draw(); updateSelBox();
      alignSel("left");
      return { a: objBounds(a).x, b: objBounds(b).x, c: objBounds(c).x };
    });
    ok(near(lockRes.a, 100) && near(lockRes.b, 100), "锁定对象不参与时，其余对象仍按最小左边缘对齐（x=100）", JSON.stringify(lockRes));
    ok(near(lockRes.c, 500), "锁定对象原地不动", "c.x=" + lockRes.c);

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
