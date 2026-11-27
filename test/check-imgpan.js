/* check-imgpan.js —— 放大后拖拽画布，导入的图片必须跟着走（1.4.64）
   用户 2026-11-13："放大画布并拖拽时，导入的图片大概率不跟随画布移动，而是突然跳到画布其他
   位置，甚至导致图片被隐藏而无法看见"。

   本套不看对象字段（那只能证明"数据没变"），而是**看屏幕上的像素**：
     ① 三张纯色图片摆成已知世界坐标；→ ② 真实滚轮放大到 ≈2.1×；→ ③ 真实中键拖动；
   每个采样帧对**窗口截图**做颜色定位，与 "世界坐标 × zoom + pan" 的期望矩形逐边比对：
     · 画面内的图必须每一帧都还在（消失 = 用户说的"被隐藏"）
     · 每条不被画面裁掉的边偏差 ≤ 3 CSS px（跳走 = 用户说的"突然跳到别处"）
     · 帧间位移必须等于 pan 增量（跳格 = 抽动）
     · 全程必须跨过缓冲区重锚（否则覆盖不到 _anchorPan 那条零误差路径）

   两个坑（都踩过，别再改回去）：
     ① 画布元素 `getBoundingClientRect()` = 整个视口 (0,0,W,H)，左侧工具栏是**盖在画布上**的，
        里面有洋红/青/黄三支笔色块 —— 和一个 220 CSS px 的纯色块同色同容差。
        所以颜色扫描窗口必须从 x≥78 起，否则"青色图片"会被左边那支青笔污染（minX 直接跳到 27）。
     ② 质心（centroid）在被画面裁掉一半时会系统性偏移，不能拿来判位置。
        必须比**包围盒的边**，而且只比"没被裁掉的那几条边"。
   用法：node verify/check-imgpan.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9501;
const sleep = ms => new Promise(r => setTimeout(r, ms));

let PASS = 0, FAIL = 0;
const chk = (n, ok, ex) => { if (ok) { PASS++; console.log("  PASS " + n + (ex ? "   [" + ex + "]" : "")); } else { FAIL++; console.log("  FAIL " + n + (ex ? "   [" + ex + "]" : "")); } };

/* 三张图各用一个"画布右侧区域不可能出现"的纯色：洋红 / 青 / 黄（左侧工具栏里虽有同色笔，
   但扫描窗口已排除 x<78，见文件头 ① ） */
const IMGS = [
  { key: "M", rgb: [230, 0, 230], at: { x: 150, y: 190 }, w: 220 },
  { key: "C", rgb: [0, 190, 190], at: { x: 430, y: 190 }, w: 220 },
  { key: "Y", rgb: [200, 200, 0], at: { x: 290, y: 380 }, w: 220 }
];
const SCAN_X0 = 78;      /* 排除左侧工具栏（它盖在画布上且含同色笔） */
const SCAN_M = 6;        /* 右侧/底部留边，排除浮动按钮与缩放条 */

/* 在 PNG 的指定窗口内找某个颜色，返回包围盒（单位：CSS px）与像素数 */
function findColor(png, rgb, tol, win, scale) {
  const [R, G, B] = rgb;
  let n = 0, minX = 1e9, maxX = -1, minY = 1e9, maxY = -1;
  const d = png.data, W = png.width;
  const x0 = Math.max(0, Math.round(win.x0 * scale)), x1 = Math.min(W - 1, Math.round(win.x1 * scale));
  const y0 = Math.max(0, Math.round(win.y0 * scale)), y1 = Math.min(png.height - 1, Math.round(win.y1 * scale));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = (y * W + x) << 2;
      if (Math.abs(d[i] - R) <= tol && Math.abs(d[i + 1] - G) <= tol && Math.abs(d[i + 2] - B) <= tol) {
        n++; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  return { n, minX: n ? minX / scale : -1, maxX: n ? maxX / scale : -1, minY: n ? minY / scale : -1, maxY: n ? maxY / scale : -1 };
}

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1.5",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-imgpan-" + process.pid)], { stdio: "ignore", env });
  try {
    for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) { } await sleep(400); }
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3200);
    await win.evaluate(() => {
      window.__errs = [];
      window.addEventListener("error", e => window.__errs.push(String(e.message)));
      window.addEventListener("unhandledrejection", e => window.__errs.push("rej:" + e.reason));
    });

    /* ---------- 准备：清空 → 真实 addImageFromDataUrl 导入三张图 ---------- */
    const prep = await win.evaluate(async (IMGS) => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(500);
      document.querySelectorAll(".pop,.pop-near,.pop-show").forEach(e => { e.classList.remove("show"); e.style.display = "none"; });
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 60, y: 60 };
      S.bg = "#ffffff"; S.grid = "none"; S.page = "canvas";

      const mk = (rgb) => {
        const c = document.createElement("canvas"); c.width = 220; c.height = 150;
        const g = c.getContext("2d");
        g.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`; g.fillRect(0, 0, 220, 150);
        g.fillStyle = "#fff"; g.font = "bold 40px sans-serif"; g.fillText("A", 90, 95);
        return c.toDataURL("image/png");
      };
      IMGS.forEach(im => { addImageFromDataUrl(mk(im.rgb), im.at, "test", im.w); });   /* 真实导入链路 */
      await wait(1300);
      S.objs.push({ type: "stroke", points: [{ x: 120, y: 470, p: .6 }, { x: 620, y: 470, p: .6 }], color: "#000000", width: 6, opacity: 1, z: Date.now() + 5, pressureMode: true });
      bumpScene(); _forceFull = true; draw(); await wait(400);

      const cvr = cv.getBoundingClientRect();
      return {
        nImg: S.objs.filter(o => o.type === "image").length,
        rects: S.objs.filter(o => o.type === "image").map(o => ({ x: o.x, y: o.y, w: o.w, h: o.h })),
        cv: { x: cvr.x, y: cvr.y, w: cvr.width, h: cvr.height },
        dpr: window.devicePixelRatio || 1
      };
    }, IMGS);
    console.log("  准备：" + prep.nImg + " 张图  dpr=" + prep.dpr + "  画布=" + Math.round(prep.cv.w) + "x" + Math.round(prep.cv.h) +
      "  图位=" + JSON.stringify(prep.rects));
    chk("三张图片都通过真实导入链路进场", prep.nImg === 3, "n=" + prep.nImg);
    chk("画布有真实尺寸（不是 0×0）", prep.cv.w > 400 && prep.cv.h > 300, Math.round(prep.cv.w) + "x" + Math.round(prep.cv.h));

    const clip = { x: Math.round(prep.cv.x), y: Math.round(prep.cv.y), width: Math.round(prep.cv.w), height: Math.round(prep.cv.h) };
    const SCAN = { x0: SCAN_X0, x1: clip.width - SCAN_M, y0: SCAN_M, y1: clip.height - SCAN_M };
    const grab = async () => {
      const buf = await win.screenshot({ clip });
      if (process.env.WB_DUMP) {
        const fs = require("fs"); const n = (grab._n = (grab._n || 0) + 1);
        try { fs.writeFileSync(path.join(BUILD, "_imgpan-" + n + ".png"), buf); } catch (e) { }
      }
      return PNG.sync.read(buf);
    };

    const sample = async () => {
      const png = await grab();
      const scale = png.width / clip.width;
      const st = await win.evaluate(() => ({
        zoom: S.zoom, panx: S.pan.x, pany: S.pan.y, act: _lastAct,
        cachePan: { x: _cachePan.x, y: _cachePan.y },
        glx: (() => { try { return wbglx.isShown() ? 1 : 0; } catch (e) { return -1; } })(),
        cvVis: cv.style.visibility || "visible",
        pending: !!_zoomPending, band: !!_band,
        objs: S.objs.filter(o => o.type === "image").map(o => ({ x: o.x, y: o.y, w: o.w, h: o.h }))
      }));
      const out = { scale, st, items: [] };
      IMGS.forEach((im, i) => {
        const o = st.objs[i];
        if (!o) { out.items.push({ key: im.key, on: false, ok: false, why: "no-obj" }); return; }
        const e = {
          x0: o.x * st.zoom + st.panx, x1: (o.x + o.w) * st.zoom + st.panx,
          y0: o.y * st.zoom + st.pany, y1: (o.y + o.h) * st.zoom + st.pany
        };
        const vx0 = Math.max(e.x0, SCAN.x0), vx1 = Math.min(e.x1, SCAN.x1);
        const vy0 = Math.max(e.y0, SCAN.y0), vy1 = Math.min(e.y1, SCAN.y1);
        const on = (vx1 - vx0) > 30 && (vy1 - vy0) > 30;                 /* 够大才值得测 */
        if (!on) { out.items.push({ key: im.key, on: false, ok: true, why: "off" }); return; }
        const f = findColor(png, im.rgb, 10, SCAN, scale);
        /* 只比"没被画面裁掉"的那几条边 —— 被裁的边本来就不该出现 */
        const errs = [];
        if (e.x0 >= SCAN.x0 + 4) errs.push(+(f.minX - e.x0).toFixed(2));
        if (e.x1 <= SCAN.x1 - 4) errs.push(+(f.maxX - e.x1).toFixed(2));
        if (e.y0 >= SCAN.y0 + 4) errs.push(+(f.minY - e.y0).toFixed(2));
        if (e.y1 <= SCAN.y1 - 4) errs.push(+(f.maxY - e.y1).toFixed(2));
        /* 覆盖量兜底：找到的像素不能只是"一条边" */
        const areaDev = (vx1 - vx0) * (vy1 - vy0) * scale * scale;
        const cover = areaDev > 0 ? f.n / areaDev : 0;
        out.items.push({
          key: im.key, on, ok: f.n > 0 && errs.length >= 2 && errs.every(v => Math.abs(v) <= 3) && cover >= 0.5,
          n: f.n, cover: +cover.toFixed(2), errs, edges: errs.length,
          e: { x0: +e.x0.toFixed(1), x1: +e.x1.toFixed(1) },
          f: { x0: +f.minX.toFixed(1), x1: +f.maxX.toFixed(1), y0: +f.minY.toFixed(1), y1: +f.maxY.toFixed(1) }
        });
      });
      return out;
    };
    const brief = (s) => s.items.map(t => t.key + (t.on ? "" : "(出界)") + (t.ok ? "ok" : "BAD") +
      (t.errs ? "边差[" + t.errs.join(",") + "]" : "")).join(" ");

    /* ---------- ① 真实滚轮放大到 ≈2.1× ---------- */
    const cx = clip.x + clip.width / 2, cy = clip.y + clip.height / 2;
    await win.mouse.move(cx, cy);
    for (let i = 0; i < 12; i++) { await win.mouse.wheel(0, -120); await sleep(60); }
    await sleep(1500);
    const z = await win.evaluate(() => ({ zoom: S.zoom, pending: !!_zoomPending, band: !!_band, act: _lastAct }));
    console.log("  放大后：zoom=" + z.zoom.toFixed(3) + " pending=" + z.pending + " band=" + z.band + " act=" + z.act);
    chk("真实滚轮把画布放大到 ≥1.8×（真的进了高倍率）", z.zoom >= 1.8, "zoom=" + z.zoom.toFixed(3));
    chk("放大后视图收敛（_zoomPending / 分带都已结束）", !z.pending && !z.band);

    const s0 = await sample();
    console.log("  稳态：act=" + s0.st.act + " glx=" + s0.st.glx + " cvVis=" + s0.st.cvVis + "  " + brief(s0));
    const on0 = s0.items.filter(t => t.on);
    chk("放大稳态至少两张图在画面内（不然测的是空气）", on0.length >= 2, "画面内=" + on0.length + "/3");
    chk("放大稳态：画面内的图四条边都在期望位置（±3 CSS px）", on0.every(t => t.ok), brief(s0));

    /* ---------- ② 真实中键拖动 ---------- */
    const STEP = 14, FRAMES = 26;
    const rec = [];
    await win.mouse.move(cx, cy);
    await win.mouse.down({ button: "middle" });
    for (let k = 0; k < FRAMES; k++) {
      await win.mouse.move(cx + STEP * (k + 1), cy + Math.round(STEP * 0.35) * (k + 1));
      await sleep(45);
      if (k % 3 === 0 || k === FRAMES - 1) {
        const s = await sample();
        rec.push({ k, act: s.st.act, glx: s.st.glx, cvVis: s.st.cvVis, panx: s.st.panx, pany: s.st.pany,
          cachePan: s.st.cachePan, zoom: s.st.zoom, items: s.items, sig: brief(s) });
      }
    }
    await win.mouse.up({ button: "middle" });
    await sleep(500);
    const sEnd = await sample();

    const seen = { M: 0, C: 0, Y: 0 };
    rec.forEach(r => r.items.forEach(t => { if (t.on) seen[t.key] = (seen[t.key] || 0) + 1; }));
    console.log("  拖动采样 " + rec.length + " 帧：" + rec.map(r => r.k + ":" + r.act + "/glx" + r.glx + "/vis" + (r.cvVis || "v")).join(" "));
    console.log("  逐帧判据：" + rec.map(r => r.k + "{" + r.sig + "}").join(" "));
    console.log("  各图被实际测到的帧数：" + JSON.stringify(seen));

    chk("每张图都有足够多帧真的在画面里被测到（不是空测）", Object.keys(seen).every(k => seen[k] >= 1), JSON.stringify(seen));
    chk("拖动全程画面内的图都没消失（用户说的「图片被隐藏」）",
      rec.every(r => r.items.every(t => !t.on || (t.n > 0))),
      "丢失帧=" + JSON.stringify(rec.filter(r => r.items.some(t => t.on && !t.n)).map(r => r.k)));
    chk("拖动全程图片都跟着画布走（边差 ≤3 CSS px）",
      rec.every(r => r.items.every(t => !t.on || t.ok)),
      rec.filter(r => r.items.some(t => t.on && !t.ok)).map(r => r.k + "{" + r.sig + "}").join(" ") || "全部一致");

    /* 帧间位移必须等于 pan 增量（跳格 = 抽动/跳走） */
    const adv = [];
    for (let i = 1; i < rec.length; i++) {
      if (Math.abs(rec[i].zoom - rec[i - 1].zoom) > 1e-9) continue;
      const dp = rec[i].panx - rec[i - 1].panx;
      const idx = rec[i].items.findIndex((t, j) => t.on && t.ok && rec[i - 1].items[j].on);
      if (idx < 0) continue;
      const moved = rec[i].items[idx].e.x0 - rec[i - 1].items[idx].e.x0;
      adv.push(Math.abs(moved - dp) <= 2);
    }
    chk("帧间位移与 pan 增量一致（没有跳格）", adv.length > 0 && adv.every(Boolean), "检查 " + adv.length + " 段");

    /* 必须真的跨过缓冲区重锚（那条 _anchorPan 零误差路径） */
    const reanch = rec.filter((r, i) => i > 0 && (Math.abs(r.cachePan.x - rec[i - 1].cachePan.x) > 0.01 || Math.abs(r.cachePan.y - rec[i - 1].cachePan.y) > 0.01)).length;
    chk("拖动真的跨过了缓冲区重锚（否则覆盖不到锚点路径）", reanch >= 1,
      "重锚 " + reanch + " 次，总位移 dx=" + (rec[rec.length - 1].panx - rec[0].panx).toFixed(1) +
      " dy=" + (rec[rec.length - 1].pany - rec[0].pany).toFixed(1) + " CSS px");

    /* ---------- ③ 松手后仍要在位 ---------- */
    console.log("  松手后：act=" + sEnd.st.act + " glx=" + sEnd.st.glx + "  " + brief(sEnd));
    const onE = sEnd.items.filter(t => t.on);
    chk("松手后画面内的图仍在期望位置（不跳回旧位置）", onE.length >= 1 && onE.every(t => t.ok), brief(sEnd));

    const errs = await win.evaluate(() => (window.__errs || []).length);
    chk("全程无页面异常", errs === 0, "errs=" + errs);

    console.log("\n__WB_RESULT__ pass=" + PASS + " fail=" + FAIL);
    console.log("结果：" + PASS + " 通过 / " + FAIL + " 失败");
    process.exitCode = FAIL ? 1 : 0;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
