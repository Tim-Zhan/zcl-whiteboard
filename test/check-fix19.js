/* 1.4.19 笔迹平滑的回归（2026-11-02 用户报"开压感时锯齿非常严重"）
   ① 中心线：弧长重采样 + 高斯平滑 → 抖动被压制
   ② 笔宽：中值 + 高斯 + 梯度限幅 → 消除扇贝边
   ③ 曲率限幅：宽跨距三点圆 + 中值，急弯不自交、不裁过头
   ④ 轮廓全部三次贝塞尔相连、顶点足够密（放大无阶梯）
   注：1.4.20 已把"擦除导入 SVG / 笔按钮橡皮"整体回滚到 1.4.16，
       那两部分断言不再属于本套件（笔按钮等价性见 check-penbtn.js）。
   用法：node verify/check-fix19.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9553;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-fix19-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctxb = browser.contexts()[0];
    const win = ctxb.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctxb.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    /* 页内工具 */
    await win.evaluate(() => {
      window.__pen = (type, opt) => {
        const holder = document.getElementById("canvas-holder");
        const r = holder.getBoundingClientRect();
        const ev = new PointerEvent(type, Object.assign({
          bubbles: true, cancelable: true, pointerId: 71, pointerType: "pen",
          clientX: r.left + 100, clientY: r.top + 100, pressure: 0.6, isPrimary: true
        }, opt || {}));
        holder.dispatchEvent(ev);
        return ev;
      };
      /* 世界坐标 → 屏幕坐标（S.zoom/S.pan 恒为 1/0 时相等） */
      window.__px = (x, y) => {
        const dpr = window.devicePixelRatio || 1;
        const d = ctx.getImageData(Math.round(x * dpr), Math.round(y * dpr), 1, 1).data;
        return [d[0], d[1], d[2], d[3]];
      };
      /* 沿一条水平扫描线，返回"连续墨迹段"的 [起, 止] 列表（世界坐标） */
      window.__runs = (y, x0, x1) => {
        const out = []; let st = -1;
        for (let x = x0; x <= x1; x++) {
          const p = __px(x, y);
          const dark = p[0] < 200;
          if (dark && st < 0) st = x;
          else if (!dark && st >= 0) { out.push([st, x - 1]); st = -1; }
        }
        if (st >= 0) out.push([st, x1]);
        return out;
      };
    });

    /* ================= ④ 笔迹平滑 ================= */
    console.log("④ 笔迹平滑");
    const D = await win.evaluate(async () => {
      const ringOf = ol => {
        const r = [{ x: ol.segs[0][1], y: ol.segs[0][2] }];
        for (let i = 1; i < ol.segs.length; i++) { const s = ol.segs[i]; if (s[0] === "C") r.push({ x: s[5], y: s[6] }); }
        return r;
      };
      const hf = a => { let s = 0, n = 0; for (let i = 1; i < a.length - 1; i++) { const d = a[i + 1] - 2 * a[i] + a[i - 1]; s += d * d; n++; } return Math.sqrt(s / n); };
      const mk = (noise, spacing) => {
        let sd = 20261102; const rnd = () => { sd = (sd * 1103515245 + 12345) & 0x7fffffff; return sd / 0x7fffffff; };
        const N = Math.round(400 / spacing), out = [];
        for (let i = 0; i <= N; i++) {
          const t = i / N;
          out.push({ x: 30 + t * 400, y: 200 + Math.sin(t * 2.4) * 22 + (rnd() - 0.5) * noise, p: 0.62 + (rnd() - 0.5) * 0.10 });
        }
        return out;
      };
      const res = {};
      for (const sp of [0.6, 1.2, 3.0]) {
        const pts = mk(0.9, sp);
        const ol = wbInk.outline(pts, { width: 6, pressure: true, taper: true });
        const ring = ringOf(ol);
        const n = Math.floor((ring.length - 19) / 2);
        res["hf" + (sp * 10)] = hf(ring.slice(0, n).map(p => p.y));
        res["hfIn" + (sp * 10)] = hf(pts.map(p => p.y));
      }
      /* 端点保真：落笔点必须仍在输入的第一个点上 */
      const p2 = mk(0.9, 1.2);
      const ol2 = wbInk.outline(p2, { width: 6, pressure: true, taper: true });
      const ring2 = ringOf(ol2);
      const n2 = Math.floor((ring2.length - 19) / 2);
      /* 左边界首点 = 起点 + 法向*hw0 → 到起点的距离应恰好是 hw0（圆头圆心就在起点） */
      const st0 = Math.hypot(ring2[0].x - p2[0].x, ring2[0].y - p2[0].y);
      res.startErr = Math.abs(st0 - (ol2.hw0 || 0) / 2);
      res.startLen = st0; res.hw0 = ol2.hw0;
      /* 宽度剖面：沿弧长的二阶差分（扇贝边） */
      /* 宽度剖面：左右边界按索引配对，间距/2 = 该点半宽 */
      const nn = Math.floor((ring2.length - 18) / 2);
      const hwArr = [];
      for (let i = 0; i < nn; i++) {
        const a = ring2[i], b = ring2[nn + 9 + (nn - 1 - i)];
        if (b) hwArr.push(Math.hypot(a.x - b.x, a.y - b.y) / 2);
      }
      let ws = 0, wn = 0;
      for (let i = 1; i < hwArr.length - 1; i++) { const d = hwArr[i + 1] - 2 * hwArr[i] + hwArr[i - 1]; ws += d * d; wn++; }
      res.hfWidth = wn ? Math.sqrt(ws / wn) : 0;
      /* 顶点密度：轮廓必须以贝塞尔相连（放大不出现折线台阶） */
      res.segs = ol2.segs.length;
      res.allBezier = ol2.segs.slice(1).every(s => s[0] === "C");
      /* 急弯处不自交：环点到中心线的最大距离不得超过半宽 + 0.8 */
      const corner = [];
      for (let i = 0; i <= 40; i++) corner.push({ x: 30 + i * 4, y: 200, p: 0.6 });
      for (let i = 1; i <= 40; i++) corner.push({ x: 190, y: 200 + i * 4, p: 0.6 });
      const olc = wbInk.outline(corner, { width: 10, pressure: false, taper: false });
      const rc = ringOf(olc);
      let maxd = 0;
      for (const q of rc) { let best = 1e9; for (const c of corner) { const d = Math.hypot(q.x - c.x, q.y - c.y); if (d < best) best = d; } if (best > maxd) maxd = best; }
      res.cornerMax = maxd;
      return res;
    });
    ok(D.hf6 < D.hfIn6 * 0.35, "细笔（0.6px 采样）中心线抖动被大幅压制", `${D.hfIn6.toFixed(3)} → ${D.hf6.toFixed(3)}`);
    ok(D.hf12 < D.hfIn12 * 0.15, "常规采样（1.2px）中心线抖动被压制", `${D.hfIn12.toFixed(3)} → ${D.hf12.toFixed(3)}`);
    ok(D.hf30 < 0.03, "粗采样（3px）边缘几乎无高频噪点", D.hf30.toFixed(4));
    ok(D.hf6 < 0.12 && D.hf12 < 0.06, "各采样率结果一致（不会「写大字才干净」）", `${D.hf6.toFixed(3)} / ${D.hf12.toFixed(3)}`);
    ok(D.startErr < 0.9, "落笔端点仍贴合笔尖（圆头圆心=起点）", `${D.startErr.toFixed(3)} / hw=${D.hw0}`);
    ok(D.hfWidth < 0.03, "宽度沿弧长平滑（消除扇贝边；相对笔宽）", D.hfWidth.toFixed(4));
    ok(D.allBezier, "轮廓全部以三次贝塞尔相连（无折线段）", D.segs + " 段");
    ok(D.segs > 400, "轮廓顶点足够密（放大不出现台阶）", String(D.segs));
    ok(D.cornerMax < 6.2, "急弯处轮廓不超过半宽（不自交出折角）", D.cornerMax.toFixed(2));

    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    process.exitCode = fail ? 1 : 0;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
