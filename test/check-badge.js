/* check-badge.js —— 渲染徽标与"只有一条绘制路径"的回归（1.4.5）
   用户 2026-11-01 定案：
   1. 左下角徽标要像"GPU 开关打开时"那样：绿色底 + 显示显卡型号（不再灰底只写 Canvas2D）
   2. 设置里的"GPU 光栅化状态"开关要去掉，默认（永久）Canvas 2D
   3. 自研 GL 图片层不再参与绘制（它带来的 bug 多于收益）

   判据：
   · #sr-gpu 不存在；设置里是一条只读的"渲染引擎"说明
   · 徽标背景是绿色 rgba(16,124,16,.82)，文案含 "Canvas 2D" 且含显卡型号（取得到时）
   · wbGL.active() === false，gl-canvas 未被合成（display:none 或尺寸为 0）
   · S.renderMode === "canvas2d"，且老配置里存过 webgl2 也不会被读回来
   用法：node verify/check-badge.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9486;
const sleep = ms => new Promise(r => setTimeout(r, ms));

let PASS = 0, FAIL = 0;
const chk = (n, ok, ex) => { if (ok) { PASS++; console.log("  PASS " + n + (ex ? "   [" + ex + "]" : "")); } else { FAIL++; console.log("  FAIL " + n + (ex ? "   [" + ex + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-badge-" + process.pid)], { stdio: "ignore", env });
  try {
    for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) break; } catch (e) { } await sleep(400); }
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);

    /* 先把 localStorage 塞成"上一版开过 GPU"，验证升级后不会被读回来 */
    await win.evaluate(() => { try { localStorage.setItem("wbc.renderMode.v1", "webgl2"); } catch (e) { } });
    await win.reload();
    await win.waitForLoadState("domcontentloaded");
    await sleep(3000);

    const r = await win.evaluate(() => {
      const b = document.getElementById("render-badge");
      const cs = b ? getComputedStyle(b) : null;
      const gl = document.getElementById("gl-canvas");
      const probe = (() => { try { return wbGL.probe(); } catch (e) { return null; } })();
      const lbl = document.getElementById("sr-engine-label");
      return {
        hasGpuToggle: !!document.getElementById("sr-gpu"),
        badgeText: b ? b.textContent : "",
        badgeBg: cs ? cs.backgroundColor : "",
        badgeTitle: b ? b.title : "",
        engineLabel: lbl ? lbl.textContent : "",
        renderMode: S.renderMode,
        glMode: wbGL.mode,
        glActive: (() => { try { return wbGL.active(); } catch (e) { return "err"; } })(),
        glDisp: gl ? getComputedStyle(gl).display : "(no node)",
        glW: gl ? gl.width : -1,
        probe: probe,
        lsRenderMode: (() => { try { return localStorage.getItem("wbc.renderMode.v1"); } catch (e) { return null; } })()
      };
    });

    console.log("\n  徽标文案：" + r.badgeText);
    console.log("  徽标底色：" + r.badgeBg);
    console.log("  设置行  ：" + r.engineLabel);
    console.log("  探测型号：" + (r.probe && r.probe.renderer ? r.probe.renderer : "(空)") + (r.probe && r.probe.software ? " [软件光栅化]" : ""));

    chk("设置里的 GPU 开关已移除", !r.hasGpuToggle);
    chk("设置里有只读的渲染引擎说明", /渲染引擎/.test(r.engineLabel), r.engineLabel);
    chk("默认后端固定 canvas2d", r.renderMode === "canvas2d" && r.glMode === "canvas2d", r.renderMode + "/" + r.glMode);
    chk("老的 webgl2 配置不会被读回", r.lsRenderMode !== "webgl2" || r.renderMode === "canvas2d", "ls=" + r.lsRenderMode);
    chk("GL 渲染层未激活", r.glActive === false);
    chk("gl-canvas 不参与合成", r.glDisp === "none" || r.glW === 0, "display=" + r.glDisp + " w=" + r.glW);
    chk("徽标文案含 Canvas 2D", /Canvas 2D/i.test(r.badgeText), r.badgeText);
    /* 1.4.126/1.4.127 皮肤：底色从"绿色"换成随主题走的衬底玻璃 ——
       绿药丸放在夜色底（暗色）或白蓝底（亮色）上都是一块跳出来的脏色。
       判据保留用户 11-01 的真实诉求：它是**一块有实底的药丸**，不是裸字。 */
    const bgM = /rgba?\(([^)]+)\)/.exec(r.badgeBg || "");
    const bgA = bgM ? parseFloat(bgM[1].split(",")[3] || "1") : 0;
    chk("徽标是有实底的药丸（不是裸字）", !!bgM && bgA >= 0.6, r.badgeBg + " alpha=" + bgA);

    /* 取得到型号时：徽标/设置行都必须带型号（这就是用户要的"显示显卡型号"） */
    const rn = (r.probe && r.probe.renderer) || "";
    const short = (rn.match(/\((.+)\)\s*$/) ? rn.match(/\((.+)\)\s*$/)[1] : rn)
      .replace(/^[^,]*,/, "").trim().replace(/\s*\(0x[0-9A-Fa-f]+\)/g, "").split(/\s+Direct3D|\s+vs_|\s+ps_/)[0].trim();
    if (rn && !(r.probe && r.probe.software)) {
      const head = short.slice(0, 8);
      chk("徽标显示显卡型号", r.badgeText.indexOf(head) >= 0, "期望含「" + head + "」实际「" + r.badgeText + "」");
      chk("设置行显示显卡型号", r.engineLabel.indexOf(head) >= 0, r.engineLabel);
      chk("悬停提示写清渲染路径与型号", /Canvas 2D/.test(r.badgeTitle) && r.badgeTitle.indexOf(head) >= 0);
    } else {
      console.log("  SKIP 型号相关断言（本机没取到硬件渲染器名）");
    }
    console.log("\n结果：" + PASS + " 通过 / " + FAIL + " 失败");
    process.exitCode = FAIL ? 1 : 0;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
