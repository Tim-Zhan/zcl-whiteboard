/* check-plot.js —— 函数绘制器（1.4.61 新增）
   用户诉求（原话）：
     ·「在计算器旁增加一个按钮，集成开源项目 function-plot」
     ·「打开绘制器后给我一块区域书写公式，而不是在白板中识别」
     ·「我是需要渲染器渲染出来的图是单独一个窗口坐标轴可以缩放，而不是直接固定嵌在我白板里，
        并且需要可以缩放渲染图大小，并截屏为图片导入到画布上（可以用剪切板实现）」
     ·「若绘制器界面为英文，请改为中文」

   本套钉住：按钮布局 → 独立窗口 → 离线依赖真的加载 → 坐标轴缩放/平移/复位 →
   数学键盘 → 表达式清洗 → 中文报错且不污染列表 → 导出 PNG 尺寸 → 插入白板 →
   复制到剪贴板 → 手写识别四个基准形状 → 设置开关 + 持久化 → 无页面异常。
   用法：node verify/check-plot.js */
const { spawn } = require("child_process");
const path = require("path"), os = require("os");
const { chromium } = require("playwright-core");

const BUILD = path.resolve(__dirname, "..");
const APP = process.env.APP_DIR || path.join(BUILD, "app");
const ELEC = path.join(BUILD, "node_modules", "electron", "dist", "electron.exe");
const PORT = Number(process.env.PORT || 9773);
const UD = path.join(os.tmpdir(), "wbv-plot-" + process.pid + "-" + Date.now());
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

(async () => {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const proc = spawn(ELEC, [APP, `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu-sandbox",
    "--force-device-scale-factor=1", "--wb-welcome=off", "--user-data-dir=" + UD], { stdio: "ignore", env });
  let browser, win, pw;
  const errs = [], perrs = [];
  try {
    await waitCDP();
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`);
    const ctx = browser.contexts()[0];
    win = ctx.pages().find(p => /Whiteboard\.html/i.test(p.url())) || ctx.pages()[0];
    win.on("pageerror", e => errs.push(String((e && e.message) || e)));
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);
    /* 必须先进画布页：右下角三块按钮都挂在画布页容器里，停在列表页 rect 全 0 */
    await win.evaluate(async () => { goCanvas(); await new Promise(r => setTimeout(r, 700)); });
    const page = await win.evaluate(() => S.page);
    await ok(page === "canvas", "⓪ 已进入画布页", "page=" + page);

    /* ① 按钮布局 */
    const lay = await win.evaluate(() => {
      const b = document.querySelector("#plot-bar"), c = document.querySelector("#calc-bar");
      const n = document.querySelector("#cnav-bar");
      if (!b || !c || !n) return null;
      const rb = b.getBoundingClientRect(), rc = c.getBoundingClientRect(), rn = n.getBoundingClientRect();
      return {
        disp: getComputedStyle(b).display,
        bRight: Math.round(rb.right), bLeft: Math.round(rb.left),
        cLeft: Math.round(rc.left), nLeft: Math.round(rn.left),
        sameBottom: Math.abs(rb.bottom - rc.bottom) < 2
      };
    });
    await ok(!!lay && lay.disp !== "none", "①a 函数绘制器按钮默认显示", lay ? "display=" + lay.disp : "缺失");
    await ok(!!lay && lay.bRight <= lay.cLeft + 1, "①b 绘制器按钮不压住计算器按钮",
      lay ? "绘制器 right=" + lay.bRight + " / 计算器 left=" + lay.cLeft : "缺失");
    await ok(!!lay && lay.bRight <= lay.nLeft + 1, "①c 绘制器按钮整块排在内容导航左边",
      lay ? "绘制器 right=" + lay.bRight + " / 内容导航 left=" + lay.nLeft : "缺失");

    /* ② 独立窗口 */
    const opened = await win.evaluate(() => window.plotBridge.open());
    await ok(!!(opened && opened.ok), "②a plot-open 返回 ok", JSON.stringify(opened));
    for (let i = 0; i < 60; i++) {
      pw = ctx.pages().find(p => /plot\.html/i.test(p.url()));
      if (pw) break;
      await sleep(200);
    }
    if (!pw) { ok(false, "②b 绘制器是独立窗口（新页面 plot.html）", "没出现"); throw new Error("no plot window"); }
    pw.on("pageerror", e => perrs.push(String((e && e.message) || e)));
    await pw.waitForLoadState("domcontentloaded");
    await sleep(1200);
    await ok(/plot\.html/i.test(pw.url()) && pw !== win, "②b 绘制器是独立窗口（新页面 plot.html）", pw.url().split("/").pop());

    /* ③ 离线依赖 */
    const dep = await pw.evaluate(() => ({
      fp: typeof window.functionPlot, d3: typeof window.d3,
      title: document.title
    }));
    await ok(dep.fp === "function" && dep.d3 === "object", "③ d3 + function-plot 离线加载成功（不打 CDN）",
      "functionPlot=" + dep.fp + " d3=" + dep.d3);

    /* ④ 默认曲线 */
    const drew = await pw.evaluate(() => ({
      paths: document.querySelectorAll("#plot svg path").length,
      rows: document.querySelectorAll("#fn-list li").length
    }));
    await ok(drew.paths > 5 && drew.rows >= 1, "④ 打开即有坐标系和一条示例曲线",
      "path=" + drew.paths + " 列表=" + drew.rows);

    /* ⑤ 滚轮缩放（坐标轴可缩放） */
    const box = await pw.evaluate(() => {
      const r = document.querySelector("#plot").getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    });
    const s0 = await pw.evaluate(() => st.span);
    await pw.mouse.move(box.x, box.y);
    await pw.mouse.wheel(0, -240);
    await sleep(350);
    const s1 = await pw.evaluate(() => st.span);
    await pw.mouse.wheel(0, 240);
    await sleep(350);
    const s2 = await pw.evaluate(() => st.span);
    await ok(s1 < s0 * 0.95, "⑤a 滚轮向上放大坐标轴（span 变小）", s0.toFixed(2) + " → " + s1.toFixed(2));
    await ok(s2 > s1 * 1.05, "⑤b 滚轮向下缩小坐标轴（span 变大）", s1.toFixed(2) + " → " + s2.toFixed(2));

    /* ⑥ 缩放按钮 + 复位 */
    await pw.click('#zoombar button[data-z="in"]');
    await sleep(250);
    const s3 = await pw.evaluate(() => st.span);
    await pw.click('#zoombar button[data-z="out"]');
    await sleep(250);
    const s4 = await pw.evaluate(() => st.span);
    await pw.click('#zoombar button[data-z="reset"]');
    await sleep(250);
    const s5 = await pw.evaluate(() => st.span);
    await ok(s3 < s2 && s4 > s3 && Math.abs(s5 - 20) < 0.01, "⑥ 缩放按钮生效、复位回到 20",
      "＋:" + s3.toFixed(2) + " －:" + s4.toFixed(2) + " 复位:" + s5.toFixed(2));

    /* ⑦ 拖拽平移 */
    const c0 = await pw.evaluate(() => st.cx);
    await pw.mouse.move(box.x, box.y);
    await pw.mouse.down();
    await pw.mouse.move(box.x - 120, box.y, { steps: 8 });
    await pw.mouse.up();
    await sleep(300);
    const c1 = await pw.evaluate(() => st.cx);
    await ok(Math.abs(c1 - c0) > 0.3, "⑦ 按住拖动可以平移坐标轴", "cx " + c0.toFixed(2) + " → " + c1.toFixed(2));
    await pw.click('#zoombar button[data-z="reset"]');
    await sleep(200);

    /* ⑧ 数学键盘（1.4.63 起是卡西欧风格面板 + SHIFT 第二功能层）
       ⚠ 一律按 data-k 选键，不要用文字或序号：键帽文字带上下标，序号一改就错 */
    await pw.evaluate(() => window.PlotUI.setLatex(""));
    const kb = await pw.evaluate(() => {
      const bs = Array.from(document.querySelectorAll("#kb button"));
      const has = k => !!document.querySelector('#kb .key[data-k="' + k + '"]');
      return {
        n: bs.length, hasSin: has("sin"), hasPi: has("×10^"), hasSqrt: has("√"),
        hasX: has("x"), hasFrac: has("▭/▭"), hasPow: has("x²"), hasShift: has("SHIFT"),
        hasEq: has("＝"), shiftLegend: (document.querySelector('#kb .key[data-k="x²"] .s2') || {}).textContent,
        /* 1.4.64：键盘改成**真机皮肤**（casio/fx991cnx|fx991cncw/interface.png 就是
           计算器模拟器用的那两张），所以除了热区，还要钉住"图真的加载进来了"。 */
        faceSrc: (document.getElementById("casio-face") || {}).getAttribute
          ? document.getElementById("casio-face").getAttribute("src") : "",
        faceNatW: (document.getElementById("casio-face") || {}).naturalWidth || 0,
        bodyH: Math.round(((document.getElementById("casio-body") || {}).getBoundingClientRect
          ? document.getElementById("casio-body").getBoundingClientRect().height : 0))
      };
    });
    const kbv = await pw.evaluate(() => {
      window.PlotUI.setLatex("");
      const hit = k => document.querySelector('#kb .key[data-k="' + k + '"]').click();
      hit("7"); hit("x²"); hit("+"); hit("3");
      return window.PlotUI.latex();
    });
    await ok(kb.n >= 30 && kb.hasSin && kb.hasPi && kb.hasSqrt && kb.hasX && kb.hasFrac && kb.hasPow && kb.hasShift && kb.hasEq,
      "⑧a 卡西欧面板齐全（数字/四则/×10^x/√/分数/x²/SHIFT/＝）", kb.n + " 键");
    await ok(kbv === "7x^2+3", "⑧b 按 7 x² + 3 依次插入 2D 表达式（平方是真的上标）", JSON.stringify(kbv));
    /* ⑧b2：用户 2026-11-14 报的那一条 —— CNX 上按**变量 x** 得到的是 x 的 -1 次方。
       旧键位表把"变量 x"的热区压在真机印着 x 的那个键上、却填了 x^{-1} 的载荷。
       这里按 data-k 点真机 x 键，钉住插入内容就是纯 x。 */
    const xKey = await pw.evaluate(() => {
      window.PlotUI.setLatex("");
      document.querySelector('#kb .key[data-k="x"]').click();
      return window.PlotUI.latex();
    });
    await ok(xKey === "x", "⑧b2 按真机 x 键插入变量 x（不是 x 的 -1 次方）", JSON.stringify(xKey));
    /* ⑧b3：x⁻¹ 键（真机倒数键）必须真的插入 -1 次方 */
    const invKey = await pw.evaluate(() => {
      window.PlotUI.setLatex("");
      document.querySelector('#kb .key[data-k="x⁻¹"]').click();
      return window.PlotUI.latex();
    });
    await ok(/x\^\{?-1\}?/.test(invKey), "⑧b3 按 x⁻¹ 键插入倒数", JSON.stringify(invKey));
    /* ⑧c：键帽上的字现在由真机图本身提供（`.s2` 只留作语义标记），
       所以这一条同时钉两件事：SHIFT 层映射正确 + 真机皮肤确实加载成功。 */
    await ok(kb.shiftLegend === "x^{3}"
      && /casio\/fx991cnx\/interface\.png$/.test(kb.faceSrc) && kb.faceNatW === 307 && kb.bodyH > 120,
      "⑧c 真机皮肤已加载（fx-991CN X 307px 正面图）+ SHIFT 层映射正确（x² → x³）",
      JSON.stringify({ s2: kb.shiftLegend, src: kb.faceSrc, w: kb.faceNatW, h: kb.bodyH }));

    const sinIns = await pw.evaluate(() => {
      window.PlotUI.setLatex("");
      document.querySelector('#kb .key[data-k="sin"]').click();
      const mf = document.querySelector("#in-expr");
      const before = mf.getValue("latex");
      mf.insert("x", { format: "latex" });
      return { before, after: mf.getValue("latex") };
    });
    await ok(/^\\sin\(/.test(sinIns.before) && /\\sin\(x\)/.test(sinIns.after),
      "⑧d 点 sin 自动补括号、光标停在括号里（不用手动挪光标）", JSON.stringify(sinIns));

    const shiftKey = await pw.evaluate(() => {
      window.PlotUI.setLatex("");
      const hit = k => document.querySelector('#kb .key[data-k="' + k + '"]').click();
      hit("SHIFT"); hit("x²");
      const a = window.PlotUI.latex();
      window.PlotUI.setLatex("");
      hit("SHIFT"); hit("▭/▭");
      const b = window.PlotUI.latex();
      return { x3: a, oneOver: b, flag: document.getElementById("casio-flag").textContent };
    });
    await ok(shiftKey.x3 === "x^{3}" && /^\\frac\{1\}\{/.test(shiftKey.oneOver) && shiftKey.flag === "",
      "⑧e SHIFT 第二功能：x²→x³、分数→1/▭，用完自动松开",
      JSON.stringify(shiftKey));

    /* ⑧e2：两个机型都能用（用户明确要求"用 991CNX 和 CW 这两套"）——
       切机型换的是真机图 + 一整套热区坐标，切回来还得能正常插入。 */
    const skin2 = await pw.evaluate(async () => {
      const wait = ms => new Promise(r => setTimeout(r, ms));
      setCasioSkin("cw");
      await wait(600);
      const f = document.getElementById("casio-face");
      const cw = { src: f.getAttribute("src"), w: f.naturalWidth, n: document.querySelectorAll("#kb .key").length };
      window.PlotUI.setLatex("");
      const hit = k => document.querySelector('#kb .key[data-k="' + k + '"]').click();
      hit("1"); hit("0"); hit("+"); hit("2");
      const typed = window.PlotUI.latex();
      setCasioSkin("x");
      await wait(500);
      return Object.assign(cw, { typed, back: document.getElementById("casio-face").getAttribute("src") });
    });
    await ok(/casio\/fx991cncw\/interface\.png$/.test(skin2.src) && skin2.w === 284 && skin2.n >= 30
      && skin2.typed === "10+2" && /fx991cnx/.test(skin2.back),
      "⑧e2 机型可切：CW 皮肤（284px）热区齐全、插入正常，切回 CNX 也正常",
      JSON.stringify(skin2));

    /* ⑧f 显示屏：把 2D 公式翻成"机器读的那一行" */
    const screen = await pw.evaluate(() => {
      window.PlotUI.setLatex("\\frac{1}{2}x^{2}");
      window.PlotUI.syncScreen();
      return { screen: document.getElementById("casio-line").textContent, latex: window.PlotUI.latex() };
    });
    await ok(/\(\(1\)\/\(2\)\)x\^\(2\)/.test(screen.screen.replace(/\s/g, "")),
      "⑧f 计算器显示屏显示真正喂给绘图库的线性表达式", JSON.stringify(screen));

    /* ⑨ 表达式清洗 */
    const cleaned = await pw.evaluate(() => ["y=x^2", "2×3", "π", "√(x)", "3x−1", "y = f(x) = sin(x)"]
      .map(s => ({ in: s, out: cleanExpr(s) })));
    const cleanOk = cleaned[0].out === "x^2" && cleaned[1].out === "2*3" && cleaned[2].out === "PI" &&
      cleaned[3].out === "sqrt(x)" && cleaned[4].out === "3x-1" && cleaned[5].out === "sin(x)";
    await ok(cleanOk, "⑨ 表达式清洗：y= 前缀 / 全角 × − / π / √ / 隐式乘",
      cleaned.map(c => c.in + "→" + c.out).join(" , "));

    /* ⑩ 非法表达式：中文报错且不进列表 */
    const bad = await pw.evaluate(() => {
      const before = document.querySelectorAll("#fn-list li").length;
      window.PlotUI.setLatex("cot(x)");
      document.getElementById("btn-add").click();
      return { before: before, after: document.querySelectorAll("#fn-list li").length, hint: document.getElementById("hint").textContent };
    });
    await ok(bad.after === bad.before && /不认识/.test(bad.hint) && /cos/.test(bad.hint),
      "⑩ 非法表达式给中文提示，且不会被加进列表", bad.hint.slice(0, 46) + "…");

    /* ⑪ 导出 PNG 尺寸 = CSS × 倍率 */
    const exp = await pw.evaluate(async () => {
      document.getElementById("scale-sel").value = "2";
      const r = await exportPNG(2);
      const img = new Image();
      await new Promise(res => { img.onload = res; img.src = r.dataUrl; });
      return { w: r.w, h: r.h, cssW: Math.round(r.cssW), cssH: Math.round(r.cssH), iw: img.naturalWidth, ih: img.naturalHeight, len: r.dataUrl.length };
    });
    await ok(exp.iw === exp.cssW * 2 && exp.ih === exp.cssH * 2 && exp.len > 10000,
      "⑪ 导出图片按倍率放大（2× = CSS 尺寸 ×2）",
      exp.cssW + "×" + exp.cssH + " → PNG " + exp.iw + "×" + exp.ih + "，" + Math.round(exp.len / 1024) + "KB");

    /* ⑫ 插入白板：对象 +1，宽度 = 绘制器里的 CSS 宽度（所见即所得） */
    const nb = await win.evaluate(() => S.objs.length);
    const ins = await pw.evaluate(async () => {
      const r = await exportPNG(2);
      return await window.plotBridge.insert(r.dataUrl, r.cssW, r.cssH);
    });
    await sleep(1500);
    const na = await win.evaluate(() => S.objs.length);
    const lastImg = await win.evaluate(() => {
      const o = S.objs.filter(x => x.type === "image").pop();
      return o ? { w: Math.round(o.w), h: Math.round(o.h), has: !!o.dataUrl } : null;
    });
    await ok(ins && ins.ok && na === nb + 1 && lastImg && lastImg.has &&
      Math.abs(lastImg.w - exp.cssW) <= 1,
      "⑫ 点「插入到白板」后画布多一张图，宽度与绘制器一致",
      "对象 " + nb + "→" + na + "，图 " + (lastImg ? lastImg.w + "×" + lastImg.h : "无"));

    /* ⑬ 复制图片到系统剪贴板 */
    const cp = await pw.evaluate(async () => {
      const r = await exportPNG(1);
      return await window.plotBridge.copy(r.dataUrl);
    });
    await ok(!!(cp && cp.ok && cp.size && cp.size.width > 100), "⑬ 复制图片写进系统剪贴板",
      cp && cp.size ? cp.size.width + "×" + cp.size.height : JSON.stringify(cp));

    /* ══════════════════════════════════════════════════════════════════════
       ⑭ 手写识别（1.4.62 换成 ink-on / CoMER 开源模型）
       分四段钉：
         ⑭a 兜底逐字识别 —— 模型不可用时仍能认数字与运算符（降级路径不能烂）
         ⑭b 主路径 CoMER —— 用 **CROHME 真实人手笔迹** 跑，必须出 LaTeX
         ⑭c LaTeX → 表达式转换器（能翻的精确翻，翻不了的标注而不是静默出错）
         ⑭d wbapp:// 协议 —— file:// 下 fetch wasm 会被 CORS 拒，这条是链路前提
       ══════════════════════════════════════════════════════════════════════ */
    const fs = require("fs");
    function parseInkml(xml) {
      const out = [];
      const re = /<trace[^>]*>([\s\S]*?)<\/trace>/g;
      let m;
      while ((m = re.exec(xml))) {
        const pts = [];
        for (const seg of m[1].trim().split(/[,;]\s*/)) {
          const a = seg.trim().split(/\s+/).map(Number);
          if (a.length >= 2 && isFinite(a[0]) && isFinite(a[1])) pts.push({ x: a[0], y: a[1] });
        }
        if (pts.length) out.push(pts);
      }
      return out;
    }

    /* ⑭d 先查协议：后面两条都依赖它 */
    const plotUrl = pw.url();
    await ok(/^wbapp:\/\//.test(plotUrl), "⑭d 绘制器由 wbapp:// 加载（file:// 下模型/wasm 会被 CORS 拒）", plotUrl);

    /* ⑭a 兜底路径：把桥临时摘掉，逐字识别必须照常工作 */
    const inkFallback = await pw.evaluate(async () => {
      const bak = window.InkBridge;
      window.InkBridge = null;
      const K = window.PlotInk, r = {};
      const run = async (st) => { K.setStrokes(st); await K.recognize(); return K.text(); };
      r.one = await run([K.mk("v", 40, 60, 40)]);
      r.minus = await run([K.mk("h", 60, 60, 26)]);
      r.zero = await run([K.mk("o", 60, 60, 28)]);
      r.plus = await run([K.mk("h", 60, 60, 26), [{ x: 60, y: 34 }, { x: 60, y: 86 }]]);
      r.eq = await run([K.mk("h", 60, 50, 22), K.mk("h", 60, 70, 22)]);
      r.mode = K.mode();
      window.InkBridge = bak;
      return r;
    });
    await ok(inkFallback.one === "1" && inkFallback.minus === "-" && inkFallback.zero === "0" &&
      inkFallback.plus === "+" && inkFallback.eq === "=" && inkFallback.mode === "chars",
      "⑭a 模型不可用时的兜底逐字识别：竖线 1 / 横线 - / 圆 0 / 十字 + / 两横 =",
      JSON.stringify(inkFallback));

    /* ⑭b 主路径：CROHME 真实笔迹 → CoMER → LaTeX */
    const fixDir = path.join(__dirname, "fixtures");
    const fixCases = ["ink-crop.inkml", "ink-e.inkml"].map(f => ({
      f, strokes: parseInkml(fs.readFileSync(path.join(fixDir, f), "utf8"))
    })).filter(c => c.strokes.length && c.strokes.every(s => s.length > 1));

    await ok(fixCases.length === 2, "⑭b-0 真实笔迹夹具可解析", fixCases.map(c => c.f + ":" + c.strokes.length + "笔").join(" "));

    const bridge = await pw.evaluate(() => ({ has: !!window.InkBridge, st: window.InkBridge && window.InkBridge.state }));
    await ok(bridge.has, "⑭b-1 inkbridge 模块已执行", "state=" + bridge.st);
    let recog = [];
    if (bridge.has && fixCases.length) {
      recog = await pw.evaluate(async (cs) => {
        const out = [];
        for (const c of cs) {
          await window.InkBridge.ensure();
          window.PlotInk.setStrokes(c.strokes);
          const got = await window.PlotInk.recognize();
          out.push({
            f: c.f, got: got, mode: window.PlotInk.mode(),
            latex: window.PlotInk.latex(), text: window.PlotInk.text(),
            fieldLatex: window.PlotInk.exprLatex(),
            cands: window.PlotInk.cands(),
            candCards: document.querySelectorAll("#recog-out .cand").length,
            cand2d: document.querySelectorAll("#recog-out .cand .ml-static").length,
            state: window.InkBridge.state, err: window.InkBridge.error
          });
        }
        return out;
      }, fixCases.map(c => ({ f: c.f, strokes: c.strokes })));
      await ok(recog.every(r => r.state === "ready"), "⑭b-2 ONNX 引擎加载成功（模型 7.2MB 从 wbapp:// 读入）",
        recog.length ? recog[0].state : "无样本");
      await ok(recog.every(r => r.mode === "latex" && r.latex && r.latex.length > 1),
        "⑭b-3 真实手写笔迹识别出 LaTeX（CoMER 主路径生效）",
        recog.map(r => r.f + " → " + JSON.stringify(r.latex)).join(" | "));
      /* 1.4.63：不再是"一个串或什么都没有"，而是**一叠候选**，每张都是 2D 排版 */
      await ok(recog.every(r => r.candCards >= 1 && r.cand2d === r.candCards),
        "⑭b-4 识别结果是一叠 2D 候选卡（每张都用 MathLive 排成手写数学的样子）",
        recog.map(r => r.candCards + " 张/" + r.cand2d + " 张有排版").join(" | "));
      /* 识别与显示同源：采用的那张卡片的 LaTeX == 2D 域里的 LaTeX */
      await ok(recog.every(r => r.fieldLatex && r.cands.includes(r.fieldLatex)),
        "⑭b-5 采用的候选与 2D 表达式域里的 LaTeX 完全一致（识别=显示，同一个源）",
        recog.map(r => (r.fieldLatex || "").slice(0, 28)).join(" | "));
    } else {
      await ok(false, "⑭b-2/3/4/5 无 InkBridge 或无样本，主路径未验证");
    }

    /* ⑭c LaTeX → 表达式 转换器 */
    const convs = await pw.evaluate(() => {
      const F = window.PlotUI.latexToExpr;
      const cases = [
        ["x ^ { 2 }", "x^(2)"],
        ["y = \\sin ( x )", "sin(x)"],
        ["\\frac { 1 } { 2 } x", "((1)/(2))x"],
        ["\\sqrt { x }", "sqrt(x)"],
        ["2 \\times \\pi", "2*pi"],
        ["\\frac{X^{2}}{a}", "((X^(2))/(a))"],
        ["x _ { 1 }", "x|下标"]
      ];
      return cases.map(([a, want]) => {
        const r = F(a);
        return { in: a, want, got: r.bad ? "BAD:" + r.bad : r.expr, warn: (r.warn || []).join(",") };
      });
    });
    let convBad = [];
    for (const c of convs) {
      const [w, mustWarn] = c.want.split("|");
      let good = c.got.replace(/\s/g, "") === w.replace(/\s/g, "");
      if (good && mustWarn && !c.warn.includes(mustWarn)) good = false;
      if (!good) convBad.push(c.in + " → " + c.got + " (期望 " + c.want + ")");
    }
    await ok(convBad.length === 0, "⑭c LaTeX→表达式 7 条转换用例全过",
      convBad.length ? convBad.join(" ; ") : convs.map(c => c.got).join(" | "));

    /* 反例：认不出来的符号必须**保留骨架并明确标注**，不能悄悄给个空串或错的图 */
    const negConv = await pw.evaluate(() => {
      const r = window.PlotUI.latexToExpr("T = T _ { 0 } + \\Delta T");
      return { expr: r.expr, bad: r.bad, warn: (r.warn || []).join(",") };
    });
    await ok(!!negConv.bad && /Delta/.test(negConv.bad) && !!negConv.expr,
      "⑭c-2 不支持的符号（\\Delta）如实标注且仍给骨架供手改", JSON.stringify(negConv));

    /* ⑭e 书写区空着给提示语，落笔后让位 —— 否则第一次打开就是一块白板 */
    const ph = await pw.evaluate(() => {
      const el = document.getElementById("ink-ph");
      const K = window.PlotInk;
      K.setStrokes([]);
      const empty = el ? getComputedStyle(el).display : "missing";
      K.setStrokes([K.mk("h", 60, 60, 26)]);
      const drawn = el ? getComputedStyle(el).display : "missing";
      K.setStrokes([]);
      return { empty, drawn, text: el ? el.textContent.replace(/\s+/g, " ").trim() : "" };
    });
    await ok(ph.empty !== "none" && ph.empty !== "missing" && ph.drawn === "none" && /手写/.test(ph.text),
      "⑭e 书写区空着显示提示语，落笔后自动让位", JSON.stringify(ph));

    /* ══════════════════════════════════════════════════════════════════════
       1.4.63：公式以「手写数学的样子」显示（MathLive 2D 排版）+ 书写区放大
       用户原话：「所有函数公式需以手写形式表达和显示，例如平方用数字右上角标注
       的2」「手写区域太小了」
       ══════════════════════════════════════════════════════════════════════ */
    const twoD = await pw.evaluate(() => {
      const md = window.PlotUI.markup("\\frac{1}{2}+x^{2}+\\sqrt{y}");
      const d = document.createElement("div");
      d.style.cssText = "font-size:40px;position:fixed;left:-9999px";
      d.innerHTML = md;
      document.body.appendChild(d);
      const out = {
        hasFrac: !!d.querySelector(".ML__mfrac"),
        hasVlist: !!d.querySelector(".ML__vlist"),
        hasSqrt: !!d.querySelector(".ML__sqrt-sign"),
        h: Math.round(d.getBoundingClientRect().height),
        empty: !md.trim()
      };
      /* 上标：单独排一条 x^{2}，只比"x"和"2"这两个叶子的字号与顶边。
         （不要在 \frac 里找 2 —— 分母那个 2 会先被找到，量出来的结论是反的） */
      const d2 = document.createElement("div");
      d2.style.cssText = "font-size:40px;position:fixed;left:-9999px";
      d2.innerHTML = window.PlotUI.markup("x^{2}");
      document.body.appendChild(d2);
      const leaf = Array.from(d2.querySelectorAll("*")).filter(e => !e.children.length && e.textContent.trim().length === 1);
      const xl = leaf.find(e => e.textContent === "x");
      const twos = leaf.filter(e => e.textContent === "2").map(e => e.getBoundingClientRect())
        .filter(r => r.height > 6).sort((a, b) => a.height - b.height);
      if (xl && twos.length) {
        const rx = xl.getBoundingClientRect(), r2 = twos[0];
        out.sup = { hx: Math.round(rx.height), h2: Math.round(r2.height), rise: Math.round(rx.top - r2.top) };
      }
      d2.remove();
      d.remove();
      return out;
    });
    await ok(twoD.hasFrac && twoD.hasVlist && twoD.hasSqrt && twoD.h > 40 && !twoD.empty,
      "⑭f 分数/根号是真 2D 排版（上下两层 + 根号横线），不是线性文本",
      "分数=" + twoD.hasFrac + " 竖排=" + twoD.hasVlist + " 根号=" + twoD.hasSqrt + " 高=" + twoD.h);
    await ok(!!twoD.sup && twoD.sup.h2 < twoD.sup.hx && twoD.sup.rise > 4,
      "⑭g 平方显示成右上角的小 2（更小、更高），不是 ^2",
      twoD.sup ? "x高" + twoD.sup.hx + " / 2高" + twoD.sup.h2 + " / 抬高" + twoD.sup.rise + "px" : "没测到");

    /* ⑭h 书写区够大：默认 ≥220px、能拖高、能放大到整屏（用户："手写区域太小了"） */
    const inkUI = await pw.evaluate(() => {
      const K = window.PlotInk;
      K.setH(240);
      const l = () => document.getElementById("ink-wrap").getBoundingClientRect();
      const r0 = l();
      K.setH(420);
      const r1 = l();
      K.big(true);
      const r2 = l();
      const cls = document.body.className;
      const cvh = document.getElementById("ink").height;
      K.big(false);
      K.setH(240);
      return { h0: Math.round(r0.height), h1: Math.round(r1.height), h2: Math.round(r2.height), w2: Math.round(r2.width), cvh: cvh, cls: cls };
    });
    await ok(inkUI.h0 >= 220 && inkUI.h1 >= 400 && inkUI.h1 > inkUI.h0,
      "⑭h 书写区默认 ≥220px，且能拖到 400+（原来是 132px）", JSON.stringify(inkUI));
    await ok(/ink-big/.test(inkUI.cls) && inkUI.w2 > 600 && inkUI.h2 >= 400,
      "⑭i「放大写」把书写区放大到整屏（宽 >600px），Esc / 退出放大复原", JSON.stringify(inkUI));

    /* ⑭j MathLive 的空槽位不能泄进表达式（\frac{1}{\placeholder{}}） */
    const phConv = await pw.evaluate(() => {
      const r = window.PlotUI.latexToExpr("x^{2}+\\frac{1}{\\placeholder{}}");
      return { expr: r.expr, bad: r.bad };
    });
    await ok(!/placeholder/.test(phConv.expr + phConv.bad),
      "⑭j MathLive 的空槽位 \\placeholder{} 被剥掉，不污染表达式", JSON.stringify(phConv));

    /* ⑮ 设置开关 + 持久化 */
    const sw = await win.evaluate(() => !!document.querySelector("#set-plotbtn"));
    await win.evaluate(() => {
      document.querySelector("#settings-rail").classList.remove("show");
      document.querySelector("#modal-settings").classList.add("show");
    });
    await sleep(200);
    await win.evaluate(() => { const b = document.querySelector("#set-plotbtn"); b.checked = false; b.onchange(); });
    await sleep(300);
    const off = await win.evaluate(() => ({
      disp: getComputedStyle(document.querySelector("#plot-bar")).display,
      pref: (() => { try { return JSON.parse(localStorage.getItem("wbc.penprefs.v1")).plotBtn; } catch (e) { return null; } })()
    }));
    await ok(sw, "⑮a 设置面板里有「函数绘制器按钮」开关");
    await ok(off.disp === "none" && off.pref === false, "⑮b 关掉后按钮立即隐藏并写进 penprefs",
      "display=" + off.disp + " pref=" + off.pref);

    await win.reload();
    await win.waitForLoadState("domcontentloaded");
    await sleep(2600);
    await win.evaluate(async () => { goCanvas(); await new Promise(r => setTimeout(r, 600)); });
    const afterReload = await win.evaluate(() => getComputedStyle(document.querySelector("#plot-bar")).display);
    await ok(afterReload === "none", "⑯ 刷新页面后仍然隐藏（持久化生效）", "display=" + afterReload);

    await win.evaluate(() => {
      document.querySelector("#modal-settings").classList.add("show");
      const b = document.querySelector("#set-plotbtn"); b.checked = true; b.onchange();
    });
    await sleep(300);
    const back = await win.evaluate(() => getComputedStyle(document.querySelector("#plot-bar")).display);
    await ok(back !== "none", "⑰ 重新打开开关立即恢复显示", "display=" + back);

    /* ⑱ 异常 */
    await ok(errs.length === 0 && perrs.length === 0, "⑱ 白板与绘制器窗口全程无页面异常",
      errs.concat(perrs).join(" | ") || "无");

    /* 收尾：关掉绘制器窗口 */
    try { await win.evaluate(() => window.plotBridge.close()); } catch (e) { }
    await sleep(400);
  } catch (e) {
    fail++; console.log("  FAIL 未捕获异常   [" + ((e && e.message) || e) + "]");
  } finally {
    console.log("\n__WB_RESULT__ pass=" + pass + " fail=" + fail);
    console.log(pass + " PASS / " + fail + " FAIL  (plot)");
    try { await browser?.close(); } catch (e) { }
    try { proc.kill(); } catch (e) { }
    await sleep(600);
    process.exit(fail ? 1 : 0);
  }
})();
