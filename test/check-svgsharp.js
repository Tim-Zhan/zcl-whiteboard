/* SVG 导入后的清晰度回归（1.4.73）
   用户报：「导入 SVG 以后内容特别糊，画两笔才变清晰；一缩放又变糊」。
   根因（实测）：导入/缩放走的是分带细化，底图是 1/3 分辨率粗预览或"旧位图按新倍率放大"
   —— 真实 3905 对象板实测 `_band` 能挂 1.2s 以上，这段时间用户看到的就是糊图。
   修法：① 导入结束走【同步整帧重建】（sync 选项 + 1.5s 保护窗），且先等栅格单元解码完；
        ② 分带加【收敛死线 300ms】：超时把剩余带一把画完，不让糊图久留。

   本套钉四件事：
     ① 导入后 200ms 内不进分带（不能再出现 1/3 分辨率粗预览）
     ② 导入后 700ms 的画面与"强制同步整帧重建"逐像素一致（稳态是向量原生渲染）
     ③ 缩放在 1s 内收敛（`_band` 清空、`_zoomPending` 清空）
     ④ 缩放稳定后的画面同样与强制整帧一致
   用法：node verify/check-svgsharp.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9581);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* 重到足以触发分带的场景：整屏栅格单元 + 一批矢量路径（不需要用户样本文件，回归要自包含） */
function scene() {
  const stripes = [];
  for (let i = 0; i < 48; i++) stripes.push(`<line x1="40" y1="${50 + i * 22}" x2="1240" y2="${50 + i * 22}"/>`);
  const paths = [];
  for (let i = 0; i < 160; i++) {
    const x = 40 + (i % 16) * 76, y = 320 + Math.floor(i / 16) * 60;
    paths.push(`<path d="M${x} ${y} L${x + 50} ${y + 14} L${x + 12} ${y + 40}" fill="none" stroke="#0c34fa" stroke-width="2"/>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1300" height="900">
  <defs><clipPath id="c"><rect x="0" y="0" width="1300" height="900"/></clipPath></defs>
  <g clip-path="url(#c)"><rect x="20" y="20" width="1260" height="250" fill="#111"/>
  <g stroke="#fff" stroke-width="2">${stripes.join("")}</g></g>
  ${paths.join("")}</svg>`;
}

(async () => {
  let pass = 0, fail = 0;
  const ok = (c, m, x) => { if (c) { pass++; console.log("  PASS " + m + (x ? "   [" + x + "]" : "")); } else { fail++; console.log("  FAIL " + m + (x ? "   [" + x + "]" : "")); } };
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1.5",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-svgsharp-" + process.pid)], { stdio: "ignore", env });
  try {
    let ready = false;
    for (let i = 0; i < 140 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    const br = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = br.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || br.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(3200);

    const errs = [];
    win.on("pageerror", e => errs.push(String(e && e.message || e)));

    /* 造一块"重板"：400 条笔画，模拟用户已经写满的板子（分带门槛才够得着） */
    const base = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.boards.push({ id: "sharp-" + Date.now(), name: "sharp", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(S.boards[S.boards.length - 1].id);
      await wait(400); goCanvas(); await wait(300);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.objs = []; S.sel = []; S.bg = "#ffffff"; S.grid = "none"; S.zoom = 1; S.pan = { x: 0, y: 0 };
      for (let i = 0; i < 400; i++) {
        const pts = [];
        const x0 = 60 + (i % 20) * 58, y0 = 60 + Math.floor(i / 20) * 52;
        for (let k = 0; k < 16; k++) pts.push({ x: x0 + k * 3, y: y0 + Math.sin(k / 2) * 8, p: 0.6 });
        S.objs.push({ id: "b" + i, type: "stroke", color: "#1f1f1f", base: 3, points: pts, z: Date.now() + i });
      }
      bumpScene(); drawNow(); await wait(800);
      const cr = document.getElementById("wb-canvas").getBoundingClientRect();
      return { off: { x: cr.x, y: cr.y }, dpr: window.devicePixelRatio || 1 };
    });

    /* ① 导入后 200ms 内不许有分带（粗预览） */
    const imp = await win.evaluate(async (svg) => {
      await importSVG(svg, "sharp.svg");
      await new Promise(r => setTimeout(r, 200));
      const bb = objsBBox(S.objs);
      return {
        act: window.__wbAct, band: !!_band, zp: !!_zoomPending, n: S.objs.length,
        box: bb ? { x: bb.x + S.pan.x, y: bb.y + S.pan.y, w: bb.w, h: bb.h } : null
      };
    }, scene());
    ok(imp.n > 400, "① 导入成功（对象数增加）", "n=" + imp.n);
    ok(!imp.band, "① 导入后 200ms 内没有分带/粗预览（不再有 1/3 分辨率糊图）", "band=" + imp.band + " act=" + imp.act);

    /* ② 700ms 的画面 == 强制同步整帧重建。
       判据直接用【主画布像素】而不是整页截图：本场景含 svgpath，GPU 过渡层整层让位，
       主画布就是用户看到的那层；而截图会把 toast / 进度条 / 工具栏混进来（第一版就误报了 1.27）。 */
    const canvasSig = () => win.evaluate(() => {
      const cvEl = document.getElementById("wb-canvas");
      const g = cvEl.getContext("2d");
      const d = g.getImageData(0, 0, cvEl.width, cvEl.height).data;
      let h = 2166136261 | 0, dark = 0;
      for (let i = 0; i < d.length; i += 4) {
        h = (Math.imul(h ^ d[i], 16777619) + d[i + 1]) | 0;
        if (d[i] < 120) dark++;
      }
      return { h: h >>> 0, dark: dark, w: cvEl.width, hh: cvEl.height };
    });
    await sleep(500);
    const s1 = await canvasSig();
    await win.evaluate(() => { _forceFull = true; draw(); });
    await sleep(400);
    const g1 = await canvasSig();
    ok(s1.h === g1.h, "② 导入稳定帧与强制整帧重建逐像素一致（向量原生渲染，不是放大位图）",
      `Δdark=${s1.dark - g1.dark} hash=${s1.h === g1.h}`);

    /* ③ 缩放 1s 内收敛（死线 300ms + 收尾一帧） */
    await win.mouse.move(640, 380);
    await win.mouse.wheel(0, -400);
    await sleep(1000);
    const zs = await win.evaluate(() => ({ band: !!_band, zp: !!_zoomPending, zoom: +S.zoom.toFixed(3), act: window.__wbAct }));
    ok(!zs.band && !zs.zp, "③ 滚轮放大 1s 内收敛（分带/过渡都被清掉）", JSON.stringify(zs));
    const s2 = await canvasSig();
    await win.evaluate(() => { _forceFull = true; draw(); });
    await sleep(400);
    const g2 = await canvasSig();
    /* 分带回贴的横带接缝会有一行 AA 抖动（已知、肉眼不可见），所以这里用像素容差而不是全等哈希 */
    ok(Math.abs(s2.dark - g2.dark) <= 8, "④ 缩放稳定帧同样与强制整帧一致（±8 像素内）", `Δdark=${s2.dark - g2.dark}`);

    /* ⑤ 缩放真的生效（不是把画面锁死） */
    ok(zs.zoom > 0.62, "⑤ 缩放倍率确实变化（放大方向）", "zoom=" + zs.zoom);

    /* ⑥ 无页面错误 */
    ok(errs.length === 0, "⑥ 无页面错误", errs.slice(0, 2).join(" | "));

    console.log(`\n  结果：${pass} PASS / ${fail} FAIL`);
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (e) {
    console.log("  异常：" + ((e && e.stack) || e));
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail + 1}`);
  } finally {
    try { proc.kill(); } catch (e) { }
    await sleep(300);
    process.exit(fail ? 1 : 0);
  }
})();
