/* check-dirtysave.js —— 保存只写"变过的板"（1.4.35）
   为什么必须做：旧 persistBoardsIdb 每次保存都重写【全部板】。实测 20 块板 × 200 笔
   一次全量写 216~323ms，而自动保存每 1.5 秒就触发一次 —— 用户感受是
   "连续写字必卡，笔画写完一秒左右才跟上"（保存正好压在最后一次落笔之后）。
   现在按板指纹（updated / 对象数 / 名字 / 背景 / 网格 / 缩略图长度 / viewFit）判断，
   只写变过的板；图片 key 落过一次就不再重写；索引只在 id 表变化时写。
   断言：
     ① 首次全量：N 块板 → boardToJsonAsync 调用 N 次
     ② 无改动再保存：0 次序列化（以前是 N 次）
     ③ 只改一块 → 只序列化那 1 块
     ④ 缩略图变了 → 那块板会被重写
     ⑤ 新增板 → 写 1 块 + 更新索引
     ⑥ 删除板 → 写 deleted 记录 + 更新索引
     ⑦ 同一张图不重复写入 images store
     ⑧ 只写脏板之后，全部板仍能完整读回（对象数逐块一致）
     ⑨ 每 30 次保存强制全量兜底（_sigAllDirty 会被置起）
   用法：node verify/check-dirtysave.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9788);
const UD = path.join(require("os").tmpdir(), "wbv-dirtysave-" + process.pid + "-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 90; i++) {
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

const SETUP = async () => {
  const NB = 8, PER = 60;
  /* 统计钩子：数"真正序列化了几块板""真正写了几条记录" */
  window.__cnt = { ser: 0, put: 0, putBoards: 0, putImages: 0, putMeta: 0, serIds: [] };
  const _b2j = boardToJsonAsync;
  window.boardToJsonAsync = function (b) { __cnt.ser++; __cnt.serIds.push(b && b.id); return _b2j.apply(this, arguments); };
  const _put = idbPutRec;
  window.idbPutRec = function (store, rec) {
    __cnt.put++;
    if (store === IDB_STORE) __cnt.putImages++;
    else if (store === IDB_BOARDS) __cnt.putBoards++;
    else if (store === IDB_META) __cnt.putMeta++;
    return _put.apply(this, arguments);
  };
  window.__reset = () => { __cnt.ser = 0; __cnt.put = 0; __cnt.putBoards = 0; __cnt.putImages = 0; __cnt.putMeta = 0; __cnt.serIds = []; };

  const mk = k => {
    const objs = [];
    for (let i = 0; i < PER; i++) {
      const pts = [];
      for (let j = 0; j < 20; j++) pts.push({ x: 20 + (i % 20) * 50 + j * 2, y: 30 + (i % 12) * 40 + Math.sin(j / 3) * 5, p: 0.5 });
      objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.5, opacity: 1, z: i + 1 });
    }
    /* 每块板都带同一张图 → 用来验证"图片不重复写入" */
    objs.push({ type: "image", x: 400, y: 400, w: 60, h: 60, dataUrl: window.__IMG, z: 9999 });
    return objs;
  };
  const c = document.createElement("canvas"); c.width = 64; c.height = 64;
  const x = c.getContext("2d"); x.fillStyle = "#123456"; x.fillRect(0, 0, 64, 64);
  window.__IMG = c.toDataURL("image/png");

  S.boards.length = 0; S.boardId = null;
  for (let k = 0; k < NB; k++) S.boards.push({ id: "ds-" + k, name: "板 " + k, objs: mk(k), bg: "#f3f3f0", grid: "none", updated: 1, thumb: null });
  S.objs = S.boards[0].objs.slice(); S.page = "canvas"; S.boardId = "ds-0";
  return { nb: NB, per: PER };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser, win;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    const cfg = await win.evaluate(SETUP);

    /* ① 首次全量 */
    const full = await win.evaluate(async () => {
      _sigAllDirty = true; __reset();
      const t0 = performance.now();
      await persistBoardsIdb();
      return { ms: +(performance.now() - t0).toFixed(1), ser: __cnt.ser, put: __cnt.put, img: __cnt.putImages };
    });
    ok(full.ser === cfg.nb, "① 首次全量：每块板都序列化一次", `${full.ser}/${cfg.nb} 块，${full.ms}ms，写入 ${full.put} 条`);

    /* ② 无改动 */
    const none = await win.evaluate(async () => {
      __reset();
      const t0 = performance.now();
      await persistBoardsIdb();
      return { ms: +(performance.now() - t0).toFixed(1), ser: __cnt.ser, put: __cnt.put };
    });
    ok(none.ser === 0 && none.put === 0, "② 无改动再保存：0 次序列化 / 0 次写入（旧实现是每次全量）",
      `${none.ser} 次序列化，${none.ms}ms`);

    /* ③ 只改一块 */
    const one = await win.evaluate(async () => {
      S.boards[3].updated = Date.now();
      S.boards[3].objs.push({ type: "stroke", points: [{ x: 1, y: 1, p: .5 }, { x: 40, y: 40, p: .5 }], color: "#f00", width: 2, opacity: 1, z: 9e12 });
      __reset();
      const t0 = performance.now();
      await persistBoardsIdb();
      return { ms: +(performance.now() - t0).toFixed(1), ser: __cnt.ser, ids: __cnt.serIds.slice() };
    });
    ok(one.ser === 1 && one.ids[0] === "ds-3", "③ 只改一块 → 只序列化那一块", `${one.ser} 块（${one.ids.join(",")}），${one.ms}ms`);

    /* ④ 缩略图变化 */
    const thumb = await win.evaluate(async () => {
      S.boards[5].thumb = "x".repeat(3000); S.boards[5].updated = Date.now();
      __reset(); await persistBoardsIdb();
      return { ser: __cnt.ser, ids: __cnt.serIds.slice() };
    });
    ok(thumb.ser === 1 && thumb.ids[0] === "ds-5", "④ 缩略图变了 → 只重写那一块", thumb.ids.join(","));

    /* ⑤ 新增板 */
    const add = await win.evaluate(async () => {
      S.boards.push({ id: "ds-new", name: "新板", objs: [{ type: "stroke", points: [{ x: 1, y: 1, p: .5 }, { x: 9, y: 9, p: .5 }], color: "#000", width: 2, opacity: 1, z: 1 }], bg: "#fff", grid: "none", updated: Date.now(), thumb: null });
      __reset(); await persistBoardsIdb();
      const meta = await idbMetaGet("index");
      return { ser: __cnt.ser, ids: __cnt.serIds.slice(), metaIds: meta ? meta.ids.length : -1 };
    });
    ok(add.ser === 1 && add.ids[0] === "ds-new" && add.metaIds === cfg.nb + 1,
      "⑤ 新增板：只写新板 + 索引 id 表更新", `${add.ser} 块，index ${add.metaIds} 条`);

    /* ⑥ 删除板 */
    const del = await win.evaluate(async () => {
      const i = S.boards.findIndex(b => b.id === "ds-2");
      S.boards.splice(i, 1);
      __reset(); await persistBoardsIdb();
      const recs = await idbAllRecs(IDB_BOARDS);
      const dead = recs.find(r => r && r.id === "ds-2");
      const meta = await idbMetaGet("index");
      return { ser: __cnt.ser, deleted: !!(dead && dead.deleted), metaIds: meta ? meta.ids.length : -1, hasDs2: !!(meta && meta.ids.indexOf("ds-2") >= 0) };
    });
    ok(del.deleted && !del.hasDs2 && del.metaIds === cfg.nb, "⑥ 删除板：写 deleted 记录 + 索引里摘掉",
      `deleted=${del.deleted} index ${del.metaIds} 条`);

    /* ⑦ 图片不重复写 */
    const imgs = await win.evaluate(async () => {
      /* 前面已经写过一次图；再全量两次，看 images store 的写入次数 */
      _sigAllDirty = true; __reset(); await persistBoardsIdb();
      const a = __cnt.putImages;
      _sigAllDirty = true; __reset(); await persistBoardsIdb();
      const b = __cnt.putImages;
      const all = await idbAllKeys();
      const keys = await idbAllRecs(IDB_STORE);
      return { a, b, store: keys.length, keys: all.length };
    });
    ok(imgs.a === 0 && imgs.b === 0 && imgs.store === 1,
      "⑦ 同一张图只写一次（后续保存跳过已落盘的 key）", `第2次 ${imgs.a} 次写入 / 第3次 ${imgs.b} 次，store 里 ${imgs.store} 张`);

    /* ⑧ 完整性 */
    const integ = await win.evaluate(async () => {
      saveAll(true);
      await new Promise(r => setTimeout(r, 800));
      const list = await loadBoardsFromIdb();
      const mem = {};
      S.boards.forEach(b => mem[b.id] = (b.objs || []).length);
      let bad = 0;
      list.forEach(b => { if (mem[b.id] !== (b.objs || []).length) bad++; });
      return { n: list.length, memN: S.boards.length, bad, sample: list.map(b => b.id + ":" + (b.objs || []).length).join(" ") };
    });
    ok(integ.n >= integ.memN - 1 && integ.bad === 0,
      "⑧ 只写脏板之后仍能完整读回（对象数逐块一致）", `读回 ${integ.n} 块 / 内存 ${integ.memN} 块 / 不一致 ${integ.bad}`);

    /* ⑨ 兜底：每 30 次保存强制全量 */
    const guard = await win.evaluate(async () => {
      _sigAllDirty = false;
      /* _saveCount 在 saveAll 里自增，这里直接模拟到 29 再存一次 */
      let hit = false;
      const objs = [];
      for (let i = 0; i < 29; i++) {
        _saveCount++;
        if (_saveCount % 30 === 0) hit = true;
      }
      const before = _sigAllDirty;
      _saveCount = 29;
      saveAll();
      await new Promise(r => setTimeout(r, 600));
      return { before, after: _sigAllDirty, hit };
    });
    ok(guard.after === true, "⑨ 每 30 次保存强制全量兜底（_sigAllDirty 被置起）", `before=${guard.before} after=${guard.after}`);

    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (e) {
    console.log("EXCEPTION " + e.message + "\n" + (e.stack || ""));
    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail + 1}`);
  } finally {
    try { await browser?.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
