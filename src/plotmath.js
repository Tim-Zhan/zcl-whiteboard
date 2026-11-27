/* ══════════════════════════════════════════════════════════════════════════════
   1.4.63 MathLive 接入 —— 把 LaTeX 排成"手写数学的样子"

   为什么要它：用户要的是「平方就是右上角那个小 2、分数是上下两层、根号带横线」，
   纯文本输入框永远做不到。MathLive（MIT，0.111.4）做两件事：
     · `<math-field>`：**可编辑的 2D 数学域** —— 光标能点进分数里改分子、点进指数
       改指数，改完导出的还是 LaTeX；
     · `convertLatexToMarkup()`：把 LaTeX 静态排成 HTML（函数列表、识别候选卡用）。

   三个必须踩准的点：
   ① **字体必须离线**：`fontsDirectory` 指向随包的 `mathlive/fonts/`。不设的话
      MathLive 会去拉 CDN，离线机器上整块公式变成空白。
   ② **`mathVirtualKeyboardPolicy = "manual"`**：MathLive 自带一个软键盘，会和
      我们搬过来的卡西欧面板打架 —— 这里必须关掉它的自动弹出。
   ③ **LaTeX 是唯一表示**：手写识别的结果、键盘敲出来的结果、列表里显示的结果，
      三者是同一个 LaTeX 的三次投影，所以显示与识别不会各说一套。
   ══════════════════════════════════════════════════════════════════════════════ */
import { MathfieldElement, convertLatexToMarkup } from "./mathlive/mathlive.min.mjs";

/* ① 字体走本地目录（相对 page URL 拼成绝对 URL，wbapp:// 下同样有效） */
try {
  MathfieldElement.fontsDirectory = new URL("./mathlive/fonts/", location.href).href;
} catch (e) { }
try { MathfieldElement.soundsDirectory = null; } catch (e) { }

const mf = document.getElementById("in-expr");

function staticMarkup(latex) {
  const src = String(latex == null ? "" : latex);
  if (!src.trim()) return "";
  try {
    return convertLatexToMarkup(src, { mathstyle: "displaystyle" });
  } catch (e) {
    return "";
  }
}

if (mf) {
  /* ② 自带软键盘会跟卡西欧面板抢位置 —— 关掉自动弹出 */
  try { mf.mathVirtualKeyboardPolicy = "manual"; } catch (e) { }
  /* 右上角那个「≡」菜单键会把 MathLive 自己的一套菜单/软键盘放出来，
     和我们的按键面板重复。`menuItems = []` 不管用（它只清菜单项），
     `::part()` 也选不中（这个部件没有暴露 part），所以直接往它的 shadow root
     塞一条样式。shadow root 是 open 的，注入失败也不影响别的功能。 */
  try { mf.menuItems = []; } catch (e) { }
  try {
    const sr = mf.shadowRoot;
    if (sr && !sr.querySelector("#wb-hide-menu")) {
      const st = document.createElement("style");
      st.id = "wb-hide-menu";
      st.textContent = ".ML__menu-toggle{display:none!important}" +
        ".ML__virtual-keyboard-toggle{display:none!important}";
      sr.appendChild(st);
    }
  } catch (e) { }
  /* 敲 "sin(" 时就该出正体 sin，而不是 s·i·n 三个斜体字母。
     只补自己这套最常用的几个，别把默认快捷输入整张表覆盖掉。 */
  try {
    const base = mf.inlineShortcuts || {};
    mf.inlineShortcuts = Object.assign({}, base, {
      "sin": "\\sin(#?)", "cos": "\\cos(#?)", "tan": "\\tan(#?)",
      "log": "\\log(#?)", "ln": "\\ln(#?)",
      "asin": "\\arcsin(#?)", "acos": "\\arccos(#?)", "atan": "\\arctan(#?)",
      "pi": "\\pi", "abs": "abs(#?)"
    });
  } catch (e) { }
  /* 每次内容变化都刷新一下"机器读的那一行"（位于计算器显示屏上） */
  mf.addEventListener("input", () => {
    try { window.PlotUI && window.PlotUI.syncScreen && window.PlotUI.syncScreen(); } catch (e) { }
  });
  mf.addEventListener("focus", () => {
    try { window.PlotUI && window.PlotUI.syncScreen && window.PlotUI.syncScreen(); } catch (e) { }
  });
}

/* 交给 plot.js：拿到了 markup 之后，函数列表要按 2D 排版重画一遍 */
if (window.PlotUI) {
  window.PlotUI.markup = staticMarkup;
  window.PlotUI.mlive = { MathfieldElement, convertLatexToMarkup };
  window.PlotUI.mf = () => mf;
  try { window.PlotUI.refresh && window.PlotUI.refresh(); } catch (e) { }
  try { window.PlotUI.syncScreen && window.PlotUI.syncScreen(); } catch (e) { }
}
