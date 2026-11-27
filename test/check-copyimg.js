/* check-copyimg.js —— 1.4.26：复制为图片（选中内容 → 系统剪贴板）
   背景：要把白板内容贴到微信/Word/PPT，以前只能"导出 PNG → 再插入"，两步。
   现在：右键 →「复制为图片」，直接把选中内容渲染成【透明底 2 倍图】写进系统剪贴板。
   本套验证：
     ① preload 暴露了 clipboardBridge，主进程 IPC 真的把图片写进剪贴板（返回 ok + 尺寸）
     ② 只渲染选中的对象（另一处远处的对象不能进图）
     ③ 透明底：四角 alpha=0（贴到别处不带白/灰底）
     ④ 内容真的画上去了（中心有像素）
     ⑤ 无选中时按整板复制；空板给提示不报错
   用法：node verify/check-copyimg.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = 9652;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1",
    "--user-data-dir=" + path.join(require("os").tmpdir(), "wbv-copyimg-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);

    /* ① 桥是否存在 */
    const br = await win.evaluate(() => ({
      cb: !!(window.clipboardBridge && window.clipboardBridge.writeImage),
      menu: !!document.querySelector('#ctx-menu [data-a="copy-image"]'),
    }));
    ok(br.cb, "preload 暴露了 clipboardBridge.writeImage");
    ok(br.menu, "对象右键菜单里有「复制为图片」");

    /* ② IPC 端到端：直接写一张 2×2 PNG 到剪贴板 */
    const ipc = await win.evaluate(async () => {
      const c = document.createElement("canvas"); c.width = 2; c.height = 2;
      const g = c.getContext("2d"); g.fillStyle = "#ff0000"; g.fillRect(0, 0, 2, 2);
      const r = await window.clipboardBridge.writeImage(c.toDataURL("image/png"));
      const bad = await window.clipboardBridge.writeImage("data:text/plain;base64,AAAA");
      return { r, bad };
    });
    ok(ipc.r && ipc.r.ok === true, "主进程成功把 PNG 写进系统剪贴板", JSON.stringify(ipc.r));
    ok(ipc.r && ipc.r.w === 2 && ipc.r.h === 2, "剪贴板图片尺寸正确（2×2）", ipc.r && (ipc.r.w + "×" + ipc.r.h));
    ok(ipc.bad && ipc.bad.ok === false, "非 PNG 数据被拒绝（不乱写剪贴板）", JSON.stringify(ipc.bad));

    /* ③ 只渲染选中对象 + 透明底 */
    const shot = await win.evaluate(async () => {
      goCanvas(); await new Promise(r => setTimeout(r, 300));
      S.objs = []; S.sel = []; S.zoom = 1; S.pan = { x: 0, y: 0 }; S.grid = "none"; S.bg = "#f3f3f0";
      const mk = (x, y, w, h, c) => ({ type: "shape", kind: "rect", x, y, w, h, color: c, width: 2, fill: c, lineStyle: 0, opacity: 1, rotation: 0, z: Date.now() });
      const a = mk(100, 100, 80, 60, "#ff3b30");
      const b = mk(900, 700, 200, 200, "#0a84ff");   /* 远处对象：不能被选中的图带进来 */
      S.objs.push(a, b);
      S.sel = [a];
      bumpScene(); _forceFull = true; draw();
      const c = renderPNGCanvas(null, 0, { list: S.sel, transparent: true, pad: 16, scale: 2 });
      const g = c.getContext("2d");
      const px = (x, y) => Array.from(g.getImageData(x, y, 1, 1).data);
      const mid = px(Math.floor(c.width / 2), Math.floor(c.height / 2));
      return { w: c.width, h: c.height, corner: px(1, 1), mid, expectW: (80 + 32) * 2, expectH: (60 + 32) * 2 };
    });
    ok(Math.abs(shot.w - shot.expectW) <= 4 && Math.abs(shot.h - shot.expectH) <= 4,
      "只渲染选中对象（尺寸 = 该对象包围盒 + 边距，不含 900,700 处的远处对象）", shot.w + "×" + shot.h + " 期望≈" + shot.expectW + "×" + shot.expectH);
    ok(shot.corner[3] === 0, "左上角完全透明（透明底，不会贴出一块白/灰底）", "a=" + shot.corner[3]);
    ok(shot.mid[3] > 0 && shot.mid[0] > 150 && shot.mid[1] < 120, "中心画上了选中的红色矩形", shot.mid.join(","));

    /* ④ 走完整入口：copySelectionAsImage → toast 提示 */
    const run = await win.evaluate(async () => {
      await copySelectionAsImage();
      return { toast: document.getElementById("toast").textContent, n: S.sel.length };
    });
    ok(/已复制为图片/.test(run.toast), "右键「复制为图片」走通并提示成功", run.toast);

    /* ⑤ 无选中 → 整板；空板 → 提示不报错 */
    const all = await win.evaluate(async () => {
      S.sel = [];
      await copySelectionAsImage();
      const t1 = document.getElementById("toast").textContent;
      S.objs = []; bumpScene(); draw();
      S.sel = [];
      let err = null;
      try { await copySelectionAsImage(); } catch (e) { err = String(e && e.message || e); }
      return { t1, t2: document.getElementById("toast").textContent, err };
    });
    ok(/已复制为图片/.test(all.t1), "没有选中对象时按整板复制", all.t1);
    ok(all.err === null && /没有可复制的内容/.test(all.t2), "空板给出提示且不抛异常", all.t2 + " err=" + all.err);

    console.log(`\n${pass} PASS / ${fail} FAIL`);
    process.exitCode = fail ? 1 : 0;
  } finally { try { proc.kill(); } catch (e) { } }
})();
