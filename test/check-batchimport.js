/* check-batchimport.js —— 1.4.28：批量导入 SVG 的三条硬要求
   用户原话：
     ①「你得确定一个文件夹中，每一个 SVG 文件都相当于新创一个白板」
     ②「这个导入问题是有问题的：导入不进东西，它显示导入成功，但实际上没有东西」
   旧实现的两个坑（本次修的）：
     · 按 srcSvg 去重 → 同一文件夹导入第二次【全部 skipped】，一块板都不新建也不刷新，
       界面却照样弹「已为 0 个 SVG 各建一块白板」= 提示成功、实际什么都没有
     · 缩略图里 svgpath 被画成【一个实心矩形】（只按 bbox fillRect）→ 卡片是一块色块，
       bbox 退化时几乎空白 → 用户以为"导进来没东西"
     另外：内容远大于视口时按 100% 打开只看到左上角空白（看起来也是空板）→ viewFit
   本套验证：
     ① 3 个 SVG → 3 块板，每块都有实际图形，名字=文件名
     ② 重复导入同一文件夹：不翻倍、板 id 不变、objs 被刷新（updated=3）
     ③ 缩略图是真实形状（圆形 SVG 的四角必须是白的，不能是整块矩形）
     ④ 打开导入的板 → 画布上真的有像素
     ⑤ 空 SVG 不建空板，计入 failed 并说明原因
     ⑥ 超大 SVG 打开后自动对准内容（zoom<1 且内容居中）
   用法：node verify/check-batchimport.js */
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9682;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

const ROOT = path.join(os.tmpdir(), "wbv-batchimp-" + process.pid + "-" + Date.now());
const DIR = path.join(ROOT, "svg");
const DIRBIG = path.join(ROOT, "svg-big");
const DIREMPTY = path.join(ROOT, "svg-empty");

const S1 = '<svg xmlns="http://www.w3.org/2000/svg" width="240" height="180" viewBox="0 0 240 180"><rect x="20" y="20" width="200" height="140" fill="#3b7fd4"/></svg>';
const S2 = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300"><circle cx="150" cy="150" r="120" fill="#2ecc71"/></svg>';
const S3 = '<svg xmlns="http://www.w3.org/2000/svg" width="260" height="120" viewBox="0 0 260 120"><path d="M10 100 L80 20 L150 100 Z" fill="none" stroke="#c0392b" stroke-width="6"/></svg>';
const BIG = '<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="3000" viewBox="0 0 4000 3000"><rect x="100" y="100" width="3800" height="2800" fill="#8e44ad"/></svg>';
const EMPTY = '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><defs><rect id="r" width="10" height="10"/></defs></svg>';

(function prepare() {
  fs.mkdirSync(DIR, { recursive: true });
  fs.mkdirSync(DIRBIG, { recursive: true });
  fs.mkdirSync(DIREMPTY, { recursive: true });
  fs.writeFileSync(path.join(DIR, "a-rect.svg"), S1, "utf-8");
  fs.writeFileSync(path.join(DIR, "b-circle.svg"), S2, "utf-8");
  fs.writeFileSync(path.join(DIR, "c-tri.svg"), S3, "utf-8");
  fs.writeFileSync(path.join(DIRBIG, "big.svg"), BIG, "utf-8");
  fs.writeFileSync(path.join(DIREMPTY, "empty.svg"), EMPTY, "utf-8");
})();

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-bimp-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);
    await win.evaluate(`goList(); new Promise(r=>setTimeout(r,400));`);

    /* ---------- ① 3 个 SVG → 3 块板 ---------- */
    const r1 = await win.evaluate(async (d) => {
      const before = S.boards.length;
      const r = await batchImportSvgFolder(d);
      await new Promise(x => setTimeout(x, 800));
      const made = S.boards.filter(b => (b.srcSvg || "").indexOf(d) === 0);
      return {
        r, before, after: S.boards.length, madeN: made.length,
        info: made.map(b => ({ id: b.id, name: b.name, n: (b.objs || []).length, thumb: (b.thumb || "").length, src: b.srcSvg })),
        stat: (document.getElementById("batch-status") || {}).textContent || "",
      };
    }, DIR);
    ok(r1.r.ok && r1.r.added === 3 && r1.madeN === 3, "① 文件夹里 3 个 SVG，各建一块白板",
      JSON.stringify(r1.r) + " 板数=" + r1.madeN);
    ok(r1.info.every(b => b.n > 0), "① 每块板都有实际图形对象", r1.info.map(b => b.n).join(","));
    ok(r1.info.every(b => b.thumb > 200), "① 每块板都生成了缩略图", r1.info.map(b => b.thumb).join(","));
    ok(r1.info.map(b => b.name).sort().join(",") === "a-rect,b-circle,c-tri", "① 板名 = 文件名（去掉扩展名）",
      r1.info.map(b => b.name).join(" | "));
    ok(/新增 3 块/.test(r1.stat), "① 状态栏如实报告新增数量", r1.stat);

    /* ---------- ② 重复导入：不翻倍、原地刷新 ---------- */
    const r2 = await win.evaluate(async (d) => {
      const before = S.boards.length;
      const ids = S.boards.filter(b => (b.srcSvg || "").indexOf(d) === 0).map(b => b.id).sort();
      const ud0 = S.boards.filter(b => (b.srcSvg || "").indexOf(d) === 0).map(b => b.updated);
      await new Promise(x => setTimeout(x, 30));
      const r = await batchImportSvgFolder(d);
      await new Promise(x => setTimeout(x, 700));
      const ids2 = S.boards.filter(b => (b.srcSvg || "").indexOf(d) === 0).map(b => b.id).sort();
      const ud1 = S.boards.filter(b => (b.srcSvg || "").indexOf(d) === 0).map(b => b.updated);
      return { r, before, after: S.boards.length, ids, ids2, ud0, ud1,
        stat: (document.getElementById("batch-status") || {}).textContent || "" };
    }, DIR);
    ok(r2.r.added === 0 && r2.r.updated === 3, "② 重复导入：0 新增、3 刷新（旧版是静默全跳过）",
      JSON.stringify(r2.r));
    ok(r2.after === r2.before && r2.ids.join() === r2.ids2.join(), "② 板的数量与 id 都没变（不产生重复卡片）",
      r2.before + "→" + r2.after);
    ok(r2.ud1.every((v, i) => v >= r2.ud0[i]), "② 内容被真的刷新了（updated 时间前进）");
    ok(/刷新 3 块/.test(r2.stat), "② 状态栏明确写了「刷新」和具体块数，不再只说「导入成功」", r2.stat);

    /* ---------- ③ 缩略图是真实形状（不是整块矩形） ---------- */
    const cid = r1.info.find(b => b.name === "b-circle").id;
    const r3 = await win.evaluate(async (id) => {
      const b = S.boards.find(x => x.id === id);
      if (!b || !b.thumb) return { err: "no thumb" };
      const img = new Image();
      await new Promise(res => { img.onload = res; img.onerror = res; img.src = b.thumb; });
      const c = document.createElement("canvas"); c.width = img.width; c.height = img.height;
      const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, 0, 0);
      const px = (x, y) => { const d = g.getImageData(x, y, 1, 1).data; return [d[0], d[1], d[2]]; };
      const W = img.width, H = img.height;
      return { W, H, corners: [px(3, 3), px(W - 4, 3), px(3, H - 4), px(W - 4, H - 4)],
        center: px(W >> 1, H >> 1), edgeMid: px(3, H >> 1) };
    }, cid);
    const white = p => p[0] > 225 && p[1] > 225 && p[2] > 225;
    const greenish = p => p[1] > p[0] + 20 && p[1] > p[2] + 20;
    ok(!r3.err && r3.corners.every(white), "③ 圆形 SVG 的缩略图四角是白的（旧版会把 bbox 填成整块色块）",
      r3.err || "corners=" + JSON.stringify(r3.corners));
    ok(!r3.err && greenish(r3.center), "③ 缩略图中心是该图形的填充色（真形状，不是方块）",
      r3.err || "center=" + JSON.stringify(r3.center));

    /* ---------- ④ 打开导入的板：画布真的有像素 ---------- */
    const r4 = await win.evaluate(async (id) => {
      loadBoard(id);
      await new Promise(x => setTimeout(x, 900));
      const cv = document.getElementById("wb-canvas");
      const g = cv.getContext("2d");
      /* 读【视口中心】那一块：viewFit 之后内容被居中，左上角 (0,0) 在内容之外 */
      const W = Math.min(500, cv.width), H = Math.min(400, cv.height);
      const ox = Math.max(0, Math.round(cv.width / 2 - W / 2));
      const oy = Math.max(0, Math.round(cv.height / 2 - H / 2));
      const d = g.getImageData(ox, oy, W, H).data;
      let ink = 0;
      for (let i = 0; i < d.length; i += 4) {
        /* 背景 #f3f3f0（243,243,240）：任一通道差 >12 就算有内容 */
        if (Math.abs(d[i] - 243) > 12 || Math.abs(d[i + 1] - 243) > 12 || Math.abs(d[i + 2] - 240) > 12) ink++;
      }
      const o0 = S.objs[0] || {};
      return { n: S.objs.length, types: S.objs.map(o => o.type).join(","),
        ratio: +(ink / (W * H)).toFixed(4), zoom: S.zoom,
        pan: { x: Math.round(S.pan.x), y: Math.round(S.pan.y) },
        o: { d: (o0.d || "").slice(0, 32), m: o0.m, x: o0.x, y: o0.y, w: o0.w, h: o0.h,
          fill: o0.fill, stroke: o0.stroke, sw: o0.sw, op: o0.op },
        cw: cv.width, ch: cv.height,
        gl: (typeof _glPlanCur !== "undefined" && _glPlanCur) ? _glPlanCur.mode : "?" };
    }, cid);
    ok(r4.n > 0 && r4.ratio > 0.01, "④ 打开导入的板，画布上有真实像素（不是空白板）",
      "objs=" + r4.n + " 占比=" + r4.ratio + " pan=" + JSON.stringify(r4.pan) + " gl=" + r4.gl + " o=" + JSON.stringify(r4.o));

    /* ---------- ⑤ 空 SVG 不建空板 ---------- */
    const r5 = await win.evaluate(async (d) => {
      const before = S.boards.length;
      const r = await batchImportSvgFolder(d);
      await new Promise(x => setTimeout(x, 500));
      return { r, before, after: S.boards.length,
        stat: (document.getElementById("batch-status") || {}).textContent || "" };
    }, DIREMPTY);
    ok(r5.r.failed === 1 && r5.after === r5.before, "⑤ 只有 <defs> 的空 SVG 不建空板，计入失败",
      JSON.stringify(r5.r) + " 板数 " + r5.before + "→" + r5.after);
    ok(/无法解析|内容为空/.test(r5.stat) && /empty\.svg/.test(r5.stat), "⑤ 状态栏点名是哪个文件出的问题",
      r5.stat);

    /* ---------- ⑥ 超大内容：打开后自动对准 ---------- */
    const r6 = await win.evaluate(async (d) => {
      const r = await batchImportSvgFolder(d);
      await new Promise(x => setTimeout(x, 700));
      const b = S.boards.find(x => (x.srcSvg || "").indexOf(d) === 0);
      if (!b) return { r, err: "no board" };
      loadBoard(b.id);
      await new Promise(x => setTimeout(x, 700));
      const cv = document.getElementById("wb-canvas");
      const bb = objsBBox(S.objs);
      const cx = (bb.x + bb.w / 2) * S.zoom + S.pan.x;
      const cy = (bb.y + bb.h / 2) * S.zoom + S.pan.y;
      return { r, zoom: S.zoom, cx: Math.round(cx), cy: Math.round(cy),
        vw: cv.clientWidth, vh: cv.clientHeight, bb: { w: Math.round(bb.w), h: Math.round(bb.h) } };
    }, DIRBIG);
    ok(!r6.err && r6.zoom < 0.999, "⑥ 4000×3000 的 SVG 打开后自动缩小（不再 100% 只看到一角空白）",
      r6.err || ("zoom=" + r6.zoom + " 内容 " + r6.bb.w + "×" + r6.bb.h));
    ok(!r6.err && Math.abs(r6.cx - r6.vw / 2) < 40 && Math.abs(r6.cy - r6.vh / 2) < 40,
      "⑥ 内容中心落在视口中心", r6.err || ("中心 " + r6.cx + "," + r6.cy + " 视口 " + r6.vw + "×" + r6.vh));

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
