/* check-glximggeo —— GPU 过渡层"图片几何"同步（1.4.69）
   用户报：「缩放画布后，蓝框在原地，图片渲染错位，等几秒拖动画布图片渲染回到蓝框处」。
   根因两条，都在 GPU 过渡层（`wbglx`）：
     ① `glxShowNow()` 的"要不要重画"判据只有 zoom|pan|_objsRev|lvSig ——
        不含这一层真正画的图片位置/尺寸/透明度。这些字段可以在不 bump `_objsRev`
        的路径上被改（程序化排版、导入二次摆位、撤销恢复成另一对象）→ 判据相等 →
        这一层停在上一帧。
     ② `imgSig()` 不含【对象身份】→ 图片对象被换成另一个对象（撤销/重做恢复快照、
        图片水合、任何 deep-clone）而 id 与像素尺寸不变时，`texList` 里的旧引用不刷新
        → 即使重画也按旧对象的 x/y 画。
   两者合起来的现象与用户描述逐字吻合：蓝框（DOM，按新数据算）不动，画面（GL 层）错位，
   一拖动画布（GL 让位 → 露出 2D 层）就回到蓝框处。
   ⚠ 本检查只认【屏幕像素】：GL 层在场时 2D 画布上根本没有图片（paint2D 跳过 GL 能画的对象），
     读 `#wb-canvas` 的 getImageData 会得到一个与故障无关的"正确"数字（1.4.68 之前的
     取证脚本就是这么被骗过去的，见 _dbg-imgzoom8 的注释）。
   ⚠ 1.4.99 已撤回 1.4.97/98 的整套缩放改动（用户对比后判定观感更差），回到 1.4.95 口径：
     放大后（zoom≥0.999）这一层常驻、稳态也由它出图。本套前面仍开 `__GLX_KEEP_LOWZ=1`
     把前提钉死（缩小倍率下也让它出图），保证测的是这一层自己的几何管线，而不是"有没有让它上"。
*/
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9521);

let pass = 0, fail = 0;
function ok(cond, msg, extra) {
  if (cond) { pass++; console.log("  PASS " + msg); }
  else { fail++; console.log("  FAIL " + msg + (extra === undefined ? "" : "  [" + extra + "]")); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1.5",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-glximggeo-" + process.pid)], { stdio: "ignore", env });
  try {
    let ready = false;
    for (let i = 0; i < 160 && !ready; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); ready = r.ok; } catch (e) { } if (!ready) await sleep(400); }
    if (!ready) throw new Error("CDP 未就绪");
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3200);

    /* ---------- 1. 造场景：一张品红标记图（UI 里不存在这个颜色，屏幕上找它不会误判） ---------- */
    const setup = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.boards.push({ id: "gig-" + Date.now(), name: "gig", objs: [], bg: "#ffffff", grid: "none", created: Date.now() });
      loadBoard(S.boards[S.boards.length - 1].id);
      await wait(400); goCanvas(); await wait(300);
      document.querySelectorAll(".pop").forEach(e => e.classList.remove("show"));
      S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.bg = "#ffffff"; S.grid = "none";
      const m = document.createElement("canvas"); m.width = 90; m.height = 90;
      const mg = m.getContext("2d"); mg.fillStyle = "#ff00ff"; mg.fillRect(0, 0, 90, 90);
      await addImageFromDataUrl(m.toDataURL("image/png"), null, "mark", 90);
      await wait(600);
      const mark = S.objs.filter(o => o.type === "image").pop();
      mark.x = 300; mark.y = 300; mark.w = 90; mark.h = 90;
      window.__mark = mark;
      const objs = S.objs.slice(0);
      let id = 0;
      for (let rr = 0; rr < 26; rr++) for (let col = 0; col < 24; col++) {
        const pts = []; const x0 = 10 + col * 40, y0 = 10 + rr * 24;
        for (let k = 0; k < 16; k++) pts.push({ x: x0 + k * 2, y: y0 + Math.sin(k / 2.4) * 6, p: 0.5 });
        objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 3, opacity: 1, pressureMode: false, z: 10 + (id++) });
      }
      S.objs = objs; bumpScene(); drawNow(); await wait(700);
      /* 本套要守的是"这一层的几何/身份同步"，前提是**这一层真的在出图**。
         开回归逃生口 `__GLX_KEEP_LOWZ=1`，连缩小倍率下也让这一层出图 ——
         这样测的是它自己的位置管线，不会因为"恰好让位了"而假绿。 */
      window.__GLX_KEEP_LOWZ = 1; drawNow(); await wait(300);
      return { imgs: S.objs.filter(o => o.type === "image").length, strokes: id };
    });
    console.log("场景：图片 " + setup.imgs + " 张 / 笔迹 " + setup.strokes + " 条");

    /* ---------- 屏幕像素量尺 ---------- */
    const measure = async () => {
      const buf = await win.screenshot({ type: "png" });
      return await win.evaluate(async (b64) => {
        const blob = await (await fetch("data:image/png;base64," + b64)).blob();
        const bmp = await createImageBitmap(blob);
        const c = document.createElement("canvas"); c.width = bmp.width; c.height = bmp.height;
        const g = c.getContext("2d"); g.drawImage(bmp, 0, 0);
        const d = g.getImageData(0, 0, c.width, c.height).data, W = c.width;
        let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, n = 0;
        for (let y = 0; y < c.height; y++) for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4;
          if (d[i] > 200 && d[i + 1] < 80 && d[i + 2] > 200) { n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        }
        const k = c.width / window.innerWidth;
        const o = window.__mark, z = S.zoom, p = S.pan, b = imgBox(o);
        return {
          got: n ? { x: x0 / k, y: y0 / k } : null,
          want: { x: b.x * z + p.x, y: b.y * z + p.y },
          glShown: (typeof wbglx !== "undefined" && wbglx) ? wbglx.diag().shown : false,
          glVis: (() => { const e = document.getElementById("wbglx"); return e ? (e.style.visibility || "默认") : "-"; })(),
          cvVis: document.getElementById("wb-canvas").style.visibility || "默认",
          data: { x: +o.x.toFixed(1), y: +o.y.toFixed(1) }
        };
      }, buf.toString("base64"));
    };
    const dev = r => (!r.got ? 1e9 : Math.max(Math.abs(r.got.x - r.want.x), Math.abs(r.got.y - r.want.y)));

    /* ---------- 2. 前提：滚轮缩放后必须真的是 GL 层在出图 ---------- */
    await win.mouse.move(700, 430);
    for (let i = 0; i < 3; i++) { await win.mouse.wheel(0, -100); await sleep(90); }
    await sleep(450);
    const a = await measure();
    ok(!!a.got, "① 屏幕上能找到品红标记（量尺本身有效）", a.got ? "" : "未找到");
    ok(a.glShown === true && a.glVis === "visible" && a.cvVis === "hidden",
      "② 前提成立：逃生口下由 GPU 过渡层出图、主画布被藏起", `shown=${a.glShown} glVis=${a.glVis} cvVis=${a.cvVis}`);
    ok(dev(a) <= 3, "③ 缩放后图片与 imgBox 重合（基准态）", `Δ=${dev(a).toFixed(1)}`);

    /* ---------- 3. 同一对象原地改位置：这一层必须重画 ---------- */
    await win.evaluate(() => { window.__mark.x += 60; drawNow(); });
    await sleep(400);
    const b = await measure();
    ok(b.glShown === true && b.cvVis === "hidden", "④ 改完位置后仍在 GPU 层（判据不该让它让位）", `shown=${b.glShown}`);
    ok(dev(b) <= 3, "⑤ 图片原地 +60 后这一层跟着走（不再是停在旧帧）", `Δ=${dev(b).toFixed(1)} 数据x=${b.data.x}`);

    /* ---------- 4. 换成另一个对象（撤销/水合/clone 的代表）：旧引用必须失效 ---------- */
    await win.evaluate(() => {
      const old = window.__mark, i = S.objs.indexOf(old);
      const clone = { type: "image", x: old.x + 150, y: old.y, w: old.w, h: old.h, id: old.id, z: old.z, opacity: old.opacity,
        img: old.img, imgLoaded: true };
      S.objs[i] = clone; window.__mark = clone; bumpScene(); drawNow();
    });
    await sleep(450);
    const c = await measure();
    ok(dev(c) <= 3, "⑥ 图片对象被替换（同 id、同尺寸）后按新对象的位置画", `Δ=${dev(c).toFixed(1)} 数据x=${c.data.x}`);

    /* ---------- 5. 关掉逃生口：位置仍然一致 ---------- */
    await win.evaluate(() => { window.__GLX_KEEP_LOWZ = 0; drawNow(); });
    await sleep(450);
    const d0 = await measure();
    ok(dev(d0) <= 3, "⑦ 关掉回归逃生口后图片位置不变（口径开关不影响几何）", `Δ=${dev(d0).toFixed(1)}`);

    /* ---------- 6. 拖动画布【不再让位】：1.4.107 起拖动全程同一层 ----------
       旧口径（≤1.4.106）：拖动时这一层让位、主画布接管，所以这里断言 "shown=false"。
       用户 1.4.107 报「缩放后拖拽整个画面会闪一下、不同渲染层显示都不一样」——
       让位那一刻正是硬切（两个光栅化器 AA 差 1.999%）。现在拖动不禁让位，
       只有"几何覆盖不到视口"才让位（`_probe-panflash`/`check-panstay` 钉着）。
       这里改成断言"拖动后仍在同一层、且图片位置没变" —— 位置口径与新行为都要成立。 */
    await win.mouse.move(700, 430); await win.mouse.down({ button: "middle" });
    await win.mouse.move(760, 470, { steps: 5 }); await win.mouse.up({ button: "middle" });
    await sleep(450);
    const e = await measure();
    ok(e.glShown === true && e.cvVis === "hidden", "⑧ 拖动画布后仍由 GPU 层出图（1.4.107 起不再让位）",
      `shown=${e.glShown} cvVis=${e.cvVis}`);
    ok(dev(e) <= 3, "⑨ 位移前后位置一致（同一层，不存在切层跳变）", `Δ=${dev(e).toFixed(1)}`);
    ok(Math.abs((e.got ? e.got.x - c.got.x : 0) - 60) < 4, "⑩ 平移 60px 后图片跟着走了 60px",
      e.got && c.got ? `实际 ${(e.got.x - c.got.x).toFixed(1)}` : "-");
  } catch (err) {
    fail++; console.log("  FAIL 运行异常：" + (err && err.message || err));
  } finally {
    try { proc.kill(); } catch (e) { }
  }
  console.log(`\ncheck-glximggeo: ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
