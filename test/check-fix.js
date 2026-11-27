/* 2026-10-31 修复验证：橡皮擦卡顿 / 线条折线化 / SVG 导入失败(存储配额)
   全部在真实 Electron + CDP 里跑，不依赖任何 mock。 */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9345;
const sleep = ms => new Promise(r => setTimeout(r, ms));

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log((pass ? "  PASS  " : "  FAIL  ") + name + (detail ? "   [" + detail + "]" : ""));
}

async function waitCDP() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) {}
    await sleep(400);
  }
  throw new Error("CDP 端口未就绪");
}

(async () => {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const ud = path.join(require("os").tmpdir(), "wbv-fix-" + process.pid);
  try { fs.rmSync(ud, { recursive: true, force: true }); } catch (e) {}
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--user-data-dir=" + ud], { stdio: "ignore", env });

  let ok = true;
  try {
    const ver = await waitCDP();
    console.log("CDP:", ver.Browser);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    let win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    if (!win) { await sleep(1500); win = ctx.pages()[0]; }
    await win.waitForLoadState("domcontentloaded");
    await sleep(2000);

    /* 收集运行期错误 */
    const errs = [];
    win.on("pageerror", e => errs.push("pageerror: " + e.message));
    win.on("console", m => { if (m.type() === "error") errs.push("console: " + m.text()); });

    /* ---------- 1. 基础启动 ---------- */
    const boot = await win.evaluate(async () => {
      S.renderMode = "webgl2"; wbGL.mode = "webgl2";
      try { wbGL.init(); } catch (e) { }
      await new Promise(r => setTimeout(r, 300));
      return {
        glOk: wbGL.ok, glActive: wbGL.active(), glCtx: wbGL.gl === null,
        mode: S.renderMode, probe: wbGL.probe().renderer || "",
        hasPersist: typeof persistBoardsIdb === "function",
        hasSnap: typeof snapObjs === "function", hasHydrate: typeof hydrateBoardImages === "function"
      };
    });
    /* 1.4.41：wbgl.js 从绘制层删成 GPU 型号探针。原来这条是"GL 后端可用"，
       现在反过来守"就算请求 webgl2 也不接管绘制"。 */
    check("GL 绘制层已删除（请求 webgl2 也不接管，只剩型号探针）",
      boot.glOk === false && boot.glActive === false && boot.glCtx === true,
      `ok=${boot.glOk} active=${boot.glActive} gl=null:${boot.glCtx} 型号=${boot.probe || "?"}`);
    check("存储新函数已就位", boot.hasPersist && boot.hasSnap && boot.hasHydrate);

    /* ---------- 2. 快照性能：结构共享克隆 vs JSON 深拷贝 ---------- */
    const snapPerf = await win.evaluate(() => {
      const D = window.devicePixelRatio || 1;
      cvW = 1200; cvH = 800; cv.width = Math.round(cvW * D); cv.height = Math.round(cvH * D);
      S.objs.length = 0;
      /* 造 400 条笔画（每 240 点）+ 20 个 svgpath + 1 张 300KB 图片 */
      for (let k = 0; k < 400; k++) {
        const p = [];
        for (let i = 0; i < 240; i++) p.push({ x: i * 3 + k, y: Math.sin(i / 5) * 40 + k, p: 0.5, t: i });
        S.objs.push({ type: "stroke", points: p, width: 4, color: "#1f1f1f", opacity: 1, z: k });
      }
      for (let k = 0; k < 20; k++) {
        S.objs.push({ type: "svgpath", d: "M0 0 C 10 20, 40 30, 60 0 S 110 -20, 140 0 Z", fill: "#333", stroke: null, sw: 1,
          op: 1, m: [1, 0, 0, 1, k * 10, k * 5], z: 900 + k, x: 0, y: 0, w: 140, h: 40, fr: "nonzero" });
      }
      const big = "data:image/png;base64," + "A".repeat(300000);
      S.objs.push({ type: "image", x: 0, y: 0, w: 400, h: 300, dataUrl: big, z: 1000, imgLoaded: false });

      const bench = (fn, n) => { const t0 = performance.now(); for (let i = 0; i < n; i++) fn(); return (performance.now() - t0) / n; };
      const jsonMs = bench(() => JSON.parse(JSON.stringify(S.objs, serReplacer)), 3);
      const snapMs = bench(() => snapObjs(), 3);
      const oldErase = bench(() => JSON.parse(JSON.stringify(S.objs)), 3);
      return { jsonMs: +jsonMs.toFixed(2), snapMs: +snapMs.toFixed(2), oldEraseMs: +oldErase.toFixed(2), n: S.objs.length };
    });
    console.log("    对象数=" + snapPerf.n + "  JSON深拷贝=" + snapPerf.jsonMs + "ms  结构共享快照=" + snapPerf.snapMs + "ms");
    check("历史快照提速 ≥5x", snapPerf.snapMs * 5 < snapPerf.jsonMs, snapPerf.snapMs + "ms vs " + snapPerf.jsonMs + "ms");

    /* ---------- 3. 橡皮擦实时擦除耗时 ---------- */
    const erasePerf = await win.evaluate(() => {
      S.objs.length = 0;
      /* 真实板面：60 条手写笔画，每笔约 120 个采样点（写满一屏的量级） */
      for (let k = 0; k < 60; k++) {
        const p = [];
        for (let i = 0; i < 120; i++) p.push({ x: 40 + i * 7, y: 60 + k * 9 + Math.sin(i / 4) * 6, p: 0.5 });
        const o = { type: "stroke", points: p, width: 5, color: "#1f1f1f", opacity: 1, z: k };
        computeStrokeBounds(o);
        S.objs.push(o);
      }
      const t0 = performance.now();
      const downMs = performance.now();      /* 快照已改为 slice()，这里量 down 的等价成本 */
      const snap = S.objs.slice();
      const snapCost = performance.now() - downMs;
      let total = 0;
      for (let k = 0; k < 40; k++) {
        const x = 60 + k * 24;
        const seg = [{ x, y: 300 }, { x: x + 2, y: 301 }];
        const t = performance.now();
        eraseLive(seg, 12);
        total += performance.now() - t;
        draw(true);
      }
      return { perMove: +(total / 40).toFixed(2), snapCost: +snapCost.toFixed(3), objs: S.objs.length };
    });
    console.log("    60 笔 × 40 次擦除移动：" + erasePerf.perMove + " ms/move（含 draw），按下快照 " + erasePerf.snapCost + "ms，擦后对象 " + erasePerf.objs);
    check("橡皮擦单次移动 < 8ms", erasePerf.perMove < 8, erasePerf.perMove + "ms");

    /* ---------- 4. 放大后是否折线化（1.4.41：改守 Canvas2D 贝塞尔口径） ----------
       这一段原本量的是 GL 条带采样密度（要求 zoom 8 比 zoom 1 顶点数 ≥2x）。
       1.4.41 删掉 GL 绘制层之后，墨迹只剩 wbInk 的三次贝塞尔轮廓 + Path2D 缓存，
       精度来自"解析曲线"而不是"加密采样点" —— 所以判据反过来：
       轮廓段数与 Path2D 缓存【不随倍率变化】（同一份世界坐标几何，
       缩放只改变换矩阵）。任何"靠加密采样点补精度"的复活都会让 n8 ≠ n1。 */
    const tess = await win.evaluate(() => {
      S.objs.length = 0;
      const p = [];
      for (let i = 0; i < 30; i++) p.push({ x: 100 + i * 20, y: 300 + Math.sin(i / 3) * 40, p: 0.5 });
      const o = { type: "stroke", points: p, width: 6, color: "#1f1f1f", opacity: 1, z: 1 };
      S.objs.push(o);
      S.zoom = 1; S.pan = { x: 0, y: 0 }; draw();
      const ol1 = wbInk.cached(o);
      const n1 = ol1 && ol1.segs ? ol1.segs.length : -1;
      const p1 = o._inkPath, k1 = o._inkKey;
      S.zoom = 8; draw();
      const ol8 = wbInk.cached(o);
      const n8 = ol8 && ol8.segs ? ol8.segs.length : -1;
      /* 轮廓段必须都是三次贝塞尔（cubic 标记），不是折线 */
      const seg0 = ol1 && ol1.segs && ol1.segs[0] ? Object.keys(ol1.segs[0]).join(",") : "";
      return {
        n1, n8,
        isPath2D: p1 instanceof Path2D,
        pathSame: p1 === o._inkPath,          /* 换了倍率不重建 Path2D */
        keySame: k1 === o._inkKey,
        seg0
      };
    });
    console.log("    轮廓段 zoom1=" + tess.n1 + " zoom8=" + tess.n8 +
      "   Path2D=" + tess.isPath2D + "  同一实例=" + tess.pathSame + "  段结构=" + tess.seg0);
    check("墨迹轮廓走贝塞尔（Path2D，不随倍率加密采样点）",
      tess.n1 > 0 && tess.n1 === tess.n8, `zoom1 ${tess.n1} 段 / zoom8 ${tess.n8} 段`);
    check("换倍率不重建 Path2D（缩放只改变换矩阵）",
      tess.isPath2D === true && tess.pathSame === true && tess.keySame === true,
      `Path2D=${tess.isPath2D} 同实例=${tess.pathSame} key同=${tess.keySame}`);

    /* ---------- 5. 存储：写 IDB、清 localStorage 大键 ---------- */
    const store = await win.evaluate(async () => {
      S.objs.length = 0;
      S.page = "canvas";
      S.boardId = "test-" + Date.now();
      S.boards = [{ id: S.boardId, objs: [], name: "验证板", updated: Date.now(), thumb: null }];
      for (let k = 0; k < 50; k++) {
        const p = [];
        for (let i = 0; i < 40; i++) p.push({ x: i * 6, y: k * 8, p: 0.5 });
        S.objs.push({ type: "stroke", points: p, width: 4, color: "#123456", opacity: 1, z: k });
      }
      const big = "data:image/png;base64," + "B".repeat(400000);
      S.objs.push({ type: "image", x: 10, y: 10, w: 200, h: 150, dataUrl: big, z: 99, imgLoaded: false });
      saveAll();
      await new Promise(r => setTimeout(r, 2500));
      const recs = await idbAllRecs("boards").catch(() => []);
      const meta = await idbMetaGet("index").catch(() => null);
      const ls = localStorage.getItem("wbc.boards.v1");
      const lsLen = ls ? ls.length : 0;
      const rec = recs.find(r => r.id === S.boardId);
      const parsed = rec ? JSON.parse(rec.json) : null;
      const img = parsed ? (parsed.objs || []).find(o => o.type === "image") : null;
      const keys = await idbAllKeys().catch(() => []);
      return {
        recs: recs.length, meta: !!(meta && meta.ids), lsLen,
        hasBoard: !!parsed, objsN: parsed ? parsed.objs.length : -1,
        imgHasKey: !!(img && img.idbKey), imgHasDataUrl: !!(img && img.dataUrl),
        imgStoreN: keys.length
      };
    });
    console.log("    IDB 板记录=" + store.recs + "  索引=" + store.meta + "  localStorage 键长=" + store.lsLen +
      "  图片idbKey=" + store.imgHasKey + "  图片dataUrl留存=" + store.imgHasDataUrl + "  images库=" + store.imgStoreN);
    check("板数据写入 IndexedDB", store.hasBoard && store.objsN > 0, "objs=" + store.objsN);
    check("图片拆到 images store 去重", store.imgHasKey === true);
    check("板 JSON 不再携带 base64", store.imgHasDataUrl === false);
    check("localStorage 大键已清理", store.lsLen === 0, "len=" + store.lsLen);

    /* ---------- 6. 重载后能读回（含图片引用） ---------- */
    /* 不刷新页面：CDP 下 reload 会卡在导航等待。
       改为把内存清空后从 IDB 读——数据若不在 IDB 就必然读不到，等价验证持久化。 */
    await win.evaluate(() => { S.boards = []; S.objs = []; });
    await sleep(200);
    const reload = await win.evaluate(async () => {
      const list = await loadBoardsFromIdb().catch(() => []);
      const b = list.find(x => (x.objs || []).some(o => o.type === "image"));
      const img = b ? b.objs.find(o => o.type === "image") : null;
      const got = img ? await idbGet(img.idbKey).catch(() => null) : null;
      return { boards: list.length, hasImg: !!img, url: got ? got.length : 0, hasStrokes: b ? b.objs.filter(o => o.type === "stroke").length : 0 };
    });
    console.log("    重载后板数=" + reload.boards + " 笔画=" + reload.hasStrokes + " 图片 dataUrl 长度=" + reload.url);
    check("重载后板与内容完整", reload.boards > 0 && reload.hasStrokes > 0);
    check("重载后图片可从 IDB 取回", reload.hasImg && reload.url > 1000);

    /* ---------- 7. SVG 导入 ---------- */
    const svg = await win.evaluate(async () => {
      S.objs.length = 0; S.boards = [];
      const src = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120" width="200" height="120">
        <rect x="10" y="10" width="80" height="50" rx="8" fill="#eef" stroke="#2255cc" stroke-width="3"/>
        <circle cx="150" cy="60" r="30" fill="none" stroke="#cc2255" stroke-width="4"/>
        <path d="M20 100 C 60 60, 120 140, 180 100" fill="none" stroke="#1f1f1f" stroke-width="3"/>
        <text>不支持</text>
      </svg>`;
      const before = S.objs.length;
      await importSVG(src, "t.svg");
      await new Promise(r => setTimeout(r, 400));
      const types = {};
      S.objs.forEach(o => types[o.type] = (types[o.type] || 0) + 1);
      return { n: S.objs.length, types: JSON.stringify(types), before };
    });
    console.log("    导入结果：对象=" + svg.n + " 类型=" + svg.types);
    check("SVG 导入产生可编辑对象", svg.n >= 3, svg.n + " 个");

    /* ---------- 8. 无运行期异常 ---------- */
    check("无未捕获页面错误", errs.length === 0, errs.slice(0, 3).join(" | "));

    ok = results.every(r => r.pass);
    console.log("\n==== " + results.filter(r => r.pass).length + "/" + results.length + " 项通过 ====");
    if (!ok) results.filter(r => !r.pass).forEach(r => console.log("  未通过: " + r.name + "  " + (r.detail || "")));
  } catch (e) {
    console.error("验证异常:", e.message);
    ok = false;
  } finally {
    try { proc.kill(); } catch (e) {}
    setTimeout(() => process.exit(ok ? 0 : 1), 400);
  }
})();
