/* check-wbfile.js —— .zclboard 白板文件导入/导出（1.4.35 加回，1.4.65 改后缀 + 加缩略图前缀）
   用户要求：「一是导入 .whiteboard 文件并支持编辑，二是导出为 .whiteboard 文件，
   并确保导入导出格式与保存格式一致。确保导出的文件导入后是可编辑的」
   断言：
     ① 三个入口函数都在（exportBoardFile / importBoardFile / importBoardText）
     ② 导出文本是 JSON，fmt / v / app / savedAt / board 齐备
     ③ 导出的对象数与板上一致；笔画的点数 / 压感 / 笔宽 / 颜色 / 锥化原样
     ④ 导出文本不含任何运行时字段（img / imgLoaded / Path2D 缓存 / _inkPath）
     ⑤ 图片对象保留 dataUrl（单文件自包含），且不含 thumb（纯展示缓存不写入）
     ⑥ 导入到当前会话 → 新建一块板，对象数一致
     ⑦ 导入后笔画仍是 type:"stroke"，点数与压感逐点一致（不是被栅格化）
     ⑧ 导入后能用指针拖动画布上的笔画（真的可编辑）
     ⑨ 导入后画得出来（像素）
     ⑩ 导入后的图片可见（像素）
     ⑪ 同一个文件重复导入 = 覆盖刷新，不新增板
     ⑫ JSON 坏 / fmt 不对 → 不建板，给出可读原因
     ⑬ 导入的板确实落盘（loadBoardsFromIdb 读得回来）
     ⑭ 导出对话框有 .whiteboard 选项
     ⑮ 画廊卡片右键菜单有"导出白板文件"
     ⑯ 命令面板有"导出为白板文件"
   用法：node verify/check-wbfile.js */
const { spawn } = require("child_process");
const path = require("path");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
/* ⚠ 端口必须避开 9762：WorkBuddy 的 sandbox-cli 代理长期 LISTEN 在 9762，
   在它上面 fetch 127.0.0.1:9762 永远拿不到 `{webSocketDebuggerUrl}` ⇒
   `waitCDP()` 空等 36s 抛「CDP 未就绪」⇒ 本套在没有产品问题的情况下假红。
   换成 9764（与本机代理端口区间错开），断言一条没改。 */
const PORT = Number(process.env.PORT || 9764);
const UD = path.join(require("os").tmpdir(), "wbv-wbfile-" + process.pid + "-" + Date.now());
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() {
  for (let i = 0; i < 90; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { }
    await sleep(400);
  }
  throw new Error("CDP 未就绪");
}

let pass = 0, fail = 0;
const ok = (c, n, extra) => {
  if (c) { pass++; console.log("  PASS " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
  else { fail++; console.log("  FAIL " + n + (extra !== undefined ? "   [" + extra + "]" : "")); }
};

const PREP = async () => {
  const wait = ms => new Promise(r => setTimeout(r, ms));
  window.__dl = null;
  window.download = (text, fname, mime) => { window.__dl = { text: String(text), fname: fname, mime: mime }; };
  window.__mkImg = (w, h) => {
    const c = document.createElement("canvas"); c.width = w || 160; c.height = h || 160;
    const x = c.getContext("2d"); x.fillStyle = "#cc00cc"; x.fillRect(0, 0, c.width, c.height);
    return c.toDataURL("image/png");
  };
  window.__cntMag = () => {
    const d = ctx.getImageData(0, 0, cv.width, cv.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > 150 && d[i + 1] < 120 && d[i + 2] > 150) n++;
    return n;
  };

  newBoard("导出源");
  S.zoom = 1; S.pan = { x: 0, y: 0 };
  /* 一条带压感的笔画（点少但压感是逐点的，用来验证"可编辑"而不是被压成折线） */
  const pts = [];
  for (let i = 0; i < 24; i++) pts.push({ x: 80 + i * 12, y: 120 + Math.sin(i / 3) * 20, p: 0.2 + (i % 5) * 0.15 });
  S.objs.push({ type: "stroke", points: pts, color: "#1f1f1f", width: 3.5, opacity: 1, z: 1000, pressureMode: true });
  S.objs.push({ type: "shape", kind: "rect", x: 420, y: 260, w: 160, h: 100, color: "#0078d7", width: 2, lineStyle: 0, z: 1001 });
  S.objs.push({ type: "text", x: 80, y: 300, w: 220, h: 40, text: "白板文件测试", size: 28, color: "#1f1f1f", z: 1002 });
  const im = new Image();
  const io = { type: "image", x: 600, y: 60, w: 160, h: 160, dataUrl: __mkImg(), img: im, imgLoaded: false, z: 999 };
  im.onload = () => { io.imgLoaded = true; };
  im.src = io.dataUrl;
  S.objs.push(io);
  S.history = []; S.histIdx = -1; pushHist();
  _forceFull = true; draw();
  await wait(500);
  return { objs: S.objs.length };
};

const EXPORT = async () => {
  /* 1.4.72：打包是异步的（缩略图解码 → Deflate → 拼 TIFF），必须 await 完再取 download */
  window.__dl = null;
  await exportBoardFile();
  await new Promise(r => setTimeout(r, 300));
  const d = window.__dl;
  if (!d) return { err: "download 未被调用" };
  const out = { fname: d.fname, mime: d.mime };
  /* 1.4.72 起导出的是 [TIFF 缩略图][JSON]（资源管理器能出预览，且不会被微信当图片）。
     纯 JSON 只在"缩略图不可用"时才出现 —— 那种情况也要能测。 */
  const m = /^data:application\/octet-stream;base64,([A-Za-z0-9+/=]+)$/.exec(d.text);
  if (m) {
    const u = b64ToBytes(m[1]);
    out.packed = true;
    out.b64 = m[1];
    out.size = u.length;
    out.magic = Array.from(u.subarray(0, 4)).map(b => ("0" + b.toString(16)).slice(-2)).join(" ");
    out.text = unpackBoardText(u);
  } else {
    out.packed = false;
    out.b64 = btoa(unescape(encodeURIComponent(d.text)));
    out.text = d.text;
  }
  out.len = out.text.length;
  try { out.json = JSON.parse(out.text); } catch (e) { return Object.assign(out, { err: "JSON 解析失败：" + e.message }); }
  return out;
};

const IMPORT = async ([b64, name]) => {
  const before = S.boards.length;
  const f = new File([b64ToBytes(b64)], name || "case.zclboard", { type: "application/octet-stream" });
  importBoardFile(f);
  /* FileReader 是异步的 */
  for (let i = 0; i < 60; i++) {
    await new Promise(r => setTimeout(r, 60));
    if (S.boards.length !== before) break;
    if (i > 4 && S.boards.length === before) break;
  }
  await new Promise(r => setTimeout(r, 500));
  return { before, after: S.boards.length, cur: S.boardId, objs: S.objs.length, name: S.boardName };
};

const EDIT = async () => {
  /* 真拖一刀：选中工具 → 在笔画起点按下 → 右移 40 → 抬起，看 points 是否整体位移 */
  const st = S.objs.find(o => o && o.type === "stroke");
  if (!st) return { err: "没有笔画" };
  const p0 = { x: st.points[0].x, y: st.points[0].y };
  setTool("select");
  const holder = document.getElementById("canvas-holder");
  const scr = p => ({ x: p.x * S.zoom + S.pan.x, y: p.y * S.zoom + S.pan.y });
  const a = scr(p0);
  const fire = (type, x, y) => holder.dispatchEvent(new PointerEvent(type, {
    pointerId: 711, pointerType: "mouse", clientX: x, clientY: y, bubbles: true, cancelable: true,
    isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons: 1
  }));
  fire("pointerdown", a.x, a.y);
  for (let k = 1; k <= 8; k++) { fire("pointermove", a.x + k * 5, a.y); await new Promise(r => setTimeout(r, 12)); }
  fire("pointerup", a.x + 40, a.y);
  await new Promise(r => setTimeout(r, 300));
  return { dx: +(st.points[0].x - p0.x).toFixed(1), dy: +(st.points[0].y - p0.y).toFixed(1), sel: S.sel.length };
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
    await sleep(2600);

    /* ① 入口函数 */
    const ent = await win.evaluate(() => ({
      exp: typeof exportBoardFile, imp: typeof importBoardFile, txt: typeof importBoardText,
      ext: typeof WB_EXT !== "undefined" ? WB_EXT : null, fmt: typeof WB_FMT !== "undefined" ? WB_FMT : null
    }));
    ok(ent.exp === "function" && ent.imp === "function" && ent.txt === "function",
      "① 导出/导入/解析三个入口都存在", `${ent.exp}/${ent.imp}/${ent.txt}`);

    const prep = await win.evaluate(PREP);
    const ex = await win.evaluate(EXPORT);

    ok(!ex.err && ex.json && ex.json.fmt === "zcl-whiteboard" && ex.json.v === 1 && ex.json.app && ex.json.savedAt && ex.json.board,
      "② 导出是合法 JSON，fmt/v/app/savedAt/board 齐备", ex.err || `${ex.json.fmt} v${ex.json.v} app${ex.json.app} ${ex.len}B`);
    ok(ex.fname && /\.zclboard$/.test(ex.fname), "②b 文件名以 .zclboard 结尾", ex.fname);

    const b0 = ex.json.board;
    const st0 = b0.objs.find(o => o.type === "stroke");
    const srcStroke = (await win.evaluate(() => {
      const o = S.objs.find(x => x.type === "stroke");
      return { n: o.points.length, p: o.points.map(q => q.p), w: o.width, c: o.color };
    }));
    ok(b0.objs.length === prep.objs, "③ 导出的对象数与板上一致", `${b0.objs.length}/${prep.objs}`);
    ok(st0 && st0.points.length === srcStroke.n && st0.points.every((q, i) => Math.abs((q.p == null ? 0 : q.p) - srcStroke.p[i]) < 1e-9),
      "③b 笔画点数与逐点压感原样保留", `${st0 ? st0.points.length : 0} 点`);
    ok(st0 && st0.width === srcStroke.w && st0.color === srcStroke.c && st0.type === "stroke",
      "③c 笔宽/颜色/type 原样（仍是可编辑墨迹）", st0 ? `w=${st0.width} ${st0.color}` : "-");

    const raw = ex.text;
    ok(!/"imgLoaded"|"_inkPath"|"_p2d"|"_live"|"imgError"/.test(raw) && !/"img":\{/.test(raw),
      "④ 导出文本不含运行时字段（img / imgLoaded / Path2D 缓存）");
    const imObj = b0.objs.find(o => o.type === "image");
    ok(imObj && typeof imObj.dataUrl === "string" && imObj.dataUrl.indexOf("data:image") === 0,
      "⑤ 图片以 dataUrl 内联（单文件自包含）", imObj ? imObj.dataUrl.length + " 字符" : "-");
    /* 1.4.65：缩略图必须写进存档（资源管理器预览要用），且必须是一张真图片 */
    ok(typeof ex.json.thumb === "string" && /^data:image\/(jpeg|png);base64,/.test(ex.json.thumb),
      "⑤b 存档内联了画廊缩略图（data:image）", (ex.json.thumb || "").length + " 字符");
    /* 1.4.72：容器从 [JPEG][JSON] 换成 [TIFF][JSON] ——
       TIFF 头（49 49 2A 00）同样能被 Windows 照片缩略图处理器解码（资源管理器能出预览），
       但不属于微信/QQ 的图片识别签名，于是会被当普通文件转发（旧 JPEG 头会被当图片，只发缩略图）。 */
    ok(ex.packed === true && /^49 49 2a 00/.test(ex.magic),
      "⑤c 文件以 TIFF 魔数开头（可出缩略图 + 不会被聊天软件当图片）", "magic=" + ex.magic + " size=" + ex.size);
    ok(!/^(ff d8 ff|89 50 4e 47|47 49 46 38|42 4d)/.test(ex.magic),
      "⑤d 文件头不再是常见图片签名（否则微信只会转发缩略图）", "magic=" + ex.magic);
    ok(ex.size > ex.len,
      "⑤e TIFF 前缀 + JSON 都真的在文件里（不是只有一半）", ex.size + "B = 图 + " + ex.len + "B JSON");

    /* ⑥-⑩ 导入并验证可编辑 */
    const im1 = await win.evaluate(IMPORT, [ex.b64, "往返.zclboard"]);
    ok(im1.after === im1.before + 1 && im1.objs === prep.objs,
      "⑥ 导入 → 新建一块板且对象数一致", `${im1.before}→${im1.after}，对象 ${im1.objs}`);

    const st1 = await win.evaluate(() => {
      const o = S.objs.find(x => x && x.type === "stroke");
      return o ? { type: o.type, n: o.points.length, p: o.points.map(q => q.p), w: o.width, hasImg: !!S.objs.find(x => x.type === "image") } : null;
    });
    ok(st1 && st1.type === "stroke" && st1.n === st0.points.length
      && st1.p.every((v, i) => Math.abs((v == null ? 0 : v) - (st0.points[i].p == null ? 0 : st0.points[i].p)) < 1e-9),
      "⑦ 导入后笔画仍是逐点可编辑的 stroke（没被栅格化/抽样）", st1 ? `${st1.n} 点` : "-");
    ok(st1 && st1.hasImg, "⑦b 导入后图片对象也在板上");

    const ed = await win.evaluate(EDIT);
    ok(ed.dx != null && Math.abs(ed.dx - 40) <= 6 && Math.abs(ed.dy) <= 6,
      "⑧ 导入的笔画能用指针拖动（真的可编辑）", ed.err || `Δ=${ed.dx},${ed.dy}`);

    const px = await win.evaluate(async () => {
      setTool("pointer"); await new Promise(r => setTimeout(r, 120));
      _forceFull = true; draw(); await new Promise(r => setTimeout(r, 260));
      return { mag: __cntMag() };
    });
    ok(px.mag > 5000, "⑨/⑩ 导入后内容画得出来（含图片像素）", `${px.mag} 个图片像素`);

    /* ⑪ 重复导入同一文件 = 覆盖刷新 */
    const im2 = await win.evaluate(IMPORT, [ex.b64, "往返.zclboard"]);
    const dup = await win.evaluate(() => S.boards.filter(b => b && b.srcWb).length);
    ok(im2.after === im1.after && dup === 1, "⑪ 同一文件重复导入 = 覆盖刷新，不新增板", `板数 ${im2.after}，导入板 ${dup}`);

    /* ⑪b 旧格式兼容：纯 JSON + .whiteboard 后缀仍然能导入（用户以前存的东西不能打不开） */
    const legacyJson = JSON.stringify(ex.json);
    const b64Old = btoa(unescape(encodeURIComponent(legacyJson)));
    const im3 = await win.evaluate(IMPORT, [b64Old, "旧的.whiteboard"]);
    const dup2 = await win.evaluate(() => S.boards.filter(b => b && b.srcWb).length);
    ok(im3.after === im1.after && dup2 === 1, "⑪b 旧的纯 JSON .whiteboard 仍能导入（后缀兼容）",
      `板数 ${im3.after}，导入板 ${dup2}`);

    /* ⑫ 坏文件不建板 */
    const bad = await win.evaluate(async (pairs) => {
      const out = [];
      for (const [txt, name] of pairs) {
        const n0 = S.boards.length;
        const r = importBoardText(txt, name);
        await new Promise(r2 => setTimeout(r2, 200));
        out.push({ ret: r, n0: n0, n1: S.boards.length });
      }
      return out;
    }, [["{ not json", "坏.json"], [JSON.stringify({ fmt: "other", board: { objs: [] } }), "错格式.whiteboard"], [JSON.stringify({ fmt: "zcl-whiteboard", board: { objs: "x" } }), "缺objs.whiteboard"]]);
    ok(bad.every(x => x.ret === false && x.n1 === x.n0), "⑫ 坏文件/错格式不建空板且返回失败", bad.map(x => x.ret).join(","));

    /* ⑬ 落盘验证 */
    const persisted = await win.evaluate(async () => {
      saveAll(true);
      await new Promise(r => setTimeout(r, 900));
      const list = await loadBoardsFromIdb();
      const hit = list.find(b => b && b.srcWb);
      return { n: list.length, found: !!hit, objs: hit ? (hit.objs || []).length : -1 };
    });
    ok(persisted.found && persisted.objs === prep.objs, "⑬ 导入的板确实落盘（loadBoardsFromIdb 读得回）", `共 ${persisted.n} 块，导入板 ${persisted.objs} 对象`);

    /* ⑭-⑯ 入口可见性 */
    const ui = await win.evaluate(() => ({
      opt: !!document.querySelector('#exp-fmt option[value="wb"]'),
      card: !!document.querySelector('#board-ctx .mi[data-a="b-export-wb"]'),
      more: !!document.querySelector('#more-menu .mi[data-a="export-wb"]'),
      cmd: (typeof CMDS !== "undefined") ? CMDS.filter(c => /zclboard|白板文件/.test(c.t)).length : -1,
      accept: (document.querySelector("#hidden-open") || {}).accept || ""
    }));
    ok(ui.opt, "⑭ 导出对话框有 .zclboard 格式选项");
    ok(ui.card && ui.more, "⑮ 画廊右键 + 更多菜单都有导出白板文件", `card=${ui.card} more=${ui.more}`);
    ok(ui.cmd >= 2, "⑯ 命令面板至少两条白板文件条目", `${ui.cmd} 条`);
    ok(/\.zclboard/.test(ui.accept), "⑯b 打开文件对话框接受 .zclboard", ui.accept);
    ok(/\.whiteboard/.test(ui.accept), "⑯c 同时保留 .whiteboard（旧存档要能选到）", ui.accept);

    /* 1.4.67：分享到微信只发出缩略图 —— 根因是注册表把 .zclboard 声明成 image/jpeg，
       任何按 MIME 判定的程序（微信就是）都当图片处理，文件本体丢失。
       缩略图链路靠 PerceivedType + ProgID 上的 ShellEx，与 Content Type 无关，
       所以要求：Content Type 必须是私有 MIME，且 PerceivedType / ShellEx 一条不少。
       （reg.exe 被本机策略拉黑，读不到运行时注册表 —— 这里对**打包源**加硬约束，
         装出来的注册表由这两个文件生成，改一个都跑不过。） */
    const fs = require("fs");
    const nshPath = path.join(BUILD, "installer-assoc.nsh");
    const ps1Path = path.join(BUILD, "register-fileassoc.ps1");
    const nsh = fs.existsSync(nshPath) ? fs.readFileSync(nshPath, "utf8") : "";
    const ps1 = fs.existsSync(ps1Path) ? fs.readFileSync(ps1Path, "utf8") : "";
    const ctOf = s => { const m = s.match(/"Content Type"\s+"([^"]+)"/); return m ? m[1] : ""; };
    const nshCt = ctOf(nsh), ps1Ct = ctOf(ps1);
    ok(nshCt && nshCt !== "image/jpeg" && !/^image\//i.test(nshCt)
      && ps1Ct && ps1Ct !== "image/jpeg" && !/^image\//i.test(ps1Ct),
      "⑰ 关联脚本没有把 .zclboard 声明成 image/*（否则拖进微信只会发缩略图）",
      `nsh=${nshCt || "缺"} ps1=${ps1Ct || "缺"}`);
    ok(/PerceivedType"\s+"image"/.test(nsh) && /PerceivedType"\s+"image"/.test(ps1),
      "⑰b 仍然声明 PerceivedType=image（资源管理器缩略图靠它）");
    ok(/\{e357fccd-a995-4576-b01f-234630154e96\}/i.test(nsh) && /\{C7657C4A-9F68-40fa-A4DF-96BC08EB3551\}/i.test(nsh)
      && /ShellEx/i.test(ps1),
      "⑰c 缩略图处理器仍挂在 ProgID 的 ShellEx 上（去掉就没有预览图）");

    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail}`);
  } catch (e) {
    console.log("EXCEPTION " + e.message + "\n" + (e.stack || ""));
    console.log(`\n__WB_RESULT__ pass=${pass} fail=${fail + 1}`);
  } finally {
    try { await browser?.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
  }
})();
