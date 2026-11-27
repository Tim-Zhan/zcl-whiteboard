/* 半深擦「擦到哪消失到哪」回归（1.4.12）
   用户 2026-11-01 报：竖着画一条粗线，只在【左边边缘】擦，右边没擦却也出现凹槽。
   根因：橡皮半径大于"到中心线的距离"时会走【矢量切分】，而旧版把"切口 = 整条截面"
   当成缺口 —— 于是橡皮根本没碰到的另外半边也被整段切掉（远端边缘出现凹槽）。
   现在切分只负责断成两段，缺口形状一律由橡皮胶囊遮罩（destination-out）决定。
   本脚本用像素量三件事：
     ① 擦到的那一侧必须真的退了（否则等于没擦）；
     ② 没擦到的那一侧必须一点没退（≤1 世界 px，留 AA 余量）；
     ③ 擦除段内不能出现"整条截面消失"（两侧端点都必须还在）。
   用法：node verify/check-halfedge.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9488;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-halfedge-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx0 = browser.contexts()[0];
    const win = ctx0.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx0.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3500);

    const res = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const bid = "he-" + Date.now();
      S.boards.push({ id: bid, name: "半深擦边缘", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(bid); await wait(400); goCanvas(); await wait(400);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.sel = []; S.bg = "#ffffff"; S.grid = "none";
      S.protectImported = true; S.eraserMode = "stroke";
      const dpr = window.devicePixelRatio || 1;

      /* 竖粗线：中心线 x=400，width=40 → 左右边缘 380 / 420 */
      function mkStroke(width) {
        const pts = [];
        for (let k = 0; k <= 40; k++) pts.push({ x: 400, y: 140 + k * (420 / 40), p: 0.6 });
        const st = { type: "stroke", points: pts, color: "#111111", width: width || 40, opacity: 1, pressureMode: false, z: 10 };
        computeStrokeBounds(st); return st;
      }
      /* 逐行量这一行墨迹的左右端点（世界坐标） */
      function edges() {
        const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
        const out = [];
        for (let wy = 150; wy <= 550; wy += 2) {
          const py = Math.round((wy * S.zoom + S.pan.y) * dpr);
          if (py < 0 || py >= cv.height) { out.push({ y: wy, l: null, r: null }); continue; }
          let l = null, r = null;
          for (let wx = 330; wx <= 470; wx += 0.5) {
            const px = Math.round((wx * S.zoom + S.pan.x) * dpr);
            if (px < 0 || px >= cv.width) continue;
            const i = (py * cv.width + px) * 4;
            if (d[i + 3] > 40 && (d[i] + d[i + 1] + d[i + 2]) / 3 < 170) { if (l === null) l = wx; r = wx; }
          }
          out.push({ y: wy, l, r });
        }
        return out;
      }

      const cases = [];
      for (const z of [1, 3]) {
        for (const rr of [16, 26, 32, 45]) {
          S.zoom = z; S.pan = { x: 0, y: 0 };
          const st = mkStroke(40);
          S.objs = [st]; bumpScene(); drawNow(); await wait(150); drawNow(); await wait(80);
          const before = edges();
          /* 橡皮中心贴左边缘(380)再往里 10，半径 rr */
          const cx = 380 - 12;   /* 橡皮中心在左边缘【外侧】12，半径够大时才会够到中心线 */
          eraseLive([{ x: cx, y: 220 }, { x: cx, y: 330 }], rr);
          _forceFull = true; drawNow(); await wait(200); drawNow(); await wait(120);
          const after = edges();
          let maxL = 0, maxR = 0, rowsNoInk = 0, rowsTotal = 0, minW = 1e9;
          for (let i = 0; i < before.length; i++) {
            const y = before[i].y;
            if (y < 235 || y > 315) continue;          /* 只看橡皮真正扫过的中段 */
            rowsTotal++;
            const a = before[i], b = after[i];
            if (a.l === null) continue;
            if (b.l === null || b.r === null) { rowsNoInk++; continue; }
            maxL = Math.max(maxL, b.l - a.l);
            maxR = Math.max(maxR, a.r - b.r);
            minW = Math.min(minW, b.r - b.l);
          }
          cases.push({ z, rr, maxL: +maxL.toFixed(1), maxR: +maxR.toFixed(1), rowsNoInk, rowsTotal, minW: +minW.toFixed(1) });
        }
      }
      /* 导出 PNG 里也必须一样：缺口在、没擦的一侧完整（导出走的是同一套 drawStrokeErased） */
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      const stE = mkStroke(40);
      S.objs = [stE]; bumpScene(); drawNow(); await wait(150); drawNow(); await wait(80);
      eraseLive([{ x: 368, y: 250 }, { x: 368, y: 310 }], 26);
      drawNow(); await wait(200);
      S.expCrop = { x: 300, y: 100, w: 200, h: 500 };    /* 固定裁切 → 世界坐标 = 画布坐标 + (300,100) */
      const pc = renderPNGCanvas("all", 0);
      const pt = pc.getContext("2d").getImageData(0, 0, pc.width, pc.height).data;
      const rowInk = (Y) => {
        let l = null, r = null;
        for (let X = 0; X < pc.width; X++) {
          const i = ((Y * pc.width) + X) * 4;
          const ink = pt[i + 3] > 40 && (pt[i] + pt[i + 1] + pt[i + 2]) / 3 < 170;
          if (ink) { if (l === null) l = X; r = X; }
        }
        return { l, r };
      };
      /* ===== 1.4.79：未擦取样行必须离开笔画两端 =====
         笔画 y=140..560、width=40，1.4.79 起【两端】都做渐细（tail = min(len*0.1, max(w*1.1, 3.5)) = 42）。
         原来取 PNG y=60 → 世界 y=160，距起点只有 20px，正落在头部渐细里（t≈0.48 → 宽 0.76×≈31），
         于是"整宽 80→120"必然读成 84→115。这不是几何错，是取样点踩在笔尖上。
         改取世界 y=400（离两端各 160px，远在渐细之外）。 */
      const topRow = rowInk(300);     /* 世界 y=400：没擦、且不在两端渐细带内 */
      const midRow = rowInk(170);     /* 世界 y=270：擦过（左边缘被啃掉） */
      S.expCrop = null;
      return { cases, dpr, png: { top: topRow, mid: midRow, w: pc.width, h: pc.height } };
    });

    const cs = res.cases;
    console.log("  " + JSON.stringify(cs, null, 0).replace(/\{"z"/g, "\n  {\"z\""));
    /* ① 擦到的地方必须退：橡皮确实啃到了左边缘（半径 8 那档只碰到边缘外沿，退 0~1 也允许） */
    const deep = cs.filter(c => c.rr >= 20);
    ok(cs.filter(c=>c.rr>=26).every(c => c.maxL >= 4), "擦到的一侧真的退进去了（不是没擦）",
      "左退 " + cs.filter(c=>c.rr>=26).map(c => c.maxL).join("/"));
    /* ② 没擦到的一侧必须一点没退 —— 这就是本次修的 bug */
    ok(cs.every(c => c.maxR <= 1), "没擦的一侧一点没退（右侧无凹槽）",
      "右退最多 " + Math.max(...cs.map(c => c.maxR)).toFixed(1) + "px");
    /* ③ 擦除段内不能整条截面消失（旧版切分会整段切掉） */
    ok(cs.every(c => c.rowsNoInk === 0), "擦除段内仍有墨迹（没有整条截面被切掉）",
      "整段无墨行数 " + cs.map(c => c.rowsNoInk).join("/"));
    /* ④ 擦多少就去多少：剩余宽度 == 原宽 − 左侧退缩量（±1.5 AA 余量） */
    ok(cs.every(c => Math.abs((40 - c.maxL) - c.minW) <= 1.8), "擦掉多宽、就只剩多少（不多不少）",
      cs.map(c => (c.minW) + "/" + (40 - c.maxL).toFixed(1)).join(" "));
    /* ⑤ 导出 PNG 一致：擦过的那一行左边缘被啃掉、右边缘不动；没擦的那一行整宽都在 */
    const pg = res.png;
    console.log("  导出 PNG " + pg.w + "×" + pg.h + "：未擦行 " + JSON.stringify(pg.top) + "，擦过行 " + JSON.stringify(pg.mid));
    ok(Math.abs(pg.top.l - 80) <= 2 && Math.abs(pg.top.r - 120) <= 2, "导出 PNG：没擦的位置整宽都在（80→120）", JSON.stringify(pg.top));
    ok(pg.mid && pg.mid.l >= 92 && Math.abs(pg.mid.r - 120) <= 2, "导出 PNG：缺口一模一样，右侧完整", JSON.stringify(pg.mid));
    ok(pass + fail === 6 && fail === 0, "汇总：擦到哪消失到哪", pass + " PASS / " + fail + " FAIL");

    await browser.close();
  } finally { try { proc.kill(); } catch (e) { } }
})();
