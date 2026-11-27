# 1.4.31：PDF 导入修复

日期：2026-11-08　基线：1.4.30（67 套 / 956 断言）

用户反馈两件事：**「导入 PDF 无法正常导入」**、**「没法拖拽到窗口导入」**。
这不是"功能没做"，是三个叠在一起的实现缺陷。下面是根因、修法和验证口径。

---

## 1. 根因一：随包的 PDF 解析引擎被截断

`build/app/js/pdf.worker.min.js` 只有 **251 228 字节**，正常 pdf.js 3.11.174 的 worker 是 **1 087 212 字节**，
文件结尾停在 `readBlock(){...readNe` —— 明显是下载/拷贝时被截断。

后果比"报错"更糟：pdf.js 把 worker 交给 blob 之后，`getDocument()` **永远不 settle**。
- 菜单选完 PDF → toast 停在「正在解析 PDF…」，页选择框永不出现（用户感知＝"点了没反应"）；
- 真机上还可能把**渲染进程直接打崩**（自动化里表现为 `Target crashed`）。

修法：
1. 换成完整文件（1 087 212 字节，结尾 `...})();return a})()));`）。
2. `loadPdfJs()` 里加**完整性判定** `pdfWorkerCodeOk(code)`：
   - 体积 < 400 000 → 判为截断；
   - 结尾必须匹配 `));`（去掉尾部空白）→ 防止"体积够但没写完"；
   - 不通过时**不建 worker**，退回 `workerSrc` 并 toast 明确告知「解析引擎被截断，请重装」，
     宁可让 pdf.js 立刻抛错，也不让界面假死。
3. `pdfWithTimeout()` 闸门：`getDocument` 12s、`render` 20s。以后任何 worker 问题都会变成
   一句明确的失败提示，而不是无限 pending。

> 教训：**随包的第三方大文件要校验字节数与结尾**。JS 文件被截断不会在加载时报错（`<script>` 静默），
> 只会在运行时表现成"某个 Promise 永不返回"，非常难查。`check-pdf` 的 ① 组断言就是盯这个的。

## 2. 根因二：插入那行写成了裸标识符

```js
// 修前（1.4.30）—— `img` 未定义，直接 ReferenceError
const o={type:"image", ..., dataUrl:cv.toDataURL("image/png"), img, z:Date.now(), protected:true};
```

这一行位于 `pg.render(...).promise.then(...)` 里，而该 `then` 的异常**不归外层的 `.catch` 管**
（两条不同的 promise 链），于是：没有任何报错、toast 停在「正在渲染第 1 页…」、画布上什么都没有。

修法：
- 改成 `img: im`，并且 `im` 是**真正的 `HTMLImageElement`**（`new Image()` + `onload` 置 `imgLoaded`），
  而不是把 canvas 塞进 `o.img`。因为 `ensureImg()` 有一条防御：
  `if(o.img && !(o.img instanceof HTMLImageElement)) { o.img=null; o.imgLoaded=false; }`
  —— 传 canvas 进去会被判成"脏数据"清空，随后从 dataUrl 重建，中间那一瞬图片是隐身的。
- 渲染失败、超时、`toDataURL` 失败都会被 `.catch` 接住并 toast。

## 3. 根因三：拖放链路根本没考虑 PDF

原来的 drop 处理：
```js
if(S.page!=="canvas"){ if(!files.some(f=>f.name.endsWith(".svg"))) return; ... }
...
else toast("不支持的文件类型："+f.name);
```
- 拖 PDF 到画布 → 命中 `else`，提示"不支持的文件类型"（用户说的"没法拖拽导入"）；
- 拖 PDF / 图片到**白板列表** → 直接 `return`，**完全没反应**（连提示都没有）。

修法：
- 抽出 `openPdfFile(file)`：菜单与拖拽共用同一条链路（读取 → 解析 → 选页 → 插入）；
- drop 支持 `.pdf`，并在列表页对 svg / 图片 / pdf 一律先建板；不支持的类型给出**可读的**提示；
- 列表页拖入 PDF 时先 `newBoard()` 再延迟 320ms 弹页选择（等页面切换动画走完，否则量到的视口中心是偏的）；
- 拖放提示文案 `松开以导入 SVG / 图片 / PDF`；
- 页码输入框 `max` 按真实页数设置（原来死写 99）。

## 4. 验证（`build/verify/check-pdf.js`，16 断言）

| 组 | 断言 | 结果 |
| --- | --- | --- |
| ① | 完整 worker 通过判定；**250 000 字节的截断副本被判不可用**；空 / null 不通过 | PASS |
| ② | 超时闸门对"永不 resolve"的 Promise 会 reject | PASS |
| ③ | 菜单选文件 → 弹页选择（共 1 页）→ 插入 → 1 个 `HTMLImageElement`、已加载、700×991、dataUrl 是 PNG | PASS |
| ④ | 画布像素读到 PDF 里那块红色矩形 `230,51,51`（证明真的画出来了，不是空白） | PASS |
| ⑤ | `drop` 一个 PDF → 同样能进页选择并插入（不再"不支持的文件类型"） | PASS |
| ⑥ | 插入可撤销（走 `commit` 历史，1→0） | PASS |

样例 PDF 由 `build/verify/_pdf-sample.js` 现场生成（633 字节，含一段 Helvetica 文字 + 一个红色填充矩形），
不依赖任何外部素材。

全量回归：`build/verify/_runall-1431b.txt` —— **68 套 / 972 PASS / 0 FAIL**（1.4.30 是 67 套 / 956）。

## 5. 顺带修好的：回归不再抢前台（用户要求）

用户原话：「你跑回归的时候在后台最小化跑，不要跳到前台来」。

以前 `createWindow()` 用默认 `show:true`，而 68 套 `check-*.js` 都是 `spawn(electron, [app, "--remote-debugging-port=…"])`
起真机 —— **每套用例都抢一次前台焦点**。

改法（`src/main.js`，一处改动覆盖全部脚本）：
- 检测到 `--remote-debugging-port`（自动化会话的标志）→ `show:false` + `setSkipTaskbar(true)` + `setFocusable(false)`；
- `ready-to-show` 时 `setOpacity(0)` + `showInactive()` → 窗口对合成器"可见"（照常按 vsync 出帧），
  但屏幕上什么都不显示、不激活、不抢焦点；
- `webPreferences.backgroundThrottling:false`；
- 想边跑边看窗口：加 `--wb-show`。正常双击启动不受任何影响（没有 CDP 参数就不进这个分支）。

**踩到的坑：不能只用 `show:false`。** 完全隐藏的窗口不产出 BeginFrame，`requestAnimationFrame` 一帧都不跑，
`check-ink` 的帧间隔统计变成 `n=0` —— 断言被"空过"成假 PASS（绿色但是假的）。加
`backgroundThrottling:false` 也救不回来。`setOpacity(0)+showInactive()` 才是对的：
实测 `p50=16.7ms / 30 帧`，是真实 vsync。

**第二个坑：两个全量并行 = 端口撞车。** 每套脚本把 `PORT` 写死（9391 / 9461 …）。上一轮我误判旧任务已结束，
两个 `_runall.sh` 同时起 Electron → 后者的 `connectOverCDP` 连到了前者的浏览器，前者一收尾就
`Target page, context or browser has been closed`。`check-2dgl`、`check-zoomflow` 那几条"失败"就是这么来的。
**跑前先确认没有残留 electron 进程。**

### 上一轮那 6 条失败的真实原因
| 套件 | 原失败断言 | 原因 |
| --- | --- | --- |
| `check-ink` | 单帧最长阻塞 `94.8ms`（阈值 90） | 窗口首次显示/抢焦点造成的单帧尖峰；静默后 `p50=16.7 max=66.7` |
| `check-zoomflow` | 锚点不漂 `[解析失败]` | 并发跑导致连到了别人的浏览器上下文 |
| `check-erasecut` | 中间挖出洞 `[true]` | 同上／帧不连续，增量重绘没落到位 |
| `check-2dgl` / `check-cardmenu` / `check-motion` / `check-entries` / `check-entrypoints` / `check-fix` / `check-gpuimg` | 各自若干 | 全是并发/焦点干扰，静默单跑全部通过 |

> 结论：**这 6 条没有一条是产品缺陷**，全部是"回归跑法"的问题。也说明把窗口抢焦点这件事修掉，
> 不只是体验，还直接决定了性能类断言的可靠性。

## 6. 遗留

- 目前一次插一页（官方也是选页插入）。若要"整份插入"，按页循环插入即可，但会把页面竖向堆叠，
  属于产品决策，未擅自加。
- `js/pdf.worker.min.js` **`src/js/` 那份也是截断的**（251 228 B）—— 这次一并换成完整文件
  （1 087 212 B，MD5 `a53a71a2…`），四份副本（src / build/app / dist / Program Files）已核对一致。
  以后再"从 src 重建 app"不会再复现这个事故。
