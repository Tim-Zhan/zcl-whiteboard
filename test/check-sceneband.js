/* check-sceneband.js —— 内容变更也走分带：粗预览 + 逐带提锐（1.4.41）
   背景：视图变了走分带（1.4.40），但【内容变了】仍然同步重建整帧
   （撤销失败回退 / 大批粘贴 / 整板替换），那是 200~400ms 的硬冻。
   1.4.41 给这类重建加了"粗预览"：先按 1/3 分辨率把新场景整幅画一遍贴满，
   再逐带切成清晰版。前提是 fast 必须为 false、视图不能变、工作量要够大。
   本套件同时钉死 1.4.37 那个悬案（"偶发漏画 8%"）：反复做"场景分带 vs 同步整帧"
   的逐像素对照，任何一次超出接缝容差就 FAIL。
   断言：
     ① 大批粘贴后走场景分带（_act="band" 且 _band.preview）
     ② 首帧就有整幅内容（不是空白，也不是旧场景）
     ③④ 分带期间画面逐帧推进，且每帧都有内容
     ⑤ 结束后与同步整帧逐像素一致（只允许横带接缝的几十个像素）
     ⑥ 分带结束后簿记正确，下一笔走 append
     ⑦ 12 轮随机"整板替换"对照：每一次都必须与同步整帧一致（钉死 8% 漏画）
     ⑧ 轻内容不走分带（同步更快）
     ⑨ 显式 _forceFull 一定同步（不许被场景分带劫持）
     ⑩ 分带中途再改内容 → 立刻作废并重新开始，最终画面正确
   用法：node verify/check-sceneband.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9757);
const UD = path.join(require("os").tmpdir(), "wbv-sceneband-" + process.pid + "-" + Date.now());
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

const PREP = async () => {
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
  /* 非背景像素数（判断"这一帧有没有内容"） */
  window.__ink = d => {
    const bg = S.bg.replace("#", "");
    const r = parseInt(bg.substr(0, 2), 16) || 255, g = parseInt(bg.substr(2, 2), 16) || 255, b = parseInt(bg.substr(4, 2), 16) || 255;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (Math.abs(d[i] - r) + Math.abs(d[i + 1] - g) + Math.abs(d[i + 2] - b) > 24) n++;
    }
    return n;
  };
  window.__finish = () => { let g = 0; while (_band && g++ < 900) advanceBandedFull(); draw(); return g; };
  window.__mk = (name, n, opt) => {
    opt = opt || {};
    /* 必须先切到画布页：应用启动停在看板列表，主画布还是默认 300×150，
       在那种画布上量出来的"像素一致/不一致"全是假的（踩过一次）。 */
    newBoard(name);
    S.objs = []; S.sel = []; S.zoom = opt.zoom || 1; S.pan = opt.pan || { x: 0, y: 0 };
    S.bg = opt.bg || "#ffffff"; S.grid = "none";
    for (let k = 0; k < n; k++) {
      const pts = [];
      const x0 = 30 + (k % (opt.cols || 18)) * 74, y0 = 40 + (Math.floor(k / (opt.cols || 18)) % 16) * 46;
      for (let i = 0; i < 36; i++) pts.push({ x: x0 + i * 2, y: y0 + Math.sin(i / 5) * 6, p: 0.5 });
      S.objs.push({
        type: "stroke", points: pts,
        color: opt.color || ((k % 7 === 0) ? "#c0392b" : "#1f1f1f"),
        width: 2.5, opacity: 1, z: k + 1
      });
    }
    S.history = []; S.histIdx = -1; pushHist();
    bumpScene();
    _forceFull = true; draw();
  };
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
    await win.evaluate(PREP);
    const prep = await win.evaluate(async () => {
      __mk("基础板", 1200);
      await __sleep(150);
      return { objs: S.objs.length, page: S.page, bg: S.bg, grid: S.grid,
               ink: __ink(__grab()), cv: [cv.width, cv.height], act: window.__wbAct, zoom: S.zoom };
    });
    console.log("  [prep] " + JSON.stringify(prep));

    /* ①②③ 大批粘贴（不强制整帧）→ 必须走场景分带，且首帧就有新内容 */
    const A = await win.evaluate(async () => {
      const before = __grab(); const inkBefore = __ink(before);
      /* 一次性追加 900 笔（模拟"粘贴一大批"/"导入"）：不是尾部追加能覆盖的场景
         —— 新对象 z 落在已缓存对象的下面，append/patch 都判不过 → full */
      const add = [];
      for (let k = 0; k < 900; k++) {
        const pts = [];
        const x0 = 40 + (k % 12) * 100, y0 = 60 + (Math.floor(k / 12) % 20) * 38;
        for (let i = 0; i < 30; i++) pts.push({ x: x0 + i * 1.8, y: y0 + Math.cos(i / 4) * 5, p: 0.5 });
        add.push({ type: "stroke", points: pts, color: "#2d6cdf", width: 2, opacity: 1, z: -5000 - k });
      }
      S.objs = add.concat(S.objs);
      bumpScene();
      draw();                       /* 注意：没有 _forceFull */
      const act = window.__wbAct;
      const isPrev = !!(_band && _band.preview);
      const first = __grab();       /* 首帧（尚未推进分带） */
      const inkFirst = __ink(first);
      const dOld = __diff(before, first).n;
      const bandNow = !!_band;
      const nb = _band ? _band.nb : 0;
      return { act, isPrev, inkBefore, inkFirst, dOld, bandNow, nb, n: S.objs.length };
    });
    ok(A.act === "band" && A.isPrev === true, "① 大批粘贴后走场景分带（粗预览模式）",
      `_lastAct=${A.act} preview=${A.isPrev} 带数=${A.nb}`);
    ok(A.inkFirst > A.inkBefore * 0.8, "② 首帧就有整幅内容（不是空白）",
      `首帧非背景 ${A.inkFirst} vs 旧画面 ${A.inkBefore}`);
    ok(A.dOld > 5000, "③ 首帧内容确实变了（是新场景，不是旧场景残留）", `与旧画面差 ${A.dOld} 像素`);

    /* ④⑤ 逐帧推进 + 最终与同步整帧一致 */
    const B = await win.evaluate(async () => {
      const frames = [];
      let g = 0;
      while (_band && g++ < 900) {
        advanceBandedFull();
        draw();
        frames.push(__ink(__grab()));
      }
      draw();
      const a = __grab();
      _forceFull = true; draw();     /* 同步整帧参考 */
      const b = __grab();
      return { frames, n: frames.length, d: __diff(a, b).n, maxd: __diff(a, b).maxd, band: !!_band };
    });
    ok(B.frames.length >= 2, "④ 真的分成多帧推进（不是一帧闷头干完）", `帧数 ${B.frames.length}`);
    ok(B.frames.every(v => v > 1000), "⑤ 每一帧画面上都有内容（中途不闪空）",
      `逐帧非背景 ${B.frames.join("/")}`);
    ok(B.d <= 60, "⑥ 分带结果与同步整帧逐像素一致（只允许接缝）", `差异 ${B.d} 像素 / 最大通道差 ${B.maxd}`);

    /* ⑦ 反复整板替换：钉死 1.4.37 的"偶发漏画 8%" */
    const C = await win.evaluate(async () => {
      const bad = [];
      let worst = 0;
      for (let r = 0; r < 12; r++) {
        /* 换一整块新板（不同笔数 / 不同布局 / 不同倍率），不强制整帧 */
        const n = 200 + ((r * 137) % 900);
        const cols = 8 + (r % 8);
        const add = [];
        for (let k = 0; k < n; k++) {
          const pts = [];
          const x0 = 20 + (k % cols) * 90, y0 = 30 + (Math.floor(k / cols) % 18) * 40;
          for (let i = 0; i < 24; i++) pts.push({ x: x0 + i * 2.2, y: y0 + Math.sin(i / 3) * 7, p: 0.5 });
          add.push({ type: "stroke", points: pts, color: (k % 5) ? "#1f1f1f" : "#1e8e5a", width: 2, opacity: 1, z: k + 1 });
        }
        S.objs = add; S.sel = []; S.zoom = [1, 1.3, 0.8, 1.6][r % 4]; S.pan = { x: -(r % 5) * 40, y: -(r % 3) * 30 };
        bumpScene();
        draw();
        const acted = window.__wbAct;
        let g = 0; while (_band && g++ < 900) advanceBandedFull();
        draw();
        const a = __grab();
        _forceFull = true; draw();
        const b = __grab();
        const d = __diff(a, b).n;
        if (d > worst) worst = d;
        if (d > 60) bad.push({ r, n, acted, d, g });
      }
      return { worst, bad, badN: bad.length };
    });
    ok(C.badN === 0, "⑦ 12 轮整板替换：每轮都与同步整帧一致（1.4.37 的 8% 漏画不复现）",
      `最差 ${C.worst} 像素` + (C.badN ? `，超标轮次 ${JSON.stringify(C.bad)}` : ""));

    /* ⑧ 轻内容不走分带（换成整板替换，避免走 append/patch 局部路径） */
    const D = await win.evaluate(async () => {
      const mk = (n, dy) => {
        const a = [];
        for (let k = 0; k < n; k++) a.push({
          type: "stroke", points: [{ x: 60 + (k % 8) * 90, y: 80 + dy + (k % 5) * 50, p: .5 }, { x: 140 + (k % 8) * 90, y: 130 + dy + (k % 5) * 50, p: .5 }],
          color: "#1f1f1f", width: 2, opacity: 1, z: k + 1
        });
        return a;
      };
      S.objs = mk(12, 0); bumpScene(); _forceFull = true; draw();
      /* 整板替换：前缀几何也变了（dy 不同）→ append/patch 都判不过，但工作量很小 */
      S.objs = mk(13, 26); bumpScene();
      draw();
      return { act: window.__wbAct, band: !!_band };
    });
    ok(D.act === "full" && D.band === false, "⑧ 轻内容不走分带（同步更快）", `_lastAct=${D.act}`);

    /* ⑨ 显式 _forceFull 一定同步 */
    const E = await win.evaluate(async () => {
      __mk("强制板", 900);
      const add = [];
      for (let k = 0; k < 900; k++) {
        add.push({ type: "stroke", points: [{ x: 40 + (k % 20) * 60, y: 60 + (k % 15) * 45, p: .5 }, { x: 90 + (k % 20) * 60, y: 100 + (k % 15) * 45, p: .5 }], color: "#1f1f1f", width: 2, opacity: 1, z: -1000 - k });
      }
      S.objs = add.concat(S.objs); bumpScene();
      _forceFull = true; draw();
      return { act: window.__wbAct, band: !!_band };
    });
    ok(E.act === "full" && E.band === false, "⑨ 显式 _forceFull 一定同步（不被场景分带劫持）", `_lastAct=${E.act}`);

    /* ⑩ 分带中途再改内容 → 立刻作废重开，最终正确 */
    const F = await win.evaluate(async () => {
      __mk("打断板", 1000);
      const add = [];
      for (let k = 0; k < 800; k++) {
        add.push({ type: "stroke", points: [{ x: 30 + (k % 16) * 70, y: 50 + (k % 14) * 48, p: .5 }, { x: 80 + (k % 16) * 70, y: 90 + (k % 14) * 48, p: .5 }], color: "#2d6cdf", width: 2, opacity: 1, z: -2000 - k });
      }
      S.objs = add.concat(S.objs); bumpScene(); draw();
      const started = !!(_band && _band.preview);
      advanceBandedFull();          /* 先画一帧（进行中） */
      const midBand = !!_band;
      /* 中途又来一笔（真实场景：用户连按两次撤销 / 粘贴还没画完又粘贴） */
      S.objs.push({ type: "stroke", points: [{ x: 200, y: 500, p: .5 }, { x: 300, y: 560, p: .5 }], color: "#e67e22", width: 4, opacity: 1, z: 99999 });
      bumpScene(); draw();
      let g = 0; while (_band && g++ < 900) advanceBandedFull();
      draw();
      const a = __grab();
      _forceFull = true; draw();
      const b = __grab();
      return { started, midBand, d: __diff(a, b).n, band: !!_band, n: S.objs.length };
    });
    ok(F.started && F.midBand && F.d <= 60 && F.band === false,
      "⑩ 分带中途改内容：立刻作废重开，最终画面正确",
      `差异 ${F.d} 像素，对象数 ${F.n}，残留分带=${F.band}`);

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
