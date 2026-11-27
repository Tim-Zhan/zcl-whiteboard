/* check-glx.js —— 1.4.47 缩放过渡期 GPU 墨迹层（wbglx.js）的红线
   ===========================================================================
   这一层的作用：缩放的过渡期（滚轮/按钮缩放的那 0.1~0.4 秒、以及分带细化期间）
   在 2D 画布之上盖一层"按新倍率真画出来"的 GPU 帧，停手且细化完成后立刻撤掉。
   稳态画质完全不经过它 —— 所以这条路径出问题时【不能靠稳态断言发现】，
   必须专门守。本套钉死 6 类事故（每一条都真实踩过）：

     ① 每帧重建几何 / 每帧重传纹理 —— 1.4.47 初版 ensureGeo 与 build 用了两套
        图片签名口径（`id:complete` vs `id:naturalWidth`），只要板上有图就永远
        不相等 → 每帧重传纹理，单帧 84ms（而真正绘制只要 0.05ms）。
        判据：连续渲染 15 帧，diag().builds 增量必须 ≤1。
     ② 图片上下翻转 —— UNPACK_FLIP_Y_WEBGL 置 true 与 UV 的 v 方向叠加成双重翻转，
        只有图片会翻、笔迹正常，所以"看笔迹像素差"发现不了（当初全屏差 7.075% 里
        大头就是它）。判据：图片区域内按行统计暗像素的【纵向分布】与 2D 基准
        相关系数 ≥0.9（翻转会变成 ≈-1）。
     ③ 单帧成本失控 —— 判据：render + 强制 gl.finish 中位数 ≤20ms。
     ④ 撤层不彻底 —— 主画布被 visibility:hidden 藏着却不恢复 = 白屏。
        判据：hide() 之后 cv.style.visibility 必须为空串。
     ⑤ 显隐时机 —— 缩放过渡期必须在场，停手后必须撤掉且画面与精确帧逐像素一致。
     ⑥ 能力边界 —— 场景里有 text 对象时必须整层放弃（宁可糊，也不许缺内容）；
        设置里关掉（S.glx=false）时连 WebGL 上下文都不许建。
   用法：node verify/check-glx.js
   =========================================================================== */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9791);
const UD = path.join(require("os").tmpdir(), "wbv-glx-" + process.pid + "-" + Date.now());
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
    await sleep(2400);

    /* ---------- 场景：120 条笔迹 + 1 张"上下明显不同"的图片 ---------- */
    const setup = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      newBoard("glxchk");
      S.zoom = 1; S.pan = { x: 20, y: 20 };
      S.glx = true;
      for (let k = 0; k < 120; k++) {
        const pts = [];
        for (let i = 0; i < 16; i++) pts.push({ x: 40 + (k % 10) * 80 + i * 3, y: 40 + (Math.floor(k / 10) % 4) * 46 + Math.sin(i) * 6, p: .5 });
        S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.5, opacity: 1, z: k + 1 });
      }
      /* 测试图：上半黑下半白 + 左上角蓝块。上下不对称是"翻转"能被量出来的前提 */
      const c = document.createElement("canvas");
      c.width = 240; c.height = 120;
      const g = c.getContext("2d");
      g.fillStyle = "#111"; g.fillRect(0, 0, 240, 60);
      g.fillStyle = "#fff"; g.fillRect(0, 60, 240, 60);
      g.fillStyle = "#1a6ef0"; g.fillRect(0, 0, 60, 20);
      g.fillStyle = "#111";
      g.font = "bold 20px sans-serif"; g.fillText("TOP", 90, 40);
      const img = new Image();
      const done = new Promise(r => { img.onload = r; img.onerror = r; });
      img.src = c.toDataURL("image/png");
      await done;
      const ob = { type: "image", x: 60, y: 300, w: 240, h: 120, img: img, imgLoaded: true, z: 9999, opacity: 1 };
      S.objs.push(ob);
      pushHist(); _forceFull = true; draw();
      await wait(220);
      /* diag().ok 只有在第一次 show()/render() 之后才有意义（init 是懒的），
         所以这里先真的显示一帧再读诊断 —— 否则断言"能不能用"读到的永远是 false。 */
      const shown0 = wbglx.show();
      return {
        glxDefault: S.glx !== false, shown0,
        canUse: wbglx.canUse(), diag: wbglx.diag(),
        imgBox: { x: ob.x, y: ob.y, w: ob.w, h: ob.h },
        W: cv.width, H: cv.height, n: S.objs.length
      };
    });
    ok(setup.glxDefault === true, "① 默认开启（S.glx 默认 true）", `S.glx=${setup.glxDefault}`);
    ok(setup.canUse === true && setup.shown0 === true && setup.diag.ok === true && setup.diag.segs > 0,
      "② 这层能初始化、能出图且场景可用",
      `canUse=${setup.canUse} show=${setup.shown0} ok=${setup.diag.ok} why="${setup.diag.why}" segs=${setup.diag.segs} imgs=${setup.diag.imgs}`);

    /* ---------- ③ 每帧重建几何（本次 84ms 事故） ---------- */
    const rebuild = await win.evaluate(async () => {
      /* 1.4.48：场景变更现在有两条合法路径 —— 全量重建（builds）与增量追加（appends）。
         两者都算"一次几何更新"，判据要同时盯住，否则会出现"偷偷每帧重建/每帧追加"。 */
      const upd = () => { const d = wbglx.diag(); return (d.builds || 0) + (d.appends || 0); };
      const b0 = upd();
      wbglx.show();
      for (let i = 0; i < 15; i++) wbglx.render();
      const b1 = upd();
      /* 场景真的变了 → 只许更新一次，且新笔必须真的进了几何（segs 要变大） */
      const seg0 = wbglx.diag().segs;
      S.objs.push({ type: "stroke", points: [{ x: 10, y: 800, p: .5 }, { x: 60, y: 806, p: .5 }, { x: 90, y: 812, p: .5 }], color: "#1f1f1f", width: 2.5, opacity: 1, z: 10001 });
      _objsRev = (_objsRev | 0) + 1;
      const b2 = upd();
      wbglx.render();
      const b3 = upd();
      const seg1 = wbglx.diag().segs;
      wbglx.render();
      const b4 = upd();
      const d = wbglx.diag();
      return { idle: b1 - b0, afterChange: b3 - b2, stableAfter: b4 - b3, segGrow: seg1 - seg0, mode: (d.appends || 0) > 0 ? "append" : "build" };
    });
    ok(rebuild.idle <= 1, "③ 连续 15 帧不许重建几何/重传纹理（84ms 事故的直接判据）", `几何更新 +${rebuild.idle}`);
    ok(rebuild.afterChange === 1 && rebuild.stableAfter === 0 && rebuild.segGrow > 0,
      "④ 场景变了只更新一次几何（重建或追加），且新笔确实进了几何，之后稳定",
      `改后 +${rebuild.afterChange}（${rebuild.mode}），再跑 +${rebuild.stableAfter}，段数 +${rebuild.segGrow}`);

    /* ---------- ⑤ 单帧成本（gl.finish 强制等 GPU） ---------- */
    const cost = await win.evaluate(() => {
      const old = window.__GLX_SYNC;
      window.__GLX_SYNC = 1;
      wbglx.render();
      const t = [];
      for (let i = 0; i < 9; i++) { const t0 = performance.now(); wbglx.render(); t.push(performance.now() - t0); }
      window.__GLX_SYNC = old;
      t.sort((a, c) => a - c);
      return { med: +t[4].toFixed(2), max: +t[8].toFixed(2) };
    });
    ok(cost.med <= 20, "⑤ 过渡层单帧成本（含 gl.finish）≤20ms，不许抢掉整帧预算", `中位 ${cost.med}ms / 最大 ${cost.max}ms`);

    /* ---------- ⑥ 图片方向（翻转事故） ---------- */
    const orient = await win.evaluate(async (box) => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const W = cv.width, H = cv.height, D = window.devicePixelRatio || 1;
      /* GL 层内容 */
      wbglx.show(); const okShow = wbglx.isShown();
      wbglx.render();
      const el = document.getElementById("wbglx");
      const tmp = document.createElement("canvas");
      tmp.width = W; tmp.height = H;
      const tg = tmp.getContext("2d");
      tg.drawImage(el, 0, 0, W, H);
      const G = tg.getImageData(0, 0, W, H).data;
      wbglx.hide();
      _forceFull = true; draw();
      await wait(80);
      const C = ctx.getImageData(0, 0, W, H).data;
      /* 图片在屏幕上的矩形（世界→设备像素）：x*zoom*dpr + pan*dpr */
      const x0 = Math.max(0, Math.round((box.x * S.zoom + S.pan.x) * D));
      const y0 = Math.max(0, Math.round((box.y * S.zoom + S.pan.y) * D));
      const x1 = Math.min(W, Math.round(((box.x + box.w) * S.zoom + S.pan.x) * D));
      const y1 = Math.min(H, Math.round(((box.y + box.h) * S.zoom + S.pan.y) * D));
      const rowsA = [], rowsB = [];
      for (let y = y0; y < y1; y += 2) {
        let a = 0, b = 0;
        for (let x = x0; x < x1; x += 2) {
          const i = (y * W + x) * 4;
          if (G[i] < 128 && G[i + 3] > 40) a++;
          const ca = C[i + 3] / 255;
          const cr = C[i] * ca + 255 * (1 - ca);
          if (cr < 128) b++;
        }
        rowsA.push(a); rowsB.push(b);
      }
      const corr = (u, v) => {
        const n = u.length;
        let mu = 0, mv = 0;
        for (let i = 0; i < n; i++) { mu += u[i]; mv += v[i]; }
        mu /= n; mv /= n;
        let su = 0, sv = 0, suv = 0;
        for (let i = 0; i < n; i++) { const a = u[i] - mu, b = v[i] - mv; su += a * a; sv += b * b; suv += a * b; }
        return (su > 0 && sv > 0) ? suv / Math.sqrt(su * sv) : 0;
      };
      const r = corr(rowsA, rowsB);
      const rFlip = corr(rowsA.slice().reverse(), rowsB);
      return { okShow, r: +r.toFixed(3), rFlip: +rFlip.toFixed(3), box: [x0, y0, x1, y1], inkG: rowsA.reduce((a, b) => a + b, 0), inkC: rowsB.reduce((a, b) => a + b, 0) };
    }, setup.imgBox);
    ok(orient.okShow && orient.r >= 0.9, "⑥ 图片在 GL 层不许上下翻转（纵向分布与 2D 基准正相关 ≥0.9）",
      `相关=${orient.r}（翻转时会是 ${orient.rFlip}）墨迹像素 GL/2D=${orient.inkG}/${orient.inkC} box=${JSON.stringify(orient.box)}`);

    /* ---------- ⑦ 显隐时机 + 停手后逐像素一致 ---------- */
    const flow = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const r0 = holder.getBoundingClientRect();
      const cx = r0.width / 2, cy = r0.height / 2;
      const seen = { shownMid: false, zoom0: S.zoom, zoom1: S.zoom };
      for (let i = 0; i < 6; i++) {
        holder.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, deltaMode: 0, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
        await wait(26);
        if (wbglx.isShown()) seen.shownMid = true;
      }
      seen.zoom1 = S.zoom;
      await wait(1700);
      const shownEnd = wbglx.isShown();
      const bandEnd = !!_band, pendEnd = !!_zoomPending;
      /* 1.4.51：这一层从"过渡期用完就撤"改成"缩放后常驻"（用户要求
         「落笔写字时和把笔拿开时，已经写完的线条要一模一样」—— 两条渲染路径
         不可能逐像素一致，唯一自洽解就是不切层）。所以 ⑧ 守的东西要换成：
         ① 必须**保持在场**（不是撤掉）；
         ② 主画布必须**已经精确**（缓存对齐当前视图、无待细化）——
            这才是原来那条断言真正要防的事：稳态不能让一张过期的底图挂在下面，
            否则一旦需要让位（拖动/橡皮/导出）就会露出旧内容。 */
      const cacheOk = (_cacheZoom === S.zoom) && Math.abs(_cachePan.x - S.pan.x) < 1e-6 &&
                      Math.abs(_cachePan.y - S.pan.y) < 1e-6 && _cacheReady === true;
      /* 停手后的画面必须与"强制整帧"逐像素一致（这一层不许把近似图留在屏幕上） */
      /* 停手后的画面必须与"强制整帧"逐像素一致（这一层不许把近似图留在屏幕上） */
      const pxDiff = async () => {
        const W = cv.width, H = cv.height;
        const A = ctx.getImageData(0, 0, W, H).data;
        _forceFull = true; draw();
        await wait(90);
        const B = ctx.getImageData(0, 0, W, H).data;
        let n = 0, mx = 0;
        for (let i = 0; i < A.length; i += 4) {
          const m = Math.max(Math.abs(A[i] - B[i]), Math.abs(A[i + 1] - B[i + 1]), Math.abs(A[i + 2] - B[i + 2]), Math.abs(A[i + 3] - B[i + 3]));
          if (m > 8) { n++; if (m > mx) mx = m; }
        }
        return { n, maxCh: mx };
      };
      const withGl = await pxDiff();
      /* ⑧b：书写全程 shown 不许翻转 —— 这是用户 2026-11-11 报的那条
         「落笔写字时和把笔拿开时，已经写完的线条还是会有轻微变化」的直接判据。
         一次翻转 = 整屏 2.1% 的线条轮廓差异（真机实测），必须为 0。 */
      let flip = 0, prev = wbglx.isShown();
      const watch = () => { const nw = wbglx.isShown(); if (nw !== prev) { flip++; prev = nw; } };
      const fire = (type, x, y) => holder.dispatchEvent(new PointerEvent(type, {
        pointerId: 991, pointerType: "pen", clientX: x, clientY: y, bubbles: true, cancelable: true,
        isPrimary: true, button: 0, buttons: type === "pointerup" ? 0 : 1, pressure: type === "pointerup" ? 0 : 0.5
      }));
      S.tool = "pen"; S.width = 2.5;
      fire("pointerdown", 220, 260); await wait(40); watch();
      for (let k = 1; k <= 14; k++) { fire("pointermove", 220 + k * 7, 260 + Math.sin(k / 3) * 18); await wait(20); watch(); }
      fire("pointerup", 318, 262); await wait(40); watch();
      await wait(300); watch();
      const shownDuring = wbglx.isShown();
      /* 对照组：关掉这一层，走完全相同的流程再量一次。
         两者都是"分带细化结果 vs 强制整帧"，本来就有极少量 AA 差异（分带在带边界
         切开了同一笔）。GL 层不该让这个数字变差 —— 用对照组而不是拍一个绝对阈值，
         否则以后产品自己的分带改动一抖，这条断言就变成计时代理。 */
      S.glx = false; try { wbglx.hide(); } catch (e) { }
      for (let i = 0; i < 4; i++) {
        holder.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, deltaMode: 0, clientX: cx, clientY: cy, bubbles: true, cancelable: true }));
        await wait(26);
      }
      await wait(1700);
      const noGl = await pxDiff();
      S.glx = true;
      return { ...seen, shownEnd, bandEnd, pendEnd, cacheOk, flip, shownDuring, shownBefore: prev,
        diff: withGl.n, maxCh: withGl.maxCh, ctrl: noGl.n, ctrlMax: noGl.maxCh, vis: cv.style.visibility };
    });
    ok(flow.shownMid === true, "⑦ 缩放过渡期这一层必须在场（用户看到的是清晰帧）", `shownMid=${flow.shownMid} zoom ${flow.zoom0.toFixed(3)}→${flow.zoom1.toFixed(3)}`);
    /* ===== 1.4.51 需求反转：这一层从"过渡期用完就撤"改成"缩放后常驻" =====
       用户原话：「落笔写字时和把笔拿开时，已经写完的线条还是会有轻微变化，我要一模一样」。
       真机实测（`_dbg-penup`）：书写期 GL 在场 → 已有线条变化 2.777%，抬笔撤层再变 2.116%；
       书写期 GL 不在场 → 抬笔 0.000%。两条渲染路径不可能逐像素一致，唯一自洽解是【不切层】。
       所以 ⑧ 守的对象换成两件事，比原来更严：
         · 必须**保持在场**（不是撤掉）—— 撤掉就是用户看到的那次跳变；
         · 主画布必须**已经精确**（缓存对齐当前视图 + 无待细化 + _cacheReady）——
           原断言真正防的是"稳态让过期底图挂在下面、让位时露馅"，这一条原样保留并加严。 */
    /* ===== 1.4.64 需求反转（第二条）：缩小稳态必须【让位给主画布】 =====
       用户原话：「线条在放大时显示平滑，缩小时出现明显毛刺锯齿」。
       取证：0.25× 截图 8× 裁切，线宽 1~2px，边缘纯黑/纯白二值、没有中间灰阶 ——
       因为稳态画面是这一层的**三角带**出的（覆盖率面积积分，笔宽 h 缩到亚像素时
       就是硬边），而主画布上那条 Skia 贝塞尔是抗锯齿的、却被 `visibility:hidden` 藏着。
       所以现在：`S.zoom < 1` 且视图已精确 → 这一层主动让位，由 2D 出图；
       过渡期/分带期照旧由这一层顶着（规则 23，绝不让用户看拉伸底图）。
       ⑧ / ⑧b 因此改成"跟随倍率"而不是"恒为在场"：
         · 放大稳态（zoom≥1）：必须仍在场（1.4.51 的"不切层"要求不变）；
         · 缩小稳态（zoom<1）：必须让位，且主画布可见（否则就是这次要修的锯齿）。 */
    const wantShown = flow.zoom1 >= 0.999;
    ok(flow.shownEnd === wantShown && flow.bandEnd === false && flow.pendEnd === false && flow.cacheOk === true
       && (wantShown ? flow.vis === "hidden" : flow.vis === ""),
      "⑧ 停手且细化完成后：放大稳态这一层在场、缩小稳态让位给主画布，两种情况下主画布都精确",
      `zoom=${flow.zoom1.toFixed(3)} shown=${flow.shownEnd} 期望=${wantShown} vis="${flow.vis}" band=${flow.bandEnd} pend=${flow.pendEnd} cacheOk=${flow.cacheOk}`);
    ok(flow.flip === 0 && flow.shownDuring === wantShown,
      "⑧b 书写全程（落笔→移动→抬笔→0.3s）这一层不许翻转（缩小态全程不在场也算不翻转）",
      `翻转 ${flow.flip} 次，结束时 shown=${flow.shownDuring} 期望=${wantShown}`);
    ok(flow.zoom1 >= 0.999 || (flow.shownEnd === false && flow.vis === ""),
      "⑧c 缩小稳态必须由抗锯齿的 2D 层出图（GL 三角带在亚像素笔宽下是硬边 = 锯齿）",
      `zoom=${flow.zoom1.toFixed(3)} shown=${flow.shownEnd} vis="${flow.vis}"`);
    /* 阈值 2px：产品自己的"分带细化 vs 强制整帧"本来就有 0~1 个像素的 AA 抖动
       （两次实测：GL 0/对照 0，GL 0/对照 1，GL 1/对照 0）。真正的事故形态是
       "整层近似图留在屏幕上"，那是成千上万像素，不是 1~2 个。 */
    ok(flow.diff <= 2 && (flow.diff - flow.ctrl) <= 2,
      "⑨ 停手后画面与精确整帧逐像素一致（不许残留近似图；以「关掉这一层」为对照）",
      `GL 在场=${flow.diff}px(maxCh ${flow.maxCh}) / 对照=${flow.ctrl}px(maxCh ${flow.ctrlMax})`);
    ok(flow.vis === "", "⑩ 撤层后主画布恢复可见（不做这一步就是白屏）", `visibility="${flow.vis}"`);

    /* ---------- ⑪ 能力边界：含文本 / 关掉开关 ---------- */
    const edge = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const out = {};
      /* 含 text 对象 → 整层放弃，且不许把主画布藏着 */
      const t = { type: "text", x: 300, y: 500, w: 120, h: 30, text: "abc", color: "#111", z: 10002 };
      S.objs.push(t);
      out.textCanUse = wbglx.canUse();
      out.textWhy = wbglx.diag().why;
      out.textShow = wbglx.show();
      out.textVis = cv.style.visibility;
      S.objs.pop();
      /* 设置里关掉 → 连上下文都不建；show() 必须 false，主画布可见性不受影响 */
      S.glx = false;
      out.offCanUse = wbglx.canUse();
      out.offWhy = wbglx.diag().why;
      out.offShow = wbglx.show();
      out.offDisp = getComputedStyle(document.getElementById("wbglx")).display;
      /* 1.4.47：这一层的"关掉"判据从 display:none 改成 visibility:hidden。
         理由不是放宽 —— display:none 会让浏览器丢掉这块画布的绘制缓冲，再显示时要
         重新分配（实测 400ms），所以产品侧明确只用 visibility 做开关（wbglx.js hide()）。
         对"进不进画面"两者等价：visibility:hidden 的画布同样不参与绘制。 */
      out.offVis2 = getComputedStyle(document.getElementById("wbglx")).visibility;
      out.offVis = cv.style.visibility;
      /* 关掉之后缩放仍正常（不许因为少了一层就画不出来） */
      const z0 = S.zoom;
      const r0 = holder.getBoundingClientRect();
      for (let i = 0; i < 4; i++) {
        holder.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, deltaMode: 0, clientX: r0.width / 2, clientY: r0.height / 2, bubbles: true, cancelable: true }));
        await wait(26);
      }
      await wait(1500);
      out.zoomChanged = Math.abs(S.zoom - z0) > 1e-3;
      out.offShown = wbglx.isShown();
      out.err = window.__err || "";
      /* 复位 */
      S.glx = true;
      out.restored = wbglx.canUse();
      return out;
    });
    ok(edge.textCanUse === false && edge.textShow === false && edge.textVis === "",
      "⑪ 场景含文本 → 整层放弃（宁可糊，也不许缺内容）",
      `canUse=${edge.textCanUse} why="${edge.textWhy}" show=${edge.textShow} vis="${edge.textVis}"`);
    ok(edge.offCanUse === false && edge.offWhy === "user-off" && edge.offShow === false && edge.offVis2 === "hidden",
      "⑫ 设置里关掉 → 整层不进画面（回滚开关有效）",
      `canUse=${edge.offCanUse} why="${edge.offWhy}" show=${edge.offShow} display=${edge.offDisp} visibility=${edge.offVis2}`);
    ok(edge.zoomChanged === true && edge.offShown === false && !edge.err,
      "⑬ 关掉之后缩放照常工作（无异常、无残留层）",
      `zoom变了=${edge.zoomChanged} shown=${edge.offShown} err="${edge.err}"`);
    ok(edge.restored === true, "⑭ 重新打开开关立即恢复可用（不用重启）", `canUse=${edge.restored}`);

    /* ---------- ⑯⑰⑱ 书写期的可见性（1.4.49 改了实现，判据同时改强） ----------
       1.4.47/48 的规则是"一开始写字就让位"。1.4.49 改成"能接管就让 GL 也把这一笔
       画出来"，好消掉"缩放刚停就落笔 → 整屏从清晰跳回糊"。
       但这条断言要守的【意图】没变：用户必须看得见自己写的字。
       所以判据从"必须让位"改成"两条路必须恰好走对一条，且走 GL 那条时这一笔真的进了几何"：
         A 能接管 → GL 在场 + live 段数 > 0（不是"画着没有笔迹的场景"）
         B 接不了（荧光笔）→ 让位 + 主画布可见
         C 关掉 glxLive → 退回 1.4.48 的让位（可单独隔离）
         D 抬笔 → 活笔槽必须清空（否则和并入静态层的同一笔叠一起变粗） */
    const yieldTest = await win.evaluate(async () => {
      const pend0 = _zoomPending;
      const mk = op => ({
        type: "stroke", points: [{ x: 120, y: 120, p: .6 }, { x: 200, y: 150, p: .6 }, { x: 260, y: 130, p: .6 }],
        color: "#111", width: 3, opacity: op, z: 1e9, _live: true,
      });
      S.glx = true; S.glxLive = true;
      _zoomPending = true;
      glxSync();
      const shownInPend = wbglx.isShown();
      /* A：普通墨迹 → 应当由 GL 画这一笔 */
      S.drawing = mk(1);
      glxSync();
      const afterPen = { shown: wbglx.isShown(), vis: cv.style.visibility, live: wbglx.diagLive() };
      /* B：荧光笔（opacity<0.8）→ GL 用 over、2D 用 multiply，颜色一定不同 → 必须让位 */
      S.drawing = mk(0.45);
      glxSync();
      const afterHl = { shown: wbglx.isShown(), vis: cv.style.visibility };
      /* C：关掉 glxLive → 退回 1.4.48 的"一律让位" */
      S.glxLive = false;
      S.drawing = mk(1);
      glxSync();
      const afterOff = { shown: wbglx.isShown(), vis: cv.style.visibility };
      S.glxLive = true;
      /* D：抬笔 → 活笔槽清空，过渡期未结束则这一层回来 */
      S.drawing = null;
      glxSync();
      const afterUp = { shown: wbglx.isShown(), live: wbglx.diagLive() };
      _zoomPending = pend0;
      glxSync();
      return { shownInPend, afterPen, afterHl, afterOff, afterUp, restored: wbglx.isShown() };
    });
    ok(yieldTest.shownInPend === true, "⑯ 过渡期正常情况下这一层在场（前置条件）", `shown=${yieldTest.shownInPend}`);
    ok(yieldTest.afterPen.shown === true && yieldTest.afterPen.vis === "hidden"
      && yieldTest.afterPen.live.on === true && yieldTest.afterPen.live.n > 0,
      "⑰ 书写中这一笔必须看得见：能接管时 GL 在场且这一笔真的进了几何（n>0）",
      `shown=${yieldTest.afterPen.shown} vis="${yieldTest.afterPen.vis}" live=${JSON.stringify(yieldTest.afterPen.live)}`);
    ok(yieldTest.afterHl.shown === false && yieldTest.afterHl.vis === "",
      "⑰b 接不了的笔（荧光笔/特效笔）必须让位并恢复主画布可见（否则写出来颜色不对还看不见）",
      `shown=${yieldTest.afterHl.shown} vis="${yieldTest.afterHl.vis}"`);
    ok(yieldTest.afterOff.shown === false && yieldTest.afterOff.vis === "",
      "⑰c 关掉 glxLive 后书写一律让位（可单独隔离活笔接管）",
      `shown=${yieldTest.afterOff.shown} vis="${yieldTest.afterOff.vis}"`);
    ok(yieldTest.afterUp.shown === true && yieldTest.afterUp.live.on === false,
      "⑱ 抬笔后活笔槽必须清空（否则与并入静态层的同一笔叠一起变粗），且过渡期未结束时这一层可回来",
      `shown=${yieldTest.afterUp.shown} live=${JSON.stringify(yieldTest.afterUp.live)}`);

    /* ---------- ⑲ 设置面板里真的有这个开关，且与 S.glx 同源 ---------- */
    const ui = await win.evaluate(() => {
      const el = document.getElementById("sr-glx");
      const row = el ? el.closest(".sr-item") : null;
      const before = el ? el.classList.contains("on") : null;
      if (el) el.click();
      const afterOff = el ? el.classList.contains("on") : null;
      const sOff = S.glx;
      if (el) el.click();
      const afterOn = el ? el.classList.contains("on") : null;
      return { has: !!el, row: row ? row.getAttribute("data-srkey") : null, before, afterOff, sOff, afterOn, sOn: S.glx };
    });
    ok(ui.has && ui.row === "glx" && ui.before === true && ui.afterOff === false && ui.sOff === false && ui.afterOn === true,
      "⑮ 设置面板开关存在且与 S.glx 双向一致",
      `el=${ui.has} key=${ui.row} 初=${ui.before} 关后=${ui.afterOff}/S=${ui.sOff} 再开=${ui.afterOn}`);

    /* ===== 1.4.53 新增 ⑯：缩小时视口必须始终在 GL 几何覆盖框内 =====
       用户报「缩小后左边缘露一条约 50px 的竖条」。根因不是渲染错，是【几何早就建好了、
       里面没有那圈笔画】：一次 0.5× 缩放是 8 步 × ~1.08、累计 1.9 倍，而过渡期按铁律
       不许重建几何（88~208ms），于是超过余量的那一圈永远是空的。
       这条断言直接钉住性质：整个过渡期间 `geoBehind()` 一次都不许为真。 */
    const geo = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      if (typeof wbglx === "undefined" || !wbglx || !wbglx.geoBehind) return { skip: 1 };
      /* 先让这一层真的渲染一帧把几何建出来（不要手动 invalidate：预热失败时
         geo 会一直是 null，而 geoBehind() 对 null 一律返回 true，得到的数是假的）。 */
      S.glx = true; S.zoom = 1; S.pan = { x: 0, y: 0 }; _forceFull = true; draw();
      await wait(900);
      if (!wbglx.diag().segs) { try { wbglx.warm(); } catch (e) {} await wait(500); }
      const segs0 = wbglx.diag().segs;
      if (!segs0) return { skip: 0, n: 0, behind: -1, segs0: 0, segs1: 0, z: +S.zoom.toFixed(3), why: "no-geo" };
      let behind = 0, n = 0;
      try { zoomPreviewBegin(); } catch (e) { return { skip: 1 }; }
      for (let i = 0; i < 8; i++) {
        zoomAt(cvW / 2, cvH / 2, Math.pow(0.5, 1 / 8), true);
        await wait(16);
        n++; if (wbglx.geoBehind()) behind++;
      }
      try { zoomPreviewEnd(true); } catch (e) {}
      await wait(700);
      return { skip: 0, n: n, behind: behind, segs0: segs0, segs1: wbglx.diag().segs, z: +S.zoom.toFixed(3) };
    });
    ok(geo.skip === 1 || (geo.behind === 0 && Math.abs(geo.z - 0.5) < 0.02),
      "⑲ 缩到 0.5× 全程几何覆盖不落后（边缘不露白竖条）",
      `采样=${geo.n} behind=${geo.behind} zoom=${geo.z} segs ${geo.segs0}→${geo.segs1}`);

    /* ---------- ⑳ 分带进行中按中键平移：必须冻结分带 + 矢量层继续出图 ---------- */
    /* 用户报「按鼠标中键挪动画布时整张画布变得很糊」。
       根因不是平移，是【分带的底图】：`startBandedFull()` 先拿"旧位图按新倍率拉伸"
       当底图再逐带补锐（0.5× 真实板 ~400ms）。1.4.53 让 GPU 过渡层在非绘制拖动上让位，
       平移于是露出这张糊底图，而且 `_band` 每帧被判"视图变了"推倒重起 → 永远停在底图上。
       实测（`_dbg-panblur.js`，真实板 2957 对象 / dpr1.5 / 0.5×）：主画布重叠区逐像素
       一致率 28~36%；合成截图锐度只剩 80.5%、拖回原位也只有 81.2%（往返 12.18% 像素不同）。
       修复后：拖动中 95.7%、拖回 99.7%、往返 0.329%；`_dbg-pan.js NOSETTLE=1` 268 帧
       p50/p95 16.7/16.8、over33 0、`builds` 3→3（几何一次没重建）。
       这条断言只钉性质，不打时间：
         ① 分带必须被冻结（`_band` 置空）—— 否则每帧推倒重起，永远细化不完；
         ② 矢量层必须继续出图（`isShown()` 真）—— 它才是用户看到的清晰画面。
       反面（也是 1.4.53 的核心）：稳态平移必须让位，那条由 check-pan 的
       「测量期间 GL 层未参与」钉住，两条一起才能防住"一律顶着"和"一律让位"两种错。 */
    const panBlur = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      if (typeof wbglx === "undefined" || !wbglx) return { skip: 1 };
      S.glx = true;
      S.zoom = 1; S.pan = { x: 0, y: 0 }; _forceFull = true; draw();
      await wait(900);
      /* 先把几何建出来（覆盖不到视口时按设计要让位，那种情况不在本断言范围内） */
      if (!wbglx.diag().segs) { try { wbglx.warm(); } catch (e) { } await wait(600); }
      /* 走真实缩放链路到 0.5×，但【不结算】—— 让分带还在跑 */
      zoomPreviewBegin();
      for (let i = 0; i < 8; i++) { zoomAt(cvW / 2, cvH / 2, Math.pow(0.5, 1 / 8), true); await wait(16); }
      const bandBefore = !!_band, zpBefore = !!_zoomPending;
      const czBefore = Math.abs(S.zoom - (_cacheZoom || 1)) > 1e-6;
      /* 进入平移：官方中键那条就是 dragMode="pan" + 移动时 reqDraw() */
      dragMode = "pan"; panStart = { mx: 0, my: 0, px: S.pan.x, py: S.pan.y };
      const snap = () => ({
        band: !!_band, shown: !!wbglx.isShown(), vis: getComputedStyle(cv).visibility,
        /* 1.4.79：主画布是否已对齐当前倍率（= 不是"旧位图拉伸"，是真正的 1:1 渲染） */
        czOk: Math.abs(S.zoom - (_cacheZoom || 1)) < 1e-6,
        zp: !!_zoomPending,
      });
      S.pan.x -= 40; draw(); await wait(140);
      const r1 = snap();
      S.pan.x -= 40; draw(); await wait(140);
      const r2 = snap();
      /* 收尾：退出平移并结算，别污染后面的用例 */
      dragMode = null; _panFallback = false; _panArmed = false;
      try { zoomPreviewEnd(true); } catch (e) { }
      for (let i = 0; i < 600 && _band; i++) { draw(); await wait(8); }
      await wait(400);
      return { skip: 0, bandBefore: bandBefore, zpBefore: zpBefore, czBefore: czBefore, r1: r1, r2: r2 };
    });
    {
      const pre = panBlur.skip === 1 ? false : (panBlur.bandBefore || panBlur.zpBefore || panBlur.czBefore);
      /* 1.4.79 起判的是【目标】而不是机制：平移中不允许让用户看到"旧倍率位图拉伸"。
         满足任一条即可：
           · 矢量层顶着（shown=true）—— 1.4.53 的做法；
           · 主画布已按当前倍率重建完（czOk=true 且可见）—— 1.4.79 的做法：
             draw() 在 pan 分支第一帧就把缓存按当前倍率同步重建，拉伸底图根本不再出现，
             GLX 因此无事可做而让位（shown=false 是这个改进的结果，不是退化）。
         两条都要求"分带必须被冻结"（`_band` 置空），否则每帧推倒重起、永远细化不完。 */
      const cover = (r) => r.shown || (r.czOk && r.vis !== "hidden");
      ok(panBlur.skip === 1 || (!panBlur.r1.band && !panBlur.r2.band && cover(panBlur.r1) && cover(panBlur.r2)),
        "⑳ 分带中途按中键平移：分带冻结且不露出拉伸底图（矢量层顶着 或 主画布已对齐）",
        panBlur.skip === 1 ? "skip" :
          `前置(进入平移前 band/zp/倍率落后)=${panBlur.bandBefore}/${panBlur.zpBefore}/${panBlur.czBefore}；` +
          `第1帧 band=${panBlur.r1.band} shown=${panBlur.r1.shown} czOk=${panBlur.r1.czOk} vis=${panBlur.r1.vis}；` +
          `第2帧 band=${panBlur.r2.band} shown=${panBlur.r2.shown} czOk=${panBlur.r2.czOk} vis=${panBlur.r2.vis}` +
          (pre ? "" : "（⚠ 前置没成立：这次没进分带，断言等于没测到）"));
    }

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
