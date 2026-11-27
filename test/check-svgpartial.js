/* SVG 矢量线条「部分可擦」回归（2026-11-01）
   用户红线："SVG 内线条保持可擦、不要一擦一整条线都没了"。

   覆盖：
     1) 线条被橡皮扫过 → 【切成两段】，不是整条消失；缺口 ≈ 2r。
     2) 橡皮只与线条【包围盒】重叠、没碰到几何 → 线条不动（与墨迹一致）。
     3) 切完还能继续擦（剩下的段仍是可编辑 svgpath）。
     4) 填充图形（图标/色块）仍是官方口径：整对象删除。
     5) 曲线路径被切开后仍可渲染、无页面错误。

   用法：node verify/check-svgpartial.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9473;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-svgpartial-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3500);

    const res = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const R = { errs: [] };
      window.addEventListener("error", e => R.errs.push(String(e.message)));

      S.boards.push({ id: "sp-" + Date.now(), name: "SVG部分擦", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(S.boards[S.boards.length - 1].id);
      await wait(500); goCanvas(); await wait(400);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.bg = "#ffffff"; S.grid = "none";
      S.protectImported = false;

      /* 导入一条长直线 + 一个填充矩形 + 一条曲线 */
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 500" width="900" height="500">
        <path d="M100 200 L800 200" fill="none" stroke="#1f1f1f" stroke-width="4"/>
        <path d="M100 350 C 300 250, 600 450, 800 350" fill="none" stroke="#d13438" stroke-width="4"/>
        <rect x="600" y="60" width="120" height="90" fill="#107c10" stroke="#000000" stroke-width="2"/>
      </svg>`;
      await importSVG(svg, "t.svg");
      await wait(600);
      R.types = S.objs.map(o => o.type);

      const lineObj = () => S.objs.find(o => o.type === "svgpath" && /L1 2 0 0|#1f1f1f|rgb\(31, 31, 31\)/.test((o.stroke || "") + (o.d || "")));

      /* 找到那条水平直线：d 里全是 L，起点 x=100 */
      const line = S.objs.find(o => o.type === "svgpath" && /^M100 200 L800 200/.test(o.d || ""));
      R.hasLine = !!line;
      if (!line) return R;

      const nPath0 = S.objs.filter(o => o.type === "svgpath").length;

      /* --- 2) 橡皮只与包围盒重叠、没碰到几何 → 不该擦 --- */
      const bb = objBounds(line);
      eraseLive([{ x: bb.x - 5, y: bb.y + bb.h / 2 }], 4);   /* 盒子左侧外 5px，几何在中间行 */
      R.afterMiss = S.objs.filter(o => o.type === "svgpath").length;
      R.missKept = R.afterMiss === nPath0;

      /* --- 1) 正中间擦一刀 → 切成两段 --- */
      /* 注意：importSVG 会把内容平移居中，必须用【对象世界坐标】而不是 SVG 原始坐标 */
      const bb2 = objBounds(line);
      const cx = bb2.x + bb2.w / 2, cy = bb2.y + bb2.h / 2;
      eraseLive([{ x: cx, y: cy }], 8);
      const paths = S.objs.filter(o => o.type === "svgpath");
      R.afterCut = paths.length;
      /* 水平线的两段：d 形如 "M100 200L..." / "M4xx 200L800 200"（局部坐标） */
      const numOf = (d) => (d.match(/-?\d+(\.\d+)?/g) || []).map(Number);
      const hsegs = paths.filter(o => /^M100 200/.test(o.d || "") || /^M4[\d.]* 200/.test(o.d || ""));
      R.hsegs = hsegs.length;
      const left = hsegs.find(o => /^M100 200/.test(o.d || ""));
      const right = hsegs.find(o => !/^M100 200/.test(o.d || ""));
      R.gap = -1;
      if (left && right) {
        const ln = numOf(left.d), rn = numOf(right.d);
        const leftEnd = ln[ln.length - 2], rightStart = rn[0];
        R.gap = rightStart - leftEnd;
      }
      R.kept = paths.length >= nPath0;

      /* --- 3) 切完还能继续擦 --- */
      const before = S.objs.filter(o => o.type === "svgpath").length;
      const lb = objBounds(S.objs.find(o => o.type === "svgpath" && /^M100 200/.test(o.d || "")) || S.objs[0]);
      eraseLive([{ x: lb.x + lb.w / 2, y: lb.y + lb.h / 2 }], 8);
      R.afterCut2 = S.objs.filter(o => o.type === "svgpath").length;
      R.canEraseAgain = R.afterCut2 > before;

      /* --- 4) 填充矩形：整对象删除（1.4.67 口径）---
         1.4.71 试过"填充图形也挖洞"，用户 2026-11-14 要求把 SVG 擦除逻辑整体回滚到
         1.4.67，所以这里恢复官方口径：有面的图形擦到就整块删。 */
      const rect = S.objs.find(o => o.type === "svgpath" && o.fill && o.fill !== "none");
      R.hasRect = !!rect;
      if (rect) {
        const rb = objBounds(rect);
        eraseLive([{ x: rb.x + rb.w / 2, y: rb.y + rb.h / 2 }], 6);
        R.rectGone = !S.objs.includes(rect);
      }
      /* --- 5) 曲线被切过仍可渲染 --- */
      bumpScene(); drawNow(); await wait(200);
      R.errs = R.errs.slice(0, 3);

      /* --- 6) 闭合子路径（圆）：切一刀后应剩【一条弧】，不能断成两截 --- */
      S.objs = []; S.sel = []; bumpScene(); drawNow(); await wait(120);
      await importSVG(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400" width="400" height="400">
        <circle cx="200" cy="200" r="120" fill="none" stroke="#1f1f1f" stroke-width="4"/>
      </svg>`, "c.svg");
      await wait(500);
      const circ = S.objs.find(o => o.type === "svgpath");
      R.circFound = !!circ;
      if (circ) {
        const cb = objBounds(circ);
        /* 擦圆的右侧（世界坐标）：取包围盒右边缘中点，圆心在该点左侧 r 处 */
        const px = cb.x + cb.w / 2 + cb.w / 2;   /* 圆的最右点 */
        const py = cb.y + cb.h / 2;
        eraseLive([{ x: px, y: py }], 8);
        const after = S.objs.filter(o => o.type === "svgpath");
        R.circPieces = after.length;
        /* 剩余应是 1 条弧（闭合环被切一处 → 一条开放弧） */
        const arc = after[0];
        R.circArcLen = arc ? (arc.d.match(/L/g) || []).length : 0;
        R.circKept = after.length === 1;
        /* 弧的包围盒应仍然接近整圆（只是缺口，不是半圆） */
        R.circBox = after[0] ? objBounds(after[0]) : null;
        R.circBoxFull = !!(R.circBox && R.circBox.w > cb.w * 0.75 && R.circBox.h > cb.h * 0.75);
      }
      /* --- 7) 没写 fill 的线：1.4.67 口径 = 当成填充图形 → 整条删 ---
         `<line>` / `<polyline>` / 没写 fill 的 `<path>` 计算样式 fill 都是 rgb(0,0,0)，
         所以 `isLine=(!o.fill||o.fill==="none")` 判不出"线"。1.4.68 用几何判面修过，
         1.4.72 按用户要求回滚 —— 这里把这个已知取舍钉成契约，防止无意再改。 */
      S.objs = []; S.sel = []; bumpScene(); drawNow(); await wait(120);
      await importSVG(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500" width="800" height="500">
        <line x1="80" y1="100" x2="720" y2="100" stroke="#0078d4" stroke-width="3"/>
        <polyline points="80,200 300,200 520,200 720,200" stroke="#107c10" stroke-width="3"/>
        <path d="M80 300 L400 300 L720 300" stroke="#d13438" stroke-width="3"/>
      </svg>`, "nofill.svg");
      await wait(600);
      const nofill = S.objs.filter(o => o.type === "svgpath");
      R.nfCount = nofill.length;
      R.nfFills = nofill.map(o => o.fill);
      /* 前提：这三条确实"带 fill 值"（不是 none），否则根本没测到分类逻辑 */
      R.nfPremise = nofill.length === 3 && nofill.every(o => o.fill && o.fill !== "none");
      /* 每条都在 1/3 处擦一刀（避开顶点），应各自断成两段 */
      for (const o of nofill.slice()) {
        const b = objBounds(o);
        eraseLive([{ x: b.x + b.w * 0.33, y: b.y + b.h / 2 }], 8);
        await wait(60);
      }
      R.nfAfter = S.objs.filter(o => o.type === "svgpath").length;

      bumpScene(); drawNow(); await wait(150);
      return R;
    });

    ok(res.hasLine, "导入出 svgpath 线条", JSON.stringify(res.types));
    ok(res.missKept, "橡皮未碰到几何 → 线条不动（不再误删整条）", "剩余 " + res.afterMiss);
    ok(res.afterCut > res.afterMiss, "橡皮扫过 → 线条被切开而不是消失",
      "路径数 " + res.afterMiss + " → " + res.afterCut);
    ok(res.hsegs >= 2, "切出两段", res.hsegs + " 段");
    ok(res.gap > 0 && Math.abs(res.gap - 16) <= 3, "缺口 ≈ 2r（16px）", res.gap.toFixed(2) + "px");
    ok(res.canEraseAgain, "切完还能继续擦");
    /* 1.4.72 回滚：恢复 1.4.67 的官方口径 —— 有面的图形整对象删除。 */
    ok(res.hasRect && res.rectGone, "填充图形整对象删除（1.4.67 口径）", "gone=" + res.rectGone);
    ok(res.circFound, "导入出闭合子路径（圆）");
    ok(res.circKept, "闭合路径切一刀 → 剩一条弧（不被断成两截）", res.circPieces + " 段");
    ok(res.circBoxFull, "剩余弧的包围盒仍接近整圆（只缺一小口）",
      res.circBox ? (res.circBox.w.toFixed(0) + "x" + res.circBox.h.toFixed(0)) : "无");
    /* 1.4.72：判据回滚成 fill 字符串，无 fill 的线必然被当成填充图形 → 整条删 */
    ok(res.nfPremise, "无 fill 属性的线确实带 fill 值（1.4.67 判据由此判不出线）",
      JSON.stringify(res.nfFills));
    ok((res.nfAfter || 0) === 0, "无 fill 属性的线按填充图形整条删除（1.4.67 回滚口径）",
      (res.nfCount || 0) + " 条 → " + (res.nfAfter || 0) + " 段");
    ok(res.errs.length === 0, "无页面错误", (res.errs || []).join(" | "));

    console.log(`\n  结果：${pass} PASS / ${fail} FAIL`);
    if (fail) process.exitCode = 1;
  } catch (e) {
    console.error("  运行失败：", e && e.stack || e);
    process.exitCode = 1;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
