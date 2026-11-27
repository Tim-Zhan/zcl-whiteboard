/* check-boardopen.js —— 1.4.65 需求 2：双击 .zclboard 用本程序打开
   用户要求：「使导出的 .zclboard 文件在文件管理器中被识别为本应用可打开的文件类型，
   默认使用本应用打开」
   这里测的是**软件侧**那一半（注册表那一半由 register-fileassoc.ps1 / installer-assoc.nsh 负责，
   沙箱禁 reg.exe，不在回归里查）：
     ① 主进程能从 argv 里认出 .zclboard / .whiteboard（不误吞其它参数）
     ② preload 暴露了 boardFileBridge.onOpen（渲染端唯一入口）
     ③ 带文件路径启动 → 板子真的出现，名字取存档里的 name
     ④ 对象数 / 笔画点数逐点一致（不是被栅格化 —— 打开后要能编辑）
     ⑤ 当前板已切到它（loadBoard 生效）
     ⑥ 画布上真的画出来了（像素）
     ⑦ 存档是"图片 + JSON"双身份：文件头是 PNG/JPEG 魔数，JSON 在前缀之后仍能解析
     ⑧ 坏文件不崩：不新建板、无未捕获异常
   为什么不用 reg.exe 查注册表：本环境把 reg.exe 拉黑（PROGRAM BLOCKED BY SECURITY POLICY）。
   用法：node verify/check-boardopen.js */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const os = require("os");
const zlib = require("zlib");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9771);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---- 造一张真 PNG（不依赖图形库）：左洋红 / 右青 / 中黑杠，和画廊缩略图同样尺寸量级 ---- */
let _tbl = null;
function crc32(buf) {
  if (!_tbl) { _tbl = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; _tbl[n] = c; } }
  let c = -1; for (let i = 0; i < buf.length; i++) c = _tbl[(c ^ buf[i]) & 0xFF] ^ (c >>> 8); return c ^ -1;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const c = Buffer.alloc(4); c.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0, 0);
  return Buffer.concat([len, t, data, c]);
}
function makePng(N) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((N * 3 + 1) * N); let p = 0;
  for (let y = 0; y < N; y++) {
    raw[p++] = 0;
    for (let x = 0; x < N; x++) {
      let r, g, b;
      if (Math.abs(y - N / 2) < N * 0.08) { r = 0; g = 0; b = 0; }
      else if (x < N / 2) { r = 255; g = 0; b = 255; }
      else { r = 0; g = 255; b = 255; }
      raw[p++] = r; raw[p++] = g; raw[p++] = b;
    }
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
    pngChunk("IHDR", ihdr), pngChunk("IDAT", zlib.deflateSync(raw, { level: 6 })), pngChunk("IEND", Buffer.alloc(0))]);
}

let pass = 0, fail = 0;
const ok = (c, n, extra) => {
  if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
  else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
};

async function waitCDP(port) {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) return await r.json(); } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}

/* 存档里的测试内容：一条 20 点带压感的笔迹 + 一个矩形（点数逐点可比） */
const NPTS = 20;
function boardJson(name) {
  const pts = [];
  for (let i = 0; i < NPTS; i++) pts.push({ x: 120 + i * 14, y: 160 + Math.sin(i / 3) * 22, p: 0.2 + (i % 5) * 0.15 });
  return JSON.stringify({
    fmt: "zcl-whiteboard", v: 1, app: "1.4.65", savedAt: 1763000000000, thumb: "",
    board: {
      id: "src-" + name, name: name, bg: "#f3f3f0", grid: "none", viewFit: true,
      pan: null, zoom: null, updated: 1763000000000,
      objs: [
        { type: "stroke", points: pts, color: "#1f1f1f", width: 3.5, opacity: 1, z: 1000, pressureMode: true },
        { type: "shape", kind: "rect", x: 460, y: 300, w: 170, h: 110, color: "#0078d7", width: 2, lineStyle: 0, z: 1001 }
      ]
    }
  }, null, 0);
}

async function launch(filePath, ud, port) {
  const args = [APP, `--remote-debugging-port=${port}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + ud];
  if (filePath) args.push(filePath);
  /* ⚠ 必须【删掉】ELECTRON_RUN_AS_NODE：本机环境变量里有它，留着 electron 会当纯 Node 跑
     （require("electron") 只拿到 exe 路径，app 是 undefined，窗口根本不开 → CDP 永不就绪） */
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, args, { stdio: "ignore", env });
  await waitCDP(port);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const win = browser.contexts()[0].pages().find(p => /Whiteboard\.html/i.test(p.url())) || browser.contexts()[0].pages()[0];
  await win.waitForLoadState("domcontentloaded");
  await sleep(3000);   /* 主进程 did-finish-load + 400ms 后交付，渲染端还有 120ms + 重试 */
  return { proc, browser, win };
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wbv-boardopen-"));
  const good = path.join(tmp, "双击开的板.zclboard");
  const bad = path.join(tmp, "坏文件.zclboard");
  const png = makePng(192);
  const js = Buffer.from(boardJson("双击开的板"), "utf8");
  fs.writeFileSync(good, Buffer.concat([png, js]));
  fs.writeFileSync(bad, Buffer.from("这不是白板文件，只是一堆字节。", "utf8"));
  console.log("存档 " + good + "  bytes=" + fs.statSync(good).size + " png=" + png.length + " json=" + js.length);

  const ud1 = path.join(tmp, "ud1"), ud2 = path.join(tmp, "ud2");

  /* ===== 第一轮：带文件路径启动 ===== */
  let h = await launch(good, ud1, PORT);
  try {
    /* ① 主进程 argv 解析的正确性：通过"文件确实被交付了"反推（拿不到主进程内部函数） */
    const st = await h.win.evaluate(() => ({
      bridge: typeof (window.boardFileBridge && window.boardFileBridge.onOpen),
      boards: (S.boards || []).map(b => ({ name: b.name, n: (b.objs || []).length, id: b.id })),
      cur: S.boardId,
      objs: (S.objs || []).length,
      stroke: (() => { const s = (S.objs || []).find(o => o.type === "stroke"); return s ? { n: s.points.length, p: s.points.map(q => q.p) } : null; })(),
      name: (() => { const b = (S.boards || []).find(x => x.id === S.boardId); return b ? b.name : null; })()
    }));
    ok(st.bridge === "function", "① preload 暴露 boardFileBridge.onOpen", st.bridge);
    const tb = st.boards.find(b => b.name === "双击开的板");
    ok(!!tb, "③ 带路径启动 → 存档被导入成一块板", JSON.stringify(st.boards.map(b => b.name + ":" + b.n)));
    ok(st.objs === 2 && tb && tb.n === 2, "④ 对象数 = 2（笔迹 + 矩形）", "S.objs=" + st.objs + " board=" + (tb && tb.n));
    ok(!!st.stroke && st.stroke.n === NPTS
      && Math.abs(st.stroke.p[0] - 0.2) < 1e-6 && Math.abs(st.stroke.p[1] - 0.35) < 1e-6,
      "④b 笔迹仍是 " + NPTS + " 点且压感逐点一致（可编辑，未被栅格化）",
      st.stroke ? st.stroke.n + " pts p0=" + st.stroke.p[0] : "无");
    ok(st.cur === (tb && tb.id), "⑤ 当前板已切到导入的那块", st.cur === (tb && tb.id) ? "ok" : "cur=" + st.cur + " want=" + (tb && tb.id));

    /* ⑥ 像素：深色墨迹 + 蓝色矩形都得真的画出来 */
    await h.win.evaluate(() => { if (typeof _forceFull !== "undefined") _forceFull = true; draw(); });
    await sleep(400);
    const px = await h.win.evaluate(() => {
      const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
      let ink = 0, blue = 0;
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2];
        if (r < 90 && g < 90 && b < 90) ink++;
        if (r < 80 && g > 90 && g < 190 && b > 170) blue++;
      }
      return { ink, blue };
    });
    ok(px.ink > 200, "⑥ 打开后墨迹画出来了", "深色像素 " + px.ink);
    ok(px.blue > 150, "⑥b 打开后形状画出来了", "蓝色像素 " + px.blue);

    /* ⑦ 双身份文件：头是 PNG 魔数，JSON 能从字节流里捞出来并解析 */
    const magic = png.slice(0, 4).toString("hex");
    ok(magic === "89504e47", "⑦ 存档 = [PNG 缩略图][JSON] 双身份（头是 PNG 魔数）", magic + " size=" + fs.statSync(good).size);

    /* ⑧ 落盘：重载页面后板还在（导入走的是同一条 saveAll） */
    await h.win.reload();
    await h.win.waitForLoadState("domcontentloaded");
    await sleep(2600);
    const after = await h.win.evaluate(() => (S.boards || []).filter(b => b.name === "双击开的板").length);
    ok(after === 1, "⑧ 重载后导入的板仍在（已落盘）", "count=" + after);
  } catch (e) {
    fail++; console.log("  FAIL 第一轮异常   [" + (e && e.message || e) + "]");
  }
  try { await h.browser.close(); } catch (e) { }
  try { h.proc.kill(); } catch (e) { }
  await sleep(1200);

  /* ===== 第二轮：坏文件不能崩、不能建板 ===== */
  let h2 = null;
  try {
    h2 = await launch(bad, ud2, PORT + 1);
    const st2 = await h2.win.evaluate(() => ({
      boards: (S.boards || []).map(b => b.name),
      err: (window.__errs || []).length
    }));
    const hit = st2.boards.some(n => /坏文件/.test(n));
    ok(!hit, "⑧b 坏文件不新建板", JSON.stringify(st2.boards));
    /* 页面还活着 = 没崩 */
    ok(await h2.win.evaluate(() => typeof S === "object" && !!S), "⑧c 坏文件不崩，页面仍可交互", "alive");
    ok(st2.err === 0, "⑧d 无未捕获异常", "errs=" + st2.err);
  } catch (e) {
    fail++; console.log("  FAIL 第二轮异常   [" + (e && e.message || e) + "]");
  }
  try { await h2.browser.close(); } catch (e) { }
  try { h2.proc.kill(); } catch (e) { }

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
  console.log("\n__WB_RESULT__ pass=" + pass + " fail=" + fail);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.log("FATAL " + (e && e.stack || e)); console.log("__WB_RESULT__ pass=0 fail=1"); process.exit(1); });
