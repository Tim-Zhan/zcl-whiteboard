/* check-glximglack.js —— 缺图时 GPU 过渡层绝不许出图（1.4.65）
   用户 2026-11-13（追加澄清）："我右键图片原本在的地方，会有蓝色框提示图片被选中，但是我看不见图片"。
   → 对象坐标是对的（选中框 = DOM，按 o.x/o.y 画），所以不是坐标同步问题；
     是**这一层把主画布藏了、自己却没画那张图**。

   wbglx 是不透明的（背景 + 图片 + 墨迹），show() 里 `cv.style.visibility="hidden"`。
   只要它少画一张图，那块区域就是纯背景色 —— 用户看到"框在、图没有"。
   少画图只有一个来源：`o.img` 还没解码完（重开板子时 dataUrl 已被剥掉、只留 idbKey，
   本体在 IndexedDB 里异步回填）。修复前实测：`shown=1 lack=2 imgs=0 cvVis=hidden`，
   屏幕上洋红/青像素各 0（整张图消失）。

   本套钉住四条：
     ① 正常时这一层接管（shown=1，主画布 hidden）
     ② 图片解码状态被清掉（= 水合未完成）时**必须让位**（shown=0，主画布 visible）
     ③ 此时继续放大（真实滚轮）仍然让位
     ④ 图片恢复后这一层要**重新接管**（不能永久降级）
   ⚠ 本套关心的是 `wbglx` 自己的"缺图就别 show"（`lackImg` → 拒画），与"该不该让它上"是两件事。
     全程开 `window.__GLX_KEEP_LOWZ=1`（回归逃生口）把"想让它上"这个前提钉死，
     免得测出来的"让位"其实是判据不让它上、而不是缺图。
   用法：node verify/check-glximglack.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9504);
const sleep = ms => new Promise(r => setTimeout(r, ms));

let PASS = 0, FAIL = 0;
const chk = (n, ok, ex) => { if (ok) { PASS++; console.log("  PASS " + n + (ex ? "   [" + ex + "]" : "")); } else { FAIL++; console.log("  FAIL " + n + (ex ? "   [" + ex + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1.5", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-glxlack-" + process.pid)], { stdio: "ignore", env });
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
    });

    const prep = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      goCanvas(); await wait(500);
      document.querySelectorAll(".pop,.pop-near,.pop-show").forEach(e => { e.classList.remove("show"); e.style.display = "none"; });
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 60, y: 60 };
      S.bg = "#ffffff"; S.grid = "none"; S.page = "canvas";
      const mk = (rgb) => { const c = document.createElement("canvas"); c.width = 220; c.height = 150; const g = c.getContext("2d"); g.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`; g.fillRect(0, 0, 220, 150); return c.toDataURL("image/png"); };
      addImageFromDataUrl(mk([230, 0, 230]), { x: 300, y: 300 }, "m", 220);
      addImageFromDataUrl(mk([0, 190, 190]), { x: 620, y: 300 }, "c", 220);
      await wait(1400);
      /* 1.4.97：开回归逃生口，让这一层"想上就上"，否则稳态 2D 会让 ①④ 测不到它（见文件头） */
      window.__GLX_KEEP_LOWZ = 1; draw();
      await wait(200);
      return { loaded: S.objs.filter(o => o.type === "image" && o.imgLoaded).length,
               cv: (r => ({ w: r.width, h: r.height }))(cv.getBoundingClientRect()) };
    });
    const clip = { x: 0, y: 0, width: Math.round(prep.cv.w), height: Math.round(prep.cv.h) };
    const cx = clip.width / 2, cy = clip.height / 2;
    console.log("  准备：" + prep.loaded + " 张图已解码  画布=" + clip.width + "x" + clip.height);
    chk("两张图片都解码完成（前提）", prep.loaded === 2, "loaded=" + prep.loaded);

    /* 只扫 x≥80：左侧工具栏盖在画布上，里面有洋红/青笔色块（见 check-imgpan 文件头） */
    const colorPx = async (rgb) => {
      const png = PNG.sync.read(await win.screenshot({ clip }));
      const [R, G, B] = rgb; let n = 0;
      for (let y = 0; y < png.height; y++) for (let x = Math.round(80 * (png.width / clip.width)); x < png.width; x++) {
        const i = (y * png.width + x) << 2;
        if (Math.abs(png.data[i] - R) <= 10 && Math.abs(png.data[i + 1] - G) <= 10 && Math.abs(png.data[i + 2] - B) <= 10) n++;
      }
      return n;
    };
    const state = () => win.evaluate(() => {
      let shown = -1, lack = -1, imgs = -1, why = "";
      try { const d = wbglx.diag(); shown = wbglx.isShown() ? 1 : 0; lack = d.lackImg; imgs = d.imgs; why = d.why || ""; } catch (e) { }
      return { zoom: +S.zoom.toFixed(3), shown, lack, imgs, why,
               cvVis: cv.style.visibility || "visible",
               glxVis: (document.getElementById("wbglx") || document.createElement("i")).style.visibility || "hidden",
               withImg: S.objs.filter(o => o.type === "image" && o.img).length };
    });

    /* ① 正常：这一层接管 */
    await win.mouse.move(cx, cy);
    for (let i = 0; i < 12; i++) { await win.mouse.wheel(0, -120); await sleep(60); }
    await sleep(1500);
    const a = await state(), aMag = await colorPx([230, 0, 230]);
    console.log("  [正常] " + JSON.stringify(a) + "  洋红像素=" + aMag);
    chk("① 逃生口下（旧口径）放大后这一层接管（shown=1、主画布 hidden）", a.shown === 1 && a.cvVis === "hidden" && a.zoom >= 1.8, JSON.stringify(a));
    chk("①b 放大后图片真的画在屏幕上（洋红像素 > 1000）", aMag > 1000, "洋红像素=" + aMag);

    /* ② 清掉解码状态 = 水合未完成 */
    const cl = await win.evaluate(() => {
      const imgs = S.objs.filter(o => o.type === "image");
      window.__oldEnsure = ensureImg;
      ensureImg = function () { };                 /* 先掐掉同步回填，否则 imgCache 立刻恢复 */
      imgs.forEach(o => { o.img = null; o.imgLoaded = false; });
      wbglx.invalidate(); bumpScene(); _forceFull = true; draw();
      return { n: imgs.length, withImg: S.objs.filter(o => o.type === "image" && o.img).length };
    });
    await sleep(160);
    const b = await state();
    console.log("  [缺图] " + JSON.stringify(b));
    chk("缺图状态确实造出来了（对象在、img 为空）", cl.n === 2 && cl.withImg === 0, JSON.stringify(cl));
    chk("★缺图时 GPU 过渡层必须让位（shown=0、主画布 visible）", b.shown === 0 && b.cvVis === "visible", JSON.stringify(b));

    /* ③ 再放大：依然让位 */
    for (let i = 0; i < 3; i++) { await win.mouse.wheel(0, -120); await sleep(60); }
    await sleep(900);
    const c = await state();
    console.log("  [缺图中放大] " + JSON.stringify(c));
    chk("缺图中继续放大：仍然让位（不会盖住主画布）", c.shown === 0 && c.cvVis === "visible" && c.zoom > b.zoom, JSON.stringify(c));

    /* ④ 图片回填后重新接管 */
    await win.evaluate(() => {
      ensureImg = window.__oldEnsure;
      S.objs.filter(o => o.type === "image").forEach(o => { try { ensureImg(o); } catch (e) { } });
      bumpScene(); _forceFull = true; draw();
    });
    await sleep(1000);
    const d = await state(), dMag = await colorPx([230, 0, 230]);
    console.log("  [恢复后] " + JSON.stringify(d) + "  洋红像素=" + dMag);
    chk("④ 图片回填后这一层重新接管（不会永久降级）", d.shown === 1 && d.withImg === 2, JSON.stringify(d));
    chk("④b 恢复后画面里的图片回来了（洋红像素 > 1000）", dMag > 1000, "洋红像素=" + dMag);

    /* 1.4.99 回退：原先这里还有一条"关掉逃生口、稳态必须让位给主画布"的断言，
       它依附 1.4.97 的"稳态一律 2D"口径。整套缩放改动已撤回 1.4.95，该断言随之删除
       （1.4.95 下放大稳态本来就是这一层出图，那条必然失败，留着就是迁就实现改断言）。 */

    const errs = await win.evaluate(() => (window.__errs || []).length);
    chk("全程无页面异常", errs === 0, "errs=" + errs);

    console.log("\n__WB_RESULT__ pass=" + PASS + " fail=" + FAIL);
    console.log("结果：" + PASS + " 通过 / " + FAIL + " 失败");
    process.exitCode = FAIL ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
