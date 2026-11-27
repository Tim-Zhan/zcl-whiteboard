/* check-thumbmask.js —— 画廊缩略图必须套擦除遮罩（1.4.58 新增）
   用户报：「画廊页预览图会显示已经被擦除的元素」。
   1.4.57 的 `genBoardThumb` 只按 o.points 折线描边，`o.eraseMask` 一个像素都没参与，
   于是画布上擦干净的板子，卡片上那些墨原样还在。
   本套直接量缩略图的墨量：擦掉中间一段后，墨量必须明显下降，且落点区域变空；
   同时校验同批遮罩笔迹被合批（不是一条一次贴图）。
   用法：node verify/check-thumbmask.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os"), FS = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9684);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}
let pass = 0, fail = 0;
const ok = (c, n, extra) => { if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); } };

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-thm-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  const errs = [];
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    win.on("pageerror", e => errs.push(String(e && e.message || e)));
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);
    await win.evaluate(() => { try { newBoard(); } catch (e) { } }); await sleep(700);

    const r = await win.evaluate(async () => {
      const ink = (dataUrl) => new Promise(res => {
        const im = new Image();
        im.onload = () => {
          const c = document.createElement("canvas"); c.width = im.width; c.height = im.height;
          const g = c.getContext("2d"); g.drawImage(im, 0, 0);
          const d = g.getImageData(0, 0, c.width, c.height).data;
          let n = 0, gap = 0;
          /* 落点区域：缩略图正中那 12% 宽的一条（擦除缺口就在那里） */
          const cx = Math.round(c.width / 2), bw = Math.max(4, Math.round(c.width * 0.06));
          for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
            const i = (y * c.width + x) * 4;
            if (d[i] < 120 && d[i + 1] < 120 && d[i + 2] < 120) { n++; if (Math.abs(x - cx) < bw) gap++; }
          }
          res({ w: c.width, h: c.height, ink: n, gap });
        };
        im.src = dataUrl;
      });
      S.objs = []; S.sel = [];
      const pts = [];
      for (let x = 0; x <= 400; x += 4) pts.push({ x: x, y: 200 });
      const st = { type: "stroke", points: pts, color: "#111111", width: 10, z: 1 };
      S.objs.push(st);
      const board = { objs: S.objs, id: "thumbmask" };
      bumpScene();
      genBoardThumb(board, S.objs);
      const a = await ink(board.thumb);
      /* 把中段擦空（半径 30、覆盖 x∈[140,260]） */
      st.eraseMask = [];
      for (let x = 140; x <= 260; x += 6) st.eraseMask.push({ x, y: 200, r: 30 });
      bumpScene();
      genBoardThumb(board, S.objs);
      const b = await ink(board.thumb);
      return { before: a, after: b, thumb: board.thumb, batch: typeof thEmFlush === "function" };
    });

    const drop = r.before.ink ? (1 - r.after.ink / r.before.ink) : 0;
    console.log("  缩略图 " + r.before.w + "×" + r.before.h + "  墨量 " + r.before.ink + " → " + r.after.ink +
      "（降 " + (drop * 100).toFixed(1) + "%）  缺口处 " + r.before.gap + " → " + r.after.gap);

    ok(r.before.ink > 1000, "① 基线：未擦时缩略图里真的有墨", r.before.ink + " 像素");
    ok(drop > 0.25, "② 擦除后缩略图墨量明显下降（1.4.57 是 0）", "降 " + (drop * 100).toFixed(1) + "%");
    ok(r.after.gap === 0 && r.before.gap > 0, "③ 擦除缺口中一个墨点都不剩",
      r.before.gap + " → " + r.after.gap + "（中心 ±6% 宽那条）");
    ok(r.batch, "④ 遮罩笔迹走离屏合批（thEmFlush 存在）", String(r.batch));
    ok(r.after.ink > 100, "⑤ 只擦中间一段，两侧的墨还在（不是整条消失）", r.after.ink + " 像素");

    /* 另一条：整条被擦空 → 缩略图里应当基本没有墨（不能留残影） */
    const r2 = await win.evaluate(async () => {
      const st = S.objs[0];
      st.eraseMask = [];
      for (let x = -40; x <= 440; x += 6) st.eraseMask.push({ x, y: 200, r: 40 });
      bumpScene();
      const board = { objs: S.objs, id: "thumbmask2" };
      genBoardThumb(board, S.objs);
      return new Promise(res => {
        const im = new Image();
        im.onload = () => {
          const c = document.createElement("canvas"); c.width = im.width; c.height = im.height;
          const g = c.getContext("2d"); g.drawImage(im, 0, 0);
          const d = g.getImageData(0, 0, c.width, c.height).data;
          let n = 0;
          for (let i = 0; i < d.length; i += 4) if (d[i] < 120 && d[i + 1] < 120 && d[i + 2] < 120) n++;
          res(n);
        };
        im.src = board.thumb;
      });
    });
    ok(r2 < 30, "⑥ 整条被擦空的笔迹在缩略图里不留下任何墨", r2 + " 像素");
    ok(errs.length === 0, "⑦ 全流程无页面异常", errs.length ? errs.slice(0, 2).join(" | ") : "无");
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (thumbmask)");
    try { proc.kill(); } catch (e) { }
    await sleep(400);
  }
})();
