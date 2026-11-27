/* 性能画像（2026-11-01）
   在 2000+ 对象的"重板"上分别测：整帧重建 / 平移帧间隔 / 缩放帧间隔 /
   命中测试（hitTest 全遍历）/ 场景指纹 sceneSig / 保存 saveAll。
   输出可直接对比优化前后的数字（每项取多次的最小值，避开 GC 抖动）。
   用法：node verify/check-prof.js */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9493;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-prof-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);

    const res = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.boards.push({ id: "prof-" + Date.now(), name: "性能画像", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(S.boards[S.boards.length - 1].id);
      await wait(400); goCanvas(); await wait(400);
      closePop();
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.bg = "#ffffff"; S.grid = "none";
      let seed = 987654321;
      const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      const W = cvW * 1.2, H = cvH * 1.2, objs = [];
      for (let i = 0; i < 1200; i++) {
        const x = rnd() * W, y = rnd() * H;
        let d = `M ${x.toFixed(1)} ${y.toFixed(1)}`;
        for (let k = 1; k < 30; k++) d += ` L ${(x + rnd() * 30 - 15).toFixed(1)} ${(y + k * 4 + rnd() * 5).toFixed(1)}`;
        d += " Z";
        objs.push({ type: "svgpath", d, m: [1, 0, 0, 1, 0, 0], gb: { x: x - 20, y: y - 10, w: 60, h: 160 },
          x: x - 20, y: y - 10, w: 60, h: 160, fill: "#3a3a3a", stroke: null, sw: 0, op: 1, fr: "nonzero", z: i * 0.001 });
      }
      for (let i = 0; i < 600; i++) {
        const pts = []; let x = rnd() * W, y = rnd() * H;
        for (let k = 0; k < 80; k++) { x += rnd() * 9 - 4.5; y += rnd() * 9 + 1; pts.push({ x, y, p: 0.2 + rnd() * 0.8 }); }
        const o = { type: "stroke", points: pts, color: "#1f1f1f", width: 3, opacity: 1, pressureMode: true, z: 2 + i * 0.001 };
        computeStrokeBounds(o); objs.push(o);
      }
      for (let i = 0; i < 60; i++) objs.push({ type: "text", text: "性能画像文本 " + i, x: rnd() * W, y: rnd() * H, w: 220, h: 40, fontSize: 18, color: "#1f1f1f", z: 3 + i * 0.001 });
      S.objs = objs; bumpScene(); drawNow(); await wait(500);

      const min = a => Math.min(...a);
      const med = a => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];

      /* 1) 整帧重建（含 JS 绘制调用；Canvas2D 栅格化延迟，另用 rAF 测真实帧） */
      const fullJs = [];
      for (let k = 0; k < 6; k++) { const t0 = performance.now(); _forceFull = true; drawNow(); fullJs.push(performance.now() - t0); }
      /* 先让上一批整帧重建的栅格化排队跑完（Canvas2D 是延迟栅格化，
         连续 6 次全量重建后立刻测平移，测到的是 GPU 排队时间，不是平移成本） */
      await wait(900);
      await new Promise(res => { let i = 0; const st = () => { i++; if (i < 8) requestAnimationFrame(st); else res(); }; requestAnimationFrame(st); });
      /* 2) 平移：真实帧间隔 */
      const panFrames = await new Promise(res => {
        const ts = []; let last = 0, i = 0;
        const step = t => { if (last) ts.push(t - last); last = t; S.pan.x -= 8; drawNow(); i++; if (i < 40) requestAnimationFrame(step); else res(ts.slice(2)); };
        requestAnimationFrame(step);
      });
      /* 3) 缩放过渡帧（每帧 zoom 变化 → 贴旧位图） */
      const zoomFrames = await new Promise(res => {
        const ts = []; let last = 0, i = 0;
        const step = t => { if (last) ts.push(t - last); last = t; zoomAt(cvW / 2, cvH / 2, 1.06); i++; if (i < 20) requestAnimationFrame(step); else res(ts.slice(2)); };
        requestAnimationFrame(step);
      });
      await wait(400);
      setZoom(1); await wait(300);
      /* 4) 命中测试：对每个对象中心做一次（模拟点选时的全遍历） */
      const hitJs = [];
      for (let r = 0; r < 4; r++) {
        const t0 = performance.now();
        let n = 0;
        const list = sortedObjs(sceneSig().all);
        for (let i = 0; i < list.length; i++) {
          const o = list[i]; const b = objBounds(o);
          if (hitTest({ x: b.x + b.w / 2, y: b.y + b.h / 2 }, o)) n++;
        }
        hitJs.push(performance.now() - t0);
      }
      /* 5) 场景指纹 */
      const sigJs = [];
      for (let r = 0; r < 8; r++) { const t0 = performance.now(); sceneSig(); sigJs.push(performance.now() - t0); }
      /* 6) 保存（同步部分） */
      const saveJs = [];
      for (let r = 0; r < 3; r++) { const t0 = performance.now(); saveAll(); saveJs.push(performance.now() - t0); }
      await wait(600);
      return {
        n: S.objs.length,
        full: { min: +min(fullJs).toFixed(1), med: +med(fullJs).toFixed(1) },
        panFrames: { p50: +med(panFrames).toFixed(1), max: +Math.max(...panFrames).toFixed(1), n: panFrames.length },
        zoomFrames: { p50: +med(zoomFrames).toFixed(1), max: +Math.max(...zoomFrames).toFixed(1), n: zoomFrames.length },
        hit: { med: +med(hitJs).toFixed(1), min: +min(hitJs).toFixed(1) },
        sig: { med: +med(sigJs).toFixed(2) },
        save: { med: +med(saveJs).toFixed(1) },
        canvasAlpha: (() => { try { return cv.getContext("2d").getContextAttributes().alpha; } catch (e) { return "?"; } })(),
        dpr: window.devicePixelRatio,
      };
    });
    console.log(JSON.stringify(res, null, 2));
    console.log("\n  摘要  对象=" + res.n + "  整帧重建 JS=" + res.full.med + "ms  平移帧 p50=" + res.panFrames.p50 + "ms max=" + res.panFrames.max +
      "  缩放帧 p50=" + res.zoomFrames.p50 + "  命中(全遍历)=" + res.hit.med + "ms  指纹=" + res.sig.med + "ms  保存=" + res.save.med + "ms  canvas.alpha=" + res.canvasAlpha);
  } finally { try { proc.kill(); } catch (e) { } }
})();
