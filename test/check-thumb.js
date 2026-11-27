/* check-thumb.js —— 首页卡片预览图必须永远是最新版（1.4.24）
   用户原话：「首页的画布预览图好像只会显示第一次保存时的样子，后面修改这个预览图不会变，
   帮我修改这个，我要每次保存之类的预览图都会变，显示的预览图都是最新版。」
   旧实现的两个坑（本套逐一钉住）：
     · 缩略图只在 goList() 里补生成，而且写在 saveAll() 之前 → 用的是上一次保存的快照；
     · 一直在画布上写字、直接关程序 → 脏标记没人消费，落盘的一直是第一次保存那张。
   断言：
     ① 每次 saveAll 之后 thumb 都会变，且 stale 已被消费
     ② 画布页保存时就把新图写进了 IndexedDB（不需要先进画廊）
     ③ 画廊卡片上真的画出墨迹（不是空白卡）
     ④ 重开程序后卡片仍是最后那次的内容（与关闭前逐字节一致）
     ⑤ 把板擦空 → 预览图跟着变白
     ⑥ 脏标记不落盘（_thumbStale 不进 JSON）
   用法：node verify/check-thumb.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9615;
const UD = path.join(require("os").tmpdir(), "wbv-thumb-" + process.pid + "-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }
function launch() {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  return spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--user-data-dir=" + UD], { stdio: "ignore", env });
}

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

const INJECT = () => {
  window.__th = () => {
    const b = S.boardId ? S.boards.find(x => x.id === S.boardId) : S.boards[0];
    if (!b) return { none: true };
    const t = b.thumb || "";
    let h = 0; for (let i = 0; i < t.length; i += 7) h = (h * 31 + t.charCodeAt(i)) | 0;
    return { objs: (b.objs || []).length, len: t.length, hash: h, stale: !!b._thumbStale };
  };
  window.__idbThumb = async () => {
    const recs = await idbAllRecs("boards");
    const r = recs.find(x => x.json);
    if (!r) return { none: true };
    const b = JSON.parse(r.json);
    const t = b.thumb || "";
    let h = 0; for (let i = 0; i < t.length; i += 7) h = (h * 31 + t.charCodeAt(i)) | 0;
    return { len: t.length, hash: h, hasStale: "_thumbStale" in b, hasObjs: (b.objs || []).length };
  };
  window.__ink = async (x, y, n) => {
    const holder = document.getElementById("canvas-holder");
    const r = holder.getBoundingClientRect();
    const ev = (type, o) => holder.dispatchEvent(new PointerEvent(type, Object.assign({
      bubbles: true, cancelable: true, pointerId: 78, pointerType: "pen", pressure: 0.6, isPrimary: true
    }, o)));
    ev("pointerdown", { clientX: r.left + x, clientY: r.top + y, button: 0, buttons: 1 });
    for (let i = 1; i <= (n || 18); i++) ev("pointermove", { clientX: r.left + x + i * 11, clientY: r.top + y + Math.sin(i) * 6, button: -1, buttons: 1 });
    ev("pointerup", { clientX: r.left + x + (n || 18) * 11, clientY: r.top + y, button: 0, buttons: 0 });
    await new Promise(r2 => setTimeout(r2, 120));
    return S.objs.length;
  };
  /* 画廊第一张卡片的画布有多少非白像素（判断"真的画出墨迹了"） */
  /* 1.4.26：卡片预览从 canvas 改成了 <img>（浏览器自己解码缩放）——这里把 img 画到离屏 canvas 再数像素 */
  window.__cardInk = () => {
    const im = document.querySelector(".board-card .board-thumb img");
    if (!im) return -1;
    if (!im.complete || !im.naturalWidth) return -2;
    const tc = document.createElement("canvas");
    tc.width = 240; tc.height = 165;
    const g2 = tc.getContext("2d");
    g2.fillStyle = "#fff"; g2.fillRect(0, 0, tc.width, tc.height);
    const s = Math.min(tc.width / im.naturalWidth, tc.height / im.naturalHeight);
    const dw = im.naturalWidth * s, dh = im.naturalHeight * s;
    g2.drawImage(im, (tc.width - dw) / 2, (tc.height - dh) / 2, dw, dh);
    const g = g2.getImageData(0, 0, tc.width, tc.height).data;
    let n = 0;
    for (let i = 0; i < g.length; i += 4) if (g[i] < 200 || g[i + 1] < 200 || g[i + 2] < 200) n++;
    return n;
  };
};

(async () => {
  let proc = launch();
  let browser, win;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);
    await win.evaluate(INJECT);

    console.log("① 第一次保存就生成缩略图");
    await win.evaluate(async () => { newBoard("缩略图用例"); });
    await sleep(300);
    await win.evaluate(async () => { await __ink(120, 120, 20); saveAll(true); });
    await sleep(500);
    const t1 = await win.evaluate(() => __th());
    ok(t1.len > 1000 && !t1.stale, "保存后 thumb 已生成、脏标记已消费", `len=${t1.len} stale=${t1.stale}`);

    console.log("② 再改内容 → 保存（不进画廊）→ 缩略图必须变，并立刻写进 IndexedDB");
    await win.evaluate(async () => { await __ink(120, 300, 20); saveAll(true); });
    await sleep(700);
    const t2 = await win.evaluate(() => __th());
    const d2 = await win.evaluate(() => __idbThumb());
    ok(t2.hash !== t1.hash, "第二次保存后缩略图变了（不再停在第一次那张）", `${t1.hash} → ${t2.hash}`);
    ok(!t2.stale, "脏标记已消费（没有留到下次进画廊）", String(t2.stale));
    ok(d2.hash === t2.hash, "IndexedDB 里的缩略图就是内存里这张（画布页保存即落盘，不必先进画廊）",
      `idb=${d2.hash} / mem=${t2.hash}`);

    console.log("③ 画廊卡片画的是最新内容");
    await win.evaluate(() => goList());
    await sleep(900);
    const cardInk = await win.evaluate(() => __cardInk());
    ok(cardInk > 400, "卡片画布上有墨迹（不是空白卡）", `${cardInk} 个非白像素`);

    console.log("④ 重开程序后仍是最新那张");
    await browser.close(); proc.kill(); await sleep(1500);
    proc = launch();
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);
    await win.evaluate(INJECT);
    const t3 = await win.evaluate(() => __th());
    ok(t3.hash === t2.hash, "重开后首页缩略图 = 关闭前最后一次保存的那张", `${t3.hash} vs ${t2.hash}`);
    const cardInk2 = await win.evaluate(() => __cardInk());
    ok(cardInk2 > 400, "重开后卡片依然有墨迹", `${cardInk2} 个非白像素`);

    console.log("⑤ 把板擦空 → 预览图跟着变");
    await win.evaluate(async () => {
      const b = S.boards[0];
      S.boardId = b.id; loadBoard(b.id);
    });
    await sleep(600);
    await win.evaluate(() => { S.objs = []; commit(() => { }); saveAll(true); });
    await sleep(700);
    const t4 = await win.evaluate(() => __th());
    ok(t4.hash !== t3.hash && t4.objs === 0, "清空后缩略图变成空白图", `${t3.hash} → ${t4.hash} objs=${t4.objs}`);
    const cardInk3 = await win.evaluate(() => { goList(); return 1; });
    await sleep(900);
    const blank = await win.evaluate(() => __cardInk());
    ok(blank === 0, "画廊卡片随之变空白", `${blank} 个非白像素`);

    console.log("⑥ 脏标记不落盘");
    const d5 = await win.evaluate(() => __idbThumb());
    ok(d5.hasStale === false, "board JSON 里没有 _thumbStale 运行时字段", String(d5.hasStale));

    await browser.close();
  } catch (e) {
    console.log("ERR", e && e.stack || e);
    fail++;
  } finally { try { proc.kill(); } catch (e) { } }
  console.log(`\n合计 ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
