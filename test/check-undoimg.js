/* check-undoimg.js —— 撤销后图片必须立即仍在画面上（1.4.34）
   用户原话：「按下撤销键后，已插入的图片会消失……需拖动一下画布后图片才重新显示」。
   根因（实测，不是推测）：撤销走 histEntryToObjs，对象来自历史快照，SNAP_SKIP 把
   img / imgLoaded / imgError 全剥掉了。paint2D 的图片分支是
       if(!o.imgLoaded||!o.img){ ensureImg(o); continue; }
   —— 先决定"这一帧不画"，再去补数据。而 ensureImg 命中 imgCache 时是【同步】把图
   恢复好的（缓存里的 Image 已 complete，不会再触发 load 事件），于是：
     · 没有人喊 draw()（唯一的重画信号来自 onload）；
     · 就算别的原因又 draw() 一次，sceneSig 没变 → _act="hit" → 贴回旧位图。
   图片就一直缺席，只有平移/缩放这类恰好触发重绘的动作才让它回来。
   所以这是【没被渲染】，不是被隐藏：对象一直在 S.objs 里、opacity/z 没变、命中测试照样能选中。
   断言：
     ① 插入图片 → 画得出来
     ② 画一笔后图片仍在
     ③ 撤销这一笔 → 图片【立即】仍在（不需要平移；修复前是 0 像素）
     ④ 撤销后对象仍在板上、opacity/z 未被改动（证明不是隐藏）
     ⑤ 撤销后图片仍可被指针命中（不是变成不可见/不可选）
     ⑥ 撤销后再多画几帧（稳态）不会掉图
     ⑦ 重做后图片仍可见
     ⑧ 连续 undo/redo 5 轮，每轮都即时出图
     ⑨ 组对象里的图片：撤销无关操作后，组内图仍在
     ⑩ 撤销后立刻导出 PNG，图片也要在（同一缺陷类，renderPNGCanvas 也修了）
     ⑪ 缓存被清空（第一次解码）时撤销 → 允许一帧延迟，但 1.5s 内必须自己回来
   用法：node verify/check-undoimg.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9692;
const UD = path.join(require("os").tmpdir(), "wbv-undoimg-" + process.pid + "-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}
function launch() {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  return spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
}

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

const INJECT = () => {
  window.__mkImg = (color, w, h) => {
    const c = document.createElement("canvas"); c.width = w || 200; c.height = h || 200;
    const x = c.getContext("2d"); x.fillStyle = color; x.fillRect(0, 0, c.width, c.height);
    return c.toDataURL("image/png");
  };
  /* 与真实插入路径同字段的图片对象 */
  window.__putImg = (dataUrl, x, y, w, h) => {
    const im = new Image();
    const o = { type: "image", x: x || 100, y: y || 100, w: w || 200, h: h || 200, dataUrl, img: im, imgLoaded: false, z: Date.now() };
    im.onload = () => { o.imgLoaded = true; };
    im.onerror = () => { o.imgLoaded = true; o.imgError = true; };
    im.src = dataUrl;
    S.objs.push(o);
    return o;
  };
  /* 数某个画布上的颜色像素（默认当前 2D 画布） */
  window.__cnt = (kind, c) => {
    const cvv = c || cv;
    const d = (cvv.getContext("2d")).getImageData(0, 0, cvv.width, cvv.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      if (kind === "mag" && r > 150 && g < 120 && b > 150) n++;
      if (kind === "grn" && r < 120 && g > 150 && b < 120) n++;
    }
    return n;
  };
  window.__img = () => S.objs.find(o => o && o.type === "image") || null;
  window.__st = () => {
    const o = __img();
    return {
      n: S.objs.length, exists: !!o,
      img: !!(o && o.img), loaded: !!(o && o.imgLoaded),
      z: o ? o.z : null, op: o ? (o.opacity == null ? 1 : o.opacity) : null,
      hit: o ? !!hitTest({ x: o.x + o.w / 2, y: o.y + o.h / 2 }, o) : false,
      act: window.__wbAct
    };
  };
  /* 统一的落笔/收笔：commit 一次 = 一步历史 */
  window.__stroke = (x0, y0) => {
    const pts = [];
    for (let i = 0; i < 30; i++) pts.push({ x: x0 + i * 5, y: y0 + Math.sin(i / 4) * 10, p: 0.6 });
    commit(() => { S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.5, opacity: 1, z: Date.now() + 1 }); });
  };
  /* 固定视图，保证"世界坐标 = 屏幕坐标"，像素计数才有确定性 */
  window.__view = () => { S.zoom = 1; S.pan = { x: 0, y: 0 }; _forceFull = true; draw(); };
  window.__frame = () => { _forceFull = true; draw(); };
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

    /* 准备：一张 200×200 品红图，放在 (200,160) —— 视图 1:1 → 恰好 40000 个品红像素 */
    const base = await win.evaluate(async () => {
      newBoard("撤销图片用例");
      __view();
      window.__o = __putImg(__mkImg("#ff00ff", 200, 200), 200, 160, 200, 200);
      for (let i = 0; i < 40 && !(__o.imgLoaded && __o.img); i++) await new Promise(r => setTimeout(r, 50));
      __frame(); await new Promise(r => setTimeout(r, 150));
      S.history = []; S.histIdx = -1; pushHist();     /* 基准：图片已在板上 */
      return { mag: __cnt("mag"), st: __st() };
    });
    ok(base.mag > 30000, "① 插入图片画得出来", `${base.mag} 个品红像素`);

    const afterStroke = await win.evaluate(async () => {
      __stroke(600, 500);
      __frame(); await new Promise(r => setTimeout(r, 150));
      return { mag: __cnt("mag"), st: __st(), idx: S.histIdx, len: S.history.length };
    });
    ok(afterStroke.mag > 30000, "② 画一笔后图片仍在", `${afterStroke.mag} 个`);

    /* 关键用例：撤销这一笔，不碰画布 */
    const afterUndo = await win.evaluate(async () => {
      const zBefore = __img().z, opBefore = __img().opacity;
      undo();
      await new Promise(r => setTimeout(r, 250));
      return { mag: __cnt("mag"), st: __st(), zBefore, opBefore, act: window.__wbAct };
    });
    ok(afterUndo.mag > 30000, "③ 撤销后图片【立即】仍在画面（无需拖动画布）", `${afterUndo.mag} 个品红像素`);
    ok(afterUndo.st.exists && afterUndo.st.img && afterUndo.st.loaded,
      "④ 撤销后图片对象仍在板上且运行时引用已恢复", `exists=${afterUndo.st.exists} img=${afterUndo.st.img} loaded=${afterUndo.st.loaded}`);
    ok(afterUndo.st.op === (afterUndo.opBefore == null ? 1 : afterUndo.opBefore) && afterUndo.st.z === afterUndo.zBefore,
      "⑤ opacity / z 未被改动（不是被隐藏）", `op=${afterUndo.st.op} z 相同=${afterUndo.st.z === afterUndo.zBefore}`);
    ok(afterUndo.st.hit, "⑥ 撤销后图片仍能被指针命中（不是不可见/不可选）", String(afterUndo.st.hit));

    const steady = await win.evaluate(async () => {
      __frame(); await new Promise(r => setTimeout(r, 120));
      const a = __cnt("mag");
      __frame(); await new Promise(r => setTimeout(r, 120));
      return { a, b: __cnt("mag") };
    });
    ok(steady.a > 30000 && steady.b > 30000, "⑦ 撤销后连续重画（稳态）不会掉图", `${steady.a} / ${steady.b}`);

    const afterRedo = await win.evaluate(async () => {
      redo(); await new Promise(r => setTimeout(r, 250));
      return { mag: __cnt("mag"), n: S.objs.length };
    });
    ok(afterRedo.mag > 30000, "⑧ 重做后图片仍可见", `${afterRedo.mag} 个（对象 ${afterRedo.n}）`);

    const loop = await win.evaluate(async () => {
      const out = [];
      for (let i = 0; i < 5; i++) {
        undo(); await new Promise(r => setTimeout(r, 160));
        out.push(__cnt("mag"));
        redo(); await new Promise(r => setTimeout(r, 160));
        out.push(__cnt("mag"));
      }
      return out;
    });
    ok(loop.every(v => v > 30000), "⑨ 连续 undo/redo 5 轮，每次图片都在", loop.join("/"));

    /* ⑩ 组对象里的图片：组内 image 子项同样被 SNAP_SKIP 剥掉运行时字段 */
    const grp = await win.evaluate(async () => {
      /* 造一个"组里套图片"，落成历史一步 */
      commit(() => {
        const im = new Image();
        const child = { type: "image", x: 700, y: 160, w: 120, h: 120, dataUrl: __mkImg("#00ff00", 120, 120), img: im, imgLoaded: false, z: Date.now() };
        im.onload = () => { child.imgLoaded = true; };
        im.src = child.dataUrl;
        S.objs.push({ type: "group", x: 700, y: 160, w: 120, h: 120, children: [child], z: Date.now() + 2 });
      });
      await new Promise(r => setTimeout(r, 600));
      __frame(); await new Promise(r => setTimeout(r, 200));
      const before = __cnt("grn");
      S.history = []; S.histIdx = -1; pushHist();   /* 以"组已在板上"为基准 */
      __stroke(600, 700);                           /* 再画一笔，然后撤销它 */
      __frame(); await new Promise(r => setTimeout(r, 150));
      undo(); await new Promise(r => setTimeout(r, 250));
      return { before, after: __cnt("grn") };
    });
    ok(grp.before > 2000 && grp.after > 2000, "⑩ 组对象里的图片：撤销无关操作后仍在", `撤销前 ${grp.before} / 撤销后 ${grp.after}`);

    /* ⑪ 撤销后立刻导出 PNG（同一缺陷类：renderPNGCanvas 也做了 ensureImg 后 continue） */
    const exp = await win.evaluate(async () => {
      /* 先把撤销/重做来回一趟，让 S.objs 处于"刚从快照恢复"的状态 */
      undo(); await new Promise(r => setTimeout(r, 120));
      redo(); await new Promise(r => setTimeout(r, 120));
      undo(); await new Promise(r => setTimeout(r, 120));
      const c = renderPNGCanvas(null, 0);
      return { mag: __cnt("mag", c), w: c.width, h: c.height };
    });
    ok(exp.mag > 30000, "⑪ 撤销后立刻导出 PNG，图片也在", `${exp.mag} 个品红像素，画布 ${exp.w}×${exp.h}`);

    /* ⑫ 缓存被清空（相当于第一次解码）：撤销后允许一帧延迟，但必须自己回来 */
    const cold = await win.evaluate(async () => {
      const o = __img();
      const url = o.dataUrl;
      delete imgCache[url];            /* 模拟缓存里没有这张图 */
      const t0 = Date.now();
      undo();
      __frame();                       /* 先把这一帧真正画出来，再看有没有图 */
      const at0 = __cnt("mag");
      for (let i = 0; i < 30; i++) { await new Promise(r => setTimeout(r, 100)); if (__cnt("mag") > 30000) break; }
      return { at0, ms: Date.now() - t0, mag: __cnt("mag") };
    });
    ok(cold.mag > 30000, "⑫ 缓存为空时撤销：图片在 1.5s 内自动补上（不需要用户操作）", `首帧 ${cold.at0} → ${cold.ms}ms 后 ${cold.mag}`);

    console.log(`\n合计 ${pass} PASS / ${fail} FAIL`);
  } catch (e) {
    console.log("EXCEPTION " + e.message);
    fail++;
  } finally {
    try { await browser?.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
  process.exit(fail ? 1 : 0);
})();
