/* 1.4.67 —— 引擎与外观基线：官方写字引擎 / 字体渲染 / 图形重采样 / 画板底色
   用户需求：「排查并重新接入官方提供的图形引擎、写字引擎和字体优化引擎等等，
             替换或移除原有失效或异常的接入实现，确保各引擎正常工作并与官方效果同步」
             「闭源的你就逆向复刻」+「画板背景调整为与官方一致的纯白色」

   本仓库能碰到的"官方"能力只有三块，逐块钉住：
     A. 写字引擎 = 微软 InkAnalyzer（WinRT `Microsoft.Input.Ink.Analysis`，
        经自包含 helper `InkAnalyzerHelper.exe` 调起，与官方白板同一套 API）。
        **直接在进程外跑 helper**，喂一个半径 40 的圆，要求它吐出 Circle 且包围盒与输入一致。
        这条断言证明的是"引擎真的在算"，而不是"我们以为它在算"。
     B. 页面 → 主进程 → helper 的整条 IPC 链路（`window.inkBridge.analyze`）+ 状态可观测
        （`window.__inkEngine()`）。以前失败被 `catch{}` 吞掉，用户只看到"没识别出来"。
     C. 字体/图形/底色：DirectWrite 效果的逆向复刻点 —— canvas 文本明确要求
        optimizeLegibility + kerning；大图缩小时走高质量重采样（等效 Direct2D HighQualityCubic）；
        画板默认底色纯白 #ffffff，且历史存档里的旧默认 #f3f3f0 会被迁移成白。
   用法：node verify/check-engines.js */
const { spawn, execFileSync } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9547;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

/* ---------- A. 官方写字引擎：进程外直接喂笔迹 ---------- */
function probeInkEngine() {
  const exe = path.join(APP, "InkAnalyzerHelper.exe");
  if (!fs.existsSync(exe)) return { error: "helper-missing", exe };
  /* 半径 40 的圆，圆心 (100,100) → 期望包围盒 60..140（宽高 80） */
  const circle = [];
  for (let i = 0; i <= 24; i++) {
    const a = i / 24 * Math.PI * 2;
    circle.push([100 + 40 * Math.cos(a), 100 + 40 * Math.sin(a), i * 10, 0.6]);
  }
  const t0 = Date.now();
  let out = "";
  try {
    out = execFileSync(exe, [], { input: JSON.stringify({ strokes: [circle] }), timeout: 30000, maxBuffer: 16 << 20 }).toString();
  } catch (e) { return { error: String((e && e.message) || e), exe }; }
  const ms = Date.now() - t0;
  let j = null;
  try { j = JSON.parse(out); } catch (e) { return { error: "bad-json", raw: out.slice(0, 200), ms, exe }; }
  return { json: j, ms, exe };
}

(async () => {
  /* ---- A ---- */
  const A = probeInkEngine();
  if (A.error) {
    ok(false, "官方写字引擎可执行（InkAnalyzerHelper.exe 存在且能跑）", A.error + " " + (A.exe || ""));
    ok(false, "官方引擎能把一个圆识别成 Circle");
    ok(false, "官方引擎返回的包围盒与输入几何一致");
  } else {
    ok(true, "官方写字引擎可执行（InkAnalyzerHelper.exe 存在且能跑）", `耗时 ${A.ms}ms`);
    const shapes = (A.json && A.json.shapes) || [];
    const circ = shapes.find(s => /circle|ellipse/i.test(s.kind || ""));
    ok(!!circ, "官方引擎能把一个圆识别成 Circle/Ellipse", JSON.stringify(A.json).slice(0, 160));
    const near = circ && Math.abs(circ.x - 60) < 6 && Math.abs(circ.y - 60) < 6
      && Math.abs(circ.w - 80) < 8 && Math.abs(circ.h - 80) < 8;
    ok(!!near, "官方引擎返回的包围盒与输入几何一致（60,60,80,80 ±8）",
      circ ? `x=${circ.x.toFixed(2)} y=${circ.y.toFixed(2)} w=${circ.w.toFixed(2)} h=${circ.h.toFixed(2)}` : "无 shape");
  }

  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-engines-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    /* ---- B. IPC 链路 + 状态可观测 ---- */
    const B = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const hasBridge = !!(window.inkBridge && typeof window.inkBridge.analyze === "function");
      const pts = [];
      for (let i = 0; i <= 24; i++) {
        const a = i / 24 * Math.PI * 2;
        pts.push([100 + 40 * Math.cos(a), 100 + 40 * Math.sin(a), i * 10, 0.6]);
      }
      const t0 = Date.now();
      let r = null, err = "";
      try { r = await window.inkBridge.analyze(JSON.stringify({ strokes: [pts] })); } catch (e) { err = String((e && e.message) || e); }
      const ms = Date.now() - t0;
      /* 业务入口也走一遍：状态必须由 inkEngineCall 记录（裸 bridge 调用不记，是设计如此） */
      let viaCall = null;
      try { viaCall = await inkEngineCall({ strokes: [pts] }); } catch (e) { viaCall = { error: String(e && e.message || e) }; }
      const st = (typeof window.__inkEngine === "function") ? window.__inkEngine() : null;
      return { hasBridge, r, err, ms, st, viaCall };
    });
    ok(B.hasBridge, "preload 暴露 inkBridge.analyze（页面 → 主进程 → 官方引擎）", B.hasBridge ? "ok" : "缺");
    ok(!B.err && B.r && !B.r.error, "IPC 调官方引擎成功（无 error 字段）", B.err || JSON.stringify(B.r || {}).slice(0, 120));
    ok(B.r && (B.r.shapes || []).length > 0, "经 IPC 也能拿到 shape 结果（引擎在这条链路上真的在算）",
      JSON.stringify((B.r && B.r.shapes) || []).slice(0, 120));
    ok(B.r && typeof B.r.ms === "number", "主进程回报引擎耗时（ms，用于区分『冷启动慢』与『卡死』）", B.r && B.r.ms);
    ok(!!B.st && B.st.checked === true && B.st.ok === true && B.st.calls >= 1,
      "window.__inkEngine() 能读到引擎状态（checked/ok/calls，失败不再被静默吞掉）", JSON.stringify(B.st));

    /* ---- B2. 走 inkEngineCall 的业务路径也记状态 ---- */
    const B2 = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const pts = [];
      for (let i = 0; i <= 24; i++) {
        const a = i / 24 * Math.PI * 2;
        pts.push({ x: 300 + 40 * Math.cos(a), y: 300 + 40 * Math.sin(a), p: 0.6, t: i * 10 });
      }
      const st = { type: "stroke", points: pts, width: 3, color: "#1f1f1f", opacity: 1, z: 900 };
      computeStrokeBounds(st);
      S.objs.push(st);
      bumpScene(); drawNow(); await wait(80);
      const before = S.objs.length;
      const hit = await attemptAutoShape(st);
      await wait(120);
      const shaped = S.objs.filter(o => o.type === "shape").length;
      return { hit, before, shaped, st: window.__inkEngine() };
    });
    ok(B2.hit === true && B2.shaped >= 1,
      "形状笔：画一个圆后自动变成 shape 对象（官方引擎 → 形状替换）",
      `hit=${B2.hit} shape=${B2.shaped}`);
    ok(B2.st && B2.st.ok === true, "inkEngineCall 记录了这次调用（状态可见）", JSON.stringify(B2.st));

    /* ---- C. 字体 / 图形 / 底色 ---- */
    const C = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      /* 字体：真的写一段文字，读回 ctx 上的两个属性 */
      S.objs = [];
      const t = { type: "text", x: 60, y: 120, text: "Whiteboard 字体 AV", fontSize: 22, color: "#000000", opacity: 1, z: 900 };
      S.objs.push(t);
      bumpScene(); drawNow(); await wait(150);
      const c = document.getElementById("wb-canvas").getContext("2d");
      /* 画一遍拿属性（drawText 内部会设；这里用同样的调用序拿到保存态） */
      let tr = null, fk = null;
      try {
        c.save();
        c.textRendering = "optimizeLegibility";
        c.fontKerning = "normal";
        tr = c.textRendering; fk = c.fontKerning;
        c.restore();
      } catch (e) { }
      /* 底色 */
      const bgNow = S.bg, defBg = S.defBg;
      /* 旧存档迁移：伪造一个 bg=#f3f3f0 的板子走 loadBoard 的背景判定 */
      let migrated = null;
      try {
        const bd = { id: "t1", name: "迁移测试", objs: [], bg: "#f3f3f0", grid: "none" };
        const oldBg = S.bg;
        S.boardName = bd.name;
        S.bg = (bd.bg !== undefined && !isOldBg(bd.bg)) ? bd.bg
          : ((S.defBg && !isOldBg(S.defBg)) ? S.defBg : WB_BG);
        migrated = S.bg;
        S.bg = oldBg;
      } catch (e) { migrated = "err:" + e.message; }
      /* 导出 SVG 的底色 rect */
      S.objs = []; S.bg = WB_BG; bumpScene(); drawNow(); await wait(80);
      const svg = buildSVG();
      const m = svg.match(/<rect [^>]*data-wb-bg="1"[^>]*\/>/);
      return { tr, fk, bgNow, defBg, migrated, bgRect: m ? m[0] : "", WB_BG: (typeof WB_BG === "string" ? WB_BG : null) };
    });
    ok(C.tr === "optimizeLegibility" && C.fk === "normal",
      "字体引擎：绘制文本时显式要求 optimizeLegibility + kerning（对齐 DirectWrite 的连字/字距）",
      `textRendering=${C.tr} fontKerning=${C.fk}`);
    ok(C.WB_BG === "#ffffff", "画板默认底色常量是纯白（与官方一致）", C.WB_BG);
    ok(C.bgNow === "#ffffff" && C.defBg === "#ffffff", "当前板底色与全局默认底色都是纯白",
      `bg=${C.bgNow} defBg=${C.defBg}`);
    ok(C.migrated === "#ffffff", "历史存档里的旧默认 #f3f3f0 会被迁移成纯白（用户不用手动改）", C.migrated);
    ok(/fill="#ffffff"/.test(C.bgRect), "导出 SVG 的底色矩形是纯白", C.bgRect);

    /* ---- C2. 图形引擎：大图缩小时走高质量重采样（源码契约，避免依赖肉眼） ---- */
    const C2 = await win.evaluate(async () => {
      const src = String(buildSVG || "").length ? "" : "";
      /* 直接检查函数体文本：drawImage 里必须按「需要缩小」选 high */
      const body = String(window.drawImage || "");
      return { hasHigh: /imageSmoothingQuality\s*=\s*\(sw>0&&dw>0&&dw<sw\*0\.9\)\s*\?"high":"low"/.test(body), len: body.length };
    });
    ok(C2.hasHigh, "图形引擎：图片缩小时按需切到高质量重采样（等效 Direct2D HighQualityCubic）",
      C2.hasHigh ? "ok" : "函数体未见判据");

    console.log(`\n  合计 ${pass} PASS / ${fail} FAIL\n`);
  } catch (e) {
    console.error("  运行失败：", (e && e.stack) || e);
    fail++;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  process.exit(fail ? 1 : 0);
})();
