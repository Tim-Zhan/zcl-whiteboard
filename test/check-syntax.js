/* 提取 Whiteboard.html 里【所有】内联脚本逐个做语法校验
   用法：node build/verify/check-syntax.js <可选：html 路径>

   2026-11-08 修（差点打不出包）：原来只找第一段 `<script>`（头部那段 11 行的动效预置），
   主脚本 1.1MB 完全没被检查。这次改橡皮收尾时误留了一个没闭合的块注释，
   头部检查照样报 OK，但整个应用在真机上白屏（S is not defined）。
   现在：所有内联脚本都过一遍 node --check，任何一段挂了都直接失败并指出行号范围。 */
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");

const SRC = path.resolve(process.argv[2] || path.join(__dirname, "..", "..", "src", "Whiteboard.html"));
const html = fs.readFileSync(SRC, "utf8");

/* 用正则扫所有 <script ...> ... </script>，跳过带 src 的外链脚本 */
const re = /<script([^>]*)>([\s\S]*?)<\/script>/gi;
const parts = [];
let m;
while ((m = re.exec(html))) {
  const attrs = m[1] || "";
  if (/\bsrc\s*=/i.test(attrs)) continue;
  const body = m[2];
  if (!body.trim()) continue;
  const startLine = html.slice(0, m.index + m[0].indexOf(">") + 1).split("\n").length;
  const endLine = startLine + body.split("\n").length - 1;
  parts.push({ body, startLine, endLine });
}
if (!parts.length) { console.error("找不到任何内联脚本"); process.exit(2); }

let bad = 0;
parts.forEach((p, i) => {
  const tmp = path.join(os.tmpdir(), `wb_inline_check_${i}.js`);
  fs.writeFileSync(tmp, p.body, "utf8");
  try {
    execFileSync(process.execPath, ["--check", tmp], { stdio: "pipe" });
    console.log(`  内联脚本 #${i + 1} 语法 OK（${p.startLine}~${p.endLine} 行，${p.body.length} 字符）`);
  } catch (e) {
    bad++;
    const msg = String((e.stderr && e.stderr.toString()) || e.message || "").trim();
    console.error(`  内联脚本 #${i + 1} 语法错误（${p.startLine}~${p.endLine} 行）：\n${msg}`);
  }
});
if (bad) { console.error(`\n${bad} 段脚本有语法错误 —— 应用会白屏，禁止打包`); process.exit(1); }
console.log(`全部 ${parts.length} 段内联脚本语法 OK`);
