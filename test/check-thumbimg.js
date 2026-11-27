/* check-thumbimg.js —— 缩略图必须画出画板里的图片（1.4.33）
   用户原话：「缩略图不渲染画板里的图片」。
   根因：genBoardThumb 只看 o.imgLoaded。重开板子时图片本体在 IndexedDB / 本地文件里，
   要等 hydrateBoardImages + ensureImg 异步回填；而缩略图（进画廊的 force 路径）先跑，
   于是把"不带图片的版面"编码进板记录 —— 之后 ensureImg 的 load 回调只做对象级小图 +
   画布重绘，没人重算板级缩略图，卡片永远是缺图那张。
   断言：
     ① 图片已加载 → 缩略图里真有图片像素
     ② 运行时缓存被剥离（img 被清、dataUrl 还在）→ 仍能画出来（走 ensureImg 的缓存）
     ③ 只剩 idbKey（真·重开）就进画廊 → 允许暂时缺图，但必须标脏（不把半成品当定稿）
     ④ 图片从 IndexedDB 回填后自动重算 → 有图且脏标记消失（不需要用户手动刷新）
     ⑤ 缺图时不许用空白版顶掉已有缩略图（旧图至少看得出内容）
     ⑥ 画廊卡片记得住板 id，补算后能就地换图
     ⑦ 多图板：两张图都进缩略图
     ⑧ 加载失败的图片在缩略图里是不可见的占位（不是整块空白，也不冒充正常图）
     ⑨ 运行时等待集合不进板 JSON
   用法：node verify/check-thumbimg.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9642;
const UD = path.join(require("os").tmpdir(), "wbv-thumbimg-" + process.pid + "-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }
function launch() {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  return spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
}

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

const INJECT = () => {
  /* 造一张纯色 PNG（不用外部文件） */
  window.__mkImg = (color, w, h) => {
    const c = document.createElement("canvas"); c.width = w || 200; c.height = h || 200;
    const x = c.getContext("2d"); x.fillStyle = color; x.fillRect(0, 0, c.width, c.height);
    return c.toDataURL("image/png");
  };
  /* 数一张 dataURL 里的像素分类：品红 / 绿 / 浅灰占位 / 非白 */
  window.__px = (url) => new Promise(res => {
    if (!url) return res({ none: true });
    const ig = new Image();
    ig.onload = () => {
      const c = document.createElement("canvas"); c.width = ig.width; c.height = ig.height;
      const x = c.getContext("2d"); x.drawImage(ig, 0, 0);
      const d = x.getImageData(0, 0, c.width, c.height).data;
      let mag = 0, grn = 0, grey = 0, nonWhite = 0;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2];
        if (r > 150 && g < 120 && b > 150) mag++;
        if (r < 120 && g > 150 && b < 120) grn++;
        if (Math.abs(r - 236) < 12 && Math.abs(g - 236) < 12 && Math.abs(b - 236) < 12) grey++;
        if (r < 240 || g < 240 || b < 240) nonWhite++;
      }
      res({ w: c.width, h: c.height, mag, grn, grey, nonWhite });
    };
    ig.onerror = () => res({ err: true });
    ig.src = url;
  });
  /* 往当前板里放一张图片对象（与真实插入路径同样的字段） */
  window.__putImg = (dataUrl, x, y) => {
    const im = new Image();
    const o = { type: "image", x: x || 100, y: y || 100, w: 200, h: 200, dataUrl, img: im, imgLoaded: false, z: Date.now() };
    im.onload = () => { o.imgLoaded = true; };
    o.img.onerror = () => { o.imgLoaded = true; o.imgError = true; };
    im.src = dataUrl;
    S.objs.push(o);
    return o;
  };
  /* 找到当前板（新板第一次保存前不在 S.boards 里） */
  window.__board = () => S.boards.find(x => x.id === S.boardId) || S.boards[0];
};

(async () => {
  const proc = launch();
  let browser, win;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);
    await win.evaluate(INJECT);

    console.log("① 图片已加载 → 缩略图里有图片");
    await win.evaluate(async () => {
      newBoard("缩略图图片用例");
      __putImg(__mkImg("#ff00ff", 200, 200), 100, 100);
      await new Promise(r => setTimeout(r, 500));
      await saveAll(true);
    });
    await sleep(500);
    const a = await win.evaluate(async () => { const b = __board(); return Object.assign({ stale: !!b._thumbStale }, await __px(b.thumb)); });
    ok(a.mag > 3000, "缩略图里画出了图片本身（品红像素）", `${a.mag} 个，画布 ${a.w}×${a.h}`);

    console.log("② 运行时缓存被剥离（img 被清空，dataUrl 还在）→ 仍能画出来");
    await win.evaluate(async () => {
      const b = __board(), o = S.objs[0];
      o.img = null; o.imgLoaded = false;
      refreshBoardThumb(b, true);   /* 这一刻 Image 还在解码，允许先缺图 */
    });
    await sleep(1000);              /* 等解码 + thumbImgReady 的 260ms 合并窗口 */
    const b2 = await win.evaluate(async () => { const b = __board(); return Object.assign({ stale: !!b._thumbStale }, await __px(b.thumb)); });
    ok(b2.mag > 3000, "靠 ensureImg 的重建也能画上（不依赖上一轮的 img 引用）", `${b2.mag} 个品红像素`);
    ok(b2.stale === false, "图片已恢复时不算残缺，不留下脏标记", String(b2.stale));

    console.log("③ 只剩 idbKey（真·重开）就进画廊 → 允许暂时缺图，但必须标脏");
    const c0 = await win.evaluate(async () => {
      await saveAll(true);
      const b = __board();
      const json = await boardToJsonAsync(b);
      const fresh = JSON.parse(json);
      fresh.id = "reopened-" + Date.now();   /* 模拟"画廊里另一块板"：不能蹭当前板的活对象 */
      window.__fresh = fresh;
      refreshBoardThumb(fresh, true);   /* 不等 hydrate，直接像 goList 那样强制刷 */
      return { hasDataUrl: !!fresh.objs[0].dataUrl, idbKey: !!fresh.objs[0].idbKey, stale: !!fresh._thumbStale };
    });
    ok(c0.idbKey && !c0.hasDataUrl, "重开后图片只剩 IndexedDB 引用（前置条件成立）", `idbKey=${c0.idbKey} dataUrl=${c0.hasDataUrl}`);
    ok(c0.stale === true, "缺图时明确标脏，不把半成品当定稿", String(c0.stale));

    console.log("④ 图片回填后自动重算（不需要用户手动刷新）");
    await sleep(2200);
    const c1 = await win.evaluate(async () => { const f = window.__fresh; return Object.assign({ stale: !!f._thumbStale, imgLoaded: !!f.objs[0].imgLoaded }, await __px(f.thumb)); });
    ok(c1.mag > 3000, "图片到货后缩略图自动补上了图片", `${c1.mag} 个品红像素，imgLoaded=${c1.imgLoaded}`);
    ok(c1.stale === false, "重算完成后脏标记消失", String(c1.stale));

    console.log("⑤ 缺图时不许顶掉已有缩略图");
    const d0 = await win.evaluate(async () => {
      const b = __board(), o = S.objs[0];
      const before = b.thumb;
      const beforePx = await __px(before);
      /* 把图片彻底断掉：无 img、无 dataUrl、无 idbKey → 谁都救不回来 */
      o.img = null; o.imgLoaded = false; o.dataUrl = ""; delete o.idbKey; delete o.fileKey;
      refreshBoardThumb(b, true);
      const afterPx = await __px(b.thumb);
      return { same: before === b.thumb, beforeMag: beforePx.mag, afterMag: afterPx.mag, stale: !!b._thumbStale };
    });
    ok(d0.same && d0.afterMag > 3000, "猜不出图时保留上一张缩略图（不写空白版）", `前 ${d0.beforeMag} / 后 ${d0.afterMag}`);
    ok(d0.stale === true, "仍标记为待补（图片可能下次还能读到）", String(d0.stale));

    console.log("⑥ 画廊卡片记住板 id，补算后就地换图");
    await win.evaluate(async () => {
      const o = S.objs[0];
      o.dataUrl = __mkImg("#ff00ff", 200, 200); o.img = null; o.imgLoaded = false;
      const b = __board(); refreshBoardThumb(b, true);
      goList();
    });
    await sleep(900);
    const e0 = await win.evaluate(() => {
      const cards = [...document.querySelectorAll(".board-card")];
      const withId = cards.filter(c => c.dataset && c.dataset.bid).length;
      return { cards: cards.length, withId };
    });
    ok(e0.withId >= 1, "卡片带 data-bid（补算时能定位到具体那张卡）", `${e0.withId}/${e0.cards}`);
    const e1 = await win.evaluate(async () => {
      const b = __board();
      const card = [...document.querySelectorAll(".board-card")].find(c => c.dataset && c.dataset.bid === String(b.id));
      if (!card) return { none: true };
      const im = card.querySelector(".board-thumb img");
      if (!im) return { noImg: true };
      const srcBefore = im.src;
      /* 换一张内容不同的缩略图 → refreshCardThumb 必须把卡片上的 <img> 换掉 */
      b.thumb = __mkImg("#00ff00", 120, 90);
      refreshCardThumb(b);
      return { changed: im.src !== srcBefore, nonEmpty: im.src.length > 100 };
    });
    ok(e1.changed && e1.nonEmpty, "补算后卡片 <img> 就地换图（不整页重建、不重播入场动画）", JSON.stringify(e1));

    console.log("⑦ 多图板：两张图都要进缩略图");
    await win.evaluate(async () => {
      newBoard("多图板");
      __putImg(__mkImg("#ff00ff", 200, 200), 100, 100);
      __putImg(__mkImg("#00ff00", 200, 200), 400, 100);
      await new Promise(r => setTimeout(r, 600));
      await saveAll(true);
    });
    /* 首次出现的图片要解码 → 生成时可能还没就绪，260ms 后会自动补一版（这正是 1.4.33 的机制） */
    await sleep(1400);
    const f0 = await win.evaluate(async () => {
      const b = __board();
      return Object.assign({ stale: !!b._thumbStale, n: S.objs.length }, await __px(b.thumb));
    });
    ok(f0.mag > 2000 && f0.grn > 2000, "两张图都在缩略图里（品红 + 绿）", `mag=${f0.mag} grn=${f0.grn} objs=${f0.n}`);
    ok(f0.stale === false, "全部就绪后不算残缺", String(f0.stale));

    console.log("⑧ 加载失败的图片：缩略图给可见占位，不冒充正常图");
    await win.evaluate(async () => {
      newBoard("坏图板");
      __putImg("data:image/png;base64,AAAA", 100, 100);
      await new Promise(r => setTimeout(r, 700));
      await saveAll(true);
    });
    await sleep(1400);   /* 坏图的 error 事件 + 重算窗口 */
    const g0 = await win.evaluate(async () => {
      const b = __board();
      return Object.assign({ err: !!S.objs[0].imgError, stale: !!b._thumbStale }, await __px(b.thumb));
    });
    ok(g0.err, "坏图被识别为加载失败", String(g0.err));
    ok(g0.grey > 500 && g0.mag === 0, "缩略图里画浅灰占位（看得见这里本来有张图）", `grey=${g0.grey} mag=${g0.mag}`);

    console.log("⑨ 运行时等待集合不进板 JSON");
    const h0 = await win.evaluate(async () => {
      const b = __board();
      const json = await boardToJsonAsync(b);
      return { want: json.includes("_thumbWant"), miss: json.includes("_thumbMiss"), stale: json.includes("_thumbStale") };
    });
    ok(!h0.want && !h0.miss && !h0.stale, "板 JSON 里没有运行时字段", JSON.stringify(h0));

    await browser.close();
  } catch (e) {
    console.log("ERR", e && e.stack || e);
    fail++;
  } finally { try { proc.kill(); } catch (e) { } }
  console.log(`\n合计 ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
