/* check-thumberase.js —— 画廊缩略图必须只反映当前有效内容（1.4.65）
   用户 2026-11-13："画廊页面预览图错误地显示已擦除的元素"。
   1.4.58 给 genBoardThumb 加了擦除遮罩支持（离屏 → destination-out → 贴回），
   但它**只覆盖了顶层的 stroke**：`objs.forEach` 只判 `o.type==="stroke"`，
   分组（type==="group"）整体交给 drawThumb()，而 drawThumb 的笔迹分支是纯折线描边、
   一个像素的遮罩都不参与 → 分组里的擦除在卡片上原样复活。

   本套三条：
     ① 顶层带遮罩的笔迹：缩略图里必须**断开**（擦掉的那段不能有颜色）
     ② 分组内带遮罩的笔迹：同样必须断开
     ③ 缩略图画出来的有效像素占比与画布一致（不是"少画了别的"）
   用法：node verify/check-thumberase.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9505;
const sleep = ms => new Promise(r => setTimeout(r, ms));

let PASS = 0, FAIL = 0;
const chk = (n, ok, ex) => { if (ok) { PASS++; console.log("  PASS " + n + (ex ? "   [" + ex + "]" : "")); } else { FAIL++; console.log("  FAIL " + n + (ex ? "   [" + ex + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-thumberase-" + process.pid)], { stdio: "ignore", env });
  try {
    for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) { } await sleep(400); }
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3200);

    const r = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(400);

      /* 三条笔迹：① 顶层带遮罩 ② 分组内带遮罩 ③ 顶层不带遮罩（对照组） */
      const mkStroke = (y, color, mask) => {
        const o = { type: "stroke", points: [{ x: 100, y }, { x: 500, y }], color, width: 24, opacity: 1, z: Date.now(), pressureMode: false };
        if (mask) o.eraseMask = [{ x: 300, y, r: 40 }];
        return o;
      };
      S.objs = [];
      S.objs.push(Object.assign(mkStroke(120, "#e00000", true), { z: 1 }));                     /* 红：顶层+遮罩 */
      S.objs.push({ type: "group", z: 2, children: [Object.assign(mkStroke(300, "#00a000", true), { z: 2 })] }); /* 绿：分组内+遮罩 */
      S.objs.push(Object.assign(mkStroke(480, "#0000e0", false), { z: 3 }));                    /* 蓝：对照，不断开 */
      bumpScene(); _forceFull = true; draw(); await wait(300);

      const b = { id: "thumtest", name: "t", objs: S.objs.slice(), thumb: null };
      S.boards.push(b);
      genBoardThumb(b, S.objs, false);

      /* 把缩略图解码回来，按颜色找"横向断开情况" */
      const img = new Image();
      await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = b.thumb; });
      const c = document.createElement("canvas");
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const g = c.getContext("2d"); g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data;
      const runs = (rgb, tol) => {
        /* 先找该颜色的所有像素的 y 中位数，再沿那一行统计"连续段" */
        const [R, G, B] = rgb; const rows = {};
        let n = 0;
        for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
          const i = (y * c.width + x) << 2;
          if (Math.abs(d[i] - R) <= tol && Math.abs(d[i + 1] - G) <= tol && Math.abs(d[i + 2] - B) <= tol) { rows[y] = (rows[y] || 0) + 1; n++; }
        }
        let bestY = -1, bestN = -1;
        for (const y in rows) if (rows[y] > bestN) { bestN = rows[y]; bestY = +y; }
        if (bestY < 0) return { n: 0, segs: 0, gapPct: 0, width: c.width, height: c.height };
        /* 该行上取连续段（允许 2px 空隙，抗锯齿） */
        const segs = []; let cur = -1, lastX = -2;
        for (let x = 0; x < c.width; x++) {
          const i = (bestY * c.width + x) << 2;
          const hit = Math.abs(d[i] - R) <= tol && Math.abs(d[i + 1] - G) <= tol && Math.abs(d[i + 2] - B) <= tol;
          if (hit) { if (cur < 0) cur = x; lastX = x; }
          else if (cur >= 0 && x - lastX > 2) { segs.push([cur, lastX]); cur = -1; }
        }
        if (cur >= 0) segs.push([cur, lastX]);
        const total = segs.length ? (segs[segs.length - 1][1] - segs[0][0]) : 0;
        const hole = segs.length >= 2 ? (segs[1][0] - segs[0][1]) : 0;
        return { n, segs: segs.length, gapPct: total > 0 ? +(hole / total * 100).toFixed(1) : 0, width: c.width, height: c.height, bestY };
      };
      return {
        thumbLen: (b.thumb || "").length,
        w: c.width, h: c.height,
        red: runs([224, 0, 0], 40),
        green: runs([0, 160, 0], 40),
        blue: runs([0, 0, 224], 40)
      };
    });
    console.log("  缩略图 " + r.w + "x" + r.h + "  base64 " + r.thumbLen + " 字符");
    console.log("  红(顶层+遮罩)=" + JSON.stringify(r.red) + "  绿(分组+遮罩)=" + JSON.stringify(r.green) + "  蓝(对照)=" + JSON.stringify(r.blue));

    chk("缩略图真的生成了（有内容、不是空串）", r.thumbLen > 2000, r.thumbLen + " 字符");
    chk("对照组：没擦的笔迹在缩略图里是一条连续线（测量有效）", r.blue.n > 50 && r.blue.segs === 1, JSON.stringify(r.blue));
    chk("顶层带遮罩的笔迹：缩略图里必须断开", r.red.n > 20 && r.red.segs >= 2, JSON.stringify(r.red));
    chk("★分组内带遮罩的笔迹：缩略图里同样必须断开", r.green.n > 20 && r.green.segs >= 2, JSON.stringify(r.green));
    chk("擦掉的口子要有实际宽度（不是 1px 抗锯齿）", r.red.gapPct > 8 && r.green.gapPct > 8, "红 " + r.red.gapPct + "% / 绿 " + r.green.gapPct + "%");

    console.log("\n__WB_RESULT__ pass=" + PASS + " fail=" + FAIL);
    console.log("结果：" + PASS + " 通过 / " + FAIL + " 失败");
    process.exitCode = FAIL ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
