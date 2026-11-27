/* check-histsnap.js —— 1.4.80：撤销快照的"增量克隆"不许改变任何撤销语义
   背景：`snapObjs()` 原来每次落笔都把【整块板】逐点深拷（`points.map(p=>Object.assign({},p))`）。
   960 对象连续书写实测帧间隔 >20ms 有 39 次、`pushHist` 单笔最大 29.8ms；2000 对象时
   单笔 26ms（最大 51ms）—— 用户感知就是"连续画线突然卡一下，画完的线条过一会才出来"。
   改成增量后（上一份快照里那份 points 克隆可以继续用），单笔降到 0.6ms / 7.4ms。
   本套就是那次改动的守门员，四件事必须钉死：
     ① 基本撤销/重做
     ② 【就地改写】也必须被认出来：旋转/缩放走的是 `o.points.forEach(q=>{q.x=…;q.y=…})`，
        数组引用一点没变 —— 只比引用就会把旋转后的快照错认成"没变"，撤销回不到旋转前
     ③ 没变的对象必须真的共享克隆（否则改动会悄悄退回深拷，收益归零）
     ④ 落笔快照的开销上限（2000 对象 < 8ms），防止以后有人加一行"顺手深拷"
   用法：node verify/check-histsnap.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9733;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

const R = (v) => Math.round(v * 1000) / 1000;
const ptsOf = (o) => (o && o.points ? o.points.map(q => [R(q.x), R(q.y)]) : null);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-histsnap-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  let browser;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);
    await win.evaluate(() => goCanvas()); await sleep(500);

    /* ---------- ① 基本撤销 / 重做 ---------- */
    const a1 = await win.evaluate(() => {
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.grid = "none"; S.bg = "#ffffff";
      S.history = []; S.histIdx = -1; _snapPrev = null;
      pushHist();
      const mk = (dy) => {
        const pts = [];
        for (let i = 0; i < 20; i++) pts.push({ x: 100 + i * 12, y: dy + Math.sin(i / 3) * 10, p: 0.5 });
        return { type: "stroke", points: pts, width: 3, color: "#1f1f1f", opacity: 1, pressureMode: true, taperOn: true, z: Date.now() + dy };
      };
      commit(() => { S.objs.push(mk(100)); });
      commit(() => { S.objs.push(mk(300)); });
      commit(() => { S.objs.push(mk(500)); });
      bumpScene(); _forceFull = true; draw();
      const n3 = S.objs.length;
      undo();
      const n2 = S.objs.length;
      const keep = S.objs.map(o => o.points.length);
      redo();
      return { n3, n2, keep, nBack: S.objs.length, idx: S.histIdx };
    });
    ok(a1.n3 === 3 && a1.n2 === 2, "① 连画三笔，撤销一次只剩两笔", a1.n3 + " → " + a1.n2);
    ok(a1.keep.every(n => n === 20), "① 撤销后留下来的对象点数是完好的", a1.keep.join("/"));
    ok(a1.nBack === 3, "① 重做回到三笔", a1.nBack + " 笔");

    /* ---------- ② 就地旋转：数组引用没变，内容变了 ---------- */
    const a2 = await win.evaluate(() => {
      S.objs = []; S.sel = []; S.history = []; S.histIdx = -1; _snapPrev = null;
      const pts = [];
      for (let i = 0; i < 30; i++) pts.push({ x: 400 + i * 9, y: 300 + Math.sin(i / 4) * 30, p: 0.5 });
      S.objs.push({ type: "stroke", points: pts, width: 3, color: "#1f1f1f", opacity: 1, pressureMode: true, taperOn: true, z: 1 });
      pushHist();
      const arr0 = S.objs[0].points;
      const before = S.objs[0].points.map(q => [+q.x.toFixed(3), +q.y.toFixed(3)]);
      /* 与程序里 Alt+方向键那套完全一致的"就地旋转" */
      commit(() => {
        const o = S.objs[0], b = objBounds(o), cx = b.x + b.w / 2, cy = b.y + b.h / 2;
        o.points.forEach(q => { const dx = q.x - cx, dy = q.y - cy; q.x = cx - dy; q.y = cy + dx; });
      });
      const arrSame = (S.objs[0].points === arr0);       /* 数组还是那一个：引用判据必然失效 */
      const rotated = S.objs[0].points.map(q => [+q.x.toFixed(3), +q.y.toFixed(3)]);
      const histDiff = S.history[S.histIdx][0].points !== S.history[S.histIdx - 1][0].points;
      undo();
      const back = S.objs[0].points.map(q => [+q.x.toFixed(3), +q.y.toFixed(3)]);
      redo();
      const again = S.objs[0].points.map(q => [+q.x.toFixed(3), +q.y.toFixed(3)]);
      return { arrSame, before, rotated, back, again, histDiff };
    });
    ok(a2.arrSame === true, "② 旋转确实是【就地】改写（数组引用不变）—— 只比引用必错", a2.arrSame);
    ok(!same(a2.before, a2.rotated), "② 旋转真的改了坐标", a2.before[0] + " → " + a2.rotated[0]);
    ok(a2.histDiff === true, "② 内容变了就必须重新克隆 points（快照之间不能共享）", a2.histDiff);
    ok(same(a2.back, a2.before), "② 撤销回到旋转前坐标", JSON.stringify(a2.back[0]));
    ok(same(a2.again, a2.rotated), "② 重做回到旋转后坐标", JSON.stringify(a2.again[0]));

    /* ---------- ③ 就地缩放 ---------- */
    const a3 = await win.evaluate(() => {
      S.objs = []; S.sel = []; S.history = []; S.histIdx = -1; _snapPrev = null;
      const pts = [];
      for (let i = 0; i < 24; i++) pts.push({ x: 200 + i * 11, y: 500 + Math.cos(i / 5) * 24, p: 0.5 });
      S.objs.push({ type: "stroke", points: pts, width: 3, color: "#1f1f1f", opacity: 1, pressureMode: true, taperOn: true, z: 1 });
      pushHist();
      const before = S.objs[0].points.map(q => [+q.x.toFixed(3), +q.y.toFixed(3)]);
      commit(() => {
        const o = S.objs[0], b = objBounds(o), cx = b.x + b.w / 2, cy = b.y + b.h / 2, k = 1.6;
        o.points.forEach(q => { q.x = cx + (q.x - cx) * k; q.y = cy + (q.y - cy) * k; });
        o.width = o.width * k;
      });
      const scaled = S.objs[0].points.map(q => [+q.x.toFixed(3), +q.y.toFixed(3)]);
      undo();
      const back = S.objs[0].points.map(q => [+q.x.toFixed(3), +q.y.toFixed(3)]);
      return { before, scaled, back, w: S.objs[0].width };
    });
    ok(!same(a3.before, a3.scaled), "③ 缩放改了坐标", a3.before[0] + " → " + a3.scaled[0]);
    ok(same(a3.back, a3.before), "③ 撤销回到缩放前坐标", JSON.stringify(a3.back[0]));
    ok(Math.abs(a3.w - 3) < 1e-6, "③ 撤销同时恢复笔宽", a3.w);

    /* ---------- ④ 没改的对象必须真的共享（增量生效的守门员） ---------- */
    const a4 = await win.evaluate(() => {
      S.objs = []; S.sel = []; S.history = []; S.histIdx = -1; _snapPrev = null;
      const mk = (y) => {
        const pts = [];
        for (let i = 0; i < 18; i++) pts.push({ x: 100 + i * 10, y, p: 0.5 });
        return { type: "stroke", points: pts, width: 3, color: "#1f1f1f", opacity: 1, pressureMode: true, taperOn: true, z: Date.now() };
      };
      S.objs.push(mk(100)); pushHist();
      S.objs.push(mk(200)); pushHist();
      const i1 = S.histIdx;
      const shared = S.history[i1][0].points === S.history[i1 - 1][0].points;
      const diffObj = S.history[i1][0].points !== S.history[i1][1].points;   /* 第二个对象是这次新增的 */
      /* 共享还不许影响正确性：把活对象就地改完再撤销/重做，两条快照各归各位 */
      commit(() => { const o = S.objs[0]; o.points.forEach(q => { q.y += 60; }); });
      const mutated = S.objs[0].points[0].y;              /* 应为 160 */
      const newest = S.history[S.histIdx][0].points[0].y; /* 新快照记的是 160 */
      undo();
      const afterUndo1 = S.objs[0].points[0].y;           /* 回到 100 */
      const oldEntry = S.history[S.histIdx][0].points[0].y; /* 旧快照里那一条还是 100（没被污染） */
      const olderEntry = S.history[0][0].points[0].y;      /* 更早那条也是 100 */
      redo();
      const afterRedo = S.objs[0].points[0].y;             /* 又是 160 */
      return { shared, diffObj, mutated, newest, afterUndo1, oldEntry, olderEntry, afterRedo };
    });
    ok(a4.shared === true, "④ 没动过的对象在两条快照之间共享同一份克隆（增量生效）", a4.shared);
    ok(a4.diffObj === true, "④ 新增对象是新克隆的，不与前一条快照共享", a4.diffObj);
    ok(Math.abs(a4.mutated - 160) < 1e-6 && Math.abs(a4.newest - 160) < 1e-6,
      "④ 就地改 +60：活对象与新快照都是 160", a4.mutated + " / " + a4.newest);
    ok(Math.abs(a4.afterUndo1 - 100) < 1e-6, "④ 撤销一次回到 100", a4.afterUndo1);
    ok(Math.abs(a4.oldEntry - 100) < 1e-6 && Math.abs(a4.olderEntry - 100) < 1e-6,
      "④ 共享的那份克隆没被就地改污染（两条旧快照都还是 100）", a4.oldEntry + " / " + a4.olderEntry);
    ok(Math.abs(a4.afterRedo - 160) < 1e-6, "④ 重做回到 160", a4.afterRedo);

    /* ---------- ⑤ 点数缓存 & 落笔开销上限 ---------- */
    const a5 = await win.evaluate(() => {
      S.objs = []; S.sel = []; S.history = []; S.histIdx = -1; _snapPrev = null;
      let z = 1;
      for (let r = 0; r < 100; r++) for (let c = 0; c < 20; c++) {
        const pts = [];
        for (let i = 0; i < 46; i++) pts.push({ x: 60 + c * 62 + i * 5, y: 70 + r * 74 + Math.sin(i / 5 + c) * 12, p: 0.5 });
        S.objs.push({ type: "stroke", points: pts, width: 3, color: "#1f1f1f", opacity: 1, pressureMode: true, taperOn: true, z: z++ });
      }
      pushHist();
      const real = S.objs.reduce((a, o) => a + o.points.length, 0);
      const cached = histPointsOf(S.history[S.histIdx]);
      /* 稳态：每次落笔 = 加一笔，量三次取中位 */
      const mk = () => {
        const pts = [];
        for (let i = 0; i < 46; i++) pts.push({ x: 900 + i * 4, y: 1200 + Math.sin(i / 5) * 9, p: 0.5 });
        return { type: "stroke", points: pts, width: 3, color: "#1f1f1f", opacity: 1, pressureMode: true, taperOn: true, z: 9999 };
      };
      const t = [];
      for (let k = 0; k < 5; k++) {
        const a = performance.now();
        commit(() => { S.objs.push(mk()); });
        t.push(performance.now() - a);
      }
      t.sort((x, y) => x - y);
      const cold = (() => { _snapPrev = null; const a = performance.now(); snapObjs(); return performance.now() - a; })();
      return { objs: S.objs.length, real, cached, med: t[2], max: t[4], cold };
    });
    ok(a5.cached === a5.real, "⑤ 快照点数缓存与实际点数一致", a5.cached + " / " + a5.real);
    ok(a5.med < 8, "⑤ 2000 对象下每次落笔的快照开销 < 8ms（含 commit 全链路）", a5.med.toFixed(2) + "ms");
    ok(a5.cold < 60, "⑤ 冷路径（没有上一份快照）也不失控 < 60ms", a5.cold.toFixed(1) + "ms");
    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    process.exitCode = fail ? 1 : 0;
  } catch (e) { console.error("ERR", e && e.message); process.exitCode = 1; }
  finally { if (browser) await browser.close().catch(() => { }); proc.kill(); }
})();
