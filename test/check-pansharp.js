/* check-pansharp.js —— 缩小后拖拽不许"旧位图拉伸"（1.4.79）
   用户报：「画布缩小后拖拽时有时会出现整体变模糊，停一两秒才恢复清晰。」
   根因（`_audit/pandbg.js` 实测）：滚轮缩小后 140ms 内就按下拖动，整段拖拽
   `_act="zoom" / _cacheZoom=1 / _zoomPending=1` —— 每帧把 1.0× 旧位图缩到 0.61× 贴出
   （双线性重采样 = 糊）；平移又每帧 `panFreezeBand()`、`zoomSettleNow()` 因 pan 直接 return，
   细化永远起不来。含 text 的板子更糟（GLX `canUse()` 对 text 返回 false，没有矢量层顶着）。
   修法：`draw()` 在 `dragMode==="pan"` 分支第一帧按【当前倍率+当前平移】同步重建缓存，
   此后每帧只走 `cacheSrcRect()` 1:1 贴子矩形。
   断言（两个倍率 × 快慢两种拖速，带 b 的是第二组）：
     ① 取样块落在主画布内
     ② 拖拽期确有逐帧重绘（采样有效，不是空跑）
     ③ 拖拽开始后至多让一帧（滚轮惯性仍在衰减时的那一帧）即完成整帧重建
     ④ 拖拽期整帧重建 ≤2 次（1.4.105：拖动期允许缓存滞后，但不许每帧全重建）
     ⑤ 拖拽中主画布可见（不是靠 GLX 过渡层顶着 —— 否则测的不是屏幕那张）
     ⑥ 拖拽中无残留分带、无 `_zoomPending`
     ⑦ 松手后 `_cacheZoom` 必须对齐当前倍率（回到精确栅格化）
     ⑧ 拖拽中画布锐度 ≥ 同视图强制整帧重绘的 98%（p99.9 梯度 / 前 1% 平均梯度）
        —— 阈值 0.98 是拿旧行为的实测值（0.944 / 0.966）卡出来的：0.85 那种松阈值旧版也能过
     ⑨ 松手后同一判据依旧成立（"结束后不发糊"）
     ⑩ 无页面异常
   用法：node verify/check-pansharp.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9769);
const UD = path.join(os.tmpdir(), "wbv-pansharp-" + process.pid + "-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 120; i++) {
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

/* 注入到页面里的锐度度量：整画布隔行取样，算 |∇| 分布
   糊 = 强梯度像素变少、峰值变低（实测把清晰帧按 0.61 缩放再拉回，p99.9 掉 55%）
   为什么取整画布而不取固定小块：拖拽会把内容整体平移，固定小块可能被推出内容区
   （基准图同样空白 → 0/0 假失败）；整画布只受"内容被平移"影响、不受"哪一格有墨"影响。 */
const GRAD_FN = () => {
  window.__gradStats = function (rx, ry, rw, rh) {
    const cv = document.getElementById("wb-canvas");
    const g = cv.getContext("2d");
    const img = g.getImageData(rx, ry, rw, rh).data;
    const L = new Float32Array(rw * rh);
    for (let i = 0; i < rw * rh; i++) L[i] = 0.299 * img[i * 4] + 0.587 * img[i * 4 + 1] + 0.114 * img[i * 4 + 2];
    const gs = [];
    for (let y = 2; y < rh - 2; y += 2) for (let x = 2; x < rw - 2; x += 2) {
      const i = y * rw + x;
      const m = Math.abs(L[i + 2] - L[i - 2]) + Math.abs(L[i + 2 * rw] - L[i - 2 * rw]);
      if (m > 0) gs.push(m);
    }
    gs.sort((a, b) => a - b);
    const n = gs.length;
    if (!n) return { n: 0, p999: 0, top1: 0 };
    const q = f => gs[Math.min(n - 1, Math.floor(n * f))];
    let top = 0, tc = 0;
    for (let k = Math.max(0, n - Math.ceil(n * 0.01)); k < n; k++) { top += gs[k]; tc++; }
    return { n: n, p999: +q(0.999).toFixed(1), top1: +(top / tc).toFixed(1) };
  };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser, win;
  const errs = [];
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    win.on("pageerror", e => errs.push(String(e && e.message || e)));
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);

    /* 布景：16×26 条压感笔画 + 两段文字 + 一张 1px 细密图片。
       三个元素缺一不可：
         · 文字 —— 让 GLX 过渡层让位（`canUse()` 对 text 返回 false），旧版没有矢量层顶着；
         · 细密图片 —— 重采样最刺眼的载体，`_audit/bigpan.js` 实测旧版拖拽帧
           p99.9=423 / top1=400（基准 448/414）→ 比例 0.944/0.966，新版 1.000/0.997；
         · 笔画 —— 用户最初反馈的观感主体。 */
    await win.evaluate(async (GRAD_FN_SRC) => {
      eval("(" + GRAD_FN_SRC + ")()");
      goCanvas(); await new Promise(r => setTimeout(r, 400));
      S.objs = []; S.sel = []; S.grid = "none"; S.bg = "#ffffff"; S.zoom = 1; S.pan = { x: 0, y: 0 };
      const mk = (x, y) => {
        const pts = [];
        for (let i = 0; i < 60; i++) pts.push({ x: x + i * 6, y: y + Math.sin(i / 6) * 8, p: 0.6 });
        return { type: "stroke", points: pts, width: 4, color: "#1f1f1f", opacity: 1, pressureMode: true, taperOn: true, z: 1 };
      };
      for (let r = 0; r < 26; r++) for (let c = 0; c < 16; c++) S.objs.push(mk(60 + c * 130, 70 + r * 90));
      S.objs.push({ type: "text", x: 200, y: 300, text: "标题文字 ABC 12345", fontSize: 40, color: "#1f1f1f", z: 2 });
      S.objs.push({ type: "text", x: 200, y: 900, text: "第二段说明文字", fontSize: 28, color: "#1f1f1f", z: 2 });
      bumpScene(); invalidateScene(); _forceFull = true; draw();
      const c2 = document.createElement("canvas"); c2.width = 640; c2.height = 420;
      const g2 = c2.getContext("2d");
      g2.fillStyle = "#fff"; g2.fillRect(0, 0, 640, 420);
      for (let y = 0; y < 420; y += 2) for (let x = 0; x < 640; x += 2) { g2.fillStyle = ((x + y) / 2) % 2 ? "#111" : "#fff"; g2.fillRect(x, y, 1, 1); }
      g2.fillStyle = "#d00"; g2.font = "bold 26px sans-serif"; g2.fillText("DETAIL 1px GRID", 120, 60);
      await addImageFromDataUrl(c2.toDataURL("image/png"), null, "t", 620);
      await new Promise(r => setTimeout(r, 500));
      bumpScene(); invalidateScene(); _forceFull = true; draw();
      /* 每帧记状态 */
      window.__s = [];
      const orig = window.draw;
      window.draw = function () {
        const r = orig.apply(this, arguments);
        try {
          window.__s.push({
            z: +S.zoom.toFixed(5), cz: +(_cacheZoom || 0).toFixed(5),
            act: window.__wbAct || (window.__wbfast ? "fast" : "?"),
            pan: (typeof dragMode !== "undefined" && dragMode === "pan"),
            band: !!_band, zp: !!_zoomPending,
            zpv: !!_zPrev, cr: !!_cacheReady, ff: !!_forceFull, pc: !!_panComposing,
            glx: (typeof wbglx !== "undefined" && wbglx.isShown && wbglx.isShown()) ? 1 : 0,
            vis: document.getElementById("wb-canvas").style.visibility || "visible",
          });
        } catch (e) { }
        return r;
      };
    }, GRAD_FN.toString());
    await sleep(1200);

    const V = await win.evaluate(() => {
      const b = document.getElementById("wb-canvas").getBoundingClientRect();
      const cv = document.getElementById("wb-canvas");
      return {
        cx: Math.round(b.left + b.width / 2), cy: Math.round(b.top + b.height / 2),
        rect: { rx: 0, ry: 0, rw: cv.width, rh: cv.height },
        cvw: cv.width, cvh: cv.height,
      };
    });
    ok(V.cvw > 800 && V.cvh > 500, "① 主画布尺寸正常，锐度度量覆盖整张画布", "cv=" + V.cvw + "x" + V.cvh);

    /* 同一视图状态下的锐度基准：钉住 zoom/pan 强制整帧重绘 */
    const refAt = async (v) => {
      await win.evaluate((v) => {
        S.zoom = v.z; S.pan.x = v.px; S.pan.y = v.py;
        bumpScene(); invalidateScene(); _forceFull = true; _cacheReady = false; draw();
      }, v);
      await sleep(420);
      return await win.evaluate(r => window.__gradStats(r.rx, r.ry, r.rw, r.rh), V.rect);
    };

    /* 一个场景跑完：缩小 → 立刻拖 → 拖到中途取样 → 松手 → 再取样 → 出基准 */
    const scene = async (tag, notches, stepPx, stepSleep) => {
      await win.evaluate(() => {
        S.objs = S.objs; S.zoom = 1; S.pan = { x: 0, y: 0 };
        bumpScene(); invalidateScene(); _forceFull = true; draw(); window.__s.length = 0;
      });
      await sleep(400);
      await win.mouse.move(V.cx, V.cy);
      await sleep(60);
      for (let i = 0; i < notches; i++) { await win.mouse.wheel(0, 120); await sleep(16); }
      const z0 = await win.evaluate(() => S.zoom);

      await win.mouse.down({ button: "middle" });
      await sleep(16);
      for (let i = 0; i < 20; i++) { await win.mouse.move(V.cx + i * stepPx, V.cy + Math.round(Math.sin(i / 5) * 16)); if (stepSleep) await sleep(stepSleep); }
      if (!stepSleep) await sleep(30);
      const st1 = await win.evaluate(() => ({
        z: +S.zoom.toFixed(5), px: Math.round(S.pan.x), py: Math.round(S.pan.y),
        band: !!_band, zp: !!_zoomPending,
        sam: window.__s.slice(), grad: window.__gradStats(window.__GR.rx, window.__GR.ry, window.__GR.rw, window.__GR.rh),
      }));
      for (let i = 20; i < 30; i++) { await win.mouse.move(V.cx + i * stepPx, V.cy + Math.round(Math.sin(i / 5) * 16)); if (stepSleep) await sleep(stepSleep); }
      await win.mouse.up({ button: "middle" });
      await sleep(500);
      const st2 = await win.evaluate(() => ({
        z: +S.zoom.toFixed(5), px: Math.round(S.pan.x), py: Math.round(S.pan.y),
        band: !!_band, zp: !!_zoomPending,
        grad: window.__gradStats(window.__GR.rx, window.__GR.ry, window.__GR.rw, window.__GR.rh),
      }));
      return { tag, z0, st1, st2 };
    };

    await win.evaluate(r => { window.__GR = r; }, V.rect);

    const scenes = [];
    scenes.push(await scene("0.55×/慢拖", 12, 3, 14));
    scenes.push(await scene("0.36×/快拖", 18, 9, 0));

    for (let k = 0; k < scenes.length; k++) {
      const s = scenes[k];
      const sam = s.st1.sam;
      const pf = sam.filter(f => f.pan);
      const pre = sam.filter(f => !f.pan);
      /* 只对"拖拽期"的帧下判据（滚轮那几帧 dragMode 还没进 pan，走的是缩放路径） */
      ok(pf.length >= 2, ["②", "②b"][k] + " 拖拽期确有逐帧重绘（" + s.tag + "）",
        "拖拽帧 " + pf.length + " / 全程 " + sam.length + "（轮前 " + pre.length + "）");
      /* 拖拽开始后【至多让一帧】就必须完成整帧重建。
         为什么允许让一帧：1.4.79 的滚轮惯性是按时间指数衰减（τ=85ms），滚轮停手后
         `S.zoom` 还要继续变一阵；守护为此带了"倍率这一帧没再变才重建"的让步（防触控板
         "捏合+平移"同手势时每帧一次同步整帧重绘）。所以"滚轮刚停就按下拖动"的第一帧
         可能正落在倍率还在变的那一帧上 → 让位一帧（16ms），第二帧重建完毕。
         旧实现在整段 20 帧里一帧都不重建（`act=zoom / cz=1`），所以 ≤1 这个门槛足够钉住回退。 */
      /* ===== 1.4.105 语义：拖拽期【不做整帧重建】=====
         1.4.79 的口径是"拖拽第一帧就同步重建、之后每帧 cz===z"。
         用户实测后说「修复缩放画板缩放时边界显示问题之前，缩放时拖动很丝滑」——
         那时候恰恰是"倍率一变就一帧都不重建"，全靠合成器表达位移。
         1.4.100~104 把它改成"首帧/次帧重建"，反而在拖动中途插冻结。
         现在反过来钉这件事：拖拽期允许缓存滞后（cz≠z），但不许每帧重建；
         松手后必须把缓存对齐（否则松手也糊）。 */
      const lag = pf.filter(f => Math.abs(f.cz - f.z) > 1e-6).length;
      ok(pf.length > 0 && lag >= Math.max(1, Math.floor(pf.length * 0.7)),
        ["③", "③b"][k] + " 拖拽期缓存保持旧倍率（合成器滑行，不做整帧重建）（" + s.tag + "）",
        "滞后 " + lag + "/" + pf.length + " 帧" + (pf.length ? "  z=" + pf[0].z + " cz=" + pf[0].cz : ""));

      const rebuiltN = pf.length - lag;
      ok(rebuiltN <= 2, ["④", "④b"][k] + " 拖拽期整帧重建 ≤2 次（不是每帧全重建）（" + s.tag + "）",
        "重建 " + rebuiltN + "/" + pf.length + " 帧" + (rebuiltN ? "，例 " + JSON.stringify(pf.find(f => Math.abs(f.cz - f.z) <= 1e-6)) : ""));

      /* 采样到的主画布必须就是屏幕上看的那张（可见、且没被 GLX 过渡层顶掉） */
      const hid = pf.filter(f => f.vis === "hidden");
      const glxon = pf.filter(f => f.glx === 1);
      ok(hid.length === 0, ["⑤", "⑤b"][k] + " 拖拽中主画布可见（不是靠过渡层顶着）（" + s.tag + "）",
        "hidden=" + hid.length + "  glx=" + glxon.length + "/" + pf.length);
      ok(!s.st1.band && !s.st1.zp, ["⑥", "⑥b"][k] + " 拖拽中无残留分带/待定缩放（" + s.tag + "）",
        "band=" + s.st1.band + " zp=" + s.st1.zp);
      /* 松手后必须精确：缓存倍率对齐当前倍率（否则用户看到的还是拉伸底图） */
      const upState = await win.evaluate(() => ({
        cz: +(typeof _cacheZoom === "number" ? _cacheZoom : -1).toFixed(5),
        z: +S.zoom.toFixed(5),
      }));
      ok(Math.abs(upState.cz - upState.z) <= 2e-3,
        ["⑦", "⑦b"][k] + " 松手后缓存倍率对齐（回到精确栅格化）（" + s.tag + "）",
        "cz=" + upState.cz + " z=" + upState.z);

      /* 锐度：拖拽中 vs 同视图强制整帧重绘 */
      const ref1 = await refAt({ z: s.st1.z, px: s.st1.px, py: s.st1.py });
      const r1p = s.st1.grad.p999 / (ref1.p999 || 1), r1t = s.st1.grad.top1 / (ref1.top1 || 1);
      ok(ref1.n > 1000 && r1p >= 0.98 && r1t >= 0.98, ["⑧", "⑧b"][k] + " 拖拽中画布锐度达标（" + s.tag + "）",
        "n=" + s.st1.grad.n + "/" + ref1.n + "  p99.9 " + s.st1.grad.p999 + "/" + ref1.p999 + "=" + r1p.toFixed(3) + "  top1% " + s.st1.grad.top1 + "/" + ref1.top1 + "=" + r1t.toFixed(3));

      /* 松手后同一判据 */
      const ref2 = await refAt({ z: s.st2.z, px: s.st2.px, py: s.st2.py });
      const r2p = s.st2.grad.p999 / (ref2.p999 || 1), r2t = s.st2.grad.top1 / (ref2.top1 || 1);
      ok(ref2.n > 1000 && r2p >= 0.98 && r2t >= 0.98, ["⑨", "⑨b"][k] + " 松手后画布锐度达标（" + s.tag + "）",
        "n=" + s.st2.grad.n + "/" + ref2.n + "  p99.9 " + s.st2.grad.p999 + "/" + ref2.p999 + "=" + r2p.toFixed(3) + "  top1% " + s.st2.grad.top1 + "/" + ref2.top1 + "=" + r2t.toFixed(3) + " z0=" + s.z0.toFixed(3));
    }

    ok(errs.length === 0, "⑩ 无页面异常", errs.length ? errs.slice(0, 2).join(" | ") : "无");
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (pansharp)");
    try { await browser?.close(); } catch (e) { }
    try { proc?.kill(); } catch (e) { }
    await sleep(400);
  }
})();
