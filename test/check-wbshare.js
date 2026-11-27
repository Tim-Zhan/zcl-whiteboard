/* `.zclboard` 单一导出出口 + 缩略图 + 可分享（1.4.72）
   背景（用户三条要求）：
     ① 缩略图和分享都要保留，不许二选一；
     ② 原有的"另一个导出入口"删掉，只留一个；
     ③ 回滚 SVG 相关逻辑后，导出链路不能跟着坏。

   本套钉死四件事（全部是可观察事实，不看注释）：
     A 导出面板只有一个 `.zclboard` 选项（旧的 wb-share 已删除）；
     B 导出字节的**头部**是 TIFF（49 49 2A 00）—— 既能出缩略图，又不属于
       微信/QQ 认的图片签名（JPEG/PNG/GIF/BMP/WebP 都不许出现）；
     C 系统（Shell 缩略图处理器）真的能从这个文件解出图 —— 用 `_thumbof.js` 实测；
     D 尾部 JSON 完整：能被 `unpackBoardText` 取出、能被 `importBoardText` 还原。

   用法：node verify/check-wbshare.js */
const { spawn, spawnSync } = require("child_process");
const path = require("path");
const net = require("net");
const os = require("os");
const fs = require("fs");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
let PORT = Number(process.env.PORT || 0);
function freePort(start) {
  return new Promise(res => {
    let p = start, n = 0;
    const tryOne = () => {
      const s = net.createServer();
      s.once("error", () => { try { s.close(); } catch (e) { } p++; n++; if (n > 40) res(start); else tryOne(); });
      s.listen(p, "127.0.0.1", () => { s.close(); res(p); });
    };
    tryOne();
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  if (!PORT) PORT = await freePort(9490);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding",
    "--user-data-dir=" + path.join(os.tmpdir(), "wbv-wbshare-" + process.pid)], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(3500);

    /* ---------- A 面板只有一个导出选项 ---------- */
    const panel = await win.evaluate(() => {
      const sel = document.querySelector("#exp-fmt") || document.querySelector("select");
      const opts = sel ? Array.from(sel.options).map(o => o.value) : [];
      return { opts, hasShare: opts.indexOf("wb-share") >= 0, hasWb: opts.indexOf("wb") >= 0 };
    });
    ok(panel.hasWb && !panel.hasShare, "A 导出面板只剩一个白板文件选项（旧分享版入口已删）", JSON.stringify(panel.opts));

    /* ---------- 造一块小板并导出 ---------- */
    const exp = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.objs = []; S.sel = [];
      const mk = (pts, color) => {
        S.objs.push({
          id: "s" + Math.random().toString(36).slice(2), type: "stroke", color: color || "#1f1f1f",
          base: 4, points: pts.map(p => ({ x: p[0], y: p[1], p: 0.7 })), z: Date.now()
        });
      };
      const line = (y) => { const a = []; for (let i = 0; i < 40; i++) a.push([120 + i * 14, y + Math.sin(i / 4) * 12]); return a; };
      mk(line(200), "#1f1f1f"); mk(line(320), "#0c34fa"); mk(line(440), "#d13438");
      /* 新档案里可能一块板都没有（欢迎页）——导出要求"当前板有内容"，先自己建一块 */
      if (!S.boardId || !S.boards.find(x => x.id === S.boardId)) {
        const id = "share-" + Date.now();
        S.boards.push({ id: id, name: "shareprobe", objs: S.objs, updated: Date.now(), thumb: null, bg: "#ffffff", grid: "none" });
        S.boardId = id;
      }
      bumpScene(); drawNow(); await wait(300);

      /* 拦 download()：所有导出最终都走它（contextBridge 对象是冻结的，不能改 saveFileBridge） */
      const got = {};
      const _dl = window.download;
      window.download = (text, fname, mime) => { got.last = { text: String(text), name: fname, mime: mime }; };
      const bb = S.boards.find(x => x.id === S.boardId);
      if (bb) { bb.objs = S.objs; bb.name = "shareprobe"; }
      let err = null;
      const t0 = Date.now();
      try { await exportBoardFile(); } catch (e) { err = String((e && e.stack) || e); }
      await wait(1200);
      window.download = _dl;
      const d = got.last || {};
      const b64 = d.text && d.text.indexOf("base64,") > 0 ? d.text.split("base64,")[1] : "";
      /* 前 8 字节 + 尾部 JSON 是否可取出 */
      const u8 = (() => { const s = atob(b64 || ""); const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; })();
      const head = Array.from(u8.slice(0, 4)).map(b => b.toString(16).padStart(2, "0")).join(" ");
      let back = null, backN = -1;
      try { back = unpackBoardText(u8); const j = JSON.parse(back); backN = (j.board.objs || []).length; } catch (e) { back = "ERR " + e.message; }
      const bb2 = S.boards.find(x => x.id === S.boardId);
      return { head, b64len: b64.length, name: d.name || "", mime: d.mime || "", n: S.objs.length, backN, b64,
               err, ms: Date.now() - t0, boards: S.boards.length, bid: !!S.boardId,
               bObjs: bb2 ? (bb2.objs || []).length : -1, thumbLen: bb2 && bb2.thumb ? bb2.thumb.length : 0 };
    });

    console.log("  诊断：" + JSON.stringify({ err: exp.err, ms: exp.ms, boards: exp.boards, bid: exp.bid, bObjs: exp.bObjs, thumb: exp.thumbLen, b64: exp.b64len }));
    ok(/^49 49 2a 00$/.test(exp.head), "B 文件头是 TIFF（49 49 2a 00）", "head=" + exp.head);
    ok(!/^(ff d8 ff|89 50 4e 47|47 49 46|42 4d)/.test(exp.head),
      "B 头不是 JPEG/PNG/GIF/BMP（否则微信只转发缩略图）", "head=" + exp.head);
    ok(/\.zclboard$/i.test(exp.name), "B 文件名仍是 .zclboard", exp.name);
    ok(exp.backN === exp.n && exp.n >= 3, "D 尾部 JSON 完整可解析（对象数一致）", `${exp.n} → ${exp.backN}`);

    /* ---------- C 系统缩略图（写盘后用 Shell 实测） ---------- */
    const dir = path.join(os.tmpdir(), "wbv-share-" + process.pid);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "shareprobe.zclboard");
    fs.writeFileSync(file, Buffer.from(exp.b64, "base64"));
    /* ⚠ 必须传清理过的 env：本机 shell 里带着 ELECTRON_RUN_AS_NODE=1，
       否则 electron 会退化成纯 node 跑（require("electron") 只是个路径字符串），
       探针会以"app 未定义"崩掉 —— 看起来像缩略图失败，其实是启动方式错了。 */
    const th = spawnSync(ELEC, [path.join(__dirname, "_thumbof.js"), file], { encoding: "utf8", timeout: 90000, env: env });
    const thOut = String(th.stdout || "") + String(th.stderr || "");
    const m = /THUMB ok (\d+)x(\d+)/.exec(thOut);
    ok(!!m, "C 资源管理器真的能出缩略图（Shell 缩略图处理器实测）", (m ? m[1] + "x" + m[2] : thOut.trim().slice(0, 120)) || "无输出");
    ok(!!m && Number(m[1]) >= 32 && Number(m[2]) >= 16, "C 缩略图有实际尺寸（不是占位图）", m ? m[1] + "x" + m[2] : "-");

    /* ---------- D 再导入 ---------- */
    const imp = await win.evaluate(async (b64) => {
      const u8 = (() => { const s = atob(b64); const a = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) a[i] = s.charCodeAt(i); return a; })();
      const txt = unpackBoardText(u8);
      const before = S.boards.length;
      const okImp = importBoardText(txt, "shareprobe.zclboard");
      await new Promise(r => setTimeout(r, 200));
      const b = S.boards[S.boards.length - 1];
      return { okImp, added: S.boards.length - before, objs: b ? (b.objs || []).length : -1 };
    }, exp.b64);
    ok(imp.okImp === true && imp.objs >= 3, "D 导出文件能被自己再导入（工程本体可用）", `added=${imp.added} objs=${imp.objs}`);

    /* 收尾：文件大小合理性（TIFF 不该把文件撑大一个量级） */
    const size = fs.statSync(file).size;
    ok(size > 1000 && size < exp.b64.length * 0.75 * 4 + 200000, "B 文件体积合理（TIFF 缩略图没有失控）", size + "B");

    console.log(`\n  结果：${pass} PASS / ${fail} FAIL`);
    console.log(`__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (e) {
    console.log("  异常：" + ((e && e.stack) || e));
  } finally {
    try { proc.kill(); } catch (e) { }
    await sleep(300);
    process.exit(fail ? 1 : 0);
  }
})();
