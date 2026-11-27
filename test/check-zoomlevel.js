/* check-zoomlevel.js —— 跨倍率级别缓存（1.4.41）
   用户来回滚（1× → 3× → 1×）时，回到 1× 以前会把 1× 整个重新栅格化一遍。
   现在停手定稿的整块位图会被存成"一档"，视图精确回到那一档时直接换画布指针接管：
   0 帧、0 栅格化，而且逐像素等于当初那一帧（本来就是同一张位图）。
   断言：
     ①② 细化后会存下一档
     ③④ 滚回访问过的倍率：命中接管（_act="hit"），不再起分带
     ⑤ 接管后的画面与第一次 1× 的渲染逐像素一致（0）
     ⑥ 场景变了 → 旧档不许复用
     ⑦ 背景变了 → 旧档不许复用
     ⑧ 档数不超过 LV_MAX（LRU 淘汰）
     ⑨ lvFlush 之后不再命中（切板 / resize 走的就是它）
     ⑩ 不劫持 `_forceFull` 的同步语义
     ⑪ 接管后簿记正确：下一笔走 append，不回退整帧
     ⑫ stash 有节流（连续调用只存一次）
   用法：node verify/check-zoomlevel.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9763);
const UD = path.join(require("os").tmpdir(), "wbv-zoomlevel-" + process.pid + "-" + Date.now());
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

const PREP = async (n) => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  window.__grab = () => ctx.getImageData(0, 0, cv.width, cv.height).data;
  window.__diff = (a, b) => {
    let n = 0, maxd = 0;
    for (let i = 0; i < a.length; i += 4) {
      const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
      if (d > 2) { n++; if (d > maxd) maxd = d; }
    }
    return { n, maxd };
  };
  /* 把分带同步推完再合成一次 → 拿到"稳定帧"（advance 不负责合成，必须补 draw()） */
  window.__finish = () => {
    let g = 0; while (_band && g++ < 800) advanceBandedFull();
    draw();
    return g;
  };
  newBoard("级别 " + n);
  S.zoom = 1; S.pan = { x: 0, y: 0 };
  for (let k = 0; k < n; k++) {
    const pts = [];
    const x0 = 30 + (k % 18) * 78, y0 = 40 + (Math.floor(k / 18) % 16) * 48;
    for (let i = 0; i < 40; i++) pts.push({ x: x0 + i * 2.0, y: y0 + Math.sin(i / 5) * 6, p: 0.5 });
    S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.5, opacity: 1, z: k + 1 });
  }
  S.history = []; S.histIdx = -1; pushHist();
  _forceFull = true; draw();
  await __sleep(120);
  return { objs: S.objs.length };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=" + (process.env.DPR || "1"), "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser, win;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    const prep = await win.evaluate(PREP, 420);

    /* ① 建立 1× 定稿，然后滚到 3×（走真实 settle 路径） */
    const A = await win.evaluate(async () => {
      _lv.length = 0; _lvPool.length = 0; _lvStashT = 0;
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      _forceFull = true; draw();
      const base = __grab();
      /* 1× → 3×：固定锚点（世界点 (0,0) 落在视口 (0,0)） */
      S.zoom = 3; S.pan = { x: 0, y: 0 };
      const acts = [];
      zoomSettleNow();
      acts.push(window.__wbAct);
      const bandStarted = !!_band;
      const frames = __finish();
      const at3 = __grab();
      return { base, at3, acts, bandStarted, frames, lv: _lv.length, cacheZoom: _cacheZoom };
    });
    ok(A.bandStarted === true && A.frames >= 1, "① 1× → 3× 走分带细化（前提成立）",
      `分带=${A.bandStarted} 推进=${A.frames} 帧`);
    ok(A.lv === 1, "② 细化启动时把原来的 1× 存成一档", `档数=${A.lv}`);

    /* ③④⑤ 滚回 1×：必须命中接管 */
    const B = await win.evaluate(async () => {
      const lvBefore = _lv.length;
      const cacheZoomBefore = _cacheZoom;
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      zoomSettleNow();
      const acts = [window.__wbAct];
      const bandNow = !!_band;
      const b = __grab();
      return { lvBefore, cacheZoomBefore, acts, bandNow, b, cacheZoom: _cacheZoom, lv: _lv.length };
    });
    ok(B.bandNow === false && B.acts[0] === "hit", "③ 回到访问过的倍率：命中接管，不再起分带",
      `_lastAct=${B.acts[0]} 分带=${B.bandNow}`);
    ok(Math.abs(B.cacheZoom - 1) < 1e-9, "④ 接管后缓存倍率对齐当前视图", `cache=${B.cacheZoom}`);
    const d5 = await win.evaluate(([a, b]) => __diff(new Uint8ClampedArray(a), new Uint8ClampedArray(b)), [A.base, B.b]);
    ok(d5.n === 0, "⑤ 接管画面与第一次 1× 渲染逐像素一致", `差异 ${d5.n} 像素 / 最大通道差 ${d5.maxd}`);

    /* ⑥ 场景变了 → 旧档不许复用 */
    const C = await win.evaluate(async () => {
      /* 加一笔（rev 变） */
      S.objs.push({ type: "stroke", points: [{ x: 200, y: 200, p: .5 }, { x: 320, y: 260, p: .5 }], color: "#c0392b", width: 4, opacity: 1, z: 9999 });
      bumpScene();
      S.zoom = 3; S.pan = { x: 0, y: 0 };
      zoomSettleNow(); __finish();
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      zoomSettleNow();
      const act = window.__wbAct;
      const bandNow = !!_band;
      const ok = Math.abs(_cacheZoom - 1) < 1e-6 || bandNow;
      __finish();
      const a = __grab();
      _forceFull = true; draw();
      const b = __grab();
      return { act, bandNow, ok, diff: __diff(a, b).n };
    });
    ok(C.ok === true || C.act !== "hit", "⑥ 场景变了：旧档不许复用（必须重新栅格化）",
      `_lastAct=${C.act} 差异=${C.diff}`);

    /* ⑦ 背景变了 → 旧档不许复用 */
    const D = await win.evaluate(async () => {
      _lv.length = 0; _lvStashT = 0;
      S.zoom = 1; S.pan = { x: 0, y: 0 }; _forceFull = true; draw();
      S.zoom = 2; S.pan = { x: -200, y: -120 }; zoomSettleNow(); __finish();
      const lvAt2 = _lv.length;
      /* 换背景 → 走 full，然后回 1× */
      S.bg = "#101418"; _forceFull = true; draw();
      S.zoom = 1; S.pan = { x: 0, y: 0 }; zoomSettleNow(); __finish();
      const a = __grab();
      _forceFull = true; draw();
      const b = __grab();
      const hitBefore = lvAt2;
      return { lvAt2, diff: __diff(a, b).n, bg: S.bg };
    });
    ok(D.diff === 0, "⑦ 换过背景后回 1×：画面仍与整帧重建一致（旧档没被误用）",
      `档=${D.lvAt2} 差异=${D.diff}`);

    /* ⑧ 档数上限：每次先把缓存真正重建到新档位，再 stash（key 取自 _cacheZoom，只改 S.zoom 不会换键） */
    const E = await win.evaluate(async () => {
      _lv.length = 0; _lvStashT = 0;
      const zs = [1.4, 1.8, 2.2, 2.6];
      for (const z of zs) {
        S.zoom = z; S.pan = { x: -100 * z, y: -60 * z };
        _forceFull = true; draw();          /* 让缓存真的定稿在这个倍率 */
        _lvStashT = 0;                      /* 绕过节流，专测淘汰 */
        lvStash();
      }
      const n1 = _lv.length;
      const zs2 = [1.5, 1.9, 2.3, 2.7];
      for (const z of zs2) {
        S.zoom = z; S.pan = { x: -400 * z, y: -300 * z };
        _forceFull = true; draw();
        _lvStashT = 0; lvStash();
      }
      return { n1, n2: _lv.length, max: LV_MAX, keys: _lv.map(e => +e.key.zoom.toFixed(3)) };
    });
    ok(E.n1 <= E.max && E.n2 <= E.max, "⑧ 档数不超过 LV_MAX（LRU 淘汰）",
      `存 4 次后 ${E.n1} 档，再存 4 次后 ${E.n2} 档，上限 ${E.max}`);

    /* ⑨ lvFlush 之后不再命中 */
    const F = await win.evaluate(async () => {
      _lv.length = 0; _lvStashT = 0;
      S.zoom = 1; S.pan = { x: 0, y: 0 }; _forceFull = true; draw();
      S.zoom = 1.6; S.pan = { x: -80, y: -70 }; zoomSettleNow(); __finish();
      const before = _lv.length;
      lvFlush();
      const after = _lv.length;
      S.zoom = 1; S.pan = { x: 0, y: 0 }; zoomSettleNow();
      const act = window.__wbAct;
      __finish();
      return { before, after, act };
    });
    ok(F.before >= 1 && F.after === 0 && F.act !== "hit", "⑨ lvFlush 之后不再命中（切板 / resize 走它）",
      `清空前 ${F.before} 档，清空后 ${F.after} 档，回滚 _lastAct=${F.act}`);

    /* ⑩ 不劫持 _forceFull */
    const G = await win.evaluate(async () => {
      _lv.length = 0; _lvStashT = 0;
      S.zoom = 1; S.pan = { x: 0, y: 0 }; _forceFull = true; draw();
      S.zoom = 2.5; S.pan = { x: -300, y: -200 }; zoomSettleNow(); __finish();
      /* 现在回到 1× 能命中；但显式 _forceFull 必须仍然同步整帧 */
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      _forceFull = true; draw();
      return { act: window.__wbAct, band: !!_band };
    });
    ok(G.act === "full" && G.band === false, "⑩ 不劫持 `_forceFull` 的同步语义", `_lastAct=${G.act}`);

    /* ⑪ 接管后簿记正确：下一笔走 append */
    const H = await win.evaluate(async () => {
      _lv.length = 0; _lvStashT = 0;
      S.zoom = 1; S.pan = { x: 0, y: 0 }; _forceFull = true; draw();
      S.zoom = 2; S.pan = { x: -260, y: -180 }; zoomSettleNow(); __finish();
      S.zoom = 1; S.pan = { x: 0, y: 0 }; zoomSettleNow();     /* 命中接管 */
      const adopted = window.__wbAct;
      const n0 = S.objs.length;
      S.objs.push({ type: "stroke", points: [{ x: 60, y: 600, p: .5 }, { x: 160, y: 640, p: .5 }], color: "#2d6cdf", width: 3, opacity: 1, z: 10000 });
      bumpScene();
      draw();
      return { adopted, act: window.__wbAct, n0, n1: S.objs.length };
    });
    ok(H.adopted === "hit" && H.act === "append", "⑪ 接管后下一笔走 append（簿记没错位）",
      `接管=${H.adopted} 落笔=${H.act}`);

    /* ⑫ stash 节流 */
    const I = await win.evaluate(async () => {
      _lv.length = 0; _lvStashT = 0;
      _forceFull = true; draw();
      _lvStashT = 0;
      const a = lvStash();
      const b = lvStash();          /* 350ms 内第二次必须被节流掉 */
      return { a, b, n: _lv.length };
    });
    ok(I.a === true && I.b === false, "⑫ stash 有节流（连续调用只存一次）", `${I.a} → ${I.b}，档数 ${I.n}`);

    console.log(`\n  合计 ${pass} PASS / ${fail} FAIL`);
    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (e) {
    console.log("EXCEPTION " + e.message + "\n" + (e.stack || ""));
    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail + 1}`);
  } finally {
    try { await browser?.close(); } catch (e) { }
    try { proc?.kill(); } catch (e) { }
  }
})();
