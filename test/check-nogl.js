/* check-nogl.js —— 旧的 GL 绘图管线不许复活（1.4.41）
   1.4.41 把 wbgl.js 从 1263 行的 WebGL2 绘制层删成一个 76 行的 GPU 信息探针。
   删的理由：它在 1.4.5 就已经不参与绘制（收益实测为 0，代价是交错 z 序表达不了、
   图片被裁切/被白底遮挡、两层亚像素不同步导致平移抽动），而墨迹本来就必须走
   Canvas2D —— 两条绘制路径意味着每个渲染改动都要验证两遍。
   保留 wbGL 这个名字与全部方法名，是因为 18 套回归/诊断脚本还在引用它们。
   所以这套断言守的是：**名字还在，但一条绘制路径都不许当真**。
     ① 没有绘图用的 WebGL 上下文（wbGL.gl 恒为 null）
     ② active() 恒 false —— 任何"GL 这一帧接管了"的判断都不成立
     ③ init() 不建上下文（返回 false 且 gl 仍为 null）
     ④ _capable()/_eligible() 恒 false —— 没有对象会被判成"能进 GL"
     ⑤ queue() 恒 false、flush()/beginFrame()/resize() 不抛错
     ⑥ _pickImgTex() 恒 null —— 图片不许被塞进纹理
     ⑦ gl-canvas 仍然不可见且 0 尺寸（不能残留一块空白浮层）
     ⑧ probe() 仍然能拿到显卡型号（这是唯一保留的能力，设置页徽标要用）
     ⑨ 主画布仍然是唯一承载内容的层：画完之后 gl-canvas 所在位置没有第二份内容
   用法：node verify/check-nogl.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9749);
const UD = path.join(require("os").tmpdir(), "wbv-nogl-" + process.pid + "-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 90; i++) {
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

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser, win;
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2400);

    const A = await win.evaluate(async () => {
      newBoard("nogl");
      S.zoom = 1; S.pan = { x: 0, y: 0 };
      for (let k = 0; k < 200; k++) {
        const pts = [];
        for (let i = 0; i < 20; i++) pts.push({ x: 60 + (k % 12) * 90 + i * 3, y: 60 + (Math.floor(k / 12) % 8) * 70 + Math.sin(i) * 8, p: .5 });
        S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 2.5, opacity: 1, z: k + 1 });
      }
      pushHist(); _forceFull = true; draw();
      const glcv = document.getElementById("gl-canvas");
      const initRet = wbGL.init();          /* 故意再调一次：不许真的建上下文 */
      let queueErr = "";
      try { wbGL.beginFrame(); wbGL.queue(S.objs[0], false); wbGL.flush(); wbGL.resize(); wbGL.invalidate(); }
      catch (e) { queueErr = e.message; }
      return {
        gl: wbGL.gl, active: wbGL.active(), initRet, afterInitGl: wbGL.gl, ok: wbGL.ok,
        capable: wbGL._capable(S.objs[0]), eligible: wbGL._eligible(S.objs[0]),
        queueRet: wbGL.queue(S.objs[0], false), pick: wbGL._pickImgTex(S.objs[0]),
        glcv: glcv ? { w: glcv.width, h: glcv.height, display: getComputedStyle(glcv).display } : null,
        probe: (() => { try { return wbGL.probe() || {}; } catch (e) { return { err: e.message }; } })(),
        queueErr, mode: wbGL.mode, renderMode: S.renderMode,
        hasInit: typeof wbGL.init, hasQueue: typeof wbGL.queue
      };
    });
    ok(A.gl === null && A.afterInitGl === null, "① 没有绘图用的 WebGL 上下文（gl 恒为 null）", `gl=${A.gl} afterInit=${A.afterInitGl}`);
    ok(A.active === false, "② active() 恒 false —— GL 不接管任何一帧", `active=${A.active} ok=${A.ok}`);
    ok(A.initRet === false, "③ init() 不建上下文（返回 false）", `init()=${A.initRet}`);
    ok(A.capable === false && A.eligible === false, "④ 没有对象会被判成「能进 GL」", `capable=${A.capable} eligible=${A.eligible}`);
    ok(A.queueRet === false && !A.queueErr, "⑤ queue() 恒 false，flush/beginFrame/resize 不抛错", `queue=${A.queueRet} err="${A.queueErr}"`);
    ok(A.pick === null, "⑥ 图片不再被塞进纹理（_pickImgTex 恒 null）", `pick=${A.pick}`);
    ok(A.glcv && A.glcv.display === "none" && A.glcv.w === 0 && A.glcv.h === 0,
      "⑦ gl-canvas 不可见且 0 尺寸（不残留空白浮层）", A.glcv ? `display=${A.glcv.display} ${A.glcv.w}×${A.glcv.h}` : "无该元素");
    ok(!!A.probe && typeof A.probe.renderer === "string", "⑧ probe() 仍能读到显卡型号（唯一保留的能力）",
      `renderer="${String(A.probe.renderer || "").slice(0, 48)}" software=${A.probe.software}`);
    ok(A.mode === "canvas2d" && A.renderMode === "canvas2d", "⑨ 渲染后端固定 canvas2d", `${A.mode}/${A.renderMode}`);

    /* ⑩ 主画布是唯一承载内容的层：画完之后内容确实在主画布上 */
    const B = await win.evaluate(() => {
      const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] < 200) n++;
      const glcv = document.getElementById("gl-canvas");
      const r = glcv ? glcv.getBoundingClientRect() : null;
      return { ink: n, glBox: r ? [Math.round(r.width), Math.round(r.height)] : null };
    });
    ok(B.ink > 2000 && (!B.glBox || (B.glBox[0] === 0 && B.glBox[1] === 0)),
      "⑩ 内容实际画在主画布上，GL 层没有任何可见区域", `深色像素=${B.ink} glBox=${JSON.stringify(B.glBox)}`);

    console.log(`\n  合计 ${pass} PASS / ${fail} FAIL`);
    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (e) {
    console.log("EXCEPTION " + e.message + "\n" + (e.stack || ""));
    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail + 1}`);
  } finally {
    try { await browser?.close(); } catch (e) { }
    try { proc?.kill(); } catch (e) { }
  }
})();
