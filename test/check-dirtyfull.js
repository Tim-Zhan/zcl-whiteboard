/* check-dirtyfull.js —— 1.4.39：「内容变了」走局部重画（脏矩形）的守卫
   背景：撤销/重做/删除以前和"切板/换背景"共用 _act="full" → 整板重建
   （1200 笔 ≈ 109ms，3000 笔 300ms+）。1.4.39 加了 _dirtyFull：
   用【逐对象绘制指纹】对出"这次改动到底动了哪一块"，下一帧只重画那一块。

   这套守四件事：
     ① 该走局部的真的走了局部（_lastAct==="dirty"），不是偷偷退回 full；
     ② 局部重画的结果与整帧重建【逐像素一致】—— 脏区算漏一处就会残留旧像素，
        这是整个改动唯一真正危险的失败模式，所以每条用例都比像素；
     ③ 该退回 full 的必须退回（脏区过半屏 / 视图同时变了）；
     ④ 只改样式（颜色）这种"包围盒不变"的改动也必须被发现
        （指纹里少了颜色字段就会漏，用户会看到"撤销了颜色没变"）。

   用法：node verify/check-dirtyfull.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9807);
const UD = path.join(require("os").tmpdir(), "wbv-dirtyfull-" + process.pid + "-" + Date.now());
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

const PREP = () => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  window.__grab = () => ctx.getImageData(0, 0, cv.width, cv.height).data;
  window.__diff = (a, b) => {
    let n = 0;
    for (let i = 0; i < a.length; i += 4) {
      const d = Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2]));
      if (d > 2) n++;
    }
    return n;
  };
  window.__enter = async () => { newBoard("t"); await __sleep(450); try { resize(); } catch (e) { } await __sleep(150); return { cvW, cvH, dpr: window.devicePixelRatio }; };
  window.__settle = async () => {
    _forceFull = false; _band = null;
    if (_zoomSettleT) { clearTimeout(_zoomSettleT); _zoomSettleT = null; }
    try { stopZoomMomentum(); } catch (e) { }
    try { if (_zPrevT) { clearTimeout(_zPrevT); _zPrevT = null; } } catch (e) { }
    try { zoomPreviewEnd(false); } catch (e) { }
    await __sleep(140);
    _zoomPending = false;
  };
  /* ===== 1.4.79：把"正在跑的分带"抽干再测 =====
     本套断言的是"撤销走局部管线（`_lastAct==="dirty"`）"，不是"160ms 内收敛"。
     但 `commit(); draw(); __sleep(160)` 之后若还有一轮分带在跑，紧接着的 `undo()`
     会以 `_lastAct=band` 收尾（分带进行中不接局部重画），`__shot()` 读到的还是
     "拉伸底图 + 部分细化"的合成帧 → B① 判红、像素差十几万。
     实测同一份代码连跑三次：15/2、16/1、17/0（抖动项就是 B①/C①）—— 是收敛时窗问题。
     抽干后每次都能在"无分带"的干净状态上测局部管线。 */
  window.__drain = async () => {
    for (let i = 0; i < 400 && (_band || _zoomPending); i++) { draw(); await __sleep(6); }
    if (_zoomSettleT) { clearTimeout(_zoomSettleT); _zoomSettleT = null; }
  };
  /* 600 笔铺满屏幕：撤销一笔只该重画那一小块，整帧重建则是 600 笔全重来 */
  window.__mk = (n) => {
    newBoard("dirtyfull"); S.zoom = 1; S.pan = { x: 0, y: 0 }; S.objs = [];
    for (let k = 0; k < n; k++) {
      const pts = [], x0 = 24 + (k % 20) * 74, y0 = 24 + (Math.floor(k / 20) % 16) * 56;
      for (let i = 0; i < 34; i++) pts.push({ x: x0 + i * 1.6, y: y0 + Math.sin(i / 5) * 7, p: 0.5 });
      S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.4, opacity: 1, z: k + 1 });
    }
    S.history = []; S.histIdx = -1; pushHist(); _forceFull = true; draw(); _cacheN = S.objs.length;
  };
  window.__addOne = () => {
    const pts = [];
    for (let i = 0; i < 30; i++) pts.push({ x: 420 + i * 2, y: 620 + Math.sin(i / 4) * 10, p: 0.6 });
    const o = { type: "stroke", points: pts, color: "#c0392b", width: 4, opacity: 1, z: Date.now() };
    commit(() => S.objs.push(o)); draw();
    return o;
  };
  window.__lastActOf = () => (typeof _lastAct !== "undefined" ? _lastAct : "?");
  window.__dirtyOf = () => _lastDirtyD ? { w: Math.round(_lastDirtyD.ww), h: Math.round(_lastDirtyD.wh) } : null;
  /* 做一件事 → 抓图（局部）→ 强制整帧重建再抓图 → 比像素 */
  window.__shot = async () => { await __sleep(120); return __grab(); };
  window.__fullShot = async () => { _forceFull = true; draw(); await __sleep(160); return __grab(); };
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
    await sleep(2500);
    await win.evaluate(PREP);
    const e = await win.evaluate(async () => await __enter());
    ok(e.cvW > 200, "准备：已进入画布视图", `${e.cvW}×${e.cvH} dpr=${e.dpr}`);

    /* ---- A：撤销一笔新增 → 局部重画，且像素与整帧一致 ---- */
    await win.evaluate(() => __mk(600)); await sleep(600);
    const A = await win.evaluate(async () => {
      await __settle(); _forceFull = true; draw(); await __sleep(200);
      __addOne(); await __sleep(200);
      await __drain(); undo();
      const act = __lastActOf(), d = __dirtyOf();
      const got = await __shot();
      const one = await __fullShot();
      return { act, d, diff: __diff(got, one), cv: cvW * cvH };
    });
    ok(A.act === "dirty", "A① 撤销一笔走局部重画（不是整帧）", `_lastAct=${A.act}`);
    ok(A.diff <= 260, "A② 局部重画与整帧重建逐像素一致", `差异 ${A.diff} 像素`);
    ok(A.d && A.d.w * A.d.h < A.cv * 0.5, "A③ 脏区只覆盖改动那一块（远小于半屏）", `脏区 ${A.d && (A.d.w + "×" + A.d.h)}`);

    /* ---- B：只改颜色（包围盒完全不变）→ 指纹必须发现 ---- */
    const B = await win.evaluate(async () => {
      await __settle();
      /* 挑一条位于画面上方、周围没有别的笔画覆盖的笔画 */
      const t = S.objs[3];
      const oldColor = t.color;
      commit(() => { t.color = "#0057d9"; }); draw(); await __sleep(160);
      const painted = await __grab();
      await __drain(); undo();
      const act = __lastActOf();
      const got = await __shot();
      const one = await __fullShot();
      /* 局部重画后，那条笔画的位置上应该回到旧颜色（不是 #0057d9） */
      return { act, diff: __diff(got, one), oldColor };
    });
    ok(B.act === "dirty", "B① 只改样式的撤销也走局部（指纹覆盖了颜色字段）", `_lastAct=${B.act}`);
    ok(B.diff <= 260, "B② 改样式撤销后画面与整帧一致（没有残留新颜色）", `差异 ${B.diff} 像素`);

    /* ---- C：撤销"加遮罩"（包围盒不变、只有数组变了）---- */
    const C = await win.evaluate(async () => {
      await __settle();
      const t = S.objs[7];
      commit(() => {
        t.eraseMask = [{ x: t.points[8].x, y: t.points[8].y, r: 9 }];
      }); draw(); await __sleep(160);
      await __drain(); undo();
      const act = __lastActOf();
      const got = await __shot();
      const one = await __fullShot();
      return { act, diff: __diff(got, one) };
    });
    ok(C.act === "dirty", "C① 撤销擦除遮罩走局部（遮罩数组进指纹）", `_lastAct=${C.act}`);
    ok(C.diff <= 360, "C② 撤销擦除后缺口被补回（与整帧一致）", `差异 ${C.diff} 像素`);

    /* ---- D：大面积删除 → 必须退回整帧（1.4.41 起允许走"分带整帧"这条等价路径） ----
       这条守的从来不是"必须是 full 这个词"，而是【脏矩形管线不许接管超半屏的改动】。
       1.4.41 让 `_act="full"` 在够大时升级成场景分带（粗预览 + 逐带提锐），
       所以 `_lastAct` 变成 "band"。判据改成"整帧重建，且不许是 dirty/hit"，
       并用像素比对把"等价"这件事钉死（band 与同步整帧必须逐像素一致）。 */
    const D = await win.evaluate(async () => {
      await __settle();
      S.sel = S.objs.slice(0, 340); hideSelBox();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
      await __sleep(200);
      const act = __lastActOf();
      const got = await __shot();
      const one = await __fullShot();
      return { act, left: S.objs.length, diff: __diff(got, one) };
    });
    ok(D.act === "full" || D.act === "band",
      "D① 删掉大半屏内容时重建整帧（脏矩形管线不许接管；分带等价路径可以）",
      `_lastAct=${D.act} 剩余 ${D.left}`);
    ok(D.diff <= 400, "D② 整帧重建后画面正确（与同步整帧一致）", `差异 ${D.diff} 像素`);

    /* ---- E：视图变了又撤销 → 必须退回整帧（位图整体过期）---- */
    const E = await win.evaluate(async () => {
      await __settle(); __mk(400); await __sleep(400); _forceFull = true; draw(); await __sleep(200);
      __addOne(); await __sleep(160);
      /* 关键：只改 zoom，不 draw —— 缓存位图还停在旧视图上（正是"滚轮缩放后立刻 Ctrl+Z"的真实现场）。
         这时局部重画会把新内容画到旧视图的坐标里，必须退回整帧。 */
      S.zoom = 1.7; S.pan = { x: -160, y: -120 }; updateZoomLabel();
      await __drain(); undo();
      const act = __lastActOf();
      const got = await __shot();
      const one = await __fullShot();
      return { act, diff: __diff(got, one) };
    });
    ok(E.act === "full" || E.act === "band",
      "E① 视图已变而缓存未跟上的撤销，必须重建整帧（禁止贴旧缓存 hit / 脏矩形 dirty）",
      `_lastAct=${E.act}`);
    ok(E.diff <= 400, "E② 重建整帧后画面正确", `差异 ${E.diff} 像素`);

    /* ---- F：重做 ---- */
    const F = await win.evaluate(async () => {
      await __settle(); __mk(500); await __sleep(400); _forceFull = true; draw(); await __sleep(200);
      __addOne(); await __sleep(160);
      await __drain(); undo(); await __sleep(160);
      const actUndo = __lastActOf();
      redo();
      const act = __lastActOf();
      const got = await __shot();
      const one = await __fullShot();
      return { act, actUndo, diff: __diff(got, one), n: S.objs.length };
    });
    /* 重做是"把对象加回来"，能走追加（append）就比脏矩形更便宜；
       这里守的是"别退回整帧"，而不是必须等于 dirty。 */
    ok(F.act !== "full", "F① 重做走局部路径（dirty 或 append，都不是整帧）", `撤销=${F.actUndo} 重做=${F.act}`);
    ok(F.diff <= 260, "F② 重做后画面与整帧一致", `差异 ${F.diff} 像素`);

    /* ---- G：图片对象撤销后必须真的消失，重做后必须真的回来 ---- */
    const G = await win.evaluate(async () => {
      await __settle(); __mk(200); await __sleep(400); _forceFull = true; draw(); await __sleep(200);
      const c = document.createElement("canvas"); c.width = 120; c.height = 120;
      const g = c.getContext("2d"); g.fillStyle = "#d02020"; g.fillRect(0, 0, 120, 120);
      const url = c.toDataURL("image/png");
      const im = new Image(); im.src = url; await im.decode();
      const o = { type: "image", x: 520, y: 300, w: 180, h: 180, dataUrl: url, img: im, imgLoaded: true, z: Date.now() + 1e6 };
      commit(() => S.objs.push(o)); draw(); await __sleep(300);
      const withImg = await __grab();
      await __drain(); undo(); await __sleep(300);
      const afterUndo = await __grab();
      redo(); await __sleep(600);
      const afterRedo = await __grab();
      /* 只看图片所在的那块区域：是不是红的 */
      const isRed = (buf) => {
        let n = 0;
        for (let y = 300; y < 470; y += 7) for (let x = 530; x < 690; x += 7) {
          const i = ((y * cv.width) + x) * 4;
          if (buf[i] > 150 && buf[i + 1] < 90 && buf[i + 2] < 90) n++;
        }
        return n;
      };
      return { before: isRed(withImg), after: isRed(afterUndo), again: isRed(afterRedo), act: __lastActOf() };
    });
    ok(G.before > 40, "G① 图片确实画上了", `红点 ${G.before}`);
    ok(G.after === 0, "G② 撤销后图片那块被背景覆盖（没有残留）", `红点 ${G.after}`);
    ok(G.again > 40, "G③ 重做后图片回来了（rehydrate 有效）", `红点 ${G.again}`);

    console.log(`\n  结果：${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } catch (err) {
    console.log("  FAIL 脚本异常：" + (err && err.message));
    console.log(`\n  结果：${pass} PASS / ${fail + 1} FAIL`);
    process.exitCode = 1;
  } finally {
    try { if (browser) await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
