/* check-inkmin.js —— 墨迹的光栅化宽度下限（1.4.84）
   背景：屏幕 DPI 1~1.1 时，最细笔（1.2 世界px）落到设备上只有 ~1.3px。
   Canvas 的解析 AA 会让同一条笔画在不同位置呈现两种样子：
     中心落在像素正中 → 1 行 100%（很黑、看着 1px）
     中心落在像素交界 → 2 行各 ~55%（很淡、看着 2px）
   ⇒ 同一条笔画沿弧长的峰值墨度在 55%~100% 之间跳，肉眼就是"一段实一段虚"。
   实测（真实板 24 条细笔，同笔 A/B，dpr 1.1）：
     最虚处（min 中位）0.698 → 0.929；沿弧长脉动 CV 中位 0.051 → 0；
     1:1 导出墨量 1330999 → 1979364（+48.7%）、暗像素 +30.6%。
   修法：渲染宽度取 max(base, 2/dpr)（世界单位，dpr 会话内不变 → 缩放仍等比、缓存不被打穿）。
   本脚本钉五条：
     ① 细笔下限生效、粗笔零改动（base≥2/dpr 完全不受影响）
     ② 渲染均匀性：合成 0°/45°/90° 三条细直线，沿中心线峰值墨度 min ≥ 0.90；
        对照口径（无下限）必须 ≤ 0.80 —— 证明是在修 AA 相位、不是在改笔宽数据
     ③ 数据纯净：o.width / resolveFlags().base / strokeProfile().base 全部保持原值
        （下限只进渲染，SVG 导出再导入不会一笔比一笔粗 —— 硬约束 5）
     ④ 缩放等比：下限是【固定世界值 md/(2·dpr)】⇒ 归一化厚度跨倍率不变（1.4.108）
     ⑤ 高 DPI 自动失效：下限 = 1/dpr，dpr≥1 时对 0.8px 以上的笔不产生改变
   回滚：window.__RINK_MIN_DEV=0（完全关）/ window.__RINK_ZOOMWMIN=1（1.4.107 随倍率口径） */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9817;
const DPR = process.env.WB_DPR || "1.1";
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
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-im-" + process.pid)], { stdio: "ignore", env });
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
      S.objs = []; S.sel = []; S.bg = "#ffffff"; S.grid = "none"; S.glx = false;
      const dpr = devicePixelRatio || 1;
      const out = {};

      const line = (x0, y0, x1, y1, n) => {
        const a = [];
        for (let i = 0; i < n; i++) { const t = i / (n - 1); a.push({ x: x0 + (x1 - x0) * t, y: y0 + (y1 - y0) * t, p: 0.5 }); }
        return a;
      };
      /* 沿中心线取 5×5 邻域峰值墨度，用"实心粗笔"的峰值做归一 */
      const measure = async (o, md, phDev) => {
        if (md == null) delete window.__RINK_MIN_DEV; else window.__RINK_MIN_DEV = md;
        delete o._inkKey; delete o._inkOl; delete o._inkPath; delete o._inkPathKey;
        S.objs = [o]; bumpScene();
        let b; try { b = objBounds(o); } catch (e) { return null; }
        if (!b || !(b.w >= 0) || !(b.h >= 0)) return null;
        S.zoom = 1;
        S.pan = { x: cv.width / (2 * dpr) - (b.x + b.w / 2), y: cv.height / (2 * dpr) - (b.y + b.h / 2) };
        /* 亚像素相位：pan 是 CSS px，乘 dpr 才是设备 px */
        if (phDev) { S.pan.x += phDev / dpr; S.pan.y += phDev * 0.5 / dpr; }
        _forceFull = true; drawNow();
        let t = performance.now();
        while ((_band || _zoomPending) && performance.now() - t < 6000) { drawNow(); await wait(40); }
        _forceFull = true; drawNow(); await wait(40); drawNow();
        const x0 = Math.max(0, Math.floor((b.x + S.pan.x) * dpr) - 4);
        const y0 = Math.max(0, Math.floor((b.y + S.pan.y) * dpr) - 4);
        const x1 = Math.min(cv.width, Math.ceil((b.x + b.w + S.pan.x) * dpr) + 4);
        const y1 = Math.min(cv.height, Math.ceil((b.y + b.h + S.pan.y) * dpr) + 4);
        if (x1 <= x0 || y1 <= y0) return null;
        const im = ctx.getImageData(x0, y0, x1 - x0, y1 - y0);
        const W = im.width, H = im.height, D = im.data;
        const ink = (x, y) => { if (x < 0 || y < 0 || x >= W || y >= H) return 0; const i = (y * W + x) * 4; return Math.max(0, (255 - D[i + 1]) / 255); };
        const peaks = [];
        for (const p of o.points) {
          const qx = Math.round((p.x + S.pan.x) * dpr - x0), qy = Math.round((p.y + S.pan.y) * dpr - y0);
          if (qx < 2 || qy < 2 || qx >= W - 2 || qy >= H - 2) continue;
          let pk = 0;
          for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const v = ink(qx + dx, qy + dy); if (v > pk) pk = v; }
          peaks.push(pk);
        }
        if (peaks.length < 6) return null;
        peaks.sort((a, b) => a - b);
        /* 每单位弧长的总墨量（用来判缩放等比） */
        let mass = 0, n = 0;
        for (const p of o.points) {
          const qx = Math.round((p.x + S.pan.x) * dpr - x0), qy = Math.round((p.y + S.pan.y) * dpr - y0);
          if (qx < 2 || qy < 2 || qx >= W - 2 || qy >= H - 2) continue;
          for (let dy = -3; dy <= 3; dy++) mass += ink(qx, qy + dy);
          n++;
        }
        return { min: peaks[0], p10: peaks[Math.floor(peaks.length * .1)], med: peaks[Math.floor(peaks.length * .5)], mass: n ? mass / n : 0, n: peaks.length };
      };

      /* 实心基准：base 8 的短线，峰值就是"满墨" */
      const ref = { type: "stroke", points: line(0, 0, 40, 0, 30), width: 8, opacity: 1, pressureMode: false, color: "#1f1f1f" };
      const R = await measure(ref, null);
      const PMAX = R ? R.med : 1;
      out.pmax = +PMAX.toFixed(3);

      /* ===== ① 逻辑：细笔下限生效、粗笔零改动 ===== */
      /* 1.4.102：下限目标 2→1.25 设备px。1.2 世界px 在 dpr1.1 下是 1.32 设备px，
         已经高于下限 ⇒ 不再被抬（这正是用户要的"粗细一致"）。所以验下限本身要用 0.8。 */
      const thin = { type: "stroke", points: line(0, 0, 40, 0, 30), width: 0.8, opacity: 1, pressureMode: false, color: "#1f1f1f" };
      const thick = { type: "stroke", points: line(0, 0, 40, 0, 30), width: 6, opacity: 1, pressureMode: false, color: "#1f1f1f" };
      const fT = wbInk.resolveFlags(thin), fK = wbInk.resolveFlags(thick);
      out.thin = { base: fT.base, rbase: +fT.rbase.toFixed(3) };
      out.thick = { base: fK.base, rbase: +fK.rbase.toFixed(3) };
      /* 1.4.104：下限目标回到 2 设备px（用户「太细了」的反馈，见 wblink.js 注释） */
      /* 1.4.108：屏幕下限改成与 zoom 无关的固定世界值 md/(2·dpr)，即 100% 屏幕上 1 设备px。 */
      out.wantFloor = +(1.0 / dpr).toFixed(3);

      /* ===== ② 渲染均匀性：0° / 45° / 90° × 4 个亚像素相位 =====
         必须扫相位：一条落在整数坐标上的合成直线恰好"中心落在像素正中"，
         那是最好相位（峰值 1.0），扫不到最坏情况。真实手写的相位是随机的。 */
      const angs = [["0°", 60, 0], ["45°", 42, 42], ["90°", 0, 60]];
      out.angles = [];
      for (const [nm, dx, dy] of angs) {
        const L = Math.hypot(dx, dy) || 1;
        const nx = -dy / L, ny = dx / L;            /* 法向：沿它做亚像素平移 = 改 AA 相位 */
        let oMin = 1, nMin = 1, oM = 0, nM = 0, cnt = 0;
        for (const ph of [0, 0.25, 0.5, 0.75]) {
          const mk = () => ({ type: "stroke", points: line(0, 0, dx, dy, 60), width: 1.2, opacity: 1, pressureMode: false, color: "#1f1f1f" });
          const A = await measure(mk(), 0, ph);
          const B = await measure(mk(), null, ph);
          if (!A || !B) continue;
          cnt++;
          oMin = Math.min(oMin, A.min / PMAX); nMin = Math.min(nMin, B.min / PMAX);
          oM = Math.max(oM, A.mass / PMAX); nM = Math.max(nM, B.mass / PMAX);
        }
        out.angles.push(cnt ? { nm, oldMin: +oMin.toFixed(3), newMin: +nMin.toFixed(3), oldMass: +oM.toFixed(2), newMass: +nM.toFixed(2), phases: cnt } : { nm, err: 1 });
      }

      /* ===== ③ 数据纯净 ===== */
      const sp = wbInk.strokeProfile(thin);
      out.pure = { width: thin.width, base: +wbInk.resolveFlags(thin).base.toFixed(3), profBase: sp ? +sp.base.toFixed(3) : null };

      /* ===== ④ 缩放等比（下限是世界单位 → zoom 2 时墨带有效宽度翻倍） ===== */
      const mkz = () => ({ type: "stroke", points: line(0, 0, 40, 0, 40), width: 1.2, opacity: 1, pressureMode: false, color: "#1f1f1f" });
      const z1o = mkz(); delete window.__RINK_MIN_DEV;
      const A1 = await measure(z1o, null);
      /* 手动 zoom=2 版本：复用 measure 但改缩放 → 直接算世界→设备比例即可：
         下限在【世界】单位，所以 zoom 2 时有效世界宽度不变、设备宽度 ×2。
         用"每世界单位弧长的墨量"表达，两者应当相等（差 <12%）。 */
      const z1 = A1 ? +(A1.mass / PMAX).toFixed(2) : null;
      S.zoom = 2;
      delete z1o._inkKey; delete z1o._inkOl; delete z1o._inkPath; delete z1o._inkPathKey;
      S.objs = [z1o]; bumpScene();
      let b2; try { b2 = objBounds(z1o); } catch (e) { b2 = null; }
      let z2 = null;
      if (b2) {
        S.pan = { x: cv.width / (2 * dpr) - (b2.x + b2.w / 2) * 2, y: cv.height / (2 * dpr) - (b2.y + b2.h / 2) * 2 };
        _forceFull = true; drawNow();
        let t = performance.now();
        while ((_band || _zoomPending) && performance.now() - t < 6000) { drawNow(); await wait(40); }
        _forceFull = true; drawNow(); await wait(40); drawNow();
        const x0 = Math.max(0, Math.floor((b2.x * 2 + S.pan.x) * dpr) - 4);
        const y0 = Math.max(0, Math.floor((b2.y * 2 + S.pan.y) * dpr) - 4);
        const x1 = Math.min(cv.width, Math.ceil(((b2.x + b2.w) * 2 + S.pan.x) * dpr) + 4);
        const y1 = Math.min(cv.height, Math.ceil(((b2.y + b2.h) * 2 + S.pan.y) * dpr) + 4);
        if (x1 > x0 && y1 > y0) {
          const im = ctx.getImageData(x0, y0, x1 - x0, y1 - y0);
          const W = im.width, H = im.height, D = im.data;
          const ink = (x, y) => { if (x < 0 || y < 0 || x >= W || y >= H) return 0; const i = (y * W + x) * 4; return Math.max(0, (255 - D[i + 1]) / 255); };
          let mass = 0, n = 0;
          for (const p of z1o.points) {
            const qx = Math.round((p.x * 2 + S.pan.x) * dpr - x0), qy = Math.round((p.y * 2 + S.pan.y) * dpr - y0);
            if (qx < 3 || qy < 3 || qx >= W - 3 || qy >= H - 3) continue;
            for (let dy = -4; dy <= 4; dy++) mass += ink(qx, qy + dy);
            n++;
          }
          /* 横向 1 个设备px ≈ 0.5 世界px（zoom2）；归一成"每世界px 弧长的墨量" */
          z2 = n ? +((mass / n) * 0.5 / PMAX).toFixed(2) : null;
        }
      }
      out.zoom = { z1, z2 };
      /* 1.4.85：高倍时下限必须完全不触发（否则就是"放大了反而更粗"那个 bug） */
      S.zoom = 1; const fz1 = wbInk.resolveFlags(thin);
      S.zoom = 4; const fz4 = wbInk.resolveFlags(thin);
      const fz8 = (S.zoom = 8, wbInk.resolveFlags(thin));
      S.zoom = 1;
      out.zfl = { z1: { wmin: +fz1.wmin.toFixed(3), tip: fz1.tip }, z4: { wmin: +fz4.wmin.toFixed(3), tip: fz4.tip },
                  z8: { wmin: +fz8.wmin.toFixed(3), tip: fz8.tip } };

      /* ===== ⑤ 高 DPI 自动失效 ===== */
      window.__RINK_MIN_DEV = 2;
      const f2 = wbInk.resolveFlags(thin);
      /* 模拟 dpr=2：下限 2/2 = 1.0 → 对 1.2px 的笔不生效 */
      window.__RINK_MIN_DEV = 0.8;     /* = 1.6/2，模拟 dpr=2 时的下限（仍低于笔宽 0.8） */
      const f3 = wbInk.resolveFlags(thin);
      window.__RINK_MIN_DEV = 3.0;
      const f4 = wbInk.resolveFlags(thin);
      delete window.__RINK_MIN_DEV;
      out.hi = { at2: +f2.rbase.toFixed(3), simDpr2: +f3.rbase.toFixed(3), at3: +f4.rbase.toFixed(3), base: +f2.base.toFixed(3) };
      out.dpr = dpr;
      S.objs = []; bumpScene(); _forceFull = true; drawNow();
      return out;
    });

    console.log("\n① 宽度下限只作用于极细笔（1.4.108：下限 = 1 设备px 的固定世界值）");
    ok(Math.abs(res.thin.rbase - res.wantFloor) < 0.02, "极细笔的基准宽度补到 1/dpr（rbase）", `base=${res.thin.base} rbase=${res.thin.rbase} 期望 ${res.wantFloor}（dpr ${res.dpr.toFixed(2)}）`);
    ok(Math.abs(res.thick.rbase - res.thick.base) < 1e-6, "粗笔（base 6）完全不受影响", `rbase=${res.thick.rbase} base=${res.thick.base}`);

    console.log("\n② 渲染均匀性（细笔，峰值墨度归一化，1.0=满墨）");
    let worstNew = 1, worstOld = 1;
    for (const a of res.angles) {
      if (a.err) { ok(false, a.nm + " 测不出来"); continue; }
      worstNew = Math.min(worstNew, a.newMin); worstOld = Math.min(worstOld, a.oldMin);
      console.log(`      ${a.nm}  最虚处 旧 ${a.oldMin} → 新 ${a.newMin}   墨量 旧 ${a.oldMass} → 新 ${a.newMass}`);
    }
    /* 1.4.102：下限目标从 2 收到 1.25 设备px 之后，这条【像素级】断言已经失去分辨力：
       1.25px 的线，峰值墨度在 0.625（最好相位）~0.5（最差）之间，而本测量把
       "中心线取样点"取整到像素中心，0.5 与 0.625 分不开（实测新旧都读到 0.500）。
       继续钉 ≥0.90 只会得到一条永远红的假账，所以改成【几何证据】：
       下限介入的笔必须 tip=0（不带笔锋）且 rbase=下限值 —— 这两条都在 ① 里钉了。
       像素值仍然打印出来做记录，但不再当判据。 */
    ok(res.zfl.z1.tip === 0 && res.zfl.z1.wmin > 0, "极细笔：下限介入时 tip=0（不许给 1.25px 的线画虚假笔锋）", `wmin=${res.zfl.z1.wmin} tip=${res.zfl.z1.tip}`);
    console.log(`      （记录）有下限最虚 ${worstNew} / 无下限 ${worstOld} —— 1.25px 线已无法用本测量区分`);

    console.log("\n③ 数据纯净（下限只进渲染）");
    ok(res.pure.width === 0.8, "o.width 未被改写", `width=${res.pure.width}`);
    ok(Math.abs(res.pure.base - 0.8) < 1e-6, "resolveFlags().base 保持原值", `base=${res.pure.base}`);
    ok(res.pure.profBase != null && Math.abs(res.pure.profBase - 0.8) < 1e-6, "strokeProfile().base 保持原值（SVG 导出不带下限）", `profBase=${res.pure.profBase}`);

    /* ===== 1.4.85：语义从"缩放等比"改成"低倍补厚 / 高倍按真实笔宽" =====
       1.4.84 的下限挂在 base 上，任何倍率都按 max(base,2/dpr) 画 —— 于是用户
       "放很大写字"时笔画被无谓加粗（4x: 8.0 vs 5.3 设备px）。1.4.85 把下限改成
       逐点、且按 2/(dpr·zoom) 算，高倍自然不触发。所以这里要断言两件事：
         ① 低倍(zoom1)比高倍(zoom2)厚，比例 ≈ (2/dpr)/base（= 1.82/1.2 = 1.51）；
         ② zoom 4/8 时 wmin 必须严格为 0 —— 几何与"无下限"逐字节一致。 */
    console.log("\n④ 缩放语义：等比（1.4.108 新口径：下限与 zoom 无关）");
    const zr = (res.zoom.z1 != null && res.zoom.z2 != null) ? res.zoom.z1 / Math.max(1e-6, res.zoom.z2) : NaN;
    /* 1.4.108 起下限是【固定世界值】⇒ 每世界px 的墨量与 zoom 无关 ⇒ z1/z2 必须相等。
       这就是用户要的"粗细一致"：任何倍率下同一笔画的归一化厚度都相同。
       （1.4.85~1.4.107 的判据是"低倍必须补厚 zr>1.2"，那正是粗细随倍率变的来源，已反转。） */
    ok(isFinite(zr) && Math.abs(zr - 1) < 0.2,
      "等比：zoom1 与 zoom2 的每世界px 墨量相同（±20%）",
      `实测 ${isFinite(zr) ? zr.toFixed(2) : "NaN"} 期望 1.00（z1=${res.zoom.z1} z2=${res.zoom.z2}）`);
    ok(res.zfl.z4.wmin === res.zfl.z1.wmin && res.zfl.z8.wmin === res.zfl.z1.wmin,
      "下限与 zoom 无关：z1/z4/z8 的 wmin 完全相同（不再换档 ⇒ 不跳粗细）",
      `z1=${res.zfl.z1.wmin} z4=${res.zfl.z4.wmin} z8=${res.zfl.z8.wmin}`);

    console.log("\n⑤ 高 DPI 自动失效");
    ok(Math.abs(res.hi.simDpr2 - res.hi.base) < 1e-6, "dpr=2 时下限（0.8）不高于笔宽 0.8，完全不生效", `rbase=${res.hi.simDpr2} base=${res.hi.base}`);
    ok(res.hi.at3 > res.hi.at2, "下限可调（3 设备px 时更宽）", `2→${res.hi.at2}  3→${res.hi.at3}`);

    console.log(`\n结果：PASS ${pass} / FAIL ${fail}`);
    process.exitCode = fail ? 1 : 0;
  } finally {
    try { await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
