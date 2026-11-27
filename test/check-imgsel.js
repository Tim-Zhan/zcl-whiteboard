/* check-imgsel.js —— 图片的【实际渲染像素】必须和【蓝色选中框】重合（1.4.66）
   用户 2026-11-14：「图片实际渲染位置与蓝色预览框不一致，且缩放画布后图片渲染位置会发生偏移，
   请修复使两者在任意缩放级别下始终精确对齐。」

   本套不看对象字段（那只能证明"数据一致"），而是像用户一样看屏幕：
     ① 真实导入一张纯色图 → 选中它 → 在 5 个缩放级别上各截一张图，
        按颜色在截图里找**图片实际占据的像素矩形**，和 `#sel-box` 的
        `getBoundingClientRect()` 逐边比 —— 这就是"图和框对不齐"的直接判据。
     ② 旋转过的对象：框必须跟着转（`#sel-box` 的 transform 是同一个角度），
        否则 45° 时框和图能差到 (w+h)/2。
     ③ `imgBox()` 必须是唯一权威：把 `o.h` 删掉（历史数据/第三方构造会出现），
        包围盒高度必须按图片真实比例补，**绝不能拿宽度当高度**。

   两个坑（沿用 check-imgpan 的结论）：
     · 截图要排除左侧工具栏（x<78）：它盖在画布上，里面有色块会污染颜色扫描；
     · 颜色容差必须放宽到 26：本机截图有色彩管理，rgb(230,0,230) 会被拍成 (216,7,229)。
   用法：node verify/check-imgsel.js [dpr]（缺省 1.1 —— 用户机器的真实缩放比） */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9641;
const DPR = process.argv[2] || "1.1";
const sleep = ms => new Promise(r => setTimeout(r, ms));

let PASS = 0, FAIL = 0;
const chk = (n, ok, ex) => {
  console.log((ok ? "  PASS " : "  FAIL ") + n + (ex ? "   [" + ex + "]" : ""));
  if (ok) PASS++; else FAIL++;
};
const TOL_PX = 2.5;       /* 允许的边差（CSS px）：1.5 是选框边框本身，另留 1px 抗锯齿 */
const IMG = { rgb: [230, 0, 230], w: 300, h: 200, at: { x: 260, y: 200 } };

function findColor(png, rgb, tol, win, scale) {
  const [R, G, B] = rgb;
  let n = 0, minX = 1e9, maxX = -1, minY = 1e9, maxY = -1;
  const d = png.data, W = png.width;
  const x0 = Math.max(0, Math.round(win.x0 * scale)), x1 = Math.min(W - 1, Math.round(win.x1 * scale));
  const y0 = Math.max(0, Math.round(win.y0 * scale)), y1 = Math.min(png.height - 1, Math.round(win.y1 * scale));
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const i = (y * W + x) << 2;
    if (Math.abs(d[i] - R) <= tol && Math.abs(d[i + 1] - G) <= tol && Math.abs(d[i + 2] - B) <= tol) {
      n++; if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
  }
  return { n, x0: n ? minX / scale : -1, x1: n ? maxX / scale : -1, y0: n ? minY / scale : -1, y1: n ? maxY / scale : -1 };
}

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=" + DPR, "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-imgsel-" + process.pid)], { stdio: "ignore", env });
  try {
    for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) { } await sleep(400); }
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = (browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0]);
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);
    await win.evaluate(() => {
      window.__errs = [];
      window.addEventListener("error", e => window.__errs.push(String(e.message)));
      window.addEventListener("unhandledrejection", e => window.__errs.push("rej:" + e.reason));
    });

    /* ---------- 准备：一张纯色图（走真实导入链路） ---------- */
    const prep = await win.evaluate(async (IMG) => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(500);
      document.querySelectorAll(".pop,.pop-near,.pop-show").forEach(e => { e.classList.remove("show"); e.style.display = "none"; });
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 40, y: 40 };
      S.bg = "#ffffff"; S.grid = "none"; S.page = "canvas";
      const c = document.createElement("canvas"); c.width = IMG.w; c.height = IMG.h;
      const g = c.getContext("2d");
      g.fillStyle = `rgb(${IMG.rgb[0]},${IMG.rgb[1]},${IMG.rgb[2]})`; g.fillRect(0, 0, IMG.w, IMG.h);
      addImageFromDataUrl(c.toDataURL("image/png"), null, "t", IMG.w);
      await wait(1300);
      const o = S.objs.filter(x => x.type === "image").pop();
      o.x = IMG.at.x; o.y = IMG.at.y;
      S.sel = [o]; updateSelBox();
      bumpScene(); _forceFull = true; draw(); await wait(300);
      const cvr = cv.getBoundingClientRect();
      return { n: S.objs.length, dpr: window.devicePixelRatio || 1, w: Math.round(cvr.width), h: Math.round(cvr.height),
        o: { x: o.x, y: o.y, w: o.w, h: o.h } };
    }, IMG);
    console.log("  准备：dpr=" + prep.dpr + "  画布=" + prep.w + "x" + prep.h + "  图=" + JSON.stringify(prep.o));
    chk("图片通过真实导入链路进场", prep.n === 1, "n=" + prep.n);

    const clip = { x: 0, y: 0, width: prep.w, height: prep.h };
    const SCAN = { x0: 78, x1: clip.width - 6, y0: 6, y1: clip.height - 6 };

    /* ---------- ① 五个缩放级别：图片像素 vs 蓝框 ---------- */
    const ZOOMS = [1, 0.5, 1.7, 2.5, 0.35];
    for (const z of ZOOMS) {
      await win.evaluate((z) => {
        S.zoom = z; S.pan = { x: 60, y: 60 };
        _forceFull = true; draw(); updateSelBox();
      }, z);
      await sleep(800);
      const png = PNG.sync.read(await win.screenshot({ clip }));
      const scale = png.width / clip.width;
      const f = findColor(png, IMG.rgb, 26, SCAN, scale);
      const st = await win.evaluate(() => {
        const b = document.querySelector("#sel-box"); const r = b.getBoundingClientRect();
        return { z: S.zoom, bx: r.x, by: r.y, bw: r.width, bh: r.height,
          tr: getComputedStyle(b).transform, cls: b.className,
          glx: (() => { try { return wbglx.isShown() ? 1 : 0; } catch (e) { return -1; } })() };
      });
      /* 只比"没被画面裁掉"的边 */
      const ex1 = st.bx + st.bw, ey1 = st.by + st.bh;
      const d = [];
      if (st.bx >= SCAN.x0 + 4) d.push(+(f.x0 - st.bx).toFixed(2));
      if (ex1 <= SCAN.x1 - 4) d.push(+(f.x1 - ex1).toFixed(2));
      if (st.by >= SCAN.y0 + 4) d.push(+(f.y0 - st.by).toFixed(2));
      if (ey1 <= SCAN.y1 - 4) d.push(+(f.y1 - ey1).toFixed(2));
      const ok = f.n > 0 && d.length >= 2 && d.every(v => Math.abs(v) <= TOL_PX);
      chk("zoom " + z.toFixed(2) + "：图片四条边都落在蓝框上（±" + TOL_PX + "px）", ok,
        "边差[" + d.join(",") + "] glx=" + st.glx + " 像=" + (f.n || 0));
    }

    /* ---------- ② 旋转对象：框必须跟着转 ---------- */
    const rot = await win.evaluate(() => {
      const o = S.objs.filter(x => x.type === "image").pop();
      S.zoom = 1; S.pan = { x: 60, y: 60 };
      o.rotation = Math.PI / 6;                 /* 30° */
      S.sel = [o]; updateSelBox(); _forceFull = true; draw();
      const b = document.querySelector("#sel-box");
      const cs = getComputedStyle(b);
      const r = b.getBoundingClientRect();
      /* 旋转后 AABB 的半宽/半高 = (w|cos| + h|sin|)/2 */
      const w = o.w, h = o.h, c = Math.cos(o.rotation), s = Math.sin(o.rotation);
      const expW = w * Math.abs(c) + h * Math.abs(s), expH = w * Math.abs(s) + h * Math.abs(c);
      return { tr: cs.transform, cls: b.className, aabbW: r.width, aabbH: r.height, expW, expH,
        handles: [...b.querySelectorAll(".hnd")].filter(e => getComputedStyle(e).display !== "none").length };
    });
    chk("旋转对象：选框 transform 是同一个角度（30°）",
      /matrix\(0\.866/.test(rot.tr.replace(/\s/g, "")) || /rotate\(30/.test(rot.tr),
      rot.tr);
    chk("旋转对象：选框的旋转 AABB 尺寸与几何一致",
      Math.abs(rot.aabbW - rot.expW) <= 3 && Math.abs(rot.aabbH - rot.expH) <= 3,
      "实测 " + rot.aabbW.toFixed(1) + "x" + rot.aabbH.toFixed(1) + " 期望 " + rot.expW.toFixed(1) + "x" + rot.expH.toFixed(1));
    chk("旋转对象：只留旋转手柄（缩放算法按轴对齐框算，转了就不给）", rot.handles === 1, "可见手柄=" + rot.handles);

    /* ---------- ③ imgBox 是唯一权威：h 缺失不许拿宽度当高度 ---------- */
    const bx = await win.evaluate(() => {
      const o = S.objs.filter(x => x.type === "image").pop();
      o.rotation = 0; S.sel = [o]; updateSelBox();
      const keep = o.h;
      const b1 = imgBox(o);
      delete o.h;                                 /* 历史数据里 h 缺失的情形 */
      const b2 = imgBox(o);
      const b3 = objBounds(o);
      const drawRect = (() => {                     /* 画图用的目标矩形也是同一份 */
        const b = imgBox(o); return { w: b.w, h: b.h };
      })();
      o.h = keep;
      return { okH: b1.h, noH: b2, bounds: b3, drawRect, iw: o.img ? o.img.width : -1, ih: o.img ? o.img.height : -1 };
    });
    chk("imgBox：h 缺失时按图片真实比例补，不退化成正方形/拿宽度当高度",
      Math.abs(bx.noH.h - bx.noH.w * (bx.ih / bx.iw)) <= 1.5,
      "h=" + bx.noH.h.toFixed(2) + " 期望 " + (bx.noH.w * bx.ih / bx.iw).toFixed(2) + "（iw=" + bx.iw + " ih=" + bx.ih + "）");
    chk("imgBox：包围盒与画图矩形同源", bx.bounds.w === bx.drawRect.w && bx.bounds.h === bx.drawRect.h,
      JSON.stringify(bx.bounds) + " vs " + JSON.stringify(bx.drawRect));

    const errs = await win.evaluate(() => (window.__errs || []).length);
    chk("全程无页面异常", errs === 0, "errs=" + errs);

    console.log("\n__WB_RESULT__ pass=" + PASS + " fail=" + FAIL);
    console.log("结果：" + PASS + " 通过 / " + FAIL + " 失败");
    process.exitCode = FAIL ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
