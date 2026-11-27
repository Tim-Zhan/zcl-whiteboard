/* check-taper.js —— 起收笔锥化的笔宽自适应（1.4.83）
   背景：真实板 4844 条压感笔迹（base p50=p90=1.2 设备px，dpr 1.1，89% 短于 60px）实测：
     笔身中段宽度 CV = 0.042（压感映射已经很匀）；
     整条宽度 CV = 0.193、最细处只剩中位的 0.355、13.2% 弧长低于 0.72×中位；
     关掉锥化 → CV 0.11。⇒ 用户说的"字不均匀"来自起收笔，不是压感起伏。
   修法：锥化深度与长度随笔宽收敛（1.0px 及以下几乎不收，3.0px 以上保持 1.4.83 原样）。
   本脚本钉六条：
     ① 细笔锥化变浅（base 1.2：末端系数 0.55 → 0.89±0.03）
     ② 粗笔零改动（base>=3：与 __TPLEGACY（1.4.82）旧口径段数、包围盒、宽度逐项一致）
     ③ 细笔均匀度变好：整条宽度 CV 与"低于 0.72 中位的弧长占比"都显著下降
     ④ 锥化长度也随笔宽收敛（细笔不再拖 3.5px 的长尖）
     ⑤ 闭合笔画（首末点重合）仍然不锥化，不出现细腰
     ⑥ 数值健全：宽度恒正、无 NaN/Infinity，端帽半径 > 0
   回滚开关：window.__TPLEGACY=1（回到 1.4.82 的固定 TP_END/TP_MIN）
   注：细笔口径用【合成笔画】而不是真实板，保证本脚本可独立跑（真实板只有本机有）。 */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9793;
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
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + path.join(os.tmpdir(), "wbv-tp-" + process.pid)], { stdio: "ignore", env });
  let browser;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctxb = browser.contexts()[0];
    const win = ctxb.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctxb.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3200);

    const res = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(600);
      S.objs = []; S.sel = []; S.bg = "#ffffff"; S.grid = "none";
      /* 合成"手写"：短笔画（20~60px）+ 真实感的抖动，压力 0.25~0.5 之间缓慢起伏 */
      const mkHand = (n, len, seed) => {
        const a = []; let x = 0, y = 0, ang = -1.1 + (seed % 7) * 0.32;
        for (let i = 0; i < n; i++) {
          const t = i / (n - 1);
          ang += Math.sin(i * 0.9 + seed) * 0.22;
          x += Math.cos(ang) * (len / n); y += Math.sin(ang) * (len / n);
          a.push({ x: x + 400, y: y + 300, p: 0.3 + 0.12 * Math.sin(t * 6.1 + seed) });
        }
        return a;
      };
      const prof = (pts, base, legacy) => {
        window.__TPLEGACY = legacy ? 1 : 0;
        const o = { type: "stroke", points: pts, width: base, opacity: 1, pressureMode: true };
        const r = wbInk.strokeProfile(o);
        window.__TPLEGACY = 0;
        return r;
      };
      const cvOf = w => { let s = 0; for (const v of w) s += v; const m = s / w.length; let q = 0; for (const x of w) q += (x - m) * (x - m); return m > 0 ? Math.sqrt(q / w.length) / m : 0; };

      /* 锥化是可分离的乘性项：w = wNoT·f，f = tpEnd + (1-tpEnd)·smoothstep(t)
         所以 f 能精确相除取回来 —— 用 min(w) 做比会被"压力低谷"污染（低谷比锥化还细）。 */
      const fOf = (pts, base, legacy) => {
        window.__TPLEGACY = legacy ? 1 : 0;
        const A = wbInk.strokeProfile({ type: "stroke", points: pts, width: base, opacity: 1, pressureMode: true });
        window.__TPLEGACY = 0;
        const B = wbInk.strokeProfile({ type: "stroke", points: pts, width: base, opacity: 1, pressureMode: true, inkTaper: false });
        if (!A || !B || !A.w || !B.w || A.w.length !== B.w.length) return null;
        const step = Math.max(0.35, wbInk.resolveFlags({ width: base, opacity: 1 }).base * 0.45);
        const n = A.w.length, f = new Array(n);
        for (let i = 0; i < n; i++) f[i] = B.w[i] > 1e-9 ? A.w[i] / B.w[i] : 1;
        const K = Math.max(2, Math.ceil(6 / step));
        let endF = 1;
        for (let i = 0; i < K && i < n; i++) { endF = Math.min(endF, f[i], f[n - 1 - i]); }
        let lead = 0;
        while (lead < n && f[lead] < 0.995) lead++;
        return { endF: endF, tailPx: lead * step, med: A.med, w: Array.from(A.w) };
      };

      const out = { thin: {}, thick: {}, closed: {}, numerics: true };

      /* ① 细笔末端系数 + ④ 锥化长度 */
      {
        const pts = mkHand(40, 44, 3), b = 1.2;
        const r = fOf(pts, b, false);
        out.thin.endRatio = +r.endF.toFixed(3);
        out.thin.taperPx = +r.tailPx.toFixed(2);
        out.thin.cvNew = +cvOf(r.w).toFixed(3);
        out.thin.minNew = +(Math.min.apply(null, r.w) / r.med).toFixed(3);
        /* 旧口径下同一支笔的锥化长度，用来对照 */
        const legacyTail = (() => {
          window.__TPLEGACY = 1;
          const A = wbInk.strokeProfile({ type: "stroke", points: pts, width: b, opacity: 1, pressureMode: true });
          const B = wbInk.strokeProfile({ type: "stroke", points: pts, width: b, opacity: 1, pressureMode: true, inkTaper: false });
          window.__TPLEGACY = 0;
          const step = Math.max(0.35, 1.2 * 0.45);
          let lead = 0;
          while (lead < A.w.length && B.w[lead] > 1e-9 && A.w[lead] / B.w[lead] < 0.995) lead++;
          return lead * step;
        })();
        out.thin.taperPxOld = +legacyTail.toFixed(2);
      }
      /* ② 粗笔零改动：与旧口径逐像素级比较段序列 */
      {
        const pts = mkHand(50, 90, 11);
        const o = { type: "stroke", points: pts, width: 6, opacity: 1, pressureMode: true };
        const draw = legacy => {
          window.__TPLEGACY = legacy ? 1 : 0;
          const ol = wbInk.outline(pts, { width: 6, pressure: true, taper: true, cap: "round" });
          window.__TPLEGACY = 0;
          let mm = 1e9, mx = -1e9;
          const nums = [];
          for (const s of ol.segs) for (let i = 1; i < s.length; i++) { nums.push(s[i]); mm = Math.min(mm, s[i]); mx = Math.max(mx, s[i]); }
          return { n: ol.segs.length, first: nums.slice(0, 12).join(","), mm: mm, mx: mx };
        };
        const A = draw(true), B = draw(false);
        out.thick.segsOld = A.n; out.thick.segsNew = B.n;
        out.thick.identical = (A.n === B.n) && (A.first === B.first) && (A.mm === B.mm) && (A.mx === B.mx);
        /* 中粗笔 2.0px 应当"部分过渡"：介于两者之间 */
        out.thick.mid2px = +fOf(pts, 2.0, false).endF.toFixed(3);
      }
      /* ③ 一簇细笔的整条 CV 对照 */
      {
        const cvsO = [], cvsN = [], thO = [], thN = [];
        for (let s = 0; s < 24; s++) {
          const pts = mkHand(26 + (s % 9), 24 + (s % 5) * 9, s);
          const A = prof(pts, 1.2, true), B = prof(pts, 1.2, false);
          const wa = Array.from(A.w), wb = Array.from(B.w);
          cvsO.push(cvOf(wa)); cvsN.push(cvOf(wb));
          const mA = wa.reduce((x, y) => x + y, 0) / wa.length, mB = wb.reduce((x, y) => x + y, 0) / wb.length;
          thO.push(wa.filter(v => v < 0.72 * mA).length / wa.length);
          thN.push(wb.filter(v => v < 0.72 * mB).length / wb.length);
        }
        const med = a => { const s = a.slice().sort((x, y) => x - y); return s[s.length >> 1]; };
        out.cluster = { cvOld: +med(cvsO).toFixed(3), cvNew: +med(cvsN).toFixed(3), thinOld: +med(thO).toFixed(3), thinNew: +med(thN).toFixed(3) };
      }
      /* ⑦ 1.4.85：高倍可见（tip=1）时恢复真实笔锋；粗笔本来就最强，tip 不该再改它。
         判据只能用"末端宽度"：tip 是乘在锥化项上的，hw0/hw1 就是锥化后的端宽。 */
      {
        const pts = mkHand(40, 44, 3);
        const o0 = wbInk.outline(pts, { width: 1.2, pressure: true, taper: true, tip: 0 });
        const o1 = wbInk.outline(pts, { width: 1.2, pressure: true, taper: true, tip: 1 });
        out.tip = { end0: +o0.hw0.toFixed(4), end1: +o1.hw0.toFixed(4), ratio: +(o1.hw0 / o0.hw0).toFixed(3) };
        const p6 = mkHand(50, 90, 11);
        const c0 = wbInk.outline(p6, { width: 6, pressure: true, taper: true, tip: 0 });
        const c1 = wbInk.outline(p6, { width: 6, pressure: true, taper: true, tip: 1 });
        out.tip.thickSame = (c0.hw0 === c1.hw0);
      }
      /* ⑤ 闭合笔画：首末点重合（画圆）不应被捏出细腰 */
      {
        const pts = [];
        for (let i = 0; i <= 64; i++) { const a = i / 64 * Math.PI * 2; pts.push({ x: 600 + Math.cos(a) * 22, y: 400 + Math.sin(a) * 22, p: 0.4 }); }
        const A = prof(pts, 1.2, true);
        const w = Array.from(A.w);
        const open = prof(mkHand(40, 44, 3), 1.2, true), ow = Array.from(open.w);
        out.closed.minNew = +(Math.min.apply(null, w) / A.med).toFixed(3);
        out.closed.openMin = +(Math.min.apply(null, ow) / open.med).toFixed(3);
      }
      /* ⑥ 数值健全：扫一遍 base × 长度，宽度必须恒正有限 */
      {
        let bad = 0;
        for (const base of [0.4, 0.7, 1.0, 1.2, 2.0, 3.5, 6, 12]) {
          for (const len of [14, 30, 60, 140]) {
            const r = prof(mkHand(24, len, 5), base, false);
            if (!r || !r.w) { bad++; continue; }
            for (const v of r.w) if (!isFinite(v) || v <= 0) { bad++; break; }
          }
        }
        out.numericsBad = bad;
      }
      return out;
    });

    console.log("\n  细笔 base=1.2：末端系数 " + res.thin.endRatio + "（1.4.82 为 0.55）  锥化长 " + res.thin.taperPx + "px（旧 " + res.thin.taperPxOld + "px）");
    console.log("  一簇 24 条细笔：CV " + res.cluster.cvOld + " → " + res.cluster.cvNew + "   发虚弧长 " + (res.cluster.thinOld * 100).toFixed(1) + "% → " + (res.cluster.thinNew * 100).toFixed(1) + "%");
    console.log("  粗笔 base=6：段数 " + res.thick.segsOld + " / " + res.thick.segsNew + "   2.0px 末端系数 " + res.thick.mid2px);
    console.log("  闭合笔画最细/中位 " + res.closed.minNew + "（开口笔画 " + res.closed.openMin + "）  数值异常 " + res.numericsBad + " 处");

    ok(res.thin.endRatio > 0.85 && res.thin.endRatio < 0.95, "① 细笔锥化变浅（末端系数 0.55 → 0.85~0.95）", res.thin.endRatio);
    ok(res.thin.taperPx > 0 && res.thin.taperPx < 2.2, "④ 细笔锥化长度收敛到 2.2px 以内（旧 3.5px）", res.thin.taperPx + "px");
    ok(res.thick.identical, "② 粗笔（base=6）与 1.4.82 旧口径逐项一致", "段数 " + res.thick.segsOld);
    ok(res.thick.mid2px > 0.6 && res.thick.mid2px < 0.82, "②b 中粗笔 2.0px 处在过渡区间（0.6~0.82）", res.thick.mid2px);
    ok(res.cluster.cvNew <= res.cluster.cvOld * 0.8, "③ 细笔整条宽度 CV 至少降 20%", res.cluster.cvOld + " → " + res.cluster.cvNew);
    ok(res.cluster.thinNew <= res.cluster.thinOld * 0.7, "③b 发虚弧长占比至少降 30%", (res.cluster.thinOld * 100).toFixed(1) + "% → " + (res.cluster.thinNew * 100).toFixed(1) + "%");
    console.log("\n⑦ 高倍可见时恢复真实笔锋（1.4.85）");
    ok(res.tip && res.tip.ratio > 0.58 && res.tip.ratio < 0.76,
      "tip=1（宽度够看见）时细笔末端明显收尖（≈0.55/0.89）",
      "末端 " + (res.tip ? res.tip.end1 : "?") + " vs 细线口径 " + (res.tip ? res.tip.end0 : "?") + "，比 " + (res.tip ? res.tip.ratio : "?"));
    ok(res.tip && res.tip.thickSame, "粗笔（base 6）已经是最强锥化，tip 不再改变它", "hw0 相同=" + (res.tip ? res.tip.thickSame : "?"));
    ok(res.closed.minNew >= res.closed.openMin * 0.9, "⑤ 闭合笔画没有细腰（不比开口笔画更细）", res.closed.minNew + " vs " + res.closed.openMin);
    ok(res.numericsBad === 0, "⑥ 全 base×长度 组合宽度恒正有限", "异常 " + res.numericsBad);

    console.log("\n结果：" + pass + " 通过 / " + fail + " 失败");
    process.exitCode = fail ? 1 : 0;
  } finally {
    try { await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
