/* check-kbmap.js —— 计算器软键盘【标签 ↔ 插入内容】一致性（1.4.66）
   起因（用户原话）：
     「函数中绘制键盘按钮的映射存在错误，例如 cnx 键盘里 x 被错误映射为 x 的 -1 次方，
       请全面自查所有按键映射并逐一纠正错误的映射关系。」

   那一类 bug 的共同点：**键帽上印的字和按下去插入的东西不是一回事**。人眼只能靠
   "按一下看结果"逐键试，所以必须用机器把两张键位表整个扫一遍。本套不看截图，
   直接把 plot.js 里的 CASIO_KEYS_X / CASIO_KEYS_CW 两个数组字面量取出来求值，
   再逐键比对：

     ① 标签↔载荷（`RULES` 精确表）：x 必须是 x，x⁻¹ 必须是 x 的 -1 次方，数字就是数字……
     ② **反向**：任何插入 `x^{-1}` 的键，标签必须真的是 x⁻¹ —— 用户报的正是这条被违反；
     ③ SHIFT 副功能不许是主功能的复制（旧表里 x^ 的 SHIFT 写 `^{#?}`，等于按两下同一个键）；
     ④ 标题里写了「SHIFT：xxx」就必须真的配了 SHIFT 载荷；
     ⑤ 热区不越界、不与同表其它键大面积重叠（重叠 >30% = 按 A 出 B 的另一种形态）；
     ⑥ 每张表都要有且只有一个变量 x 键、一个等号键（画曲线的入口）。
   用法：node verify/check-kbmap.js */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const BUILD = path.resolve(__dirname, "..");
const SRC = process.argv[2] ? path.resolve(process.argv[2]) : path.join(BUILD, "app", "plot.js");

let PASS = 0, FAIL = 0;
const chk = (n, ok, ex) => {
  const line = (ok ? "  PASS " : "  FAIL ") + n + (ex ? "   [" + ex + "]" : "");
  if (ok) PASS++; else FAIL++;
  console.log(line);
};

/* 从源码里抠出 `const NAME = [ ... ];` 的数组字面量并求值 */
function grabArray(src, name) {
  const i = src.indexOf("const " + name + " = [");
  if (i < 0) throw new Error("找不到 " + name);
  const start = src.indexOf("[", i);
  let depth = 0, inStr = false, q = "", end = -1;
  for (let k = start; k < src.length; k++) {
    const c = src[k];
    if (inStr) {
      if (c === "\\") { k++; continue; }
      if (c === q) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") { inStr = true; q = c; continue; }
    if (c === "[") depth++;
    else if (c === "]") { depth--; if (depth === 0) { end = k + 1; break; } }
  }
  if (end < 0) throw new Error(name + " 括号不闭合");
  const lit = src.slice(start, end);
  return vm.runInNewContext(lit, Object.create(null), { timeout: 1000 });
}

/* ── 标签 → 必须插入的 TeX（精确） ──
   只用"键帽上能一眼读出来的字"当键：数字、小数点、变量 x、幂、括号、四则、函数名。 */
const RULES = {
  "0": "0", "1": "1", "2": "2", "3": "3", "4": "4", "5": "5",
  "6": "6", "7": "7", "8": "8", "9": "9", ".": ".",
  "x": "x", "x²": "x^{2}", "x³": "x^{3}", "x⁻¹": "x^{-1}", "×10^": "\\times10^{#?}",
  "(": "(", ")": ")", "+": "+", "−": "-", "−2": "-", "×": "\\times", "÷": "\\div",
  "√": "\\sqrt{#?}", "▭/▭": "\\frac{#?}{#?}",
  "sin": "\\sin(#?)", "cos": "\\cos(#?)", "tan": "\\tan(#?)",
  "log": "\\log_{10}(#?)", "ln": "\\ln(#?)"
};

/* ── 真机版式（独立真值，逐个键读的两张皮肤图） ──
   ⚠ 这份清单的来源是**图**，不是键位表：`casio/fx991cnx/interface.png`（307×615）与
   `casio/fx991cncw/interface.png`（284×575）。量法：按 y 分行、行内按 x 从左到右。
   之所以要单独写死一份：1.4.65 及以前的错法【标签和载荷是自洽的】——
   `[231,254,"x⁻¹","x^{-1}"]` 挑不出毛病，但它压在真机印着**斜体 x** 的那个键位上，
   于是用户按 x 得到 x 的 -1 次方。只有"真机版式"这一份外部真值能抓住这一类错。
   改表时必须先对着图核一遍这里，不许反过来照着表改清单。 */
const LAYOUT_CNX = {
  214: ["SHIFT", "ALPHA", "MODE", "ON"],
  254: ["OPTN", "CALC", "∫dx", "x"],
  288: ["▭/▭", "√", "x²", "x^", "log", "ln"],
  322: ["−", "°′″", "x⁻¹", "sin", "cos", "tan"],
  356: ["STO", "ENG", "(", ")", "S⇔D", "M+"],
  405: ["7", "8", "9", "DEL", "AC"],
  445: ["4", "5", "6", "×", "÷"],
  485: ["1", "2", "3", "+", "−2"],
  525: ["0", ".", "×10^", "Ans", "＝"]
};
const LAYOUT_CW = {
  284: ["SHIFT", "VAR", "f(x)", "▽", "目录", "工具"],
  318: ["x", "▭/▭", "√", "x^", "x²", "log"],
  353: ["−", "sin", "cos", "tan", "(", ")"],
  392: ["7", "8", "9", "DEL", "AC"],
  433: ["4", "5", "6", "×", "÷"],
  474: ["1", "2", "3", "+", "−2"],
  514: ["0", ".", "×10^", "Ans", "＝"]
};

const SRC_TXT = fs.readFileSync(SRC, "utf8");
const TABLES = [
  { id: "CNX", keys: grabArray(SRC_TXT, "CASIO_KEYS_X"), W: 307, cropY: 196, cropH: 372, layout: LAYOUT_CNX },
  { id: "CW", keys: grabArray(SRC_TXT, "CASIO_KEYS_CW"), W: 284, cropY: 262, cropH: 296, layout: LAYOUT_CW }
];

for (const T of TABLES) {
  const K = T.keys;
  console.log("\n── " + T.id + "（" + K.length + " 键）──");
  chk(T.id + " 键位表能解析且键数合理（20~60）", K.length >= 20 && K.length <= 60, "n=" + K.length);

  /* 结构自检 */
  let badShape = [];
  K.forEach((k, i) => {
    if (!Array.isArray(k) || k.length < 7) { badShape.push(i + ":len" + (k && k.length)); return; }
    const [x, y, w, h, dk, main] = k;
    if (![x, y, w, h].every(v => typeof v === "number" && isFinite(v))) badShape.push(i + ":geo");
    if (w <= 0 || h <= 0) badShape.push(i + ":size");
    if (typeof dk !== "string" || !dk) badShape.push(i + ":label");
    if (typeof main !== "string" || !main) badShape.push(i + ":payload");
  });
  chk(T.id + " 每个键都有 {x,y,w,h,标签,主载荷}", badShape.length === 0, badShape.join(","));

  /* ① 标签 ↔ 载荷 */
  const mism = [];
  K.forEach(k => {
    const dk = k[4], main = k[5];
    if (!(dk in RULES)) return;
    if (main !== RULES[dk]) mism.push(dk + " → " + main + "（应为 " + RULES[dk] + "）");
  });
  chk(T.id + " ① 标签与实际插入内容一致", mism.length === 0, mism.join(" ; "));

  /* ② 反向：x^{-1} 只能挂在标着 x⁻¹ 的键上（用户报的那条 bug） */
  const inv = K.filter(k => /x\^\{?-1\}?/.test(String(k[5])) && !/⁻¹/.test(String(k[4])));
  chk(T.id + " ② 没有「标签不是 x⁻¹ 却插入 x 的 -1 次方」的键", inv.length === 0,
    inv.map(k => k[4] + " → " + k[5]).join(" ; "));
  /* 反向也查一遍：标着 x⁻¹ 的键必须真的插入 -1 次方（不许插 x³） */
  const inv2 = K.filter(k => /⁻¹/.test(String(k[4])) && !/x\^\{?-1\}?/.test(String(k[5])));
  chk(T.id + " ②b 标着 x⁻¹ 的键确实插入倒数", inv2.length === 0,
    inv2.map(k => k[4] + " → " + k[5]).join(" ; "));

  /* ③ SHIFT 不许是主功能的复制 */
  const dup = K.filter(k => k[6] && k[6] === k[5]).map(k => k[4] + ":" + k[5]);
  chk(T.id + " ③ SHIFT 副功能不是主功能的复制", dup.length === 0, dup.join(" ; "));

  /* ④ 标题写了 SHIFT：xxx 就必须配 s2 */
  const lied = K.filter(k => /SHIFT[：:]/.test(String(k[7] || "")) && !k[6]).map(k => k[4]);
  chk(T.id + " ④ 标题承诺了 SHIFT 功能就必须真的配了", lied.length === 0, lied.join(","));

  /* ⑤ 热区：不越界 + 不与其它键大面积重叠 */
  const oob = K.filter(k => k[0] < 0 || k[1] < T.cropY || k[0] + k[2] > T.W + 0.5 ||
    k[1] + k[3] > T.cropY + T.cropH + 0.5).map(k => k[4]);
  chk(T.id + " ⑤ 热区都在皮肤裁切范围内", oob.length === 0, oob.join(","));
  const ov = [];
  for (let i = 0; i < K.length; i++) for (let j = i + 1; j < K.length; j++) {
    const a = K[i], b = K[j];
    const ix = Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]));
    const iy = Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]));
    const inter = ix * iy;
    const area = Math.min(a[2] * a[3], b[2] * b[3]);
    if (area > 0 && inter / area > 0.3) ov.push(a[4] + "∩" + b[4] + "=" + Math.round(inter / area * 100) + "%");
  }
  chk(T.id + " ⑤b 热区之间没有 >30% 的重叠（重叠=按 A 出 B）", ov.length === 0, ov.join(" ; "));

  /* ⑥ 必须有唯一的变量 x 与等号 */
  const xs = K.filter(k => k[4] === "x" && k[5] === "x");
  const eqs = K.filter(k => k[5] === "@eq");
  chk(T.id + " ⑥ 有且只有一个变量 x 键", xs.length === 1, "n=" + xs.length);
  chk(T.id + " ⑥b 有且只有一个等号（画曲线）键", eqs.length === 1, "n=" + eqs.length);

  /* ⑦ 键帽文字必须和真机版式一致（外部真值，见 LAYOUT_* 的注释） */
  const byRow = {};
  K.forEach(k => { (byRow[k[1]] = byRow[k[1]] || []).push(k); });
  const rows = Object.keys(byRow).map(Number).sort((a, b) => a - b);
  const expRows = Object.keys(T.layout).map(Number).sort((a, b) => a - b);
  const rowDiff = [];
  if (rows.length !== expRows.length) rowDiff.push("行数 " + rows.length + " ≠ " + expRows.length);
  expRows.forEach((y, i) => {
    const got = (byRow[y] || []).slice().sort((a, b) => a[0] - b[0]).map(k => k[4]);
    const want = T.layout[y];
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      rowDiff.push("y=" + y + " 得到 [" + got.join(",") + "] 应为 [" + want.join(",") + "]");
    }
  });
  chk(T.id + " ⑦ 每一行的键帽文字与真机版式逐位一致", rowDiff.length === 0, rowDiff.join(" | "));
}

/* 跨皮肤：两台机器的 x 键必须都能用同一套规则命中（防止有人只改一张表） */
const cnxX = TABLES[0].keys.filter(k => k[4] === "x")[0];
const cwX = TABLES[1].keys.filter(k => k[4] === "x")[0];
chk("两张皮肤的 x 键插入内容相同", !!cnxX && !!cwX && cnxX[5] === cwX[5], (cnxX && cnxX[5]) + " vs " + (cwX && cwX[5]));

console.log("\n__WB_RESULT__ pass=" + PASS + " fail=" + FAIL);
console.log("结果：" + PASS + " 通过 / " + FAIL + " 失败");
process.exitCode = FAIL ? 1 : 0;
