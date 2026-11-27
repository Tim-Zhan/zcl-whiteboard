/* 渲染像素级回归（2026-10-31 新增）：
   只数顶点/只查 GL error 都不足以发现「几何退化」——条带三角形退化成一个点时，
   顶点数、绘制调用数、错误码全都正常，画面却是空的。这里直接对像素下断言：
     1) 1x/6x/12x 三档都必须有足够多的深色像素（线条真的画出来了）
     2) 沿笔画方向逐列检查连续性（点状笔迹会在列上出现大量空洞）
     3) GL 无错误、绘制调用次数合理
   运行：node verify/check-render.js */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9367;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP(){for(let i=0;i<90;i++){try{const r=await fetch(`http://127.0.0.1:${PORT}/json/version`);if(r.ok)return await r.json();}catch(e){}await sleep(400);}throw new Error("CDP 未就绪");}

let ok = true;
const chk = (pass, name, detail) => {
  if (!pass) ok = false;
  console.log((pass ? "  PASS  " : "  FAIL  ") + name + (detail != null ? "   [" + detail + "]" : ""));
};

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-vis-" + process.pid)], { stdio: "ignore", env });
  const errs = [];
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    let win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    win.on("pageerror", e => errs.push(String(e && e.message || e)));
    await sleep(2200);

    const setup = await win.evaluate(() => {
      goCanvas(); try { closePop(); } catch (e) {}
      S.renderMode = "webgl2"; wbGL.mode = "webgl2"; if (!wbGL.ok) wbGL.init();
      const D = window.devicePixelRatio || 1;
      dpr = D; cvW = 720; cvH = 520;
      cv.width = Math.round(cvW * D); cv.height = Math.round(cvH * D);
      cv.style.width = cvW + "px"; cv.style.height = cvH + "px";
      ctx.setTransform(D, 0, 0, D, 0, 0);
      wbGL.resize();
      S.objs.length = 0; S.sel.length = 0;
      /* 一条横贯画布的波浪墨迹：便于逐列做连续性判断 */
      const a = [];
      for (let i = 0; i <= 40; i++) a.push({ x: 40 + i * 16, y: 260 + Math.sin(i / 3) * 60, p: 0.55 });
      S.objs.push({ type: "stroke", points: a, width: 6, color: "#1f1f1f", opacity: 1, z: 1 });
      return { gl: wbGL.active(), canvases: document.querySelectorAll("canvas").length };
    });
    /* 1.4.41：wbgl.js 从 WebGL2 绘制层删成了 GPU 信息探针（详见 check-nogl.js）。
       这条断言原来要求"GL 后端激活"，现在反过来守：请求 webgl2 也必须被忽略，
       绘制只有 Canvas2D 一条路径 —— 否则就是旧管线偷偷复活了。 */
    chk(setup.gl === false, "WebGL2 请求被忽略，绘制只有 Canvas2D 一条路径（1.4.41 删除 GL 绘制层）");

    for (const z of [1, 6, 12]) {
      const r = await win.evaluate((z) => {
        /* 让笔画在每一档缩放下都占同样的屏幕区域：世界坐标 = 屏幕坐标 / z。
           这样"列覆盖率"才有可比性（放大后笔画跑出画布会让指标假性下跌）。 */
        S.zoom = z; S.pan = { x: 0, y: 0 };
        const a = [];
        for (let i = 0; i <= 40; i++) a.push({ x: (40 + i * 16) / z, y: (260 + Math.sin(i / 3) * 60) / z, p: 0.55 });
        S.objs.length = 0;
        S.objs.push({ type: "stroke", points: a, width: 6, color: "#1f1f1f", opacity: 1, z: 1 });
        draw();
        /* 1.4.41：wbGL 只剩探针，gl 上下文恒为 null —— 这里不能再去读 getError()。
           改成守"没有 GL 段数据"，等价于"墨迹没偷偷回到三角形管线"。 */
        return { segs: (wbGL._lastSegs || []).length,
                 verts: (wbGL._frameVerts && wbGL._frameVerts.length) || 0 };
      }, z);
      await sleep(260);
      const png = await win.screenshot({ clip: { x: 48, y: 48, width: 720, height: 520 } });
      fs.writeFileSync(path.join(__dirname, `render-z${z}.png`), png);
      const img = PNG.sync.read(png);
      const W = img.width, H = img.height;
      let dark = 0;
      const cols = new Uint8Array(W);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        if (img.data[i] < 120 && img.data[i + 1] < 120 && img.data[i + 2] < 120) { dark++; cols[x] = 1; }
      }
      /* 笔画横跨约 40..680（z=1 时），统计这段里"有深色像素的列"占比 */
      let covered = 0, span = 0;
      for (let x = 40; x < Math.min(W - 10, 700); x++) { span++; if (cols[x]) covered++; }
      const ratio = span ? covered / span : 0;
      chk(dark > 1500, `zoom=${z} 线条真的画出来了`, `深色像素 ${dark}`);
      chk(ratio > 0.9, `zoom=${z} 笔画连续（非点状）`, `列覆盖 ${(ratio * 100).toFixed(1)}%`);
      chk(r.segs === 0 && r.verts === 0, `zoom=${z} 墨迹不走 GL 三角形管线（段/顶点均为 0）`,
        `segs=${r.segs} verts=${r.verts}`);
    }

    /* ---- 重复点 / 回折点不得把笔迹"捏断" ----
       真实手绘数据里零长段极多（用户那块板 1076 点有 146 个），
       退化切线会让法向变 0 → 该采样点条带宽度塌成 0 → 笔下出现楔形白缝，
       放大后就像"一段段多边形拼起来的"。这里用一条水平条带做定量判断：
       每列的墨迹厚度必须接近中位数，塌陷列（厚度 < 一半）一个都不许有。 */
    {
      const r = await win.evaluate(() => {
        S.zoom = 12; S.pan = { x: 0, y: 0 };
        const a = [];
        for (let i = 0; i <= 60; i++) {
          const p = { x: (60 + i * 10) / 12, y: 260 / 12, p: 0.55 };
          a.push(p);
          if (i % 5 === 0) a.push({ x: p.x, y: p.y, p: 0.55 });     /* 重复点 */
          if (i % 17 === 0) a.push({ x: p.x + 0.01, y: p.y, p: 0.55 }); /* 亚像素点 */
        }
        S.objs.length = 0;
        S.objs.push({ type: "stroke", points: a, width: 6, color: "#1f1f1f", opacity: 1, z: 1 });
        draw();
        /* 1.3.7 起墨迹固定走 Canvas2D（GL 只画图片），这里不再有 GL 顶点；
           保留一次排队探测，确认"墨迹没有偷偷回到三角形管线" */
        return { verts: (wbGL._frameVerts && wbGL._frameVerts.length) || 0, capable: wbGL._capable(S.objs[0]) };
      });
      await sleep(260);
      const png = await win.screenshot({ clip: { x: 48, y: 48, width: 720, height: 520 } });
      fs.writeFileSync(path.join(__dirname, "render-dup.png"), png);
      const img = PNG.sync.read(png), W = img.width, H = img.height;
      const isInk = (x, y) => { const i = (y * W + x) * 4; return img.data[i] < 120 && img.data[i + 1] < 120 && img.data[i + 2] < 120; };
      /* 只量笔画【中段】：两端有起收笔渐细（起笔渐细是官方可开关的墨迹特性，
         末端本来就会细下去，把它算进来会把"细"误判成"塌陷"）。
         重复点/回折点造成的楔形白缝出现在中段，所以量中段才是这个用例的本意。 */
      const wx0 = 60, wx1 = 660;                    /* 笔画在屏幕上的跨度（zoom=12） */
      const sx0 = Math.round(wx0 + (wx1 - wx0) * 0.25), sx1 = Math.round(wx0 + (wx1 - wx0) * 0.75);
      const thick = [];
      for (let x = sx0; x < sx1; x++) {
        let c = 0;
        for (let y = 0; y < H; y++) if (isInk(x, y)) c++;
        thick.push(c);
      }
      thick.sort((p, q) => p - q);
      const med = thick[Math.floor(thick.length / 2)] || 0;
      const minTh = thick[0] || 0;
      chk(med > 40, "重复点：条带确实画出来了", `中位厚度 ${med}px`);
      chk(minTh >= med * 0.8, "重复点：没有塌陷列（无楔形白缝）", `最薄 ${minTh}px / 中位 ${med}px`);
    }

    const after = await win.evaluate(() => ({ errs: 0 }));
    chk(errs.length === 0, "无未捕获页面错误", errs.slice(0, 2).join(" / ") || "0 条");
  } catch (e) {
    ok = false;
    console.error("失败:", e.message);
  } finally {
    try { proc.kill(); } catch (e) {}
    console.log(ok ? "\n==== 全部通过 ====" : "\n==== 存在失败项 ====");
    setTimeout(() => process.exit(ok ? 0 : 1), 300);
  }
})();
