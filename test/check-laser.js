/* 激光笔 / 演示指针回归（1.4.74）
   用户报：「激光笔和演示指针，没法正常使用」。实测根因三条：
     ① 每个光点**没有时间戳** → `filter(q=>now-q.t<fade)` 里是 NaN，比较恒假，
        拖拽期间一个点都不画（橙色像素 442→442 = 完全没画）；
     ② 每个点都 `reqDraw()` → 整屏重绘（真实板 3905 对象单帧约 250ms），演示时严重滞后；
     ③ 画在主画布上，GPU 过渡层（#wbglx）盖上来就被挡住。
   修法：独立覆盖层 `#laser-canvas`（z-index 3）+ 每点带 t + 自己的 rAF 淡出。

   本套件钉五条（判据取**画布区域内的橙色像素**，不含工具栏图标）：
     ① 拖拽时真的出光点；
     ② 松手后按时间淡出（1.6s 后回到基线）；
     ③ 演示指针悬停（不按下）也出点，停手后消失；
     ④ 换工具后立刻没有残留光点；
     ⑤ **激光期间主板一次都不重绘**（这是"卡住"的根因），且激光层在 GPU 层之上。

   用法：node verify/check-laser.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9641);
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m, x) => { if (c) { pass++; console.log("  PASS " + m + (x ? "   [" + x + "]" : "")); } else { fail++; console.log("  FAIL " + m + (x ? "   [" + x + "]" : "")); } };
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1.5",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-laserchk-" + process.pid)], { stdio: "ignore", env });
  try {
    let ready = false;
    for (let i = 0; i < 140 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    if (!ready) throw new Error("CDP 未就绪");
    const br = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = br.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || br.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(3200);
    const errs = []; win.on("pageerror", e => errs.push(String((e && e.message) || e)));

    await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const id = "las-" + Date.now();
      S.boards.push({ id: id, name: "laser", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(id); await wait(500); goCanvas(); await wait(200);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 };
      for (let i = 0; i < 6; i++) {
        const pts = [];
        for (let k = 0; k < 20; k++) pts.push({ x: 300 + k * 18, y: 260 + i * 40, p: 0.6 });
        S.objs.push({ id: "l" + i + Math.random(), type: "stroke", color: "#1f1f1f", width: 3, points: pts, z: Date.now() + i });
      }
      bumpScene(); _forceFull = true; draw(); await wait(200);
      /* 统计主板 draw 次数：包一层 window.draw（函数声明，window 上同一个绑定） */
      window.__drawN = 0;
      if (!window.__drawHooked) {
        const _d = window.draw;
        window.draw = function () { window.__drawN++; return _d.apply(this, arguments); };
        window.__drawHooked = 1;
      }
      window.__drawN = 0;
    });

    /* 直接读【激光层自己的像素】计数。
       ⚠ 不要用整屏截图裁画布区域：切到笔工具时笔色板正好盖在画布上，
       它自带的橙色色块会把计数从 0 抬到 3800+（第一版就是这么误报 ④ 的）。 */
    const orangeIn = () => win.evaluate(() => {
      const c = document.getElementById("laser-canvas");
      if (!c) return -1;
      const g = c.getContext("2d");
      const d = g.getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] > 20 && d[i] > 160 && d[i + 1] < 140 && d[i] - d[i + 1] > 60) n++;
      }
      return n;
    });

    const base = await orangeIn();
    console.log("  激光层像素基线（无激光）：" + base);

    /* ① 激光笔拖拽 */
    await win.evaluate(() => setTool("laser"));
    await sleep(150);
    await win.evaluate(() => { window.__drawN = 0; });
    await win.mouse.move(400, 400);
    await win.mouse.down();
    for (let i = 0; i <= 12; i++) { await win.mouse.move(400 + i * 25, 400 + Math.sin(i / 2) * 40); await sleep(16); }
    const during = await orangeIn();
    const draws = await win.evaluate(() => window.__drawN);
    const layer = await win.evaluate(() => {
      const a = document.getElementById("laser-canvas"), b = document.getElementById("wbglx");
      if (!a) return null;
      const za = getComputedStyle(a).zIndex, zb = b ? getComputedStyle(b).zIndex : "0";
      return { za: za, zb: zb, pe: getComputedStyle(a).pointerEvents, w: a.width, h: a.height };
    });
    ok(during - base > 150, "① 激光笔拖拽时画布上真的出现光点", `橙色 ${base} → ${during}`);
    ok(draws === 0, "⑤ 激光期间主板【一次都没重绘】（不再为每个光点整屏重画）", "draw 次数=" + draws);
    ok(!!layer && Number(layer.za) > Number(layer.zb), "⑤ 激光层在 GPU 过渡层之上（不会被挡住）",
      layer ? `laser z=${layer.za} / wbglx z=${layer.zb}` : "缺少 #laser-canvas");
    ok(!!layer && layer.pe === "none", "⑤ 激光层不接收鼠标事件（不挡白板操作）", layer && layer.pe);

    /* ② 松手后淡出 */
    await win.mouse.up();
    await sleep(1600);
    const faded = await orangeIn();
    ok(Math.abs(faded - base) < 40, "② 松手 1.6s 后光点完全淡出（不会永远留着）", `${faded} ≈ 基线 ${base}`);

    /* ③ 演示指针：只移动不按下 */
    await win.evaluate(() => { setTool("pointer"); window.__drawN = 0; });
    await sleep(150);
    await win.mouse.move(500, 600);
    for (let i = 0; i <= 10; i++) { await win.mouse.move(500 + i * 30, 600 + i * 8); await sleep(20); }
    const hover = await orangeIn();
    const hoverDraws = await win.evaluate(() => window.__drawN);
    ok(hover - base > 150, "③ 演示指针悬停（不按下）也出光点", `橙色 ${base} → ${hover}`);
    ok(hoverDraws === 0, "⑤ 演示指针悬停同样不触发主板重绘", "draw 次数=" + hoverDraws);
    await sleep(2300);
    const hoverGone = await orangeIn();
    ok(Math.abs(hoverGone - base) < 40, "③ 指针停手后光点自动消失", `${hoverGone} ≈ 基线 ${base}`);

    /* ④ 换工具立即清干净 */
    await win.mouse.move(700, 500);
    for (let i = 0; i <= 4; i++) { await win.mouse.move(700 + i * 20, 500); await sleep(16); }
    const beforeSwitch = await orangeIn();
    await win.evaluate(() => setTool("pen"));
    await sleep(250);
    const afterSwitch = await orangeIn();
    ok(beforeSwitch - base > 100 && Math.abs(afterSwitch - base) < 40,
      "④ 切到别的工具后残留光点立刻消失", `${beforeSwitch} → ${afterSwitch}（基线 ${base}）`);

    /* ===== 1.4.116：观感（用户："激光笔指示笔效果很差"）=====
       ⑦ 连续性：快速横扫时，沿途每一列设备像素都必须有光（旧版是每帧一个圆点，快速移动是一串珠子）
       ⑧ 粗细：轨迹中位数厚度 ≥ 4 设备像素，笔尖附近 ≥ 6（旧版核心只有 4.5 CSS px 圆点、笔尖 2.25）
       判据取"列上有多少橙色像素"，与颜色/光晕无关，只量"有没有光、有多厚"。 */
    await win.evaluate(() => { setTool("laser"); });
    await sleep(120);
    const thick = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const c = document.getElementById("laser-canvas");
      const g = c.getContext("2d");
      const dpr = window.devicePixelRatio || 1;
      /* 直接喂点：不依赖鼠标事件的频率，等价于"用户以最快速度横扫" */
      const y0 = 420;
      S.laser = { pts: [], down: true, tStart: Date.now() };
      for (let x = 320; x <= 900; x += 58) { laserPush({ x: x, y: y0 }); await wait(4); }
      await wait(80);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      const col = new Int32Array(c.width);
      for (let y = 0; y < c.height; y++) {
        for (let x = 0; x < c.width; x++) {
          const i = (y * c.width + x) * 4;
          if (d[i + 3] > 20 && d[i] > 150 && d[i] - d[i + 1] > 40) col[x]++;
        }
      }
      const x0 = Math.round(320 * dpr) + 4, x1 = Math.round(900 * dpr) - 4;
      let gaps = 0, maxGap = 0, run = 0;
      const hs = [];
      for (let x = x0; x <= x1; x++) {
        if (col[x] === 0) { run++; if (run > maxGap) maxGap = run; }
        else { if (run > 8) gaps++; run = 0; hs.push(col[x]); }
      }
      hs.sort((a, b) => a - b);
      const med = hs.length ? hs[Math.floor(hs.length / 2)] : 0;
      const near = hs.slice(-Math.max(1, Math.floor(hs.length * 0.08)));
      return { n: hs.length, med, head: near.length ? Math.max(...near) : 0, maxGap: maxGap / dpr, gaps, cols: x1 - x0 };
    });
    ok(thick.gaps === 0 && thick.maxGap < 12, "⑦ 快速横扫时轨迹连续（没有断成一串珠子）",
      `空隙段 ${thick.gaps} 个 / 最大空隙 ${thick.maxGap.toFixed(1)} CSS px`);
    ok(thick.med >= 4 && thick.head >= 6, "⑧ 轨迹有实际粗细（旧版是一个 4.5px 圆点）+ 笔尖更亮更大",
      `中位厚 ${thick.med}px / 笔尖 ${thick.head}px（设备像素）`);
    await win.evaluate(() => { try { laserStop(); } catch (e) { } });

    ok(errs.length === 0, "⑥ 无页面异常", errs.slice(0, 2).join(" | "));
    console.log(`\n  结果：${pass} PASS / ${fail} FAIL`);
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail}`);
    try { await br.close(); } catch (e) { }
  } catch (e) {
    console.log("  异常：" + ((e && e.stack) || e));
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + (fail + 1));
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
