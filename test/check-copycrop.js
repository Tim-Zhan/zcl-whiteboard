/* check-copycrop.js —— 1.4.27：复制为图片默认「智能裁切」
   用户反馈：复制出来的图是一张特别大的白板，内容缩在角落。
   根因：1.4.26 按 objBounds 的并集裁，而板上有大量【看不见但占地方】的对象：
     · 被橡皮整条擦掉的笔画（对象还在，只是被 eraseMask 挖空；包围盒一点没变小）
     · 拉长后又清空的文本框（o.tw 不会缩回去）
     · opacity=0 的对象
   1.4.27 改法：渲染完按【真实像素】扫 alpha，裁到内容 + 一圈留白；内容明显小于包围盒时
   再按内容重渲一次（否则倍率会被撑大的包围盒拖成 0.5 倍，图是糊的）。
   本套验证：
     ① 远处"被整条擦空"的笔画不能把图撑大（尺寸 ≈ 内容 2 倍 + 留白）
     ② opacity=0 的远处对象同样不参与
     ③ 文本残留旧 tw（拉长后清空）不会把图拉成一条横带
     ④ cropToContent 的留白是新画布垫出来的（四角透明、内容在内）
     ⑤ 全透明画布 alphaContentBox 返回 null（不裁、不崩）
   用法：node verify/check-copycrop.js */
const { spawn } = require("child_process");
const path = require("path");
const os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9674;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

/* 页面里复用的板面复位（清对象/复位视图） */
const RESET = `
  goCanvas(); await new Promise(r => setTimeout(r, 220));
  S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 };
  S.grid = "none"; S.bg = "#ffffff";
  const mkShape = (x, y, w, h, c, extra) => Object.assign(
    { type: "shape", kind: "rect", x, y, w, h, color: c, width: 2, fill: c, lineStyle: 0, opacity: 1, rotation: 0, z: 1 }, extra || {});
`;

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-copycrop-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    /* ---------- ① 远处"被橡皮整条挖空"的笔画不能撑大图 ---------- */
    const c1 = await win.evaluate(new Function(`
      return (async () => {
        ${RESET}
        let z = 1;
        const rect = mkShape(100, 100, 80, 60, "#ff3b30", { z: z++ });
        /* 21 个点的斜线，每个点上都盖一个 r=70 的擦除圆盘 → 一个像素都不剩，
           但对象还在 S.objs 里，objBounds 仍然是 900..1300 × 700..900 */
        const pts = []; for (let i = 0; i < 21; i++) pts.push({ x: 900 + i * 20, y: 700 + i * 10, p: 0.5, t: i });
        const ghost = { type: "stroke", points: pts, color: "#1f1f1f", width: 4, opacity: 1, pressureMode: false, z: z++ };
        ghost.eraseMask = pts.map(p => ({ x: p.x, y: p.y, r: 70 }));
        S.objs.push(rect, ghost);
        bumpScene(); _forceFull = true; draw();
        const gb = objBounds(ghost), rb = objBounds(rect);
        S.sel = [];
        await copySelectionAsImage();
        const t = (document.getElementById("toast") || {}).textContent || "";
        const m = t.match(/(\\d+)×(\\d+)/);
        return { gb, rb, toast: t, w: m ? +m[1] : 0, h: m ? +m[2] : 0 };
      })();
    `));
    ok(/已复制为图片/.test(c1.toast), "整板复制走通", c1.toast);
    ok(c1.w > 0 && Math.abs(c1.w - 184) <= 14 && Math.abs(c1.h - 144) <= 14,
      "① 被整条擦空的笔画不再撑大图（内容 80×60 → 2 倍 160×120 + 12px 留白）",
      c1.w + "×" + c1.h + " 期望≈184×144；空笔画包围盒 " + Math.round(c1.gb.w) + "×" + Math.round(c1.gb.h));
    ok(c1.w > 0 && Math.abs(c1.w / c1.h - c1.rb.w / c1.rb.h) < 0.25,
      "① 图的长宽比跟着内容走（不是跟着并集包围盒走）",
      "图比 " + (c1.w / c1.h).toFixed(2) + " vs 内容比 " + (c1.rb.w / c1.rb.h).toFixed(2));

    /* ---------- ② opacity=0 的远处对象不参与 ---------- */
    const c2 = await win.evaluate(new Function(`
      return (async () => {
        ${RESET}
        S.objs.push(mkShape(100, 100, 80, 60, "#0a84ff", { z: 1 }),
                    mkShape(2000, 1500, 400, 300, "#0a84ff", { z: 2, opacity: 0 }));
        S.sel = [];
        await copySelectionAsImage();
        const t = (document.getElementById("toast") || {}).textContent || "";
        const m = t.match(/(\\d+)×(\\d+)/);
        return { toast: t, w: m ? +m[1] : 0, h: m ? +m[2] : 0 };
      })();
    `));
    ok(c2.w > 0 && Math.abs(c2.w - 184) <= 14 && Math.abs(c2.h - 144) <= 14,
      "② opacity=0 的远处对象被提前剔除，图只含可见内容", c2.w + "×" + c2.h);

    /* ---------- ③ 文本残留旧 tw：不能把图拉成一条横带 ---------- */
    const c3 = await win.evaluate(new Function(`
      return (async () => {
        ${RESET}
        /* 模拟"拉宽 → 清空 → 重写短句"：o.tw 还留着 2000 */
        S.objs.push({ type: "text", x: 300, y: 300, text: "Hi", fontSize: 18, fontFamily: "Segoe UI",
          fontWeight: "400", color: "#111111", opacity: 1, rotation: 0, z: 1, tw: 2000 });
        S.sel = [];
        await copySelectionAsImage();
        const t = (document.getElementById("toast") || {}).textContent || "";
        const m = t.match(/(\\d+)×(\\d+)/);
        return { toast: t, w: m ? +m[1] : 0, h: m ? +m[2] : 0 };
      })();
    `));
    ok(c3.w > 0 && c3.w < 220 && c3.h > 20 && c3.h < 160,
      "③ 文本残留的旧 tw=2000 不再把图拉成一条横带（按真实字形像素裁）", c3.w + "×" + c3.h);

    /* ---------- ④ 留白是新画布垫出来的：四角透明、内容在内 ---------- */
    const c4 = await win.evaluate(() => {
      const c = document.createElement("canvas"); c.width = 400; c.height = 300;
      const g = c.getContext("2d");
      g.fillStyle = "#0a84ff"; g.fillRect(120, 90, 40, 30);
      const t = cropToContent(c, 10);
      const tg = t.getContext("2d");
      const a = (x, y) => tg.getImageData(x, y, 1, 1).data[3];
      return {
        w: t.width, h: t.height,
        corner: a(0, 0), corner2: a(t.width - 1, t.height - 1),
        inside: a(10 + 20, 10 + 15), outX: a(5, 10 + 15),
      };
    });
    ok(c4.w === 60 && c4.h === 50, "④ 裁到内容 + 10px 留白（40×30 → 60×50）", c4.w + "×" + c4.h);
    ok(c4.corner === 0 && c4.corner2 === 0, "④ 留白区是透明的新画布（不是原图的残边）",
      "corner a=" + c4.corner + " / " + c4.corner2);
    ok(c4.inside > 0 && c4.outX === 0, "④ 内容落在留白内侧，留白里没有像素", "inside=" + c4.inside + " 留白=" + c4.outX);

    /* ---------- ⑤ 全透明画布：不裁、不崩 ---------- */
    const c5 = await win.evaluate(() => {
      const c = document.createElement("canvas"); c.width = 200; c.height = 120;
      const box = alphaContentBox(c);
      const t = cropToContent(c, 10);
      return { box, same: t === c, w: t.width, h: t.height };
    });
    ok(c5.box === null, "⑤ 全透明画布的 alphaContentBox 返回 null");
    ok(c5.same && c5.w === 200 && c5.h === 120, "⑤ 全透明画布原样返回（不会裁成 0×0）", c5.w + "×" + c5.h);

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
