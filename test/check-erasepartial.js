/* 半深局部擦除回归（2026-11-01，用户规范 III.3 / 验收 7.3）
   要求："即使笔画被放大变粗，擦到粗线上半部分，也只擦上半部分，下半部分必须保留，
         形成局部缺口、半断不断的效果。"
   同时不得把背景/其他笔画一起擦掉（否则 destination-out 会打穿底板）。

   覆盖：
     1) 粗线上半被擦、下半保留（逐像素：上半无墨、下半有墨）
     2) 缺口处剩余厚度 < 原厚度，别处厚度不变
     3) 缺口没有打穿背景（alpha 仍为 255）
     4) 缩放后缺口位置/形状正确，不漂移、不消失、不发虚
     5) 两条路径共存：细笔画被切断 → 矢量切分（对象数变多）；粗笔画被小橡皮穿过 →
        只挖一个洞、不整条切断（1.4.12 修正：旧版对粗笔画也整条截面切掉，等于把橡皮
        没碰到的另外半边也删了 —— 用户报的"左边擦、右边也出凹槽"）
     6) 导出 → 导入后缺口仍在（载荷 em=）

   用法：node verify/check-erasepartial.js */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9393;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
function chk(name, ok, extra) {
  if (ok) { pass++; console.log("  PASS " + name + (extra === undefined ? "" : "   [" + extra + "]")); }
  else { fail++; console.log("  FAIL " + name + (extra === undefined ? "" : "   [" + extra + "]")); }
}

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const ud = path.join(require("os").tmpdir(), "wbv-erasepartial-" + process.pid);
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--disable-gpu-sandbox", "--user-data-dir=" + ud], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);

    const r = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const R = { err: null };
      try {
        goCanvas(); await wait(600);
        const D = window.devicePixelRatio || 1;
        cvW = 800; cvH = 600;
        cv.width = Math.round(cvW * D); cv.height = Math.round(cvH * D);
        cv.style.width = cvW + "px"; cv.style.height = cvH + "px";
        S.objs.length = 0; S.sel.length = 0; S.page = "canvas";
        S.bg = "#ffffff"; S.grid = "none"; S.zoom = 1; S.pan = { x: 0, y: 0 };
        S.protectImported = true;
        document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));

        /* 一条 24px 粗的水平笔画（关压感，半宽 = 12） */
        const mkThick = (y0, z) => {
          const pts = [];
          for (let x = 100; x <= 500; x += 4) pts.push({ x, y: y0, p: 0.5 });
          const st = { type: "stroke", points: pts, color: "#1f1f1f", width: 24, opacity: 1, z: z || Date.now(), pressureMode: false };
          computeStrokeBounds(st);
          return st;
        };
        const st = mkThick(300);
        S.objs.push(st);
        draw(); await wait(350);

        /* ---- 像素工具（设备像素 → CSS 像素按 D 归一） ---- */
        const px = () => ctx.getImageData(0, 0, cv.width, cv.height).data;
        const isInk = (d, i) => d[i] < 140 && d[i + 1] < 140 && d[i + 2] < 140;
        /* 某一列（世界 x）在 [wy0, wy1] 世界纵向区间内的墨迹像素数 + alpha 是否被击穿 */
        const colStat = (wx, wy0, wy1) => {
          const d = px();
          const sx = Math.round((wx * S.zoom + S.pan.x) * D);
          const y0 = Math.round((wy0 * S.zoom + S.pan.y) * D), y1 = Math.round((wy1 * S.zoom + S.pan.y) * D);
          let ink = 0, alphaBroken = false;
          for (let y = Math.max(0, y0); y <= Math.min(cv.height - 1, y1); y++) {
            const i = (y * cv.width + sx) << 2;
            if (isInk(d, i)) ink++;
            if (d[i + 3] < 250) alphaBroken = true;
          }
          return { ink, alphaBroken };
        };
        /* 整条竖线的墨迹厚度（世界纵向 extent） */
        const thickness = (wx) => {
          const d = px();
          const sx = Math.round((wx * S.zoom + S.pan.x) * D);
          let n = 0;
          for (let y = 0; y < cv.height; y++) { const i = (y * cv.width + sx) << 2; if (isInk(d, i)) n++; }
          return n / D / S.zoom;
        };

        R.before = { thick: thickness(200), count: S.objs.length };

        /* ---- 半深擦：橡皮（r=6）沿 y=290 横扫（离中心线 10px，够不到中心线，但碰到墨迹带上沿） ---- */
        eraseLive([{ x: 150, y: 290 }, { x: 250, y: 290 }], 6);
        draw(); await wait(400);

        R.after = {
          count: S.objs.length,
          maskLen: S.objs[0] && S.objs[0].eraseMask ? S.objs[0].eraseMask.length : 0,
          thickAtHole: thickness(200),
          thickElsewhere: thickness(260),
          top: colStat(200, 288, 294),      /* 笔画上沿被擦掉的那一段 */
          bottom: colStat(200, 299, 310)    /* 下沿应完整保留 */
        };

        /* ---- 缩放 3 倍：缺口必须还在同一【世界】位置，且不透光 ---- */
        S.zoom = 3; S.pan = { x: -300, y: -750 };
        draw(); await wait(400);
        R.zoom3 = {
          thickAtHole: thickness(200),
          thickElsewhere: thickness(260),
          top: colStat(200, 288, 294),
          bottom: colStat(200, 299, 310)
        };

        /* ---- 细笔画穿过中心线：矢量切分（对象数变多） ---- */
        S.zoom = 1; S.pan = { x: 0, y: 0 };
        const thinPts = [];
        for (let x = 100; x <= 500; x += 6) thinPts.push({ x, y: 480, p: 0.5 });
        const stThin = { type: 'stroke', points: thinPts, color: '#1f1f1f', width: 4, opacity: 1, z: Date.now() + 3, pressureMode: false };
        computeStrokeBounds(stThin);
        S.objs.push(stThin);
        draw(); await wait(200);
        const cutBefore = S.objs.length;
        eraseLive([{ x: 300, y: 470 }, { x: 300, y: 490 }], 8);
        draw(); await wait(300);
        R.cut = { before: cutBefore, after: S.objs.length };

        /* ---- 粗笔画(24px)+小橡皮(r=8) 穿过中心线：只挖洞，不整条切断 ---- */
        const st2 = mkThick(420, Date.now() + 1);
        S.objs.push(st2);
        draw(); await wait(200);
        const holeBefore = S.objs.length;
        eraseLive([{ x: 300, y: 400 }, { x: 300, y: 440 }], 8);
        draw(); await wait(300);
        const thickIn = (wx) => colStat(wx, 405, 435).ink / D;   /* 只量这条粗笔画那一带，别把别的笔算进来 */
        R.hole = { before: holeBefore, after: S.objs.length, atCenter: thickIn(300), left: thickIn(285), right: thickIn(315) };

        /* ---- 导出 → 导入：缺口靠载荷 em= 还原 ---- */
        const svg = buildSVG();
        const hasEm = /em=/.test(svg);
        S.objs.length = 0; S.sel.length = 0;
        await importSVG(svg.replace(/<rect[^>]*data-wb-bg="1"[^>]*\/>/, ""), "t.svg");
        await wait(900);
        S.zoom = 1; S.pan = { x: 0, y: 0 };
        /* 导入会整体居中，用导入后第一条带遮罩的笔画做判据 */
        const imp = S.objs.filter(o => o.type === "stroke" && o.eraseMask && o.eraseMask.length);
        R.roundtrip = { hasEm, strokes: S.objs.filter(o => o.type === "stroke").length, withMask: imp.length };
      } catch (e) { R.err = String((e && e.stack) || e); }
      return R;
    });

    if (r.err) { console.log("ERR:", r.err); fail++; }
    console.log("  基准厚度 " + (r.before ? r.before.thick.toFixed(1) : "?") + "px，对象 " + (r.before ? r.before.count : "?"));

    chk("半深擦：笔画没被删掉（局部擦除，不是整笔消失）", r.after.count === r.before.count, `对象 ${r.before.count} → ${r.after.count}`);
    chk("半深擦：记录了擦除遮罩", r.after.maskLen > 0, `遮罩圆盘 ${r.after.maskLen} 个`);
    chk("半深擦：上沿被擦掉（无墨）", r.after.top.ink === 0, `上沿墨迹像素 ${r.after.top.ink}`);
    chk("半深擦：下沿完整保留（有墨）", r.after.bottom.ink > 0, `下沿墨迹像素 ${r.after.bottom.ink}`);
    chk("半深擦：缺口处变薄、别处不变", r.after.thickAtHole < r.before.thick - 3 && Math.abs(r.after.thickElsewhere - r.before.thick) < 2,
      `原 ${r.before.thick.toFixed(1)} → 缺口 ${r.after.thickAtHole.toFixed(1)} / 别处 ${r.after.thickElsewhere.toFixed(1)}`);
    chk("半深擦：没有打穿背景（alpha 完好）", !r.after.top.alphaBroken, r.after.top.alphaBroken ? "alpha 被擦穿" : "alpha=255");

    chk("缩放 3×：缺口仍在（上沿仍无墨）", r.zoom3.top.ink === 0, `上沿墨迹像素 ${r.zoom3.top.ink}`);
    chk("缩放 3×：下沿仍保留", r.zoom3.bottom.ink > 0, `下沿墨迹像素 ${r.zoom3.bottom.ink}`);
    chk("缩放 3×：缺口厚度按比例保持（不漂移/不变形）",
      Math.abs(r.zoom3.thickAtHole - r.after.thickAtHole) < 3 && Math.abs(r.zoom3.thickElsewhere - r.before.thick) < 2,
      `缺口 ${r.after.thickAtHole.toFixed(1)} → ${r.zoom3.thickAtHole.toFixed(1)}，别处 ${r.zoom3.thickElsewhere.toFixed(1)}`);

    chk("细笔画穿过中心线：仍按矢量切分（对象数增加）", r.cut.after > r.cut.before, `对象 ${r.cut.before} → ${r.cut.after}`);
    chk("粗笔画被小橡皮穿过：只挖洞、不整条切断（对象数不变）", r.hole.after === r.hole.before, `对象 ${r.hole.before} → ${r.hole.after}`);
    chk("洞里没墨、洞两侧墨迹原样保留", r.hole.atCenter < 8 && r.hole.left > 18 && r.hole.right > 18, `中心 ${r.hole.atCenter.toFixed(1)} / 左 ${r.hole.left.toFixed(1)} / 右 ${r.hole.right.toFixed(1)}`);
    chk("导出载荷带擦除遮罩（em=）", r.roundtrip.hasEm === true, String(r.roundtrip.hasEm));
    chk("导出→导入后缺口仍在", r.roundtrip.withMask > 0, `带遮罩笔画 ${r.roundtrip.withMask} / 共 ${r.roundtrip.strokes}`);

    console.log(`\n${pass} passed, ${fail} failed`);
  } catch (e) { console.error("FAIL", e); fail++; }
  finally { try { proc.kill(); } catch (e) { } }
  process.exit(fail ? 1 : 0);
})();
