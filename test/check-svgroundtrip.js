/* SVG 导出 → 导入 回环回归（2026-11-01「墨迹保持可编辑」）
   用户红线："手写墨迹（笔写上去的笔迹）导入后保持可编辑；
              需要规避笔迹变粗、压感丢失问题"。

   覆盖：
     1) 导出 SVG 带墨迹载荷（data-wb-ink），且按 z 序输出（层级不丢）。
     2) 再导入 → 对象类型仍是 stroke（不是 svgpath/栅格），点数一致。
     3) 压感不丢：逐点压力值与原始一致（≤1/1000）。
     4) 笔迹不变粗：还原后的【渲染轮廓】与原始逐点一致（几何完全相同）。
     5) 无载荷兜底：把 data-wb-ink 抹掉再导入 → 退化成矢量，
        但描边粗细必须等于原始笔画的视觉等效宽度（不能变粗）。
     6) 应用内闭环：importSVG 后墨迹仍可被橡皮无损切分（= 真的是笔画对象）。

   用法：node verify/check-svgroundtrip.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9471;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-roundtrip-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3500);

    const res = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const R = {};

      S.boards.push({ id: "rt-" + Date.now(), name: "回环回归", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(S.boards[S.boards.length - 1].id);
      await wait(500); goCanvas(); await wait(400);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.bg = "#ffffff"; S.grid = "none";
      /* 固定全局开关：回环必须复现【导出当时】的参数 */
      S.pressureOn = true; S.taperOn = true;

      /* --- 三条代表性墨迹 --- */
      const mkPts = (n, y0, p0, p1) => {
        const a = [];
        for (let i = 0; i < n; i++) {
          const t = n === 1 ? 0 : i / (n - 1);
          a.push({ x: 120 + i * 6, y: y0 + Math.sin(t * 3) * 40, p: p0 + (p1 - p0) * t });
        }
        return a;
      };
      const A = { type: "stroke", points: mkPts(40, 150, 0.15, 1.0), color: "#1f1f1f", width: 4, opacity: 1, pressureMode: true, z: 100 };
      const B = { type: "stroke", points: mkPts(30, 320, 0.5, 0.5), color: "#d13438", width: 6, opacity: 1, pressureMode: false, z: 200 };
      const C = { type: "stroke", points: mkPts(25, 470, 0.4, 0.9), color: "#0078d4", width: 3, opacity: 0.45, pressureMode: true, z: 300 };
      /* 一个非墨迹对象，用来验证层级与"只有墨迹能被还原" */
      const RECT = { type: "shape", kind: "rect", x: 700, y: 100, w: 160, h: 90, color: "#107c10", fill: "none", width: 3, z: 150 };
      S.objs = [A, B, C, RECT];
      bumpScene(); drawNow(); await wait(150);

      /* ---------- 导出 ---------- */
      const svgText = buildSVG();
      R.svgLen = svgText.length;
      R.hasPayload = svgText.indexOf("data-wb-ink=") > 0;
      R.payloadCount = (svgText.match(/data-wb-ink=/g) || []).length;
      /* 层级：rect(z=150) 必须排在 B(z=200) 之前、A(z=100) 之后。
         1.4.67：墨迹从 `<polyline>` 换成 `<path>`（贝塞尔轮廓），
         所以定位墨迹要认 **data-wb-ink 载荷属性**，不认标签名。 */
      const iRect = svgText.indexOf('<rect x="700"');
      const iPoly = (() => {
        const m = svgText.match(/<(?:path|polyline)\b[^>]*\bdata-wb-ink=/);
        return m ? m.index : -1;
      })();
      R.zOrderOk = iRect > 0 && iPoly > 0 && iRect > iPoly;   /* A(100) 在前，rect(150) 在后 */

      /* ---------- 导入（带载荷） ---------- */
      const res1 = await wbSvg.toObjects(svgText, { zBase: Date.now(), maxSide: 1600 });
      const objs = res1.objs || [];
      R.types = objs.map(o => o.type);
      R.nStroke = objs.filter(o => o.type === "stroke").length;
      R.nSvg = objs.filter(o => o.type === "svgpath").length;

      const orig = { A, B, C };
      const imported = {};
      objs.forEach(o => { if (o.type === "stroke") imported[o.color] = o; });

      /* 逐条比对 */
      const cmp = (key) => {
        const o = orig[key], im = imported[o.color];
        if (!im) return { miss: true };
        const r = { key };
        r.nPts = im.points.length === o.points.length;
        /* 压力：逐点最大偏差（1/1000 单位） */
        let dp = 0;
        for (let i = 0; i < Math.min(im.points.length, o.points.length); i++) {
          dp = Math.max(dp, Math.abs((im.points[i].p || 0) - (o.points[i].p || 0)));
        }
        r.dP = dp;
        /* 坐标：最大偏差（px） */
        let dx = 0;
        for (let i = 0; i < Math.min(im.points.length, o.points.length); i++) {
          dx = Math.max(dx, Math.abs(im.points[i].x - o.points[i].x), Math.abs(im.points[i].y - o.points[i].y));
        }
        r.dXY = dx;
        r.width = im.width; r.oWidth = o.width;
        r.dW = Math.abs(im.width - o.width);
        r.opacity = im.opacity;
        r.color = im.color;
        /* 渲染轮廓：直接比 wbInk 生成的贝塞尔轮廓 —— 这就是"变粗/丢压感"的最终判据。
           轮廓是三次贝塞尔段序列 [["M",x,y],["C",c1x,c1y,c2x,c2y,x,y],...]，
           逐控制点比对比旧的折线点比对更严格（控制点一致 ⇒ 曲线完全一致）。 */
        const ol1 = wbInk.cached(o), ol2 = wbInk.cached(im);
        if (!ol1 || !ol2) { r.geom = -1; }
        else {
          let g = 0;
          const n = Math.min(ol1.segs.length, ol2.segs.length);
          for (let i = 0; i < n; i++) {
            const s = ol1.segs[i], t = ol2.segs[i];
            for (let k = 1; k < Math.min(s.length, t.length); k++) g = Math.max(g, Math.abs(s[k] - t[k]));
          }
          r.geom = g;
          r.lenEq = ol1.segs.length === ol2.segs.length;
        }
        /* 视觉等效宽度（SVG 里那个 stroke-width 该是多少） */
        const pr = wbInk.strokeProfile(o);
        r.med = pr ? pr.med : -1;
        return r;
      };
      R.A = cmp("A"); R.B = cmp("B"); R.C = cmp("C");

      /* ---------- 无载荷兜底：抹掉 data-wb-ink 再导入 ---------- */
      const svgNo = svgText.replace(/\s+data-wb-ink="[^"]*"/g, "");
      const res2 = await wbSvg.toObjects(svgNo, { zBase: Date.now(), maxSide: 1600 });
      const objs2 = res2.objs || [];
      R.fbTypes = objs2.map(o => o.type);
      /* 兜底后墨迹退化成矢量【填充轮廓】（1.4.67 起导出的是 <path d> 闭合轮廓，
         没有 stroke-width 可还原），所以判据从"描边宽度"升级为更强的
         "填充轮廓的紧包围盒必须与原始渲染轮廓的紧包围盒一致" —— 既不变粗也不变细，
         也不发生位移。原始包围盒按 segs 的三次贝塞尔求值取紧包围盒，
         与浏览器 getBBox() 同口径（控制点包围盒会虚胖，不能用）。
         颜色在计算样式里是 rgb() 形式，按 fill 的 rgb 匹配回原始笔画 */
      const rgbOf = (hex) => {
        const h = String(hex).replace("#", "");
        return "rgb(" + parseInt(h.slice(0, 2), 16) + ", " + parseInt(h.slice(2, 4), 16) + ", " + parseInt(h.slice(4, 6), 16) + ")";
      };
      const segsBox = (o) => {
        const ol = wbInk.cached(o);
        if (!ol || !ol.segs || !ol.segs.length) return null;
        let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, cx = 0, cy = 0;
        const acc = (x, y) => { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; };
        for (const s of ol.segs) {
          if (s[0] === "M") { cx = s[1]; cy = s[2]; acc(cx, cy); continue; }
          const p1x = s[1], p1y = s[2], p2x = s[3], p2y = s[4], p3x = s[5], p3y = s[6];
          for (let i = 1; i <= 24; i++) {
            const t = i / 24, u = 1 - t;
            const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
            acc(a * cx + b * p1x + c * p2x + d * p3x, a * cy + b * p1y + c * p2y + d * p3y);
          }
          cx = p3x; cy = p3y;
        }
        return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
      };
      const fb = [];
      objs2.forEach(o => {
        if (o.type !== "svgpath") return;
        const hit = [["A", A], ["B", B], ["C", C]].find(t => o.fill === rgbOf(t[1].color));
        if (!hit) return;
        const want = segsBox(hit[1]);
        if (!want) return;
        fb.push({
          key: hit[0],
          d: [o.x - want.x, o.y - want.y, o.w - want.w, o.h - want.h],
          sw: o.sw, fill: o.fill
        });
      });
      R.fb = fb;

      /* ---------- 应用内闭环：importSVG → 仍可被橡皮切分 ---------- */
      S.objs = []; S.sel = []; bumpScene(); drawNow(); await wait(120);
      await importSVG(svgText, "t.svg");
      await wait(500);
      const inApp = S.objs.filter(o => o.type === "stroke");
      R.inAppStroke = inApp.length;
      /* 轮廓比对（必须在橡皮切割之前做）：importSVG 会把内容平移到视窗中心，
         比几何前先扣掉这个平移 */
      R.inAppGeom = (() => {
        const im = inApp[0];
        if (!im) return -1;
        const ol1 = wbInk.cached(A), ol2 = wbInk.cached(im);
        if (!ol1 || !ol2) return -1;
        const off = { x: im.points[0].x - A.points[0].x, y: im.points[0].y - A.points[0].y };
        let g = 0;
        const n = Math.min(ol1.segs.length, ol2.segs.length);
        for (let i = 0; i < n; i++) {
          const s = ol1.segs[i], t = ol2.segs[i];
          for (let k = 1; k < Math.min(s.length, t.length); k++) {
            const v = t[k] - (k % 2 === 1 ? off.x : off.y);
            g = Math.max(g, Math.abs(s[k] - v));
          }
        }
        return g;
      })();
      /* 橡皮切一刀：笔画应被切成两段（证明是可编辑笔画，不是栅格） */
      let cut = 0;
      if (inApp.length) {
        const p = inApp[0].points;
        const mid = p[Math.floor(p.length / 2)];
        const n0 = S.objs.filter(o => o.type === "stroke").length;
        eraseLive([{ x: mid.x, y: mid.y }], 8);
        cut = S.objs.filter(o => o.type === "stroke").length - n0;
      }
      R.cut = cut;
      return R;
    });

    console.log("  导出 SVG 长度=" + res.svgLen + "，载荷数=" + res.payloadCount);
    console.log("  导入对象类型=" + JSON.stringify(res.types));

    ok(res.hasPayload && res.payloadCount === 3, "导出 SVG 带墨迹载荷", res.payloadCount + " 条");
    ok(res.zOrderOk, "导出按 z 序（层级不丢）");
    ok(res.nStroke === 3 && res.nSvg === 1, "导入还原为 3 条墨迹 + 1 个矢量（背景矩形不导成对象）",
      "stroke=" + res.nStroke + " svgpath=" + res.nSvg);

    ["A", "B", "C"].forEach(k => {
      const c = res[k];
      if (!c || c.miss) { ok(false, k + " 墨迹还原", "缺失"); return; }
      ok(c.nPts, k + " 点数一致", c.nPts ? "" : "点数不同");
      ok(c.dP <= 0.0011, k + " 压感不丢", "最大偏差=" + c.dP.toFixed(5));
      ok(c.dXY <= 0.002, k + " 坐标不失真", "最大偏差=" + c.dXY.toFixed(5) + "px");
      ok(c.dW <= 0.002, k + " 基础笔宽一致", c.oWidth + " → " + c.width);
      ok(c.geom >= 0 && c.geom <= 0.01, k + " 渲染轮廓一致（不变粗/不丢压感）",
        "最大偏差=" + (c.geom < 0 ? "无" : c.geom.toFixed(4) + "px"));
    });

    ok(res.fbTypes.filter(t => t === "svgpath").length === 4, "无载荷兜底 → 退化为矢量（4 个）",
      JSON.stringify(res.fbTypes));
    const fbOk = (res.fb || []).length === 3 &&
      res.fb.every(f => f.d.every(v => Math.abs(v) <= 1.0));
    ok(fbOk, "兜底填充轮廓包围盒 = 原始渲染轮廓（不变粗/不错位）",
      (res.fb || []).map(f => f.key + ":" + f.d.map(v => v.toFixed(2)).join(",")).join("  "));

    ok(res.inAppStroke === 3, "应用内导入得到 3 条可编辑墨迹", res.inAppStroke + " 条");
    ok(res.cut === 1, "导入后的墨迹可被橡皮切分（= 真笔画对象）", "多出 " + res.cut + " 段");
    ok(res.inAppGeom >= 0 && res.inAppGeom <= 0.01, "应用内导入后轮廓与原始一致",
      "最大偏差=" + (res.inAppGeom < 0 ? "无" : res.inAppGeom.toFixed(4) + "px"));

    console.log(`\n  结果：${pass} PASS / ${fail} FAIL`);
    if (fail) process.exitCode = 1;
  } catch (e) {
    console.error("  运行失败：", e && e.stack || e);
    process.exitCode = 1;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
