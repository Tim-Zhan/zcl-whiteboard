/* check-zoomflow.js —— 1.4.27：滚轮缩放改走"合成器过渡"，验证三件事
   改之前的做法：惯性每帧 zoomAt() → draw()，走 _act==="zoom" 的快速分支，虽然不重建对象，
   但仍要每帧做一次全画布 drawImage 重采样（4K/DPR2 下几百万像素）。用户反馈"缩放帧率有点低"。
   改之后：惯性期间只改 canvas 的 CSS transform（每帧 0 次绘制），停手 260ms 内清掉 transform
   并整帧精确重建一次。
   断言：
     ① 惯性中 canvas 上真的有 transform，且 draw 次数没有跟着帧数涨（证明没重画）
     ② 停手后 transform 被清空，并且确实重建了一帧（__wbAct === "full"）
     ③ 缩放的锚点不漂：滚轮位置下的世界点在过渡期间保持不变（CSS 数学等价性）
     ④ 过渡帧的画面尺寸 = cvW × k（位置/比例没算错）
   用法：node verify/check-zoomflow.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9683;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-zoomflow-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    await win.evaluate(async () => {
      goCanvas(); await new Promise(r => setTimeout(r, 300));
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 40, y: 40 }; S.grid = "none"; S.bg = "#ffffff";
      const pts = []; for (let k = 0; k < 200; k++) pts.push({ x: 100 + k * 3, y: 300 + Math.sin(k / 5) * 40, p: 0.6 });
      S.objs.push({ type: "stroke", points: pts, color: "#111111", width: 2.2, opacity: 1, rotation: 0, z: 1 });
      S.history = []; S.histIdx = -1;
      bumpScene(); _forceFull = true; draw();
      /* 统计 draw 次数（不改逻辑，只计数） */
      window.__draws = 0;
      const od = window.draw;
      window.draw = function (f) { window.__draws++; return od(f); };
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    await sleep(300);

    const probe = await win.evaluate(() => {
      const P = { x: 620, y: 420 };
      const w0 = { x: (P.x - S.pan.x) / S.zoom, y: (P.y - S.pan.y) / S.zoom };
      window.__draws = 0;
      const holder = document.getElementById("canvas-holder");
      holder.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, clientX: P.x, clientY: P.y, bubbles: true, cancelable: true }));
      return { P, w0, cvW: document.getElementById("wb-canvas").clientWidth };
    });

    /* 惯性中检查：transform 在、draw 次数很少。
       1.4.34：原来固定 sleep(70) 再读一次 —— 全量跑时机器一忙，70ms 可能还在第一帧之前
       （读到空 transform → 三条断言连锁假 FAIL），也可能惯性已经结束（transform 被清）。
       改成【轮询到第一次出现 scale(...) 就取样】，并且把锚点计算并进同一次读取
       （原来是第二个 evaluate，又晚了几十毫秒，常态下惯性已收尾 → "解析失败"）。 */
    let mid = null;
    for (let i = 0; i < 12; i++) {
      await sleep(25);
      mid = await win.evaluate(() => {
        const c = document.getElementById("wb-canvas");
        const r = c.getBoundingClientRect();
        window.__drawsAtMid = window.__draws;
        return {
          transform: c.style.transform || "",
          draws: window.__draws,
          zoom: +S.zoom.toFixed(4),
          panx: +S.pan.x.toFixed(3), pany: +S.pan.y.toFixed(3),
          left: +r.left.toFixed(2), top: +r.top.toFixed(2),
          rectW: +r.width.toFixed(1), rectH: +r.height.toFixed(1),
          cssW: c.clientWidth, cssH: c.clientHeight,
        };
      });
      if (/scale\(/.test(mid.transform)) break;
    }
    ok(!!mid.transform && /scale\(/.test(mid.transform), "惯性期间画布挂的是 CSS transform（合成器缩放）", mid.transform || "(空)");
    ok(mid.draws <= 2, "惯性期间几乎没有重画（每帧 0 次 drawImage 重采样）", "draw 次数=" + mid.draws + " zoom=" + mid.zoom);

    const k = mid.zoom / 1;
    const expW = mid.cssW * k;
    ok(Math.abs(mid.rectW - expW) <= Math.max(2, expW * 0.01),
      "过渡帧的视觉尺寸 = 画布宽 × 缩放比（CSS 数学算对了）",
      "实测=" + mid.rectW + " 期望≈" + expW.toFixed(1));

    /* 锚点：滚轮位置下的世界点在整个过渡期间不变。
       直接用上面那一帧的 transform + rect 反推（不再二次求值，避免读到已清空的 transform）。 */
    let midAnchor = null;
    {
      const m = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)\s*scale\(([-\d.]+)\)/.exec(mid.transform || "");
      if (m) {
        const sc = +m[3];
        const lx = (probe.P.x - mid.left) / sc, ly = (probe.P.y - mid.top) / sc;
        midAnchor = { x: (lx - mid.panx) / mid.zoom, y: (ly - mid.pany) / mid.zoom };
      }
    }
    ok(midAnchor && Math.abs(midAnchor.x - probe.w0.x) < 1.2 && Math.abs(midAnchor.y - probe.w0.y) < 1.2,
      "过渡期间「滚轮位置下的世界点」不漂（锚点正确）",
      midAnchor ? "(" + midAnchor.x.toFixed(1) + "," + midAnchor.y.toFixed(1) + ") vs (" + probe.w0.x.toFixed(1) + "," + probe.w0.y.toFixed(1) + ")" : "解析失败");

    /* 停手后：transform 清掉 + 精确重建一帧 */
    await sleep(700);
    const end = await win.evaluate(() => {
      const c = document.getElementById("wb-canvas");
      return { transform: c.style.transform || "", act: window.__wbAct, zoom: +S.zoom.toFixed(4), willChange: c.style.willChange || "" };
    });
    ok(end.transform === "", "停手后 transform 被清掉（画面回到精确位图）", "act=" + end.act);
    ok(end.act === "full", "停手后补了一次整帧精确重建", end.act);
    ok(end.willChange === "", "过渡用的 will-change 也清掉了（不留常驻合成层）", end.willChange || "(空)");

    /* 缩放边界：连滚到 500% 上限后不应卡住/报错，最终仍回到精确位图 */
    const clampRes = await win.evaluate(async () => {
      const holder = document.getElementById("canvas-holder");
      for (let i = 0; i < 40; i++) {
        holder.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, clientX: 600, clientY: 400, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 20));
      }
      await new Promise(r => setTimeout(r, 600));
      return { zoom: +S.zoom.toFixed(3), transform: document.getElementById("wb-canvas").style.transform || "" };
    });
    ok(clampRes.zoom <= 5.001 && clampRes.transform === "", "连滚到 500% 上限后收尾干净（transform 已清、不超界）",
      JSON.stringify(clampRes));

    /* ---------- GL 图片层接管时会自动退回旧路径（不做合成器过渡） ----------
       GL 画布是独立 DOM 且 preserveDrawingBuffer:false：跳过重画会让图片层被清空，
       所以这时必须走原来的"每帧贴旧位图"，宁可少省一点性能也不能让图片闪没。
       1.4.29 修测试（两次踩坑，写清楚免得再犯）：
         ① 原来在 draw() 之前写 `_glPlanCur={mode:"below"}` 伪造状态 —— draw() 每帧都会
            `applyGlPlan(planGlLayer())` 重算，注入当场被冲掉；
         ② 改成"复位后再注入、紧接着滚轮"后，单跑能过、全量跑仍偶发失败 —— 因为注入只是
            **瞬态**，滚轮惯性是 rAF 里逐帧判定的，机器负载高时中间插进一帧 draw 就丢了。
       现在改成给 `planGlLayer()` 打桩返回 below：这是**稳态**，每帧重算都是 below，
       与负载/时序无关。不能打桩 `wbGL.active()`（那会让 draw 里 beginFrame 拿到空 gl 抛错）。 */
    const glCase = await win.evaluate(async () => {
      S.zoom = 1; S.pan = { x: 40, y: 40 };_forceFull = true; draw();   /* 上一个用例滚到了 500%，先复位 */
      await new Promise(r => setTimeout(r, 120));
      const saved = planGlLayer;
      planGlLayer = () => ({ mode: "below", on: true });   /* 稳态：模拟"GL 层真的在画图片" */
      window.__planStub = true;
      _forceFull = true; draw();
      const z0 = S.zoom;
      const holder = document.getElementById("canvas-holder");
      holder.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, clientX: 600, clientY: 400, bubbles: true, cancelable: true }));
      await new Promise(r => setTimeout(r, 90));
      const mid = { transform: document.getElementById("wb-canvas").style.transform || "", zoom: +S.zoom.toFixed(4) };
      await new Promise(r => setTimeout(r, 600));
      const end = { transform: document.getElementById("wb-canvas").style.transform || "", act: window.__wbAct };
      planGlLayer = saved;                                 /* 收尾：还原并重算一次 plan（顺带隐藏 gl-canvas） */
      window.__planStub = false;
      _forceFull = true; draw();
      return { z0, mid, end, zoom: +S.zoom.toFixed(4) };
    });
    ok(glCase.mid.transform === "" && glCase.zoom > glCase.z0,
      "GL 图片层接管时不做合成器过渡（退回每帧贴图，图片不会闪没）",
      "transform=" + (glCase.mid.transform || "(空)") + " zoom " + glCase.z0 + "→" + glCase.zoom);

    console.log("\n  合计 " + pass + " PASS / " + fail + " FAIL");
    await browser.close();
  } finally { try { proc.kill(); } catch (e) { } }
})();
