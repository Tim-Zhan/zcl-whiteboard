/* check-inkwidth.js —— 墨迹宽度下限的【缩放口径】与【导出口径】（1.4.94）
   用户报三条：
     ① 「导出的图片笔迹很细很淡，明明笔记板子里看是粗的颜色深的」
     ④ 「缩放时笔迹一会粗一会细，且卡顿明显，不像之前很丝滑」
   根因是同一个：wmin = 2/(dpr·zoomQ)，zoomQ 量化到 √2 档。
     · 档内画面按 zoom 等比放大，但 wmin 不变 → 细笔设备宽度在档内 1.4→2.0px，
       跨档瞬间掉回 1.4px = "一会粗一会细"；
     · 跨档时 wmin 变了 → cached() 几何键变了 → 整屏细笔重算轮廓（实测 2800 笔的板
       一次缩放收尾 461ms，其中 246 次轮廓重建 ≈250ms）= "卡顿"；
     · 导出走 _inkRaw（wmin=0）→ 出图只有裸笔宽 1.20，屏幕上是 1.33，且分辨率 s
       越小差越多 = "很细很淡"。
   本脚本钉八条：
     ① 导出 PNG 的粗细 == 屏幕 200% 看到的（≤8%）—— 1.4.103 用户诉求，屏幕侧一致性由 check-zoomwidth 钉
     ② 100% 时下限仍然存在（细笔 0.5 被兜到 md/(2·dpr)）—— 1.4.84 的成果不丢
     ③ 对照：1.4.102 的旧导出口径 max(2/dpr,2/s) 明显更粗（证明测的是本次改动）
     ④ 缓存稳定：zoom 1.00→1.02 的几何键不变（15% 网格），不触发轮廓重建
     ⑤ 导出不再被抬粗：世界宽度 ≈ 裸笔宽 1.20（= 屏幕 200% 口径）
     ⑥ 导出保留笔锋：起笔段明显细于中段（tip=1，不因下限把笔锋抹平）
     ⑦ 导出宽度与导出倍率无关：同一块板 s≈5 / s≈10 两档世界宽度一致（≤4%）
     ⑧ SVG 仍是裸宽（矢量数据纯净，硬约束 5 / 规则 95c 不破）
   用法：node verify/check-inkwidth.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9841;
const DPR = process.env.WB_DPR || "1.5";
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch (e) { } await sleep(400); }
  throw new Error("CDP 未就绪");
}
let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=" + DPR, "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-inkwidth-" + process.pid)], { stdio: "ignore", env });
  let browser;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = (browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0]);
    await win.waitForLoadState("domcontentloaded");
    await sleep(3200);

    const R = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(600);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      document.querySelectorAll(".pop-near").forEach(e => e.classList.remove("show"));
      S.objs = []; S.sel = []; S.bg = "#ffffff"; S.grid = "none"; S.glx = false;
      S.pressureOn = false;
      const dpr = devicePixelRatio || 1;
      /* 下限口径 = 屏幕在 zoom=1 时的 wmin（1.4.102 起 md 从 2 收到 1.25） */
      /* 1.4.108：屏幕下限 = expWmin(2) = md/(2·dpr)，与导出口径同值。 */
      const out = { dpr: dpr, floor: +wbInk.expWmin(2).toFixed(3) };

      /* ---------- 量法 ----------
         一条水平笔（y 恒定）：每列纵向积分墨量 /255 = 该列的有效宽度(px)；
         再除以"每世界单位几个像素"就是世界宽度。墨色 #1f1f1f 的峰值墨度是 0.878，
         所以同时用实心粗笔校准一次 PMAX，避免把"颜色不到纯黑"算成"变细"。 */
      const toImg = src => {
        const c = document.createElement("canvas"); c.width = src.width; c.height = src.height;
        const g = c.getContext("2d", { willReadFrequently: true });
        g.drawImage(src, 0, 0);
        return { w: c.width, h: c.height, d: g.getImageData(0, 0, c.width, c.height).data };
      };
      const dark = (img, x, y) => {
        if (x < 0 || y < 0 || x >= img.w || y >= img.h) return 0;
        const i = (y * img.w + x) * 4;
        return (255 - Math.min(img.d[i], img.d[i + 1], img.d[i + 2])) / 255;
      };
      const findBand = (img, x, y0, y1) => { let best = -1, by = -1; for (let y = y0; y < y1; y++) { const v = dark(img, x, y); if (v > best) { best = v; by = y; } } return best > 0.08 ? by : -1; };
      /* 在 x 列上量墨带：返回 {w(px), peak} */
      const colW = (img, x, by, rad) => {
        let sum = 0, pk = 0;
        for (let y = by - rad; y <= by + rad; y++) { const v = dark(img, x, y); sum += v; if (v > pk) pk = v; }
        return { w: sum, peak: pk };
      };
      const med = a => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
      const avg = a => a.length ? a.reduce((p, c) => p + c, 0) / a.length : 0;

      const mkLine = (w0, x0, x1, y, step) => {
        const pts = [];
        for (let x = x0; x <= x1; x += (step || 3)) pts.push({ x: x, y: y, p: 0.5 });
        return { type: "stroke", points: pts, color: "#1f1f1f", width: w0, opacity: 1, pressureMode: false };
      };

      /* ---------- 屏幕：不同 zoom 下同一笔的世界宽度 ---------- */
      const X0 = 120, X1 = 920, Y = 300;
      const measScreen = async (zoom, obj) => {
        S.objs = [obj]; S.sel = []; S.zoom = zoom;
        S.pan = { x: 60 - X0 * zoom, y: 120 - Y * zoom };
        bumpScene(); _forceFull = true; drawNow(); await wait(50);
        let t = performance.now();
        while ((_band || _zoomPending) && performance.now() - t < 6000) { drawNow(); await wait(40); }
        _forceFull = true; drawNow(); await wait(40); drawNow(); await wait(30);
        const img = toImg(cv);
        const sc = zoom * dpr;
        const yGuess = Math.round((Y * zoom + S.pan.y) * dpr);
        const xm = Math.round((500 * zoom + S.pan.x) * dpr);
        const by = findBand(img, Math.max(0, Math.min(img.w - 1, xm)), Math.max(0, yGuess - 40), Math.min(img.h, yGuess + 40));
        if (by < 0) return null;
        const ws = [], ps = [];
        for (let k = 0; k < 24; k++) {
          const x = Math.round(((380 + k * 20) * zoom + S.pan.x) * dpr);
          const r = colW(img, x, by, Math.ceil(6 + 3 * sc));
          if (r.w > 0.2) { ws.push(r.w); ps.push(r.peak); }
        }
        return ws.length ? { wPx: med(ws), peak: med(ps), world: med(ws) / (sc * med(ps)), n: ws.length } : null;
      };

      /* 校准（PMAX）：8px 粗笔的峰值 = 满墨 */
      const calib = await measScreen(1, mkLine(8, X0, X1, Y));
      const PMAX = calib ? calib.peak : 0.878;
      const worldOf = r => r ? +(r.wPx / ((r.zoom || 1) * dpr * PMAX)).toFixed(3) : null;
      const scr = async (zoom, w0) => {
        const r = await measScreen(zoom, mkLine(w0 == null ? 1.2 : w0, X0, X1, Y));
        if (!r) return null;
        r.zoom = zoom;
        r.world = +(r.wPx / (zoom * dpr * PMAX)).toFixed(3);
        r.dev = +(r.wPx / PMAX).toFixed(2);
        return r;
      };

      const z05 = await scr(0.5), z075 = await scr(0.75), z10 = await scr(1.0), z20 = await scr(2.0);
      out.zoom = { z05: z05 && z05.world, z075: z075 && z075.world, z10: z10 && z10.world, z20: z20 && z20.world,
                   dev05: z05 && z05.dev, dev20: z20 && z20.dev };

      /* 对照：1.4.93 的 √2 档口径 */
      window.__RINK_ZOOMQ = 1;
      const q05 = await scr(0.5);
      const q20 = await scr(2.0);
      delete window.__RINK_ZOOMQ;
      out.q = { z05: q05 && q05.world, z20: q20 && q20.world };

      /* 缓存稳定性：zoom 1.00 → 1.02，几何键不许变（否则整屏重算） */
      const o = mkLine(1.2, X0, X1, Y);
      S.objs = [o]; bumpScene(); S.zoom = 1; S.pan = { x: 60, y: 120 };
      wbInk.cached(o); const k1 = o._inkKey;
      S.zoom = 1.02; wbInk.cached(o); const k2 = o._inkKey;
      out.key = { k1: k1, k2: k2, same: k1 === k2, rebuild: !o._inkOl };

      /* ---------- 导出 ---------- */
      const mexp = async (w0, res) => {
        const obj = mkLine(w0, X0, X1, Y);
        obj.taperOn = false;
        S.objs = [obj]; S.sel = []; S.zoom = 1; S.pan = { x: 60, y: 120 }; bumpScene();
        const c = renderPNGCanvas("all", res);
        const b = boundsAll();
        const s = c.width / Math.max(1, Math.round(b.w));
        const img = toImg(c);
        const yE = Math.round((Y - b.y) * s), xE = Math.round((500 - b.x) * s);
        const by = findBand(img, Math.max(0, Math.min(img.w - 1, xE)), Math.max(0, yE - 40), Math.min(img.h, yE + 40));
        if (by < 0) return null;
        const ws = [], ps = [];
        for (let k = 0; k < 24; k++) {
          const x = Math.round(((380 + k * 20) - b.x) * s);
          const r = colW(img, x, by, Math.ceil(6 + 3 * s));
          if (r.w > 0.2) { ws.push(r.w); ps.push(r.peak); }
        }
        if (!ws.length) return null;
        const scale = med(ps);
        return { s: +s.toFixed(2), w: c.width, h: c.height, wPx: med(ws), peak: scale, world: +(med(ws) / (s * scale)).toFixed(3) };
      };
      const e1 = await mexp(1.2, 8000);
      /* 笔锋：起笔那 1.5 个锥化段 vs 中段（同一条笔，taper 默认开） */
      const eT = await (async () => {
        const obj = mkLine(1.2, X0, X1, Y);       /* taperOn 默认（开） */
        S.objs = [obj]; S.sel = []; S.zoom = 1; S.pan = { x: 60, y: 120 }; bumpScene();
        const c = renderPNGCanvas("all", 8000);
        const b = boundsAll();
        const s = c.width / Math.max(1, Math.round(b.w));
        const img = toImg(c);
        const yE = Math.round((Y - b.y) * s);
        const by = findBand(img, Math.round((500 - b.x) * s), Math.max(0, yE - 40), Math.min(img.h, yE + 40));
        if (by < 0) return null;
        const at = wx => { const x = Math.round((wx - b.x) * s); const r = colW(img, x, by, Math.ceil(6 + 3 * s)); return r.peak > 0.1 ? r.w / (s * r.peak) : 0; };
        /* 笔锋只作用在最末一点点（tail ≈ 3px 世界），所以取"起笔 1~2.5px 处的最小值" */
        return { lead: +Math.min(at(X0 + 1), at(X0 + 1.7), at(X0 + 2.5)).toFixed(3), mid: +avg([at(500), at(520), at(540)]).toFixed(3) };
      })();
      /* 细笔（0.5）：下限真的会介入，用来验证"100% 时下限仍生效" */
      const zThin = await scr(1.0, 0.5);
      out.zoomThin = zThin && { world: zThin.world, dev: zThin.dev, p05: z05 && z05.world };
      const e2 = await mexp(1.2, 16000);
      /* 对照：1.4.102 的旧导出口径 max(2/dpr, 2/s) —— 临时替换 expWmin，量完立刻还原 */
      const _origExp = wbInk.expWmin;
      let eOld = null;
      try {
        wbInk.expWmin = () => Math.max(2 / dpr, 2);
        eOld = await mexp(1.2, 8000);
      } finally { wbInk.expWmin = _origExp; }
      out.expOld = eOld;
      /* SVG 纯净：同一笔在 zoom 1 与 zoom 0.5 下导出的 <path d> 必须逐字节相同
         （矢量不看视图；下限只属于"屏幕像素/位图"，不能写进矢量） */
      const svgD = () => {
        const s2 = buildSVG();
        const m = /<path[^>]*\sd="([^"]+)"/.exec(s2);
        return m ? m[1] : "";
      };
      S.objs = [mkLine(1.2, X0, X1, Y)]; S.sel = []; bumpScene();
      S.zoom = 1; const dA = svgD();
      S.zoom = 0.5; const dB = svgD();
      S.zoom = 1;
      out.exp = { at8000: e1, at16000: e2, taper: eT, old: eOld,
                  svg: { same: !!dA && dA === dB, len: dA.length, wminFlag: typeof window._inkRaw },
                  raised: S._expRaised || 0, clamped: S._expClamped || 0 };
      /* _inkExpWmin 必须已恢复（不能漏在全局，否则后面所有渲染都变粗） */
      out.expLeak = (typeof window._inkExpWmin !== "undefined") ? 1 : 0;
      out.pmax = +PMAX.toFixed(3);
      S.objs = []; bumpScene(); _forceFull = true; drawNow();
      return out;
    });

    console.log("dpr=" + R.dpr + "  下限(世界单位)=" + R.floor + "  PMAX=" + R.pmax);
    /* ① 导出 == 屏幕 200%（1.4.103 用户诉求：「导出的图片…不是我想要的 200% 左右显示的较细字体」）
       屏幕侧的跨倍率一致性由 check-zoomwidth 钉（5 条：150%/220% 归一化差 0.09），
       这里钉的是【导出图与眼睛看到的必须同粗】—— 这才是用户真正会去比的两张图。 */
    const z20 = R.zoom.z20, e8 = R.exp.at8000;
    const dd = (z20 != null && e8) ? Math.abs(e8.world - z20) / Math.max(0.01, z20) : 9;
    ok(z20 != null && e8 && dd <= 0.08, "① 导出 PNG 的粗细 == 屏幕 200% 看到的粗细（差 ≤8%）",
      "屏幕 200%=" + z20 + "  导出=" + (e8 && e8.world) + "  差 " + (dd * 100).toFixed(1) + "%");
    /* ② 100% 时下限仍生效 */
    /* ② 下限仍然存在（不是被删掉了）—— 用【细笔 0.5】量：它才会真的被兜住。
       笔宽 1.2 时 base·1 ≥ wmin，下限本来就不该介入（介入就是 1.4.102 之前那个"抬粗"） */
    ok(R.zoomThin && Math.abs(R.zoomThin.world - R.floor) <= 0.12, "② 100% 时下限仍生效（细笔 0.5 被兜到 md/(2·dpr)）",
      "实测 " + (R.zoomThin && R.zoomThin.world) + " / 期望 " + R.floor);
    /* ③ 对照口径明显更粗 */
    ok(R.expOld && R.exp.at8000 && R.expOld.world > R.exp.at8000.world * 1.15, "③ 对照：1.4.102 的旧导出口径 max(2/dpr,2/s) 明显更粗",
      "旧 " + (R.expOld && R.expOld.world) + " vs 新 " + (R.exp.at8000 && R.exp.at8000.world));
    /* ④ 缓存不因微小缩放失效 */
    ok(R.key.same, "④ zoom 1.00→1.02 几何键不变（不触发整屏轮廓重算）", "key=" + String(R.key.k1).slice(-18));
    /* ⑤ 导出比裸宽粗 */
    ok(R.exp.at8000 && Math.abs(R.exp.at8000.world - 1.2) <= 0.08, "⑤ 导出 PNG 不再被下限抬粗（世界宽 ≈ 裸笔宽 1.20）",
      R.exp.at8000 ? ("s=" + R.exp.at8000.s + " 世界宽=" + R.exp.at8000.world + "  图 " + R.exp.at8000.w + "×" + R.exp.at8000.h) : "无数据");
    /* ⑥ 导出保留笔锋 */
    const tp = R.exp.taper;
    ok(tp && tp.mid > 0 && tp.lead / tp.mid <= 0.85, "⑥ 导出保留笔锋（起笔段细于中段 ≤85%）",
      tp ? ("起笔 " + tp.lead + " / 中段 " + tp.mid + " = " + (tp.lead / tp.mid).toFixed(2)) : "无数据");
    /* ⑦ 导出宽度与倍率无关 */
    const d = R.exp.at8000 && R.exp.at16000 ? Math.abs(R.exp.at8000.world - R.exp.at16000.world) / R.exp.at16000.world : 9;
    ok(R.exp.at8000 && R.exp.at16000 && d <= 0.04, "⑦ 导出宽度与导出倍率无关（s≈5 与 s≈10 一致）",
      R.exp.at8000 && R.exp.at16000 ? ("s=" + R.exp.at8000.s + "→" + R.exp.at8000.world + "  s=" + R.exp.at16000.s + "→" + R.exp.at16000.world + "  差 " + (d * 100).toFixed(1) + "%") : "无数据");
    /* ⑧ SVG 数据纯净 + 导出开关不泄漏 */
    ok(R.exp.svg.same && R.exp.svg.len > 20 && R.expLeak === 0, "⑧ SVG 矢量纯净（zoom 1/0.5 的 path d 逐字节相同）且导出开关未泄漏",
      "path 长 " + R.exp.svg.len + "  相同=" + R.exp.svg.same + "  leak=" + R.expLeak);

    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
  } finally {
    try { if (browser) await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
  process.exit(fail ? 1 : 0);
})();
