/* check-glximgpos.js —— GL 过渡层必须按【对象当前】位置画图片（1.4.59 新增）
   用户报：「导入 pdf 后，多张图片位置我手动排好后，缩放画布，图片位置会变」。
   根因（`_dbg-glximgpos.js` 截图取证）：wbglx 的 texList 在 build 时把 x/y/w/h 快照下来，
   而 imgSig() 只含「下标+id+图片像素宽」—— 拖动图片不改签名 → 纹理不重传 → 快照不刷新
   → 缩放把这一层唤起时，图片画在【拖动前】的位置（主画布与 DOM 选中框都是对的）。
   现在 texList 只存 {tex,o}，顶点/透明度每帧从对象实时读。
   断言（截图扫三块纯色图的实际屏幕位置，不读对象字段 —— 要证明的是"画在哪"）：
     ① 前提：缩放后 GL 过渡层确实在显示（否则本套测不到目标路径）
     ② GL 层：三张图在初始位置
     ③ 拖动第 2 张（改世界坐标 + bumpScene）后，GL 层画在新位置
     ④ 主画布（glx 关掉）与 GL 层位置一致（两条路径不许有分歧）
     ⑤ 改 o.w 后 GL 层跟随（尺寸也不能是快照）
     ⑥ 大幅缩小到 0.15× 后位置仍正确
     ⑦ 全程无页面异常
   用法：node verify/check-glximgpos.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");
const { PNG } = require("pngjs");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9767);
const UD = path.join(os.tmpdir(), "wbv-glximgpos-" + process.pid + "-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}
let pass = 0, fail = 0;
const ok = (c, n, extra) => {
  if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
  else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
};

const COLORS = [[224, 20, 20], [20, 200, 20], [20, 20, 220]];

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser, win;
  const errs = [];
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    win.on("pageerror", e => errs.push(String(e && e.message || e)));
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);

    /* 布置：三张纯色图横排（世界 200×120 / 间隔 120），zoom 0.5、pan (20,30) */
    const prep = await win.evaluate(async (COLORS) => {
      const sleep2 = ms => new Promise(r => setTimeout(r, ms));
      newBoard();
      const mk = c => {
        const cv2 = document.createElement("canvas"); cv2.width = 40; cv2.height = 24;
        const g = cv2.getContext("2d"); g.fillStyle = "rgb(" + c.join(",") + ")"; g.fillRect(0, 0, 40, 24);
        return cv2.toDataURL("image/png");
      };
      const load = url => new Promise(res => { const im = new Image(); im.onload = () => res(im); im.src = url; });
      S.objs = [];
      for (let i = 0; i < 3; i++) {
        const url = mk(COLORS[i]), im = await load(url);
        S.objs.push({ type: "image", x: i * 320, y: 0, w: 200, h: 120, img: im, imgLoaded: true, dataUrl: url, z: 100 + i, id: "img" + i });
      }
      S.zoom = 0.5; S.pan = { x: 20, y: 30 };
      bumpScene(); draw();
      await sleep2(300);
      return { n: S.objs.length, zoom: S.zoom };
    }, COLORS);
    ok(prep.n === 3, "① 布置三张图片，zoom=" + prep.zoom, "对象数=" + prep.n);

    /* 让 GL 过渡层接管：0.5 → 0.6 → 0.5（走真实 settle 路径，_glxHold 常驻） */
    const glxOn = async () => {
      await win.evaluate(() => { window.__GLX_KEEP_LOWZ = 1; setZoom(0.62); });
      await sleep(1000);
      await win.evaluate(() => { setZoom(0.5); });
      await sleep(1400);
      return win.evaluate(() => {
        let shown = -1;
        try { shown = (window.wbglx && wbglx.isShown) ? (wbglx.isShown() ? 1 : 0) : -1; } catch (e) { }
        return { shown, diag: (window.wbglx && wbglx.diag) ? wbglx.diag() : null, zoom: S.zoom, pan: [S.pan.x, S.pan.y] };
      });
    };
    const g1 = await glxOn();
    ok(g1.shown === 1, "② 前提：缩放后 GL 过渡层在显示", "isShown=" + g1.shown + " 图=" + (g1.diag && g1.diag.imgs));

    /* 扫三块纯色的屏幕位置：每图取中心列，自上而下找第一段目标色 */
    async function scan() {
      const st = await win.evaluate(() => {
        const r = document.getElementById("wb-canvas").getBoundingClientRect();
        return {
          rect: [r.left, r.top], zoom: S.zoom, pan: [S.pan.x, S.pan.y],
          objs: S.objs.map(o => [Math.round(o.x), Math.round(o.y), Math.round(o.w), Math.round(o.h)])
        };
      });
      const png = PNG.sync.read(await win.screenshot());
      const W = png.width, H = png.height, D = png.data;
      const probe = (col, cx) => {
        for (let y = 0; y < H; y++) {
          let hit = 0;
          for (let x = cx - 6; x <= cx + 6; x++) {
            if (x < 0 || x >= W) continue;
            const i = (y * W + x) * 4;
            if (Math.abs(D[i] - col[0]) < 42 && Math.abs(D[i + 1] - col[1]) < 42 && Math.abs(D[i + 2] - col[2]) < 42) hit++;
          }
          if (hit >= 9) return y;
        }
        return -1;
      };
      const out = st.objs.map((o, i) => {
        const cx = Math.round((o[0] + o[2] * 0.5) * st.zoom + st.pan[0] + st.rect[0]);
        const y0 = probe(COLORS[i], cx);
        return { cx, y0, expectY: Math.round(o[1] * st.zoom + st.pan[1] + st.rect[1]), world: o };
      });
      return { ...st, out };
    }
    const fmt = s => s.out.map((o, i) => "#" + i + " x=" + o.cx + " 顶边y=" + o.y0 + "(期望" + o.expectY + ")").join("  ");

    const A = await scan();
    ok(A.out.every(o => o.y0 >= 0 && Math.abs(o.y0 - o.expectY) <= 3), "③ GL 层：三张图都在初始位置", fmt(A));

    /* 拖动第 2 张（世界 y +120）—— 等价于 pointerup 提交后的状态 */
    await win.evaluate(() => {
      S.objs[1].y += 120;
      bumpScene(); draw();
    });
    await sleep(300);
    const g2 = await glxOn();          /* 再一次缩放 → GL 层按新坐标重画 */
    const B = await scan();
    ok(g2.shown === 1 && Math.abs(B.out[1].y0 - B.out[1].expectY) <= 3,
      "④ 拖动后 GL 层把图片画在【新】位置（本套核心：旧代码在此跳回原位）",
      "glx=" + g2.shown + "  " + fmt(B));

    /* 主画布对照：关掉 GL 层（S.glx=false 是用户级开关，draw 后不会再被唤起），两条路径必须一致 */
    const C = await win.evaluate(async () => {
      S.glx = false; _glxHold = false;
      _forceFull = true; draw();
      await new Promise(r => setTimeout(r, 300));
      let shown = -1; try { shown = wbglx.isShown() ? 1 : 0; } catch (e) { }
      return { shown };
    });
    const Cs = await scan();
    const same = C.shown === 0 && Cs.out.every((o, i) => o.y0 >= 0 && Math.abs(o.y0 - B.out[i].y0) <= 1);
    ok(same, "⑤ 主画布与 GL 层位置一致（两条渲染路径不许有分歧）",
      "glx=" + C.shown + "  " + fmt(Cs));
    await win.evaluate(() => { S.glx = true; });

    /* 尺寸也要实时：第 3 张 w 200 → 400，中心列随之右移 */
    await win.evaluate(() => { S.objs[2].w = 400; bumpScene(); draw(); });
    await sleep(300);
    const g3 = await glxOn();
    const D3 = await scan();
    ok(g3.shown === 1 && D3.out[2].y0 >= 0, "⑥ 改 o.w 后 GL 层按新尺寸绘制（中心列仍在该图内）",
      "glx=" + g3.shown + " #2 中心列=" + D3.out[2].cx + " 顶边y=" + D3.out[2].y0);

    /* 大幅缩小到 0.15×（ZMIN=0.1 放开后才有）。注意不要在这里再调 setZoom 小步长 —— 
       那会把倍率改回去，测的就不是 0.15 了。
       另外必须先关掉笔的浮动面板：0.15× 时三块图正好落在面板区域里，会被挡到扫不到。 */
    await win.evaluate(() => {
      try { closePop(); } catch (e) { }
      const p = document.getElementById("pop-ink"); if (p) p.style.display = "none";
      const p2 = document.getElementById("pop-add"); if (p2) p2.style.display = "none";
    });
    await win.evaluate(() => { setZoom(0.15); });
    await sleep(1800);
    const g4 = await win.evaluate(() => {
      let shown = -1; try { shown = wbglx.isShown() ? 1 : 0; } catch (e) { }
      return { shown, zoom: S.zoom };
    });
    const E = await scan();
    if (process.env.SHOT) { try { const fs2 = require("fs"); fs2.writeFileSync(path.join(__dirname, "_dbg-gixp-015.png"), await win.screenshot()); } catch (e) { } }
    ok(g4.shown === 1 && Math.abs(E.out[1].y0 - E.out[1].expectY) <= 3,
      "⑦ 0.15× 大幅缩小后位置仍正确（回归逃生口开着，专门验这一层的位置管线）", "zoom=" + E.zoom.toFixed(3) + "  " + fmt(E));

    /* ⑦b：生产行为 —— 缩小稳态这一层必须让位给抗锯齿的 2D 层（1.4.64 的锯齿修复） */
    const g5 = await win.evaluate(async () => {
      window.__GLX_KEEP_LOWZ = 0;
      const wait = ms => new Promise(r => setTimeout(r, ms));
      draw(); await wait(400);
      let shown = -1; try { shown = wbglx.isShown() ? 1 : 0; } catch (e) { }
      return { shown, vis: cv.style.visibility, zoom: S.zoom };
    });
    ok(g5.zoom >= 0.999 || (g5.shown === 0 && g5.vis === ""),
      "⑦b 缩小稳态由主画布出图（缩小不禁用这一层 = 亚像素笔宽的硬边锯齿）",
      "zoom=" + g5.zoom.toFixed(3) + " shown=" + g5.shown + " vis=\"" + g5.vis + "\"");

    ok(errs.length === 0, "⑧ 全程无页面异常", errs.length ? errs.slice(0, 2).join(" | ") : "无");
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (glximgpos)");
    try { await browser?.close(); } catch (e) { }
    try { proc?.kill(); } catch (e) { }
    await sleep(400);
  }
})();
