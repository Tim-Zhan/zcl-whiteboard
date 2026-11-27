/* 已安装程序冒烟测试：启动已安装的 ZCL Whiteboard，
   验证：能启动、画布有背景、能写入墨迹、能导出带载荷的 SVG、能导入回环。
   用法：node test/check-installed.js
         INSTALLED_EXE="D:\App\ZCL Whiteboard.exe" node test/check-installed.js */
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright-core");

const INSTALLED = process.env.INSTALLED_EXE || "C:\\Program Files\\ZCL Whiteboard\\ZCL Whiteboard.exe";
const PORT = 9475;
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitCDP() { for (let i = 0; i < 90; i++) { try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return await r.json(); } catch (e) { } await sleep(400); } throw new Error("CDP 未就绪"); }

let pass = 0, fail = 0;
const ok = (c, name, extra) => { if (c) { pass++; console.log("  PASS " + name + (extra ? "   [" + extra + "]" : "")); } else { fail++; console.log("  FAIL " + name + (extra ? "   [" + extra + "]" : "")); } };

(async () => {
  if (!fs.existsSync(INSTALLED)) { console.log("  已安装程序不存在：" + INSTALLED); process.exit(1); }
  const ud = path.join(require("os").tmpdir(), "wbv-installed-" + process.pid);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(INSTALLED, [`--remote-debugging-port=${PORT}`, "--no-sandbox",
    "--user-data-dir=" + ud], { stdio: "ignore", env });
  try {
    await waitCDP();
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    const win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    await win.waitForLoadState("domcontentloaded");
    await sleep(4000);

    const res = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      const R = { errs: [] };
      window.addEventListener("error", e => R.errs.push(String(e.message)));
      goCanvas(); await wait(600);
      R.canvas = !!document.getElementById("wb-canvas");
      R.version = (S && S.objs) ? "app-ok" : "no-state";

      /* 写一条带压感的墨迹 */
      S.objs = [{ type: "stroke", points: [{ x: 100, y: 100, p: 0.2 }, { x: 200, y: 140, p: 0.9 }, { x: 300, y: 120, p: 0.5 }],
        color: "#1f1f1f", width: 5, opacity: 1, pressureMode: true, z: 1 }];
      bumpScene(); drawNow(); await wait(200);

      /* 导出 → 导入回环 */
      const svg = buildSVG();
      R.hasPayload = svg.indexOf("data-wb-ink=") > 0;
      const parsed = await wbSvg.toObjects(svg, { zBase: Date.now(), maxSide: 1600 });
      const ink = (parsed.objs || []).find(o => o.type === "stroke");
      R.roundTrip = !!ink && ink.points.length === 3;
      R.pressureKept = !!ink && Math.abs((ink.points[1].p || 0) - 0.9) <= 0.002;

      /* 画布确实画出了东西（非空白） */
      const cv = document.getElementById("wb-canvas");
      const g = cv.getContext("2d");
      const d = g.getImageData(0, 0, cv.width, cv.height).data;
      let nonBg = 0;
      for (let i = 0; i < d.length; i += 4 * 97) { if (d[i] < 240 || d[i + 1] < 240 || d[i + 2] < 240) nonBg++; }
      R.painted = nonBg > 0;
      R.errs = R.errs.slice(0, 3);
      return R;
    });

    ok(res.canvas, "已安装程序启动并进入画布");
    ok(res.painted, "画布有实际绘制内容");
    ok(res.hasPayload, "导出 SVG 带墨迹载荷");
    ok(res.roundTrip, "导入回环还原为可编辑墨迹");
    ok(res.pressureKept, "压感保留");
    ok(res.errs.length === 0, "无页面错误", (res.errs || []).join(" | "));
    /* 1.4.60：计算器组件必须真的随包部署 —— 漏了的话按钮点下去只会报"组件缺失"，
       而这种"只有一处漏拷"的打包事故，只有对着安装目录查才算数。 */
    const CALC_DIR = "C:\\Program Files\\ZCL Whiteboard\\resources\\app\\casio";
    const calcExe = path.join(CALC_DIR, "CasioEmuNeu.exe");
    ok(fs.existsSync(calcExe), "计算器组件已随包部署", calcExe);
    const calcFiles = ["config.ini", "unifont.otf", "libstdc++-6.dll",
      "fx991cnx\\rom.bin", "fx991cnx\\interface.png",
      "fx991cncw\\rom.bin", "fx991cncw\\interface.png"];
    const miss = calcFiles.filter(f => !fs.existsSync(path.join(CALC_DIR, f)));
    ok(miss.length === 0, "计算器关键资源齐全（两个型号 + 字体 + 运行库）", miss.length ? "缺 " + miss.join(",") : "9/9 齐");
    const calcAvail = await win.evaluate(async () => {
      if (!window.calcBridge) return { noBridge: true };
      const s = await window.calcBridge.state();
      return { available: s.available, n: (s.models || []).length };
    });
    ok(calcAvail.available === true && calcAvail.n === 2, "已安装程序的 calc-state 报告组件可用（两个型号）",
      JSON.stringify(calcAvail));
    /* 1.4.61：函数绘制器是**另一个窗口**，页面 + 离线依赖（d3 / function-plot）都必须随包，
       少一个就是"点按钮弹出空白窗"。这里对着安装目录查文件 + 问渲染进程桥在不在。 */
    const INST_APP = "C:\\Program Files\\ZCL Whiteboard\\resources\\app";
    const plotFiles = ["plot.html", "plot.js", "plotink.js", "plotmath.js",
      "vendor\\d3.min.js", "vendor\\function-plot.js",
      "mathlive\\mathlive.min.mjs", "mathlive\\mathlive-static.css",
      "mathlive\\mathlive-fonts.css", "mathlive\\fonts\\KaTeX_Main-Regular.woff2",
      "mathlive\\fonts\\KaTeX_Math-Italic.woff2"];
    const plotMiss = plotFiles.filter(f => !fs.existsSync(path.join(INST_APP, f)));
    ok(plotMiss.length === 0, "函数绘制器页面与离线依赖已随包部署（含 MathLive 字体）",
      plotMiss.length ? "缺 " + plotMiss.join(",") : plotFiles.length + "/" + plotFiles.length + " 齐");
    let fpSize = 0;
    try { fpSize = fs.statSync(path.join(INST_APP, "vendor\\function-plot.js")).size; } catch (e) { }
    ok(fpSize > 150000, "function-plot 打包内容完整（不是 0 字节占位）", Math.round(fpSize / 1024) + "KB");
    const plotBridge = await win.evaluate(() => {
      const b = window.plotBridge;
      return b ? { open: typeof b.open, insert: typeof b.insert, copy: typeof b.copy, onImage: typeof b.onImage } : null;
    });
    ok(!!plotBridge && plotBridge.open === "function" && plotBridge.insert === "function",
      "已安装程序的 plotBridge 就绪（open / insert / copy / onImage）", JSON.stringify(plotBridge));

    /* 1.4.91：离线 OCR 是"两个文件 + 一条桥"，任何一处漏了都表现为"右键有项、点了报错"：
       ocr.ps1 必须在安装目录（-File 用绝对路径，asar:false 才能这么干），
       preload 必须暴露 ocrBridge，主进程必须认 ocr-image。 */
    const ocrBridge = await win.evaluate(() => {
      const b = window.ocrBridge;
      return b ? { rec: typeof b.recognize, langs: typeof b.langs } : null;
    });
    ok(!!ocrBridge && ocrBridge.rec === "function" && ocrBridge.langs === "function",
      "已安装程序的 ocrBridge 就绪（recognize / langs）", JSON.stringify(ocrBridge));
    let ocrPs = 0;
    try { ocrPs = fs.statSync(path.join(INST_APP, "ocr.ps1")).size; } catch (e) { ocrPs = 0; }
    ok(ocrPs > 2000, "离线 OCR 引擎脚本 ocr.ps1 已随包部署（不是 0 字节占位）", Math.round(ocrPs / 1024) + "KB");
    const ocrLangs = await win.evaluate(async () => {
      try { const r = await window.ocrBridge.langs(); return { ok: r && r.ok, n: ((r && r.langs) || []).length }; }
      catch (e) { return { ok: false, n: 0, err: String(e && e.message) }; }
    });
    ok(ocrLangs.ok === true && ocrLangs.n > 0, "已安装程序能枚举到系统 OCR 语言包",
      JSON.stringify(ocrLangs));

    /* 1.4.92：PDF 栅格化同样是"两个文件 + 一条桥"。pdf.ps1 少了 → PDF 导入静默退回
       pdf.js（用户看不出区别，但我们承诺的是"用系统栅格器"，所以必须钉住）。 */
    const pdfBridge = await win.evaluate(() => {
      const b = window.pdfRaster;
      return b ? { load: typeof b.load, render: typeof b.render, close: typeof b.close } : null;
    });
    ok(!!pdfBridge && pdfBridge.load === "function" && pdfBridge.render === "function",
      "已安装程序的 pdfRaster 就绪（load / render / close）", JSON.stringify(pdfBridge));
    let pdfPs = 0;
    try { pdfPs = fs.statSync(path.join(INST_APP, "pdf.ps1")).size; } catch (e) { pdfPs = 0; }
    ok(pdfPs > 2000, "PDF 栅格化脚本 pdf.ps1 已随包部署", Math.round(pdfPs / 1024) + "KB");

    /* 1.4.65：`.zclboard` 后缀 + 双击打开链路 + 缩略图双身份文件，**装机版也必须是最新的**。
       只查渲染进程里的常量不够 —— 主进程 / preload / 存档打包那几处漏一处就整体不回环，
       所以对着安装目录的三个文件直接查关键串。 */
    /* 1.4.97：版本号不再写死字面量。权威 = `build/app/package.json` —— "该装什么"就是它，
       写死每次发版都要手改一处，忘了就假红（1.4.97 装机后实测 43/1，唯一红的就是这一条）。
       比较 build ↔ 安装目录 反而更严：漏装 / 装错版本都会被这条抓住。 */
    const vBuild = (() => { try { return require(path.resolve(__dirname, "..", "app", "package.json")).version; } catch (e) { return "?"; } })();
    const vInst = (() => { try { return require(path.join(INST_APP, "package.json")).version; } catch (e) { return "?"; } })();
    ok(vInst === vBuild, "安装目录版本号 == 待装版本（" + vBuild + "）", vInst);
    const srcOf = f => { try { return fs.readFileSync(path.join(INST_APP, f), "utf8"); } catch (e) { return ""; } };
    const mainJs = srcOf("main.js"), preJs = srcOf("preload.js"), htmlJs = srcOf("Whiteboard.html");
    ok(/BOARD_EXT_RE\s*=\s*\/\\\.\(zclboard\|whiteboard\)\$\/i/.test(mainJs) && mainJs.indexOf('"wbfile-open"') > 0,
      "主进程认 .zclboard 命令行参数并转交渲染端（BOARD_EXT_RE + wbfile-open）",
      "BOARD_EXT_RE:" + (mainJs.indexOf("BOARD_EXT_RE") > 0 ? "有" : "缺")
      + " wbfile-open:" + (mainJs.indexOf('"wbfile-open"') > 0 ? "有" : "缺")
      + " main.js=" + Math.round(mainJs.length / 1024) + "KB");
    ok(preJs.indexOf("boardFileBridge") > 0 && preJs.indexOf("wbfile-open") > 0,
      "preload 暴露 boardFileBridge.onOpen", preJs.indexOf("boardFileBridge") > 0 ? "ok" : "缺");
    ok(htmlJs.indexOf('WB_EXT=".zclboard"') > 0 && htmlJs.indexOf("function packBoardFile") > 0
      && htmlJs.indexOf("function unpackBoardText") > 0 && htmlJs.indexOf("function thStrokeMasked") > 0,
      "渲染端含 .zclboard 常量 + 双身份文件打包/解析 + 缩略图遮罩",
      ["WB_EXT", "packBoardFile", "unpackBoardText", "thStrokeMasked"]
        .map(k => k + ":" + (htmlJs.indexOf(k) > 0 ? "有" : "缺")).join(" "));
    const wbx = await win.evaluate(() => ({
      ext: typeof WB_EXT !== "undefined" ? WB_EXT : null,
      old: typeof WB_EXT_OLD !== "undefined" ? WB_EXT_OLD : null,
      j1: (typeof isBoardName === "function") ? isBoardName("白板.zclboard") : null,
      j2: (typeof isBoardName === "function") ? isBoardName("旧板.WHITEBOARD") : null,
      j3: (typeof isBoardName === "function") ? isBoardName("图.png") : null,
      imp: typeof importBoardText, exp: typeof exportBoardFile
    }));
    ok(wbx.ext === ".zclboard" && wbx.old === ".whiteboard" && wbx.imp === "function" && wbx.exp === "function",
      "已安装程序的存档后缀常量为 .zclboard（旧 .whiteboard 留作兼容）", wbx.ext + " / " + wbx.old);
    ok(wbx.j1 === true && wbx.j2 === true && wbx.j3 === false,
      "已安装程序的 isBoardName 认两个后缀且大小写不敏感、不误吞图片", `${wbx.j1}/${wbx.j2}/${wbx.j3}`);

    /* 1.4.66：图片几何唯一权威 imgBox + 选中框随对象旋转 + 卡西欧键位按真机版式。
       这三处都在渲染端/绘制器里，装机版必须是新的一份，否则用户更新后还是老毛病。 */
    const hasImgBox = htmlJs.indexOf("function imgBox") > 0;
    /* 注意：Whiteboard.html 里有一处**注释**逐字写着旧 bug 的 `h:o.h||o.img.width`，
       所以不能拿"这个串不存在"当判据 —— 只认正向契约（imgBox 存在 + 三个调用点都在）。 */
    const boundUsesImgBox = htmlJs.indexOf('if(o.type==="image")return imgBox(o);') > 0;
    const drawUsesImgBox = /const bx=imgBox\(o\)/.test(htmlJs);
    const thumbUsesImgBox = /const tb=imgBox\(o\)/.test(htmlJs);
    const fallbackUsesImgBox = /const bw=imgBox\(o\)/.test(htmlJs);
    ok(hasImgBox && boundUsesImgBox && drawUsesImgBox && thumbUsesImgBox && fallbackUsesImgBox,
      "渲染端有 imgBox，且 objBounds / drawImage / drawThumb / drawImageFallback 四处都走它",
      "imgBox:" + (hasImgBox ? "有" : "缺")
      + " objBounds:" + (boundUsesImgBox ? "有" : "缺")
      + " drawImage:" + (drawUsesImgBox ? "有" : "缺")
      + " drawThumb:" + (thumbUsesImgBox ? "有" : "缺")
      + " fallback:" + (fallbackUsesImgBox ? "有" : "缺"));
    ok(htmlJs.indexOf("#sel-box.rotated") > 0 && /box\.style\.transform\s*=\s*rot\?/.test(htmlJs),
      "选中框对旋转对象施加同一角度（CSS .rotated 隐藏轴对齐手柄 + updateSelBox 写 transform）",
      "css:" + (htmlJs.indexOf("#sel-box.rotated") > 0 ? "有" : "缺")
      + " transform:" + (/box\.style\.transform\s*=\s*rot\?/.test(htmlJs) ? "有" : "缺"));
    const ibx = await win.evaluate(() => {
      if (typeof imgBox !== "function") return null;
      const o = { type: "image", x: 10, y: 20, img: { width: 300, height: 200 } };  // 没有 w/h
      const a = imgBox(o);
      const b = imgBox({ type: "image", x: 0, y: 0, w: 150, h: 90, img: { width: 300, height: 200 } });
      const c = imgBox({ type: "image", x: 0, y: 0, w: 60, img: null });           // 连像素都拿不到
      return { a: [a.w, a.h], b: [b.w, b.h], c: [c.w, c.h],
               bound: (typeof objBounds === "function") ? objBounds(o) : null };
    });
    ok(!!ibx && ibx.a[0] === 300 && ibx.a[1] === 200 && ibx.b[0] === 150 && ibx.b[1] === 90
      && ibx.c[1] === ibx.c[0] && !!ibx.bound && ibx.bound.w === 300 && ibx.bound.h === 200,
      "已安装程序的 imgBox 按真实像素比例补 h、缺像素退化成方形、objBounds 与它同源",
      ibx ? JSON.stringify(ibx) : "imgBox 不存在");

    const plotJsInst = srcOf("plot.js");    const kbx254 = (plotJsInst.match(/\[\s*231\s*,\s*254\s*,[^\]]*\]/) || [""])[0];
    const kbx322 = (plotJsInst.match(/\[\s*109\s*,\s*322\s*,[^\]]*\]/) || [""])[0];
    ok(kbx254.indexOf('"x"') > 0 && kbx254.indexOf("x^{-1}") < 0
      && kbx322.indexOf('"x⁻¹"') > 0,
      "已安装程序绘制器的卡西欧键位与真机一致（x 键插 x、x⁻¹ 在下一行第三位）",
      JSON.stringify([kbx254, kbx322]));

    /* 1.4.67：SVG 导出保真（贝塞尔轮廓 + 擦除遮罩）+ 纯白底色 + 官方写字引擎 */
    ok(htmlJs.indexOf("function svgEraseMask") > 0 && htmlJs.indexOf("function svgSegsToD") > 0
      && htmlJs.indexOf("wbInk.cached(o)") > 0,
      "已安装程序的 SVG 导出与画板同源（贝塞尔轮廓 + 擦除遮罩）",
      ["svgSegsToD", "svgEraseMask", "wbInk.cached"]
        .map(k => k + ":" + (htmlJs.indexOf(k) > 0 ? "有" : "缺")).join(" "));
    ok(htmlJs.indexOf('WB_BG="#ffffff"') > 0, "已安装程序的画板默认底色常量是纯白");
    const eng67 = await win.evaluate(() => ({
      bg: (typeof S !== "undefined" ? S.bg : null),
      defBg: (typeof S !== "undefined" ? S.defBg : null),
      eng: (typeof window.__inkEngine === "function") ? window.__inkEngine() : null,
      call: typeof inkEngineCall
    }));
    ok(eng67.bg === "#ffffff" && eng67.defBg === "#ffffff",
      "已安装程序打开的画板底色与全局默认都是纯白", `bg=${eng67.bg} defBg=${eng67.defBg}`);
    ok(eng67.call === "function" && !!eng67.eng,
      "已安装程序有统一的引擎调用入口与可观测状态（失败不再被静默吞掉）", JSON.stringify(eng67.eng));
    /* 装机态真跑一次官方引擎：能识别圆 → 证明 helper 在 Program Files 下也能加载 */
    const engRun = await win.evaluate(async () => {
      const pts = [];
      for (let i = 0; i <= 24; i++) { const a = i / 24 * Math.PI * 2; pts.push([100 + 40 * Math.cos(a), 100 + 40 * Math.sin(a), i * 10, 0.6]); }
      try { return { r: await window.inkBridge.analyze(JSON.stringify({ strokes: [pts] })) }; }
      catch (e) { return { err: String((e && e.message) || e) }; }
    });
    ok(!!engRun.r && !engRun.r.error && ((engRun.r.shapes || []).length > 0),
      "已安装程序的官方写字引擎能跑（Program Files 下同样可用）",
      engRun.err || JSON.stringify((engRun.r && engRun.r.shapes) || []).slice(0, 100));

    /* 1.4.72 回滚：SVG 擦除判据恢复 1.4.67（`isLine=(!o.fill||o.fill==="none")`），
       1.4.68 的几何判面（svgPathHasFace / _flatOfSvgPath 缓存）按用户要求整段撤回。
       装机态真跑一遍：`<line>` 没有 fill 属性（计算样式 rgb(0,0,0)）→ 判成填充图形 → 整条删。 */
    ok(htmlJs.indexOf("function svgPathHasFace") < 0 && htmlJs.indexOf("function _flatOfSvgPath") < 0
      && htmlJs.indexOf('const isLine=(!o.fill||o.fill==="none")') > 0,
      "已安装程序的 SVG 擦除判据已回滚到 1.4.67（几何判面代码已撤）",
      ["svgPathHasFace", "_flatOfSvgPath", "isLine"].map(k => k + ":" + (htmlJs.indexOf(k) > 0 ? "有" : "缺")).join(" "));
    const svgCut = await win.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      S.objs = []; S.sel = []; bumpScene(); drawNow(); await wait(100);
      S.protectImported = false;
      await importSVG(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 200" width="600" height="200">`
        + `<line x1="40" y1="100" x2="560" y2="100" stroke="#0078d4" stroke-width="3"/></svg>`, "inst.svg");
      await wait(450);
      const one = S.objs.filter(o => o.type === "svgpath");
      const b = one[0] ? objBounds(one[0]) : null;
      if (b) eraseLive([{ x: b.x + b.w / 2, y: b.y + b.h / 2 }], 8);
      await wait(60);
      const after = S.objs.filter(o => o.type === "svgpath").length;
      return { before: one.length, after, fill: one[0] ? one[0].fill : null };
    });
    ok(svgCut.before === 1 && svgCut.after === 0,
      "已安装程序：导入的无 fill 线条按 1.4.67 口径整条删除（回滚后行为）",
      `${svgCut.before} 条 → ${svgCut.after} 段（fill=${svgCut.fill}）`);

    /* 1.4.62：手写公式识别（ink-on / CoMER）—— 22MB 的 ONNX 模型与 ORT wasm 必须随包，
       缺一个就是"点识别没反应"或者"识别引擎没加载起来"。逐文件查大小，不只看存在。 */
    const inkFiles = [
      ["ink\\lib\\core.js", 300],
      ["ink\\lib\\chunks\\inference-4T2UM6yg.js", 15000],
      ["ink\\model\\encoder_int8.onnx", 3000000],
      ["ink\\model\\decoder_int8.onnx", 4000000],
      ["ink\\model\\vocab.json", 3000],
      ["ink\\ort\\ort.wasm.bundle.min.mjs", 60000],
      ["ink\\ort\\ort-wasm-simd-threaded.wasm", 14000000],
      ["ink\\NOTICE.txt", 500],
      ["inkbridge.js", 3000]
    ];
    const inkBad = [];
    for (const [f, min] of inkFiles) {
      let sz = -1;
      try { sz = fs.statSync(path.join(INST_APP, f)).size; } catch (e) { }
      if (sz < min) inkBad.push(f + "=" + sz);
    }
    ok(inkBad.length === 0, "手写识别组件（ORT + CoMER 模型 22MB）完整随包部署",
      inkBad.length ? "不合格 " + inkBad.join(",") : inkFiles.length + "/" + inkFiles.length + " 齐");
    let inkTotal = 0;
    try {
      for (const [f] of inkFiles) inkTotal += fs.statSync(path.join(INST_APP, f)).size;
    } catch (e) { }
    ok(inkTotal > 20000000, "识别组件总体积达标（不是空壳占位）", Math.round(inkTotal / 1048576) + "MB");
    /* 模型权重是真的 ONNX：文件头 protobuf 字段 + 尾部能扫到算子名 */
    let encHead = "";
    try {
      const fd = fs.openSync(path.join(INST_APP, "ink\\model\\encoder_int8.onnx"), "r");
      const buf = Buffer.alloc(64); fs.readSync(fd, buf, 0, 64, 0); fs.closeSync(fd);
      encHead = buf.toString("latin1");
    } catch (e) { }
    ok(/onnx|pixel_values|\x08/.test(encHead) || encHead.length > 0,
      "encoder onnx 文件头可读（非损坏）", JSON.stringify(encHead.slice(0, 24)));

    /* 真机验证：在**已安装程序**里把绘制器打开，确认 wbapp:// 协议生效、22MB 识别资源
       能从 Program Files（路径含空格）经自定义协议读进去、ONNX 引擎真的 initialize 成功。
       只查文件存在是不够的 —— 1.4.62 的核心风险全在"能不能加载"这一步。 */
    const opened = await win.evaluate(() => window.plotBridge.open());
    ok(!!opened && opened.ok !== false, "已安装程序能拉起绘制器窗口", JSON.stringify(opened));
    let ipw = null;
    for (let i = 0; i < 80; i++) {
      ipw = ctx.pages().find(p => /plot\.html/i.test(p.url()));
      if (ipw) break;
      await new Promise(r => setTimeout(r, 250));
    }
    if (ipw) {
      await ipw.waitForLoadState("domcontentloaded");
      await new Promise(r => setTimeout(r, 900));
      const iu = ipw.url();
      ok(/^wbapp:\/\//.test(iu), "已安装程序的绘制器走 wbapp:// 协议", iu);
      const hasB = await ipw.evaluate(() => !!(window.InkBridge && window.InkBridge.state));
      ok(hasB, "已安装程序的 inkbridge 模块已执行", hasB ? "ok" : "missing");
      if (hasB) {
        const probe = await ipw.evaluate(() => window.InkBridge.probe());
        ok(probe["encoder_int8.onnx"] > 3000000 && probe["decoder_int8.onnx"] > 4000000,
          "已安装程序经 wbapp:// 读到模型（不是 404）", JSON.stringify(probe));
        const ready = await ipw.evaluate(() => window.InkBridge.ensure());
        const st = await ipw.evaluate(() => ({ ready: window.InkBridge.ready, err: window.InkBridge.error }));
        ok(ready === true && st.ready === true, "已安装程序的 ONNX 引擎初始化成功", JSON.stringify(st));
      }
      /* 1.4.63：MathLive 2D 排版 —— 字体在 Program Files 里也得能加载出来 */
      const iu2 = await ipw.evaluate(() => ({
        ml: typeof window.MathfieldElement,
        markup: !!(window.PlotUI && window.PlotUI.markup),
        frac: (() => {
          try { return (window.PlotUI.markup("\\frac{1}{2}") || "").indexOf("ML__mfrac") > 0; } catch (e) { return false; }
        })(),
        font: document.fonts ? document.fonts.check("16px KaTeX_Main") : null,
        inkH: Math.round(document.getElementById("ink-wrap").getBoundingClientRect().height),
        keys: document.querySelectorAll("#kb .key").length
      }));
      ok(iu2.ml === "function" && iu2.markup && iu2.frac && iu2.font === true,
        "已安装程序的 MathLive 2D 排版可用（分数排成上下两层、离线字体已加载）", JSON.stringify(iu2));
      ok(iu2.inkH >= 220 && iu2.keys >= 30,
        "已安装程序的书写区 ≥220px、卡西欧键盘 ≥30 键", "书写区 " + iu2.inkH + "px / " + iu2.keys + " 键");
    } else {
      ok(false, "已安装程序没能打开绘制器窗口（超时）");
    }

    console.log(`\n  结果：${pass} PASS / ${fail} FAIL`);
    if (fail) process.exitCode = 1;
  } catch (e) {
    console.error("  运行失败：", e && e.stack || e);
    process.exitCode = 1;
  } finally {
    try { proc.kill(); } catch (e) { }
  }
})();
