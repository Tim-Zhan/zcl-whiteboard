/* 缩放/拖拽过渡期的"画布边界" —— 1.4.110
   用户原话：「缩放过程中拖拽画布画布边界会显示」。

   症状（实测 `_probe-zoombound2.js`，视口 1384×861 @dpr1，滚轮连缩 6 格）：
     zoom=1.000 → #wb-canvas 屏幕矩形 1384×861 @0,0     （盖满）
     zoom=0.718 → #wb-canvas 屏幕矩形 994×619  @195,121 （右空 195 / 底空 242）
   漏出来的是 #page-canvas 的浅灰底色 ⇒ 白板变成"浮在灰底上的白矩形"，直边即"画布边界"。

   根因：合成器过渡只对 #wb-canvas 做 translate+scale，而它的位图只覆盖旧视口那么大；
   k<1 时物理上盖不满。且一轮手势里 `_zPrev` 只记一次 ⇒ 漏出面积随滚轮累积。

   修法：`#zbg-canvas` 垫层，用【同一组 (k,dx,dy) + 同一份网格 pattern + 同一组相位】
   把底色+网格铺满视口（详见 zbgPaint 注释）。

   ⚠ 判据必须看【合成后的屏幕像素】：主画布位图被合成器双线性缩小、垫层是把 pattern
     按 k 缩放后重采样 —— 两张"源位图"的线宽/灰度本来就不同，只有截屏才是用户看到的东西。

   判据（19 条）：
     A 前提 2：过渡真的建立了且 k<1；主画布矩形真的盖不满视口（否则用例无效）
     B 覆盖 3：垫层可见；垫层矩形=视口；接缝两侧都识别到网格线（判据有效性）
     C 接缝 4：跨接缝网格间距极差 < 1.5px；跨缝那一格 = 一格；两侧底色相等；漏出区是白板底色
     D 生命周期 3：收尾后立刻撤；放大（k>1）不画；拖拽期同样盖住
     E 回滚/成本 2：`__ZBGOFF=1` 时不可见；单帧 < 4ms
     F 内容层 5（1.4.111）：内容层就是缓存画布本体且挂在 #wb-canvas 之下；
       旧视口之外的内容真的上屏；与主画布逐像素对齐（≤2.5px）；收尾后摘除；
       `__ZMTOFF=1` 退回 1.4.110

   用法：node build/verify/check-zoombound.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9786);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 120; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

const PREP = () => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  newBoard("zoombound");
  return __sleep(600).then(() => {
    try { closePop && closePop(); } catch (e) { }
    S.objs = []; S.sel = []; S.bg = "#ffffff"; S.grid = "grid"; S.tool = "pen";
    for (let k = 0; k < 120; k++) {
      const pts = [], x0 = 60 + (k % 10) * 200, y0 = 60 + (Math.floor(k / 10) % 8) * 160;
      for (let i = 0; i < 18; i++) pts.push({ x: x0 + i * 8, y: y0 + Math.sin(i / 3) * 26, p: 0.5 });
      S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 3, opacity: 1, z: k + 1 });
    }
    /* 有文字 ⇒ wbglx.canUse() 为假 = 真实板里"没有 GPU 过渡层顶着"的那一路（用户环境） */
    S.objs.push({ type: "text", x: 20, y: 20, w: 200, h: 30, text: "边界", size: 20, color: "#111", z: 999999 });
    S.zoom = 1; S.pan = { x: 0, y: 0 };
    bumpScene(); _forceFull = true; draw();
    return { n: S.objs.length, glx: (() => { try { return !!wbglx.canUse(); } catch (e) { return "err"; } })() };
  });
};

const STARTA = (arg) => {
  const steps = (arg && arg.steps) || 11;
  const drag = !!(arg && arg.drag);
  S.zoom = 1; S.pan = { x: 0, y: 0 };
  _forceFull = true; draw();
  const began = !!zoomPreviewBegin();
  const ex = { clientX: innerWidth / 2, clientY: innerHeight / 2 };
  for (let i = 0; i < steps; i++) zoomAt(ex, 0.97, undefined, true);
  if (drag) {
    dragMode = "pan";
    for (let i = 0; i < 5; i++) { S.pan.x -= 22; S.pan.y -= 16; draw(); }
  }
  const k = S.zoom / (_zPrev ? _zPrev.zoom : S.zoom);
  const dx = S.pan.x - (_zPrev ? _zPrev.pan.x * k : 0);
  const dy = S.pan.y - (_zPrev ? _zPrev.pan.y * k : 0);
  const cvEl = document.querySelector("#wb-canvas");
  const zbg = document.querySelector("#zbg-canvas");
  const r = cvEl.getBoundingClientRect(), h = document.querySelector("#canvas-holder").getBoundingClientRect();
  const zr = zbg.getBoundingClientRect();
  window.__SEAM = { k, dx, dy, seamX: dx + k * cvW, u: _gridPat ? _gridPat.u : 0 };
  return {
    began, k: +k.toFixed(4),
    cvRect: [+r.left.toFixed(1), +r.top.toFixed(1), +r.width.toFixed(1), +r.height.toFixed(1)],
    hold: [+h.width.toFixed(1), +h.height.toFixed(1)],
    gap: { r: +(h.right - r.right).toFixed(1), b: +(h.bottom - r.bottom).toFixed(1) },
    zbgVis: getComputedStyle(zbg).visibility,
    zbgRect: [+zr.left.toFixed(1), +zr.top.toFixed(1), +zr.width.toFixed(1), +zr.height.toFixed(1)],
  };
};

/* 用截屏像素（= 用户真正看到的东西）量接缝 */
const SEAM = async (arg) => {
  const b64 = arg.b64, Y = arg.y || 430;
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  const bmp = await createImageBitmap(new Blob([u8], { type: "image/png" }));
  const c = document.createElement("canvas"); c.width = bmp.width; c.height = bmp.height;
  const g = c.getContext("2d"); g.drawImage(bmp, 0, 0);
  const d = c.width / cvW;                                  /* 截屏像素 / CSS 像素 */
  const row = g.getImageData(0, Math.round(Y * d), c.width, 1).data;
  const lum = i => 0.299 * row[i * 4] + 0.587 * row[i * 4 + 1] + 0.114 * row[i * 4 + 2];
  const N = c.width;

  const sm = window.__SEAM;
  const seam = Math.round(sm.seamX * d);
  const near = Math.round(250 * d);
  const x0 = Math.max(2, seam - near), x1 = Math.min(N - 2, seam + near);

  /* 局部极小 + 比底色暗一点点就算一根网格线（合成后线很淡，绝对阈值不可靠） */
  const pick = (from, to) => {
    const bg = (() => { const a = []; for (let x = from; x < to; x++) a.push(Math.round(lum(x))); a.sort((p, q) => p - q); return a[Math.floor(a.length / 2)]; })();
    const th = bg - 2.5, out = [];
    let run = null;
    for (let x = from; x < to; x++) {
      const v = lum(x);
      if (v < th) { if (run === null) run = x; }
      else if (run !== null) { out.push(((run + x - 1) / 2) / d); run = null; }
    }
    if (run !== null) out.push(((run + to - 1) / 2) / d);
    return { bg, lines: out };
  };
  const L = pick(x0, seam - 1);
  const R = pick(seam + 1, x1);
  const all = L.lines.concat(R.lines);
  const gaps = [];
  for (let i = 1; i < all.length; i++) gaps.push(+(all[i] - all[i - 1]).toFixed(2));
  const sorted = gaps.slice().sort((a, b) => a - b);
  const medGap = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  /* 极差只允许一个离群：某一行正好压到笔迹/文字时，几根线会并成一段宽的暗区
     （那不是"断格"，是取样板撞到内容）。所以判据用"中位数 ±1.5 的覆盖率"，
     而不是"全段极差" —— 后者会被一根并掉的线整条判死。 */
  const outliers = gaps.filter(g => Math.abs(g - medGap) > 1.5);
  const spread = sorted.length ? +(sorted[sorted.length - 1] - sorted[0]).toFixed(2) : -1;
  const cross = (L.lines.length && R.lines.length) ? +(R.lines[0] - L.lines[L.lines.length - 1]).toFixed(2) : null;
  /* 底色：远离网格线的中位数（左右各取一段，避开各线的位置不重要——中位数天然免疫） */
  return {
    dpr: d, seamPx: seam, ku: +(sm.u * sm.k).toFixed(2),
    nL: L.lines.length, nR: R.lines.length, bgL: L.bg, bgR: R.bg,
    gaps, spread, cross, medGap: +medGap.toFixed(2), outliers: outliers.length,
    Lhead: L.lines.slice(-4).map(v => +v.toFixed(1)), Rhead: R.lines.slice(0, 4).map(v => +v.toFixed(1)),
  };
};

const END = () => {
  dragMode = null;
  try { endPanCompose(); } catch (e) { }
  try { zoomPreviewEnd(false); } catch (e) { }
  try { draw(); } catch (e) { }
  const z = document.querySelector("#zbg-canvas");
  return { vis: getComputedStyle(z).visibility, zp: !!_zPrev };
};
const STATE = () => ({ vis: getComputedStyle(document.querySelector("#zbg-canvas")).visibility, zp: !!_zPrev });

const IN = () => {
  S.zoom = 1; S.pan = { x: 0, y: 0 }; _forceFull = true; draw();
  zoomPreviewBegin();
  const ex = { clientX: innerWidth / 2, clientY: innerHeight / 2 };
  for (let i = 0; i < 8; i++) zoomAt(ex, 1.03, undefined, true);
  return { k: +(S.zoom / _zPrev.zoom).toFixed(3), vis: getComputedStyle(document.querySelector("#zbg-canvas")).visibility };
};
const OFFPROBE = () => {
  window.__ZBGOFF = 1;
  S.zoom = 1; S.pan = { x: 0, y: 0 }; _forceFull = true; draw();
  zoomPreviewBegin();
  const ex = { clientX: innerWidth / 2, clientY: innerHeight / 2 };
  for (let i = 0; i < 11; i++) zoomAt(ex, 0.97, undefined, true);
  const vis = getComputedStyle(document.querySelector("#zbg-canvas")).visibility;
  window.__ZBGOFF = 0;
  return vis;
};
const COST = () => {
  /* 必须在一个真的"盖不满"的过渡态里量：否则 zbgPaint 会走 covered 分支直接 return（0ms 是假的）*/
  S.zoom = 1; S.pan = { x: 0, y: 0 }; _forceFull = true; draw();
  zoomPreviewBegin();
  const ex = { clientX: innerWidth / 2, clientY: innerHeight / 2 };
  for (let i = 0; i < 11; i++) zoomAt(ex, 0.97, undefined, true);
  const vis = getComputedStyle(document.querySelector("#zbg-canvas")).visibility;
  const t0 = performance.now();
  for (let i = 0; i < 20; i++) zbgPaint();
  const ms = +((performance.now() - t0) / 20).toFixed(2);
  return { ms, vis };
};

/* ===== 1.4.111：内容层（视口外那圈余量里的内容） =====
   判据只能靠"往缓存余量里塞一个只有它才有的标记"：
   主画布位图上【没有】这个标记（它只写进了缓存画布），所以屏幕上只要能看到它，
   就只可能来自"缓存余量被当成了过渡底图"这一条路径。
   位置：缓存余量右侧 = 缓存设备 x `_cacheMdev+cv.width+20`（= 旧视口右边界外 20px）。 */
const MARKOPEN = (arg) => {
  const off = !!(arg && arg.off);
  window.__ZMTOFF = off ? 1 : 0;
  S.zoom = 1; S.pan = { x: 0, y: 0 }; _forceFull = true; draw();
  const d = window.devicePixelRatio || 1;
  const gx0 = _cacheMdev + cv.width + 20, gy0 = _cacheMdev + 300;
  const g = _cacheCtx;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = "#c0263a";
  g.fillRect(gx0, gy0, 110, 80);
  const sx = (gx0 - _cacheMdev) / d, sy = (gy0 - _cacheMdev) / d;
  const began = !!zoomPreviewBegin();
  const ex = { clientX: innerWidth / 2, clientY: innerHeight / 2 };
  for (let i = 0; i < 11; i++) zoomAt(ex, 0.97, undefined, true);
  const k = S.zoom / _zPrev.zoom;
  const dx = S.pan.x - _zPrev.pan.x * k, dy = S.pan.y - _zPrev.pan.y * k;
  const el = _zmtEl;
  const r = document.querySelector("#wb-canvas").getBoundingClientRect();
  const h = document.querySelector("#canvas-holder").getBoundingClientRect();
  return {
    began, k: +k.toFixed(4),
    mounted: !!el, parent: el && el.parentNode ? el.parentNode.id : "none",
    before: el && el.nextElementSibling ? el.nextElementSibling.id : "",
    isCache: el === _cacheCv,
    cw: el ? el.width : 0, ch: el ? el.height : 0,
    cvEdge: +r.right.toFixed(1), hold: [+h.width.toFixed(1), +h.height.toFixed(1)],
    /* 中心位置必须按主画布口径换算：设备像素 ÷ dpr，再减余量 M 与平移差 off。
       写成 `dx + k*(sx+55)` 在 dpr≠1 时会偏 (55−55/dpr)·k（1.5 倍下 13px）。 */
    mark: {
      x: +(dx + k * ((gx0 + 55) / d - (_cacheM || 0) - (_cachePan.x - _zPrev.pan.x))).toFixed(1),
      y: +(dy + k * ((gy0 + 40) / d - (_cacheM || 0) - (_cachePan.y - _zPrev.pan.y))).toFixed(1),
    },
  };
};
const MARKSAMPLE = async (arg) => {
  const bin = atob(arg.b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  const bmp = await createImageBitmap(new Blob([u8], { type: "image/png" }));
  const c = document.createElement("canvas"); c.width = bmp.width; c.height = bmp.height;
  const g = c.getContext("2d"); g.drawImage(bmp, 0, 0);
  const sc = c.width / innerWidth;
  const isRed = (d, i) => d[i] > 120 && d[i] - d[i + 1] > 50 && d[i] - d[i + 2] > 30;
  /* ① 中心方块里红像素比例 */
  const x = Math.round(arg.x * sc), y = Math.round(arg.y * sc), R = Math.max(3, Math.round(12 * sc));  /* 取样框必须【大于 0 且小于标记】：标记按 k 缩小后只有 110×80 设备px的六成 */
  const box = g.getImageData(Math.max(0, x - R), Math.max(0, y - R), R * 2, R * 2).data;
  let red = 0, tot = 0;
  for (let i = 0; i < box.length; i += 4) { tot++; if (isRed(box, i)) red++; }
  /* ② 沿中心行找红色段的中点（抗锯齿对两端对称，中点比边缘稳） */
  const row = g.getImageData(0, y, c.width, 1).data;
  let first = -1, last = -1;
  for (let i = 0; i < c.width; i++) if (isRed(row, i * 4)) { if (first < 0) first = i; last = i; }
  return {
    ratio: +(red / Math.max(1, tot)).toFixed(3),
    centerX: first >= 0 ? +(((first + last) / 2) / sc).toFixed(1) : null,
    runW: first >= 0 ? +((last - first + 1) / sc).toFixed(1) : 0,
    sc: +sc.toFixed(3),
  };
};
const MARKEND = () => {
  zoomPreviewEnd(false);
  try { draw(); } catch (e) { }
  return {
    mounted: !!_zmtEl,
    parent: _cacheCv.parentNode ? _cacheCv.parentNode.id : "none",
    zp: !!_zPrev, off: window.__ZMTOFF,
  };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=" + (process.env.WB_DPR || "1"), "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-zbc-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const c0 = browser.contexts()[0];
    let win = c0.pages().find(p => /Whiteboard/i.test(p.url())) || c0.pages()[0];
    await win.waitForFunction(() => typeof window.newBoard === "function", { timeout: 30000 });
    await sleep(1200);
    const info = await win.evaluate(PREP);
    console.log("  板对象 " + info.n + " / wbglx.canUse=" + info.glx + "（false = 用户环境：没有 GPU 层顶着）");

    console.log("\n-- A 前提 --");
    const st = await win.evaluate(STARTA, { steps: 11 });
    console.log("     k=" + st.k + " 主画布=" + st.cvRect.join(",") + " 视口=" + st.hold.join("x") + " gap=" + JSON.stringify(st.gap));
    ok(st.began && st.k < 0.85, "A① 建立缩小的合成器过渡（k<0.85）", "k=" + st.k + " began=" + st.began);
    ok(st.gap.r > 8 && st.gap.b > 8, "A② 主画布矩形真的盖不满视口（前提成立）", "gap r/b=" + st.gap.r + "/" + st.gap.b);

    console.log("\n-- B 覆盖 --");
    ok(st.zbgVis === "visible", "B① 过渡中垫层可见", st.zbgVis);
    ok(Math.abs(st.zbgRect[2] - st.hold[0]) <= 1 && Math.abs(st.zbgRect[3] - st.hold[1]) <= 1,
      "B② 垫层矩形 = 视口", st.zbgRect.join(","));
    const png = await win.screenshot();
    const sm = await win.evaluate(SEAM, { b64: png.toString("base64"), y: 430 });
    console.log("     接缝 x=" + sm.seamPx + "px 期望格宽=" + sm.ku + "px 左线=" + JSON.stringify(sm.Lhead) + " 右线=" + JSON.stringify(sm.Rhead));
    ok(sm.nL >= 4 && sm.nR >= 4, "B③ 接缝两侧都读到网格线（判据有效）", "左" + sm.nL + "根/右" + sm.nR + "根");

    console.log("\n-- C 接缝 --");
    ok(sm.outliers <= 1 && Math.abs(sm.medGap - sm.ku) < 1.5,
      "C① 跨接缝网格连续（中位间距 = 一格，离群 ≤1 根）",
      "中位=" + sm.medGap + " 期望=" + sm.ku + " 离群=" + sm.outliers + "/" + sm.gaps.length + " 极差=" + sm.spread);
    ok(sm.cross !== null && Math.abs(sm.cross - sm.ku) < 2, "C② 跨缝那一格 = 一格（不吞线/不多线）", "跨缝=" + sm.cross + " 期望=" + sm.ku);
    ok(Math.abs(sm.bgL - sm.bgR) <= 3, "C③ 接缝两侧底色一致（不再是白/灰台阶）", "左" + sm.bgL + " 右" + sm.bgR);
    ok(sm.bgR > 235, "C④ 漏出去的是【白板底色】不是页面灰底", "右=" + sm.bgR);

    console.log("\n-- D 生命周期 --");
    const s2 = await win.evaluate(END);
    await sleep(250);
    ok(s2.vis === "hidden" && !s2.zp, "D① 过渡收尾后垫层立刻撤掉", s2.vis);
    const inState = await win.evaluate(IN);
    ok(inState.k > 1 && inState.vis === "hidden", "D② 放大（k>1，本来就盖满）不画垫层", "k=" + inState.k + " " + inState.vis);
    await win.evaluate(END); await sleep(250);
    const dst = await win.evaluate(STARTA, { steps: 11, drag: true });
    const dvis = await win.evaluate(STATE);
    ok(dst.gap.r > 8 && dvis.vis === "visible", "D③ 拖拽期同样盖住（不只缩放）", "gap r=" + dst.gap.r + " " + dvis.vis);
    await win.evaluate(END); await sleep(250);

    console.log("\n-- E 回滚 / 成本 --");
    const offVis = await win.evaluate(OFFPROBE);
    ok(offVis === "hidden", "E① 回滚开关 __ZBGOFF=1 恢复旧行为（垫层不出现）", offVis);
    await win.evaluate(END); await sleep(200);
    const cost = await win.evaluate(COST);
    ok(cost.vis === "visible" && cost.ms < 4, "E② 垫层单帧成本 < 4ms（与对象数无关）", cost.ms + "ms（可见=" + cost.vis + "）");
    await win.evaluate(END);

    console.log("\n-- F 内容层（1.4.111：视口外那圈余量） --");
    const mo = await win.evaluate(MARKOPEN, { off: false });
    ok(mo.mounted && mo.parent === "canvas-holder" && mo.before === "wb-canvas" && mo.isCache,
      "F① 内容层 = 缓存画布本体，挂在 #wb-canvas 之前（在它下面）",
      "parent=" + mo.parent + " next=" + mo.before + " isCache=" + mo.isCache);
    const shot1 = await win.screenshot();
    const m1 = await win.evaluate(MARKSAMPLE, { b64: shot1.toString("base64"), x: mo.mark.x, y: mo.mark.y });
    require("fs").writeFileSync(path.join(BUILD, "_shots", "zb-content-on.png"), shot1);
    ok(m1.ratio >= 0.9, "F② 旧视口【之外】的内容真的上了屏（缓存余量被当成过渡底图）",
      "红占比=" + m1.ratio + " 位置=" + mo.mark.x + " 旧视口右边界=" + mo.cvEdge);
    ok(m1.centerX !== null && Math.abs(m1.centerX - mo.mark.x) <= 2.5,
      "F③ 内容层与主画布逐像素对齐（标记中心误差 ≤2.5px）",
      "实测=" + m1.centerX + " 期望=" + mo.mark.x + " 差=" + (m1.centerX === null ? "-" : +(m1.centerX - mo.mark.x).toFixed(1)));
    const me = await win.evaluate(MARKEND);
    ok(!me.mounted && me.parent === "none", "F④ 收尾后内容层立刻摘掉（不留孤儿层）", "parent=" + me.parent);
    await sleep(250);

    const mo2 = await win.evaluate(MARKOPEN, { off: true });
    const shot2 = await win.screenshot();
    const m2 = await win.evaluate(MARKSAMPLE, { b64: shot2.toString("base64"), x: mo2.mark.x, y: mo2.mark.y });
    require("fs").writeFileSync(path.join(BUILD, "_shots", "zb-content-off.png"), shot2);
    ok(!mo2.mounted && m2.ratio < 0.05, "F⑤ 回滚 __ZMTOFF=1 → 退回 1.4.110（同一位置没有内容）",
      "mounted=" + mo2.mounted + " 红占比=" + m2.ratio);
    await win.evaluate(MARKEND);
    await win.evaluate(() => { window.__ZMTOFF = 0; });

    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    await browser.close();
    process.exitCode = fail ? 1 : 0;
  } catch (e) {
    console.error("check-zoombound 崩了：", e && e.message);
    process.exitCode = 1;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
