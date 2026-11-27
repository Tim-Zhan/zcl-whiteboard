/* check-persist-roundtrip.js —— 保存→重开 往返回归（1.4.56）
   事故：IndexedDB 主存储用的 `serBoardReplacer` 只过滤 SNAP_SKIP、不过滤 SER_RUNTIME，
        `_p2d`(Path2D) 被写成 `{}`，而 `_p2dD===o.d` 仍成立 → `ctx.fill({})` 抛 TypeError
        被吞 → 导入的 SVG 图元重启后全部不显示（框选还在）。实测往返后红像素 12720→0。
   本套断言：
     ① svgpath：往返前后画布逐像素一致
     ② svgpath：序列化文本里不含 `_p2d/_p2dD/_inkOl/_ssegs` 等运行时字段
     ③ stroke（带 eraseMask）：往返后遮罩圆盘数量/坐标一致，画面逐像素一致
     ④ image：`.whiteboard` 口径（serReplacer 保留 dataUrl）往返后仍能画出
     ⑤ `_em0` / `_thumbData` 不落盘
   用法：node verify/check-persist-roundtrip.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9681);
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
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-rt-" + process.pid + "-" + Date.now())], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded"); await sleep(2600);
    await win.evaluate(() => { try { newBoard(); } catch (e) { } });
    await sleep(700);
    await win.evaluate(() => { try { resize(); } catch (e) { } });

    /* ---------- ①② svgpath ---------- */
    const r1 = await win.evaluate(() => {
      const sig = () => {
        const d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data;
        let s = 0; for (let i = 0; i < d.length; i += 4) s = (s * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) >>> 0;
        return s;
      };
      S.pan = { x: 0, y: 0 }; S.zoom = 1;
      S.objs = [{ type: "svgpath", d: "M 20 20 L 180 20 L 180 180 Z", m: [1, 0, 0, 1, 0, 0], w: 200, h: 200, fill: "#ff0000", z: 1 }];
      bumpScene(); draw();
      const before = sig();
      const json = JSON.stringify(S.objs[0], serBoardReplacer);
      const parsed = JSON.parse(json);
      const leaked = ["_p2d", "_p2dD", "_inkOl", "_inkKey", "_inkPath", "_ssegs", "_emBox", "_em0", "_thumbData"].filter(k => json.indexOf('"' + k + '"') >= 0);
      S.objs = [parsed]; bumpScene(); draw();
      return { before, after: sig(), leaked, bytes: json.length };
    });
    ok(r1.before !== 0, "① svgpath 往返前确实画出来了", "sig=" + r1.before);
    ok(r1.after === r1.before, "① svgpath 往返后画面逐像素一致", r1.before + " → " + r1.after);
    ok(r1.leaked.length === 0, "② 序列化不含运行时字段", r1.leaked.length ? r1.leaked.join(",") : "干净");

    /* ---------- ③ 带 eraseMask 的 stroke ---------- */
    const r2 = await win.evaluate(() => {
      const sig = () => {
        const d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data;
        let s = 0; for (let i = 0; i < d.length; i += 4) s = (s * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7) >>> 0;
        return s;
      };
      const pts = []; for (let i = 0; i < 24; i++) pts.push({ x: 40 + i * 10, y: 120 + Math.sin(i / 3) * 12, p: 0.6 });
      S.pan = { x: 0, y: 0 }; S.zoom = 1;
      S.objs = [{
        type: "stroke", points: pts, color: "#1f1f1f", width: 4, opacity: 1, z: 1,
        pressureMode: true,
        eraseMask: [{ x: 140, y: 120, r: 6 }, { x: 180, y: 122, r: 6 }],
        _em0: [{ x: 1, y: 1, r: 1 }], _thumbData: "data:image/png;base64,AAAA",
      }];
      bumpScene(); draw();
      const before = sig();
      const json = JSON.stringify(S.objs[0], serBoardReplacer);
      const parsed = JSON.parse(json);
      const leaked = ["_em0", "_thumbData"].filter(k => json.indexOf('"' + k + '"') >= 0);
      S.objs = [parsed]; bumpScene(); draw();
      const m = parsed.eraseMask || [];
      return {
        before, after: sig(), leaked,
        maskN: m.length,
        mask0: m[0] ? { x: Math.round(m[0].x), y: Math.round(m[0].y), r: Math.round(m[0].r) } : null,
      };
    });
    ok(r2.maskN === 2, "③ 往返后遮罩圆盘数量不变", r2.maskN);
    ok(r2.mask0 && r2.mask0.x === 140 && r2.mask0.y === 120 && r2.mask0.r === 6, "③ 遮罩坐标不变", JSON.stringify(r2.mask0));
    ok(r2.after === r2.before, "③ 带遮罩的笔画往返后逐像素一致", r2.before + " → " + r2.after);
    ok(r2.leaked.length === 0, "⑤ _em0/_thumbData 不落盘", r2.leaked.length ? r2.leaked.join(",") : "干净");

    /* ---------- ④ image（.whiteboard 口径） ---------- */
    const r3 = await win.evaluate(async () => {
      const c = document.createElement("canvas"); c.width = 120; c.height = 80;
      const x = c.getContext("2d"); x.fillStyle = "#1560d0"; x.fillRect(0, 0, 120, 80);
      const dataUrl = c.toDataURL("image/png");
      S.pan = { x: 0, y: 0 }; S.zoom = 1;
      const o = { type: "image", x: 30, y: 30, w: 120, h: 80, dataUrl, z: 1, protected: true };
      S.objs = [o]; bumpScene(); draw();
      await new Promise(r => setTimeout(r, 250));
      const cnt = () => {
        const d = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data;
        let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] < 90 && d[i + 2] > 150 && d[i + 3] > 100) n++;
        return n;
      };
      const before = cnt();
      const json = JSON.stringify(o, serReplacer);
      S.objs = [JSON.parse(json)];
      const o2 = S.objs[0];
      if (typeof ensureImg === "function") ensureImg(o2);
      bumpScene(); draw();
      await new Promise(r => setTimeout(r, 350));
      draw();
      return { before, after: cnt(), hasDataUrl: typeof o2.dataUrl === "string" && o2.dataUrl.length > 100 };
    });
    ok(r3.before > 3000, "④ 图片往返前已画出", "px=" + r3.before);
    ok(r3.hasDataUrl, "④ 往返后 dataUrl 仍在");
    ok(r3.after === r3.before, "④ 图片往返后逐像素一致", r3.before + " → " + r3.after);
  } catch (e) {
    fail++;
    console.log("  FAIL 脚本异常  [" + (e && e.message || e) + "]");
  } finally {
    console.log("");
    console.log("__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (persist-roundtrip)");
    try { proc.kill(); } catch (e) { }
    await sleep(400);
  }
})();
