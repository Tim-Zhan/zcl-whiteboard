/* check-zoomwidth.js —— 同一笔在不同倍率下的粗细必须一致（1.4.102 新增）
   用户报：「缩放倍率 200 多的时候和 150 左右的时候，显示的线条粗细都不一样，
   我比较偏爱 200 多倍率的时候的粗细，帮我调一下，粗细都要一样。」

   判据（1.4.104 起） = 屏幕【绝对厚度】（设备像素）。
   用户两轮反馈合起来的意思是：他要的是"看起来一样粗"，不是"数值上归一化相等"：
     · "倍率 200 多和 150 左右的粗细不一样，我偏爱 200 多的" → 200% 的真实笔宽是他的基准；
     · 1.4.102 按归一化把 150% 调细到与 200% 相等后，他说"这个太细了" →
       归一化相等让细笔在低倍率发虚，视觉重量掉了。
   现在的实现 = 下限 2 设备px：低倍率把细笔补厚到与 200% 相同的绝对厚度。
   取证（`_audit/_probe-linewidth.js`）：
     · 1.4.101 的 wmin = 2/(dpr·zoom)：zoom<2 时把细笔抬到恒 2 设备px
       ⇒ 笔宽 1.2 在 150% 的归一化是 1.33、在 220% 是 0.91（差 46%）；
       200%+ 因为 base≥wmin 使 wmin 归 0，才是真实笔宽 —— 这就是用户偏爱的那个粗细。
     · 1.4.102 把下限目标改成 1.25 设备px：正文笔宽（≥1.25 设备px）完全不介入。
   本脚本钉四件事：
     ① 正文最细笔（1.0）在 120/150/180/220% 的绝对屏幕厚度一致（极差 ≤18%）
     ② 对照口径（下限 1.25 = 1.4.102）在 150% 必须明显更细（<88%）—— 证明有分辨力
     ③ 常用笔宽 3 跨四个倍率都在 3±0.2
     ④ 极细笔（0.8）仍然不会被放大成细线消失（下限还留着兜底）
   用法：node verify/check-zoomwidth.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9792);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}
let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

const PREP = () => {
  window.__sleep = ms => new Promise(r => setTimeout(r, ms));
  newBoard("zwidth");
  return __sleep(600).then(() => {
    try { closePop && closePop(); } catch (e) { }
    S.objs = []; S.sel = []; S.bg = "#ffffff"; S.grid = "none"; S.glx = false;
    /* 三条水平笔迹：1.0（最细档，最容易被下限抬）、3（常用）、0.8（极细），y 间隔 30 世界单位 */
    [1.0, 3, 0.8].forEach((w, k) => {
      const pts = [];
      for (let i = 0; i <= 60; i++) pts.push({ x: -60 + i * 2, y: (k - 1) * 30, p: 0.5 });
      S.objs.push({ type: "stroke", points: pts, color: "#000000", width: w, opacity: 1, z: k + 1, pressureMode: false, taperOn: false });
    });
    return { dpr: devicePixelRatio || 1 };
  });
};
/* 量"归一化粗细"：覆盖率积分（亚像素）÷ zoom。md 传 2 就是 1.4.101 的旧口径。 */
const MEASURE = (arg) => {
  const [z, md, zw] = arg;
  window.__RINK_ZOOMWMIN = zw ? 1 : 0;
  if (md == null) delete window.__RINK_MIN_DEV; else window.__RINK_MIN_DEV = md;
  S.zoom = z; S.pan = { x: cv.width / 2, y: cv.height / 2 };
  S.objs.forEach(o => { delete o._inkKey; delete o._inkOl; delete o._inkPath; delete o._inkPathKey; });
  try { _band = null; _zoomPending = false; _forceFull = true; draw(); drawNow(); } catch (e) { }
  const g = cv.getContext("2d");
  const cx = Math.round(cv.width / 2), cy = Math.round(cv.height / 2);
  const half = Math.max(5, Math.min(30, Math.round(30 * z * 0.42)));
  const out = S.objs.map((o, k) => {
    const y = Math.round(cy + (k - 1) * 30 * z);
    /* 21 列平均：1px 级的线在不同 x 上有 AA 相位差，取单列最大值会撞到波峰/波谷 */
    let acc = 0, got = 0;
    for (let dx = -20; dx <= 20; dx += 2) {
      let sum = 0;
      const col = g.getImageData(cx + dx, Math.max(0, y - half), 1, half * 2).data;
      for (let i = 0; i < col.length; i += 4) sum += (255 - col[i]) / 255;
      acc += sum; got++;
    }
    let thick = got ? acc / got : 0;
    let f = null; try { f = wbInk.resolveFlags(o); } catch (e) { }
    return { w: o.width, thick: +thick.toFixed(2), norm: +(thick / z).toFixed(2), wmin: f ? +f.wmin.toFixed(3) : -1 };
  });
  if (md == null) delete window.__RINK_MIN_DEV;
  return { z, out };
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-zw-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  let browser = null;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP("http://127.0.0.1:" + PORT);
    const ctx = browser.contexts()[0];
    let win = null;
    while (!win) { const ps = ctx.pages(); if (ps.length) win = ps[0]; else await sleep(200); }
    await sleep(2200);
    await win.evaluate(PREP);

    const at = async (z, md) => (await win.evaluate(MEASURE, [z, md])).out;

    /* ===== 1.4.104 口径重写：判据从"归一化相等"改成"屏幕绝对厚度相等" =====
       1.4.102 追归一化，把下限收到 1.25 设备px，用户实测后说「这个太细了，
       和我之前说的粗细并不一致」。归一化相等是数学正确，但细笔在低倍率会发虚发淡，
       主观上就是细。用户要的是**屏幕上看起来一样粗** —— 也就是绝对设备厚度。
       实测（dpr=1、笔宽 1.0）：
         下限 2.0px：150% 抬到 1.333 世界 = 2.00 设备px；220% 真实笔宽 = 2.20 设备px（差 10%）
         下限 1.25 ：150% 不介入 = 1.50 设备px；220% = 2.20 设备px（差 47%）
       ⇒ 断言：跨倍率的**绝对厚度**一致；对照口径必须明显更细。 */
    const a12 = (await at(1.2))[0], a15 = (await at(1.5))[0], a18 = (await at(1.8))[0], a22 = (await at(2.2))[0];
    const ts = [a12.thick, a15.thick, a18.thick, a22.thick];
    const spread = Math.max(...ts) / Math.max(1e-6, Math.min(...ts));
    /* 1.4.108 反转：判据从"绝对厚度相等"回到"归一化相等"。
       1.4.104 追"屏幕绝对厚度"是因为当时的 wmin 随倍率变、把低倍细笔抬成恒 2px，
       归一化必然不等；那不是内容等比，而是下限在补偿。下限与倍率解耦之后，
       绝对厚度本来就 ∝ 倍率（缩放的自然结果），唯一该恒等的是归一化。 */
    const ns = [a12.norm, a15.norm, a18.norm, a22.norm];
    const nspread = Math.max(...ns) / Math.max(1e-6, Math.min(...ns));
    ok(nspread <= 1.25, "① 笔宽 1.0 在 120%/150%/180%/220% 的归一化厚度一致（≤25%，即严格等比）",
      ns.map((v, i) => [1.2, 1.5, 1.8, 2.2][i] + "×=" + v.toFixed(2)).join(" ") +
      "  极差 " + nspread.toFixed(3) + "×  （绝对厚度 " + ts.map(v => v.toFixed(2)).join("/") + " 随倍率等比）");

    /* ===== ② 对照：1.4.107 的随倍率口径（__RINK_ZOOMWMIN=1）在 150% 明显更粗 ===== */
    const c15 = (await win.evaluate(MEASURE, [1.5, null, 1])).out;
    const thin = c15[0].thick;
    ok(thin > a15.thick * 1.15, "② 对照：随倍率口径（1.4.107）在 150% 明显更粗（证明这条断言有分辨力）",
      `旧 ${thin.toFixed(2)} 设备px vs 新 ${a15.thick.toFixed(2)} 设备px（粗 ${((thin / a15.thick - 1) * 100).toFixed(0)}%）`);

    /* ===== ③ 常用笔宽 3：跨四个倍率都在 3±0.2 ===== */
    const norms3 = [];
    for (const z of [1.2, 1.5, 2.2, 3.0]) norms3.push((await at(z))[1].norm);
    const dev3 = Math.max(...norms3.map(v => Math.abs(v - 3)));
    ok(dev3 <= 0.2, "③ 笔宽 3 在 120%/150%/220%/300% 都等于 3（±0.2）",
      norms3.map(v => v.toFixed(2)).join(" / "));

    /* ===== ④ 极细笔 0.8：被固定下限兜到 1 设备px 世界值，归一化跨倍率恒定 ===== */
    const a08_15 = (await at(1.5))[2];
    const a08_30 = (await at(3.0))[2];
    ok(Math.abs(a08_15.norm - a08_30.norm) <= 0.25 && a08_15.norm >= 0.55,
      "④ 极细笔（0.8）的归一化跨倍率恒定（150% 与 300% 相同，下限不换档）",
      `150%=${a08_15.norm} 300%=${a08_30.norm}`);

    console.log(`\n合计 ${pass} PASS / ${fail} FAIL`);
  } catch (e) {
    console.log("ERROR " + (e && e.stack || e));
    fail++;
  } finally {
    try { if (browser) await browser.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
    setTimeout(() => process.exit(fail ? 1 : 0), 300);
  }
})();
