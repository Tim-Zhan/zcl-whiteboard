/* plot.js —— 函数绘制器（独立窗口）的界面逻辑
 *
 * 设计取舍（为什么不用 function-plot 自带的 d3-zoom）：
 *   库内置的缩放只改它自己的内部尺度，我们要「按钮缩放 + 滚轮缩放 + 拖拽平移 +
 *   实时中文坐标读数 + 复位 + 窗口缩放后仍是等比例」，这些都要一个**唯一权威**的
 *   视窗状态。所以把 disableZoom 打开，坐标域由本文件维护（cx/cy/span），
 *   每次变化整块重画 —— 几个函数的一条 path 重画只要几毫秒。
 *
 *   等比例（关键）：span 是 **x 轴跨度**，y 轴跨度 = span * h / w。
 *
 * 1.4.63 起，表达式不再是一个纯文本输入框，而是 **MathLive 的 2D 数学域**：
 *   平方就是右上角的小 2，分数是上下两层，根号带横线。理由见 plotmath.js。
 *   这里只留一个原则：**LaTeX 是唯一权威表示** —— 键盘敲出来的、手写认出来的、
 *   列表里显示的、喂给 function-plot 的，全是同一个 LaTeX 的三种投影。
 */
"use strict";

const COLORS = ["#2f6fed", "#e0562a", "#0f9d58", "#8e44ad", "#c0392b", "#0e7490"];
const NS = "http://www.w3.org/2000/svg";

const st = {
  fns: [],        /* {expr, latex, color, on, thumb} */
  cx: 0, cy: 0,   /* 视窗中心（世界坐标） */
  span: 20,       /* x 轴跨度 */
  w: 600, h: 400,
  chart: null,
  rafId: 0,
  pendingThumb: ""   /* 手写缩略图：识别刚采用时挂上，下一条曲线用掉就清 */
};

const $ = s => document.querySelector(s);
const plotHost = $("#plot");
const hintEl = $("#hint");
const readout = $("#readout");

/* ══════════════════════════════════════════════════════════════════════════════
   LaTeX → 表达式（手写识别 / 2D 输入 都要落到这里）

   function-plot 只吃普通数学文本（`x^(n)`、`pi`、`sqrt(x)`）。这一层负责翻译，
   原则是**能翻的精确翻，翻不了的一律报错**，绝不静默产出一张错的图。

   两条容易踩的坑：
   ① CoMER 输出里 `^` 与 `{` 之间**一定有空格**（`X ^ { n }`），所以 `indexOf("^{")`
      找不到 —— 必须先做「花括号/上下标周围去空格」的规整；
   ② `\frac` 的分子分母可以再嵌 `\frac`，必须循环展开直到没有，不能只替换一次。
   ══════════════════════════════════════════════════════════════════════════════ */
function readLatexArg(s, i) {
  while (s[i] === " ") i++;
  if (s[i] === "{") {
    let d = 0;
    for (let j = i; j < s.length; j++) {
      if (s[j] === "{") d++;
      else if (s[j] === "}") { d--; if (!d) return { text: s.slice(i + 1, j), next: j + 1 }; }
    }
    return { text: s.slice(i + 1), next: s.length, bad: true };
  }
  if (s[i] === "\\") {
    const m = /^\\[a-zA-Z]+/.exec(s.slice(i));
    if (m) return { text: m[0], next: i + m[0].length };
  }
  return { text: s[i] || "", next: i + 1 };
}
function expandLatexCmd(s, cmd, fn) {
  for (let guard = 0; guard < 300; guard++) {
    const i = s.indexOf(cmd);
    if (i < 0) return s;
    const r = fn(s, i);
    if (!r) return s;
    s = s.slice(0, i) + r.text + s.slice(r.next);
  }
  return s;
}
function latexToExpr(raw) {
  let s = String(raw == null ? "" : raw);
  const warn = [];
  s = s.replace(/^\s*\$+/, "").replace(/\$+\s*$/, "");
  /* MathLive 的空槽位：`\frac{\placeholder{}}{\placeholder{}}`。
     它不是内容，留着会被当成命令名 placeholder 塞进表达式 —— 先剥掉。 */
  s = s.replace(/\\placeholder\s*\{\s*\}/g, "").replace(/\\placeholder/g, "");
  /* 去 y= / f(x)= 前缀（左值不画）。要循环剥，且大小写都认（CoMER 可能输出 Y =） */
  for (let i = 0; i < 4; i++) {
    const nx = s.replace(/^\s*(y|f\s*\(\s*x\s*\))\s*=/i, "");
    if (nx === s) break;
    s = nx;
  }
  /* ① 花括号与上下标周围去空格（CoMER 的 `X ^ { n }` 必须变成 `X^{n}`） */
  s = s.replace(/\s*\{\s*/g, "{").replace(/\s*\}\s*/g, "}").replace(/\s*\^\s*/g, "^").replace(/\s*_\s*/g, "_");
  /* \left \right 及其后的分隔符 */
  s = s.replace(/\\left\s*([([|.])/g, (m, c) => (c === "." ? "" : c));
  s = s.replace(/\\right\s*([)\]|.])/g, (m, c) => (c === "." ? "" : c));
  s = s.replace(/\\left|\\right/g, "");
  /* ② 分数 / 根号：循环展开，因为分子分母里可能还有 \frac */
  s = expandLatexCmd(s, "\\frac", (t, i) => {
    const a = readLatexArg(t, i + 5);
    const b = readLatexArg(t, a.next);
    return { text: "((" + a.text + ")/(" + b.text + "))", next: b.next };
  });
  s = expandLatexCmd(s, "\\sqrt", (t, i) => {
    let j = i + 5, idx = null;
    if (t[j] === "[") { const k = t.indexOf("]", j); if (k > 0) { idx = t.slice(j + 1, k); j = k + 1; } }
    const a = readLatexArg(t, j);
    return idx
      ? { text: "((" + a.text + ")^(1/(" + idx + ")))", next: a.next }
      : { text: "sqrt(" + a.text + ")", next: a.next };
  });
  /* 上下标 */
  s = expandLatexCmd(s, "^{", (t, i) => {
    const a = readLatexArg(t, i + 1);
    return { text: "^(" + a.text + ")", next: a.next };
  });
  s = expandLatexCmd(s, "_{", (t, i) => {
    const a = readLatexArg(t, i + 1);
    /* 下标**整段丢掉**，不写成 `x(1)`：那样 math-eval 会当成"调用函数 x"，
       报出 "x must be a function" 这种让人摸不着头脑的错。丢掉 + 标注更诚实。 */
    warn.push("下标已忽略");
    return { text: "", next: a.next };
  });
  /* ③ 常量 / 运算符 / 函数名 */
  s = s.replace(/\\[!,;:]/g, "").replace(/\\quad|\\qquad|\\ /g, " ");
  s = s.replace(/\\cdot|\\times|\\ast/g, "*").replace(/\\div/g, "/");
  s = s.replace(/\\pi(?![a-zA-Z])/g, "pi").replace(/\\mathrm\{([a-zA-Z])\}/g, "$1");
  s = s.replace(/\\ln(?![a-zA-Z])/g, "log").replace(/\\log(?![a-zA-Z])/g, "log10");
  s = s.replace(/\\(sin|cos|tan|cot|sec|csc|sinh|cosh|tanh|arcsin|arccos|arctan|exp|min|max|abs|det)(?![a-zA-Z])/g, "$1");
  s = s.replace(/\\operatorname\{([a-zA-Z]+)\}/g, "$1");
  /* ④ 还剩反斜杠命令 → **保留命令名当骨架**并标注问题。
     不返回空串：直接空掉等于让用户从零重打，比给他一个"Delta T"让他改成数字难用得多。 */
  const unknown = [];
  s = s.replace(/\\[a-zA-Z]+/g, m => { if (!unknown.includes(m)) unknown.push(m); return m.slice(1); });
  const bad = unknown.length
    ? ("识别到 " + unknown.map(x => "\\" + x).join(" ") + "，函数绘制用不到（只支持含 x 的单变量表达式），要手动改")
    : "";
  /* ⑤ 清掉分组花括号，交给 cleanExpr 收尾 */
  s = s.replace(/[{}]/g, "");
  return { expr: s, warn, bad };
}

function cleanExpr(raw) {
  let s = String(raw == null ? "" : raw).trim();
  /* 全角 → 半角 */
  s = s.replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
  s = s.replace(/\u3000/g, " ").replace(/\u00D7/g, "*").replace(/\u00F7/g, "/")
       .replace(/[\u2212\u2013\u2014]/g, "-").replace(/\u00B7/g, "*");
  /* 去掉 y= / f(x)= 前缀（左值不要，只画右边）。要**循环**剥：
     用户可能写 `y = f(x) = sin(x)`，一遍只去得掉最前面那个。 */
  for (let i = 0; i < 4; i++) {
    const nx = s.replace(/^\s*(y|f\s*\(\s*x\s*\))\s*=/i, "");
    if (nx === s) break;
    s = nx;
  }
  /* ** → ^（库不认识 **） */
  s = s.replace(/\*\*/g, "^");
  /* π → PI（库只认大写 PI） */
  s = s.replace(/\u03C0/g, "PI").replace(/\bpi\b/g, "PI");
  /* 自然常数 e → E（库只认大写 E；`\b` 保证不会动 exp/e 开头的函数名） */
  s = s.replace(/(^|[^A-Za-z])e(?![A-Za-z])/g, "$1E");
  /* √(…) → sqrt(…)，√x → sqrt(x) */
  s = s.replace(/\u221A\s*\(/g, "sqrt(");
  s = s.replace(/\u221A\s*([A-Za-z0-9.]+)/g, "sqrt($1)");
  s = s.replace(/\s+/g, "");
  return s;
}

/* 把库抛出的英文错翻成中文人话（原文放括号里，便于排障） */
function zhErr(msg) {
  const m = String(msg || "");
  let r = "";
  let mt = m.match(/symbol "([^"]+)" is undefined/);
  if (mt) {
    const n = mt[1];
    r = "不认识「" + n + "」。可用函数名：sin cos tan asin acos atan sinh cosh tanh sqrt abs ln log log2 log10 exp min max mod nthRoot；常数用 PI、E";
  } else if (/must be a function/.test(m)) {
    r = "这里要写成一个函数，例如 sin(x)，不能只写 sin";
  } else if (/expected \)/.test(m)) {
    r = "括号没配对，少了一个「)」";
  } else if (/unexpected end/.test(m) || /Cannot read properties/.test(m)) {
    r = "表达式不完整（末尾是不是多了一个运算符？）";
  } else if (/unidentified operator/.test(m)) {
    r = "不认识的运算符 —— 乘方请用 ^，不要用 **";
  } else if (/unexpected character/.test(m)) {
    r = "表达式里有不认识的字符";
  } else {
    r = "表达式无法解析";
  }
  return r + "（" + m + "）";
}

function hint(text, kind) {
  hintEl.textContent = text || "";
  hintEl.className = "hint" + (kind ? " " + kind : "");
}

/* ── 视窗（唯一权威） ─────────────────────────────────────────────── */
function domX() { return [st.cx - st.span / 2, st.cx + st.span / 2]; }
function domY() {
  const sy = st.span * st.h / Math.max(1, st.w);
  return [st.cy - sy / 2, st.cy + sy / 2];
}

function dataList() {
  const out = [];
  st.fns.forEach(f => {
    if (!f.on) return;
    out.push({ fn: f.expr, color: f.color, nSamples: Math.max(600, Math.round(st.w * 2)) });
  });
  return out;
}

function render() {
  cancelAnimationFrame(st.rafId);
  st.rafId = requestAnimationFrame(() => {
    const w = Math.max(80, Math.round(plotHost.clientWidth));
    const h = Math.max(80, Math.round(plotHost.clientHeight));
    st.w = w; st.h = h;
    plotHost.innerHTML = "";
    if (!dataList().length) {
      /* 没有函数也要有坐标系，用户才知道能缩放 */
      plotHost.innerHTML = '<div style="padding:18px;color:#9aa3af;font-size:13px">' +
        '在左边写一个函数，或用键盘 / 手写区写一个公式</div>';
      st.chart = null;
      return;
    }
    try {
      st.chart = window.functionPlot({
        target: plotHost,
        width: w, height: h,
        grid: true,
        disableZoom: true,
        xAxis: { domain: domX(), label: "x" },
        yAxis: { domain: domY(), label: "y" },
        data: dataList()
      });
    } catch (e) {
      st.chart = null;
      hint(zhErr(e && e.message), "err");
    }
  });
}

/* ── 缩放 / 平移 ─────────────────────────────────────────────────── */
const SPAN_MIN = 0.002, SPAN_MAX = 1e6;

function zoomAt(px, py, k) {
  const [x0, x1] = domX(), [y0, y1] = domY();
  const fx = x0 + (px / st.w) * (x1 - x0);
  const fy = y1 - (py / st.h) * (y1 - y0);
  let span = st.span * k;
  span = Math.min(SPAN_MAX, Math.max(SPAN_MIN, span));
  const realK = span / st.span;
  /* 光标下的世界点保持不动 */
  st.span = span;
  st.cx = fx + (st.cx - fx) * realK;
  st.cy = fy + (st.cy - fy) * realK;
  render();
}
function zoomCenter(k) {
  zoomAt(st.w / 2, st.h / 2, k);
}
function resetView() {
  st.cx = 0; st.cy = 0; st.span = 20;
  render();
}

let drag = null;
/* ⚠ 滚轮/拖拽必须挂在 #stage 的**捕获阶段**。
   d3-zoom（function-plot 内部即便 disableZoom 也留着 zoom 行为）在 wheel 处理里调了
   `stopImmediatePropagation()`，冒泡到 #plot 的监听器根本收不到 —— 实测表现就是
   "滚轮完全没反应、span 一直是 20"。捕获阶段先于目标元素执行，能稳定拿到事件；
   拿到之后再 stopPropagation，避免和库内部的处理重复缩放。 */
const stageEl = $("#stage");
const onStage = e => !!(e.target && e.target.closest && e.target.closest("#zoombar"));

stageEl.addEventListener("wheel", e => {
  if (onStage(e)) return;
  e.preventDefault();
  e.stopPropagation();
  if (!st.fns.some(f => f.on)) return;
  const r = plotHost.getBoundingClientRect();
  zoomAt(e.clientX - r.left, e.clientY - r.top, e.deltaY < 0 ? 1 / 1.18 : 1.18);
}, { passive: false, capture: true });

stageEl.addEventListener("pointerdown", e => {
  if (e.button !== 0 || onStage(e)) return;
  e.stopPropagation();
  drag = { x: e.clientX, y: e.clientY };
  try { plotHost.setPointerCapture(e.pointerId); } catch (err) { }
  plotHost.style.cursor = "grabbing";
}, { capture: true });

stageEl.addEventListener("pointermove", e => {
  /* 坐标读数：始终跟着鼠标，中文单位 */
  const r = plotHost.getBoundingClientRect();
  const [x0, x1] = domX(), [y0, y1] = domY();
  const wx = x0 + ((e.clientX - r.left) / Math.max(1, st.w)) * (x1 - x0);
  const wy = y1 - ((e.clientY - r.top) / Math.max(1, st.h)) * (y1 - y0);
  readout.textContent = "x = " + fmt(wx) + "，y = " + fmt(wy);
  if (!drag) return;
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  drag.x = e.clientX; drag.y = e.clientY;
  const [bx0, bx1] = domX(), [by0, by1] = domY();
  st.cx -= (dx / Math.max(1, st.w)) * (bx1 - bx0);
  st.cy += (dy / Math.max(1, st.h)) * (by1 - by0);
  render();
}, { capture: true });

function endDrag(e) {
  if (!drag) return;
  drag = null;
  plotHost.style.cursor = "";
  try { plotHost.releasePointerCapture(e.pointerId); } catch (err) { }
}
stageEl.addEventListener("pointerup", endDrag, { capture: true });
stageEl.addEventListener("pointercancel", endDrag, { capture: true });
stageEl.addEventListener("dblclick", e => { if (!onStage(e)) resetView(); });
plotHost.addEventListener("pointerleave", () => { readout.textContent = "x = —，y = —"; });

function fmt(v) {
  if (!isFinite(v)) return "—";
  const a = Math.abs(v);
  if (a !== 0 && (a < 1e-3 || a >= 1e5)) return v.toExponential(2);
  return (Math.round(v * 1000) / 1000).toString();
}

$("#zoombar").addEventListener("click", e => {
  const z = e.target && e.target.getAttribute("data-z");
  if (z === "in") zoomCenter(1 / 1.4);
  else if (z === "out") zoomCenter(1.4);
  else if (z === "reset") resetView();
});

new ResizeObserver(() => render()).observe(plotHost);

/* ══════════════════════════════════════════════════════════════════════════════
   表达式输入（MathLive 2D 数学域）

   为什么要换掉 <input>：用户要的是"平方就是右上角的小 2、分数是上下两层、
   根号带横线"，纯文本输入框永远做不到。MathLive 把 LaTeX 直接排成手写数学的
   样子，而且**可编辑**（点进分数里改分子、点进指数改指数）。

   下面的封装只做三件事：读 LaTeX、写 LaTeX、在光标处插入一段 LaTeX。
   页面里其它地方一律不碰 math-field 的 API，方便替换/回归。
   ══════════════════════════════════════════════════════════════════════════════ */
function mfEl() { return document.getElementById("in-expr"); }
function latexOf() {
  const mf = mfEl();
  if (!mf || !mf.getValue) return "";
  try { return mf.getValue("latex") || ""; } catch (e) { return ""; }
}
function setLatex(s) {
  const mf = mfEl();
  if (!mf) return;
  try { if (mf.getValue("latex") === s) return; mf.value = s; }
  catch (e) { try { mf.value = s; } catch (e2) { } }
  syncScreen();
}
/* 「填进表达式」：不论来自手写识别还是键盘，都走这一个入口 ——
   这样"识别出来的样子"和"自己打出来的样子"必然是同一套排版。 */
function insertTex(tex) {
  const mf = mfEl();
  if (!mf) return;
  try { mf.focus(); } catch (e) { }
  try { mf.insert(tex, { format: "latex" }); }
  catch (e) { try { mf.insert(tex); } catch (e2) { } }
  syncScreen();
}

/* 计算器显示屏：把当前 2D 表达式翻译成"机器读的那一行"，让人看得见到底在画什么 */
function syncScreen() {
  const line = document.getElementById("casio-line");
  if (!line) return;
  const tex = latexOf();
  if (!tex) { line.textContent = "—"; return; }
  const conv = latexToExpr(tex);
  const ex = cleanExpr(conv.expr);
  line.textContent = conv.bad ? "（有识别不了的符号）" : (ex || "—");
  line.title = conv.bad || ex;
}

/* ── 函数列表 ─────────────────────────────────────────────────────── */
function normColor(i) { return COLORS[i % COLORS.length]; }

/* 2D 排版：MathLive 的静态渲染。没有它就退回纯文本，绝不留空行。 */
function markup(latex, fallback) {
  if (window.PlotUI && window.PlotUI.markup) {
    const h = window.PlotUI.markup(latex);
    if (h) return h;
  }
  const d = document.createElement("span");
  d.textContent = fallback || latex || "";
  return d.outerHTML;
}

function renderList() {
  const ul = $("#fn-list");
  ul.innerHTML = "";
  $("#fn-empty").style.display = st.fns.length ? "none" : "";
  st.fns.forEach((f, i) => {
    const li = document.createElement("li");
    const dot = document.createElement("span");
    dot.className = "dot";
    dot.style.background = f.color;
    /* 来自手写的这一条，左边挂一张"我当初写的什么样"的缩略图 ——
       2D 排版是机器的理解，笔迹是人的原样，两个都在才不心虚。 */
    if (f.thumb) {
      const im = document.createElement("img");
      im.className = "thumb";
      im.src = f.thumb;
      im.title = "这是你手写的原样";
      im.draggable = false;
      li.appendChild(im);
    }
    const ex = document.createElement("span");
    ex.className = "ex" + (f.on ? "" : " off");
    const h = markup(f.latex || f.expr, f.expr);
    ex.innerHTML = h.indexOf("ML__") >= 0 ? '<span class="ml-static">' + h + "</span>" : h;
    ex.title = f.expr;
    /* 点一下回填到 2D 输入框，改完再点「绘制」 */
    ex.onclick = () => {
      setLatex(f.latex || f.expr);
      hint("已把 y = " + f.expr + " 回填到上面，改完点「绘制」", "ok");
      try { mfEl().focus(); } catch (e) { }
    };
    const eye = document.createElement("button");
    eye.className = "glyph";
    eye.textContent = f.on ? "◉" : "○";
    eye.title = f.on ? "隐藏这条曲线" : "显示这条曲线";
    eye.onclick = () => { f.on = !f.on; renderList(); render(); };
    const del = document.createElement("button");
    del.className = "glyph";
    del.textContent = "✕";
    del.title = "删除";
    del.onclick = () => { st.fns.splice(i, 1); renderList(); render(); };
    li.appendChild(dot); li.appendChild(ex); li.appendChild(eye); li.appendChild(del);
    ul.appendChild(li);
  });
}

/* 加一条曲线。raw 是 LaTeX（键盘/手写都产出 LaTeX）；老调用的纯文本也认。 */
function addExpr(raw, silent, opts) {
  const src = String(raw == null ? "" : raw).trim();
  if (!src) { if (!silent) hint("请先写一个表达式", "err"); return false; }
  const conv = latexToExpr(src);
  if (conv.bad) { if (!silent) hint(conv.bad, "err"); return false; }
  const ex = cleanExpr(conv.expr);
  if (!ex) { if (!silent) hint("请先写一个表达式", "err"); return false; }
  if (st.fns.some(f => f.expr === ex)) { if (!silent) hint("这条已经画出来了", "ok"); return false; }
  /* 先试画一次再提交。⚠ 试画必须画进一个**真的挂在文档里**的容器：
     用 document.createElement("div")（游离节点）时 function-plot 不报错也不画，
     "错表达式"就会静默进列表 —— 然后每次 render() 都抛，导出直接炸（实测踩过）。 */
  const bad = trialRender(ex);
  if (bad) { if (!silent) hint(zhErr(bad), "err"); return false; }
  st.fns.push({
    expr: ex,
    latex: src,
    color: normColor(st.fns.length),
    on: true,
    /* 来自手写的那一条：把"我当时写的什么样"的缩略图带上，
       列表里 2D 排版旁边就能看到自己的笔迹（识别与显示同源，见 plotink.js） */
    thumb: (opts && opts.thumb) || st.pendingThumb || ""
  });
  st.pendingThumb = "";
  renderList(); render();
  if (!silent) hint("已添加 y = " + ex, "ok");
  return true;
}

function trialRender(ex) {
  const tmp = document.createElement("div");
  tmp.style.cssText = "position:fixed;left:-99999px;top:0;width:80px;height:50px;overflow:hidden";
  document.body.appendChild(tmp);
  try {
    window.functionPlot({
      target: tmp, width: 80, height: 50, grid: false, disableZoom: true,
      xAxis: { domain: [-1, 1] }, yAxis: { domain: [-1, 1] },
      data: [{ fn: ex, nSamples: 40 }]
    });
    return "";
  } catch (e) {
    return (e && e.message) || String(e);
  } finally {
    try { tmp.remove(); } catch (e) { }
  }
}

$("#btn-add").onclick = () => {
  if (addExpr(latexOf())) { setLatex(""); }
};
$("#btn-clear-expr").onclick = () => { setLatex(""); try { mfEl().focus(); } catch (e) { } };

/* ══════════════════════════════════════════════════════════════════════════════
   计算器键盘（1.4.64：换成**真机皮肤**，不再自己画键）

   1.4.63 是我按卡西欧的样子手搓了一套 35 键（6×6 网格）。键位和真机对不上，
   用户明确要求："使用我之前已让你添加的 991CNX 和 CW 型号键盘，不要自行编写新的替代版本"。

   现在这一层是**两张真机正面图**（`casio/fx991cnx/interface.png` 307×615、
   `casio/fx991cncw/interface.png` 284×575 —— 就是计算器模拟器在用的那两张皮肤），
   键帽上的字、机身配色、CLASSWIZ 丝印全是图片本身；我只在上面铺**透明热区**。

   热区坐标不是目测的（`build/_shot-cnx-grid.png` 是对着网格量的）：
     · CNX：按"键帽灰 153 / 白键 235、键缝 77"扫描列边界，数字键取连通域得到的
       40×28 键帽盒；功能键行取每行打印出来的 x 区间。
     · CW：机身是深色圆键，按键上**白字**的行/列直方图定行（y=300/334/369 功能行、
       y=408/449/490/530 数字行，数字列 x=45/93/141/190/238，功能列 6 列 42~241）。
   两台机器的键位表各自独立 —— CW 不是 CNX 缩放，别拿一张表套。

   图片太大（615 高）塞不进 900 高的侧栏，所以**只显示键盘区**（`cropY` 起 `cropH` 高）；
   屏幕那条另做一个紧凑的显示条（它显示"真正喂给绘图库的线性表达式"）。
   ══════════════════════════════════════════════════════════════════════════════ */

/* 键：[x, y, w, h, data-k, 主功能 TeX, SHIFT 功能 TeX, 悬停说明]（单位=该机型图片像素） */
const CASIO_KEYS_X = [
  /* ── 第 1 行：SHIFT / ALPHA / MODE / ON ── */
  [33, 214, 25, 30, "SHIFT", "@shift", "", "SHIFT（黄字层）"],
  [68, 214, 25, 30, "ALPHA", "@inert", "", "ALPHA（绘制器不用）"],
  [195, 214, 28, 30, "MODE", "@inert", "", "SETUP / MODE"],
  [231, 214, 24, 30, "ON", "@inert", "", "ON"],
  /* ── 第 2 行：OPTN / CALC / 定积分 / 变量 x ── */
  [31, 254, 33, 26, "OPTN", "@inert", "", "OPTN"],
  [70, 254, 32, 26, "CALC", "@inert", "", "CALC / SOLVE"],
  [195, 254, 28, 26, "∫dx", "\\int_{#?}^{#?}(#?)dx", "", "定积分"],
  /* 1.4.66：真机右上角这个键印的是**斜体 x**（变量），不是 x⁻¹。
     旧表把它写成 x⁻¹ → 用户按 x 得到 x 的 -1 次方（用户报的正是这一条）。 */
  [231, 254, 24, 26, "x", "x", "", "变量 x"],
  /* ── 第 3 行：分数 / 根号 / x² / x^ / log / ln ── */
  [31, 288, 33, 28, "▭/▭", "\\frac{#?}{#?}", "\\frac{1}{#?}", "分数（SHIFT：1/▭）"],
  [70, 288, 32, 28, "√", "\\sqrt{#?}", "\\sqrt[3]{#?}", "平方根（SHIFT：立方根）"],
  [109, 288, 32, 28, "x²", "x^{2}", "x^{3}", "平方（SHIFT：立方）"],
  /* 真机此键主功能是 x^□（乘方），SHIFT 是 ˣ√（x 次方根）。旧表 SHIFT 写 `^{#?}` 是重抄主功能。 */
  [148, 288, 32, 28, "x^", "^", "\\sqrt[#?]{#?}", "乘方（SHIFT：x 次方根）"],
  [187, 288, 32, 28, "log", "\\log_{10}(#?)", "10^{#?}", "常用对数（SHIFT：10^x）"],
  [226, 288, 32, 28, "ln", "\\ln(#?)", "\\mathrm{e}^{#?}", "自然对数（SHIFT：e^x）"],
  /* ── 第 4 行：(-) / °′″ / x⁻¹ / sin / cos / tan ── */
  [32, 322, 31, 26, "−", "-", "", "负号"],
  /* 真机这一位是 °′″（度分秒），绘制器用不到 → inert。
     1.4.65 及以前把它当变量 x，等于"按度分秒得到 x"，同样是一种错映射。 */
  [70, 322, 32, 26, "°′″", "@inert", "", "度分秒（绘制器不用）"],
  /* 真机这一位就是 x⁻¹（SHIFT 是 x!，阶乘绘制器不支持 → 不给 SHIFT 功能） */
  [109, 322, 32, 26, "x⁻¹", "x^{-1}", "", "倒数"],
  [148, 322, 32, 26, "sin", "\\sin(#?)", "\\arcsin(#?)", "正弦（SHIFT：反正弦）"],
  [187, 322, 32, 26, "cos", "\\cos(#?)", "\\arccos(#?)", "余弦（SHIFT：反余弦）"],
  [226, 322, 32, 26, "tan", "\\tan(#?)", "\\arctan(#?)", "正切（SHIFT：反正切）"],
  /* ── 第 5 行：STO / ENG / ( / ) / S⇔D / M+ ── */
  [31, 356, 33, 24, "STO", "@inert", "", "STO"],
  [70, 356, 32, 24, "ENG", "@inert", "", "ENG"],
  [109, 356, 32, 24, "(", "(", "", "左括号"],
  [148, 356, 32, 24, ")", ")", "", "右括号"],
  [187, 356, 33, 24, "S⇔D", "@inert", "", "S⇔D"],
  [235, 356, 23, 24, "M+", "@inert", "", "M+"],
  /* ── 数字区 5 列 × 4 行（键帽 40×28，列距 46.5） ── */
  [32, 405, 40, 28, "7", "7", "", "7"],
  [78, 405, 40, 28, "8", "8", "", "8"],
  [125, 405, 40, 28, "9", "9", "", "9"],
  [171, 405, 40, 28, "DEL", "@bs", "", "删除一个字符"],
  [218, 405, 40, 28, "AC", "@ac", "", "全部清除"],
  [32, 445, 40, 28, "4", "4", "", "4"],
  [78, 445, 40, 28, "5", "5", "", "5"],
  [125, 445, 40, 28, "6", "6", "", "6"],
  [171, 445, 40, 28, "×", "\\times", "", "乘"],
  [218, 445, 40, 28, "÷", "\\div", "", "除"],
  [32, 485, 40, 28, "1", "1", "", "1"],
  [78, 485, 40, 28, "2", "2", "", "2"],
  [125, 485, 40, 28, "3", "3", "", "3"],
  [171, 485, 40, 28, "+", "+", "", "加"],
  [218, 485, 40, 28, "−2", "-", "", "减"],
  [32, 525, 40, 27, "0", "0", "", "0"],
  [78, 525, 40, 27, ".", ".", "", "小数点"],
  /* 真机是 ×10ˣ（SHIFT：π）。标签写成 π 会让人以为主功能是 π */
  [125, 525, 40, 27, "×10^", "\\times10^{#?}", "\\pi", "×10^（SHIFT：π）"],
  [171, 525, 40, 27, "Ans", "@ans", "", "上一次画出的表达式"],
  [218, 525, 40, 27, "＝", "@eq", "", "画这条曲线"]
];

/* CW：圆键。功能行 6 列（y=300 顶排 / 334 / 369），数字行 5 列（y=408/449/490/530）。
   键帽是圆的，热区用 34×32 的方框套在圆心（比键帽略小，相邻键不会抢点击）。 */
const CASIO_KEYS_CW = [
  /* 顶排：SHIFT / 变量 / f(x) / 方向键 / 目录 / 工具
     1.4.66：这一排原来整体错位一格（把方向键叫"目录"、目录叫"工具"、工具叫"设置"）。
     全是 inert，不影响插入内容，但提示文字必须和键帽一致，否则自查时会误判。 */
  [25, 284, 34, 32, "SHIFT", "@shift", "", "SHIFT（蓝字层）"],
  [65, 284, 34, 32, "VAR", "@inert", "", "变量"],
  [105, 284, 34, 32, "f(x)", "@inert", "", "f(x)"],
  [145, 284, 34, 32, "▽", "@inert", "", "方向键"],
  [185, 284, 34, 32, "目录", "@inert", "", "目录"],
  [225, 284, 34, 32, "工具", "@inert", "", "工具"],
  /* 第 2 行：x / 分数 / 根号 / 乘方 / 平方 / 对数 */
  /* 真机 x 键的 SHIFT 是 °′″（度分秒），不是 e。1.4.65 及以前把 e 挂在 x 上（错位一格）。 */
  [25, 318, 34, 32, "x", "x", "", "变量 x"],
  [65, 318, 34, 32, "▭/▭", "\\frac{#?}{#?}", "\\frac{1}{#?}", "分数（SHIFT：1/▭）"],
  [105, 318, 34, 32, "√", "\\sqrt{#?}", "\\sqrt[3]{#?}", "平方根（SHIFT：立方根）"],
  /* 真机此键 SHIFT 是 ˣ√（x 次方根），旧表留空 */
  [145, 318, 34, 32, "x^", "^", "\\sqrt[#?]{#?}", "乘方（SHIFT：x 次方根）"],
  [185, 318, 34, 32, "x²", "x^{2}", "x^{3}", "平方（SHIFT：立方）"],
  [225, 318, 34, 32, "log", "\\log_{10}(#?)", "\\ln(#?)", "常用对数（SHIFT：ln）"],
  /* 第 3 行：(-) / sin / cos / tan / ( / ) */
  /* 真机 (-) 的 SHIFT 是 e（自然常数）。旧表留空，同时把 e 错挂到了 x 上。 */
  [25, 353, 34, 32, "−", "-", "\\mathrm{e}", "负号（SHIFT：e）"],
  [65, 353, 34, 32, "sin", "\\sin(#?)", "\\arcsin(#?)", "正弦（SHIFT：反正弦）"],
  [105, 353, 34, 32, "cos", "\\cos(#?)", "\\arccos(#?)", "余弦（SHIFT：反余弦）"],
  [145, 353, 34, 32, "tan", "\\tan(#?)", "\\arctan(#?)", "正切（SHIFT：反正切）"],
  [185, 353, 34, 32, "(", "(", "", "左括号"],
  [225, 353, 34, 32, ")", ")", "", "右括号"],
  /* 数字区 */
  [28, 392, 34, 32, "7", "7", "", "7"],
  [76, 392, 34, 32, "8", "8", "", "8"],
  [124, 392, 34, 32, "9", "9", "", "9"],
  [173, 392, 34, 32, "DEL", "@bs", "", "删除一个字符"],
  [221, 392, 34, 32, "AC", "@ac", "", "全部清除"],
  [28, 433, 34, 32, "4", "4", "", "4"],
  [76, 433, 34, 32, "5", "5", "", "5"],
  [124, 433, 34, 32, "6", "6", "", "6"],
  [173, 433, 34, 32, "×", "\\times", "", "乘"],
  [221, 433, 34, 32, "÷", "\\div", "", "除"],
  [28, 474, 34, 32, "1", "1", "", "1"],
  [76, 474, 34, 32, "2", "2", "", "2"],
  [124, 474, 34, 32, "3", "3", "", "3"],
  [173, 474, 34, 32, "+", "+", "", "加"],
  [221, 474, 34, 32, "−2", "-", "", "减"],
  [28, 514, 34, 32, "0", "0", "", "0"],
  [76, 514, 34, 32, ".", ".", "", "小数点"],
  [124, 514, 34, 32, "×10^", "\\times10^{#?}", "\\pi", "×10^（SHIFT：π）"],
  /* 真机此位是"格式"键，Ans 是它的副功能；绘制器要 Ans → 主功能给 Ans，标题说明出处 */
  [173, 514, 34, 32, "Ans", "@ans", "", "Ans（真机此位为格式）"],
  [221, 514, 34, 32, "＝", "@eq", "", "画这条曲线"]
];

const CASIO_SKINS = {
  x: {
    name: "fx-991CN X", src: "casio/fx991cnx/interface.png",
    W: 307, H: 615, cropY: 196, cropH: 372, bg: "#3b414a", keys: CASIO_KEYS_X
  },
  cw: {
    name: "fx-991CN CW", src: "casio/fx991cncw/interface.png",
    W: 284, H: 575, cropY: 262, cropH: 296, bg: "#23262b", keys: CASIO_KEYS_CW
  }
};

const KB = { shift: false, skin: "x" };

function kbSkin() { return CASIO_SKINS[KB.skin] || CASIO_SKINS.x; }

function kbFlags() {
  const f = document.getElementById("casio-flag");
  if (f) f.textContent = KB.shift ? "S" : "";
  const sh = document.querySelector('#kb .key[data-k="SHIFT"]');
  if (sh) sh.classList.toggle("on", KB.shift);
}

/* 皮肤 → 真机图片 + 透明热区。热区按"图片像素 → 裁切区百分比"换算，
   侧栏宽度怎么变都跟着等比缩放。 */
function buildKeyboard() {
  const sk = kbSkin();
  const kb = $("#kb");
  const body = $("#casio-body");
  const face = $("#casio-face");
  if (!kb || !body || !face) return;
  face.src = sk.src;
  face.alt = "CASIO " + sk.name;
  body.style.background = sk.bg;
  body.style.aspectRatio = sk.W + " / " + sk.cropH;
  /* 只露出键盘区：整图上移，屏幕与顶盖留在裁切外 */
  face.style.top = (-(sk.cropY / sk.cropH) * 100).toFixed(3) + "%";
  kb.innerHTML = "";
  sk.keys.forEach(k => {
    const [x, y, w, h, dk, main, s2, title] = k;
    const b = document.createElement("button");
    b.className = "key";
    b.dataset.k = dk;
    if (title) b.title = title;
    b.style.left = (x / sk.W * 100).toFixed(3) + "%";
    b.style.top = ((y - sk.cropY) / sk.cropH * 100).toFixed(3) + "%";
    b.style.width = (w / sk.W * 100).toFixed(3) + "%";
    b.style.height = (h / sk.cropH * 100).toFixed(3) + "%";
    if (s2) {
      const e = document.createElement("span");
      e.className = "s2"; e.textContent = s2;
      b.appendChild(e);
    }
    /* 不抢焦点，否则每按一下就掉光标 */
    b.addEventListener("mousedown", e => e.preventDefault());
    b.onclick = () => pressKey(main, s2);
    kb.appendChild(b);
  });
  const note = $("#casio-note");
  if (note) note.textContent = "真机皮肤 · " + sk.name;
  const sel = $("#casio-model");
  if (sel) sel.value = KB.skin;
  kbFlags();
}

function setCasioSkin(id) {
  KB.skin = CASIO_SKINS[id] ? id : "x";
  try { localStorage.setItem("wb.casioSkin", KB.skin); } catch (e) { }
  buildKeyboard();
}

function pressKey(main, s2tex) {
  if (main === "@shift") { KB.shift = !KB.shift; kbFlags(); return; }
  let tex = main;
  if (KB.shift && s2tex) tex = s2tex;
  KB.shift = false; kbFlags();

  if (tex === "@bs") { try { mfEl().executeCommand("deleteBackward"); } catch (e) { } syncScreen(); return; }
  if (tex === "@ac") { setLatex(""); return; }
  if (tex === "@eq") { if (addExpr(latexOf())) setLatex(""); return; }
  if (tex === "@ans") { const last = st.fns.filter(f => f.latex).pop(); tex = last ? last.latex : "0"; }
  if (tex === "@inert") { return; }        /* 真机上有、绘制器用不到的键：按了不插入 */
  insertTex(tex);
}

/* ══════════════════════════════════════════════════════════════════════════════
   专用函数键盘（1.0.9，安卓/触屏）

   为什么换掉卡西欧皮肤键盘：那是**桌面**的画法 —— 1280 宽的侧栏放得下 298px 的
   机身图，键距 47px；手机侧栏只有 190px 宽，真机皮肤的键距缩到 22px，
   手指必然串键，而且 SHIFT 层（黄字）在触屏上根本没人会用。
   这里换成**按功能分组的格子键盘**：数字 / 运算符 / 括号 / 常用函数 / 编辑键，
   每个键一个 TeX 片段，直接进 MathLive 的 2D 数学域（插入的样子=排版的样子）。

   桌面（Electron）仍走卡西欧皮肤那条路 —— `MOBILE_KBD` 只在安卓/触屏 UA
   或显式 `?kbd=fn` 时为真，所以同一份 plot.js 两端各用各的输入法。
   ══════════════════════════════════════════════════════════════════════════════ */
const MOBILE_KBD = /Android|iPhone|iPad|iPod|HarmonyOS|Mobile/i.test(navigator.userAgent)
  || /[?&]kbd=fn\b/.test(location.search);

/* [标签, 插入的 TeX, 样式类, 无障碍标题] —— 顺序即视觉顺序（5 列） */
const FN_KEYS = [
  ["AC",   "@ac", "act", "清空表达式"],
  ["←",    "@bs", "act", "退格"],
  ["( )",  "\\left(#?\\right)", "op", "括号（成对插入）"],
  [",",    ",",   "op", "逗号（函数多参数）"],
  ["÷",    "\\div", "op", "除"],

  ["7", "7", "num"], ["8", "8", "num"], ["9", "9", "num"],
  ["×", "\\times", "op", "乘"],
  ["^", "^{#?}", "op", "乘方 / 上标"],

  ["4", "4", "num"], ["5", "5", "num"], ["6", "6", "num"],
  ["−", "-", "op", "减"],
  ["√", "\\sqrt{#?}", "fn", "平方根"],

  ["1", "1", "num"], ["2", "2", "num"], ["3", "3", "num"],
  ["+", "+", "op", "加"],
  ["x²", "^{2}", "fn", "平方"],

  ["0", "0", "num"], [".", ".", "num"],
  ["x", "x", "op", "自变量 x"],
  ["π", "\\pi", "fn", "圆周率 π"],
  ["e", "e", "fn", "自然常数 e"],

  ["sin", "\\sin\\left(#?\\right)", "fn", "sin"],
  ["cos", "\\cos\\left(#?\\right)", "fn", "cos"],
  ["tan", "\\tan\\left(#?\\right)", "fn", "tan"],
  ["ln",  "\\ln\\left(#?\\right)",  "fn", "自然对数 ln"],
  ["log", "\\log\\left(#?\\right)", "fn", "常用对数 log"],

  ["|x|", "\\left|#?\\right|", "fn", "绝对值"],
  ["1/x", "\\frac{1}{#?}", "fn", "倒数"],
  ["∫dx", "\\int_{#?}^{#?}(#?)dx", "fn", "定积分"],
  ["³√", "\\sqrt[3]{#?}", "fn", "立方根"],
  ["sin⁻¹", "\\arcsin\\left(#?\\right)", "fn", "反正弦"],
];

function buildFnKeyboard() {
  const box = $("#fnkbd");
  if (!box) return;
  const grid = document.getElementById("fn-grid");
  if (!grid) return;

  /* 那块"机器读的一行"（#casio-screen）在两套键盘里是同一个语义 ——
     直接把它搬过来复用，而不是再复制一份 DOM（复制就会出现重复 id，
     syncScreen() 只会更新第一个）。 */
  const screen = document.getElementById("casio-screen");
  if (screen && screen.parentNode !== box) box.insertBefore(screen, box.firstChild);

  grid.innerHTML = "";
  FN_KEYS.forEach(([label, tex, cls, title]) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "fk " + (cls || "");
    b.dataset.k = tex;
    b.textContent = label;
    if (title) b.title = title;
    b.setAttribute("aria-label", title || label);
    /* 不抢焦点：MathLive 的光标一旦失焦，insert 会插到错误的位置。
       只用 click（触摸与鼠标都发），不要 touchstart+click 双绑 —— 那会插两次。 */
    b.addEventListener("mousedown", (e) => e.preventDefault());
    b.addEventListener("click", () => pressKey(tex));
    grid.appendChild(b);
  });

  const draw = document.getElementById("fn-draw");
  if (draw && !draw._wbWired) {
    draw._wbWired = true;
    draw.addEventListener("mousedown", (e) => e.preventDefault());
    draw.addEventListener("click", () => pressKey("@eq"));
  }

  /* 用类而不是 hidden：见 plot.html 里 #sec-kbd.fn 那段注释 */
  const sec = document.getElementById("sec-kbd");
  if (sec) sec.classList.add("fn");

  /* 顶部表达式框旁边那个「绘制」在手机上会和键盘底下的 #fn-draw 重复 ——
     两个主按钮相距不到 200px，用户会犹豫点哪个（键盘底那个跟着手指走，留着）。
     顶部只留「清空」。桌面不跑这里，所以桌面的 #btn-add 一个字节都不动。 */
  const addBtn = document.getElementById("btn-add");
  if (addBtn) addBtn.style.display = "none";
  box.hidden = false;
  const h = document.getElementById("kbd-title");
  if (h) h.innerHTML = '函数键盘 <span class="sub">数字 / 运算符 / 括号 / 常用函数 · 点「绘制」出图</span>';
  syncScreen();
}

(function initKeyboard() {
  if (MOBILE_KBD) { buildFnKeyboard(); return; }
  try {
    const v = localStorage.getItem("wb.casioSkin");
    if (v && CASIO_SKINS[v]) KB.skin = v;
  } catch (e) { }
  buildKeyboard();
  const sel = $("#casio-model");
  if (sel) sel.onchange = () => setCasioSkin(sel.value);
})();

/* ── 导出 PNG / 插入 / 复制 ───────────────────────────────────────── */
function exportPNG(scale) {
  return new Promise((resolve, reject) => {
    if (!st.fns.some(f => f.on)) { reject(new Error("还没有可导出的曲线")); return; }
    const w = Math.round(st.w * scale), h = Math.round(st.h * scale);
    /* 按导出尺寸**重画一遍**再做矢量序列化：直接在屏幕上那张 SVG 上放大，
       采样密度还是按屏幕宽度算的，3× 时曲线会有可见的多边形棱角。 */
    const tmp = document.createElement("div");
    tmp.style.cssText = "position:fixed;left:-99999px;top:0;width:" + w + "px;height:" + h + "px";
    document.body.appendChild(tmp);
    let svg;
    try {
      window.functionPlot({
        target: tmp, width: w, height: h, grid: true, disableZoom: true,
        xAxis: { domain: domX(), label: "x" },
        yAxis: { domain: domY(), label: "y" },
        data: st.fns.filter(f => f.on).map(f => ({
          fn: f.expr, color: f.color, nSamples: Math.max(1200, w * 2)
        }))
      });
      svg = tmp.querySelector("svg");
    } catch (e) {
      document.body.removeChild(tmp);
      reject(e); return;
    }
    if (!svg) { document.body.removeChild(tmp); reject(new Error("画布没有生成")); return; }
    const clone = svg.cloneNode(true);
    clone.setAttribute("xmlns", NS);
    clone.setAttribute("width", w);
    clone.setAttribute("height", h);
    /* 白底：不铺底的话 PNG 是透明的，贴到白板上遇到深色板面会看不清 */
    const bg = document.createElementNS(NS, "rect");
    bg.setAttribute("x", "0"); bg.setAttribute("y", "0");
    bg.setAttribute("width", String(w)); bg.setAttribute("height", String(h));
    bg.setAttribute("fill", "#ffffff");
    clone.insertBefore(bg, clone.firstChild);
    const src = new XMLSerializer().serializeToString(clone);
    document.body.removeChild(tmp);

    const img = new Image();
    img.onload = () => {
      try {
        const cv = document.createElement("canvas");
        cv.width = w; cv.height = h;
        const ctx = cv.getContext("2d");
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve({ dataUrl: cv.toDataURL("image/png"), w, h, cssW: st.w, cssH: st.h });
      } catch (e) { reject(e); }
    };
    img.onerror = () => reject(new Error("图片渲染失败"));
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(src);
  });
}

function busy(on) {
  document.querySelectorAll("#bar button").forEach(b => { b.disabled = !!on; });
}

$("#btn-insert").onclick = async () => {
  busy(true);
  try {
    const r = await exportPNG(Number($("#scale-sel").value) || 2);
    const res = await window.plotBridge.insert(r.dataUrl, r.cssW, r.cssH);
    if (res && res.ok) hint("已插入白板（" + r.w + "×" + r.h + " 像素，白板上显示 " +
      Math.round(r.cssW) + "×" + Math.round(r.cssH) + "）", "ok");
    else hint("插入失败：" + ((res && res.error) || "未知原因"), "err");
  } catch (e) {
    hint("插入失败：" + (e && e.message), "err");
  } finally { busy(false); }
};

$("#btn-copy").onclick = async () => {
  busy(true);
  try {
    const r = await exportPNG(Number($("#scale-sel").value) || 2);
    const res = await window.plotBridge.copy(r.dataUrl);
    if (res && res.ok) hint("图片已复制到剪贴板（" + r.w + "×" + r.h + "），可直接粘贴到别处", "ok");
    else hint("复制失败：" + ((res && res.error) || "未知原因"), "err");
  } catch (e) {
    hint("复制失败：" + (e && e.message), "err");
  } finally { busy(false); }
};

/* ── 启动：给一条示例曲线，免得窗口打开是空白 ─────────────────── */
window.addEventListener("DOMContentLoaded", () => {
  setLatex("x^{2}/4");
  addExpr("x^{2}/4", true);
  renderList();
  render();
  syncScreen();
  try { mfEl().focus(); } catch (e) { }
});

/* 给 plotink.js（手写区）与回归用：
   LaTeX 是唯一表示 —— 手写识别的结果通过 setLatex/adopt 进 2D 域，
   于是"认出来的样子"和"打出来的样子"永远是同一套排版。 */
window.PlotUI = {
  insText: (t) => insertTex(t),
  addExpr: (t) => addExpr(t),
  addLatex: (t, opt) => addExpr(t, false, opt),
  hint: (t, k) => hint(t, k),
  latexToExpr: (t) => latexToExpr(t),
  cleanExpr: (t) => cleanExpr(t),
  latex: () => latexOf(),
  setLatex: (t) => { setLatex(t); try { mfEl().focus(); } catch (e) { } },
  clearInput: () => setLatex(""),
  setThumb: (d) => { st.pendingThumb = d || ""; },
  syncScreen: () => syncScreen(),
  refresh: () => renderList(),
  fns: () => st.fns.map(f => ({ expr: f.expr, latex: f.latex, on: f.on, thumb: !!f.thumb })),
  markup: null,          /* 由 plotmath.js（MathLive 模块）填上 */
  ready: () => !!(window.PlotUI.markup)
};
