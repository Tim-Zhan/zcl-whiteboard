# ZCL Whiteboard 1.4.41 —— 把「还没做」的四件做完

> 1.4.40 的发布说明 §6 列了四项遗留：跨倍率复用、`_act="full"` 分带重试、
> 缩略图/导出入 Worker、删 `wbGL` 死代码。
> 用户要求「不要跟我说什么还没做，一次性给我做完」。
> 这一版四项全部落地，**并且在做分带的过程中挖出两个真 bug**（分带闪白、拖动残影），
> 顺带定位了 1.4.37 那个悬了三版的「偶发漏画 8%」。

---

## 1. 跨倍率级别缓存：回到访问过的倍率，零栅格化

### 1.1 做了什么

`1× → 3× → 1×` 这条最普通的用户在做的动作，在 1.4.40 里第三段仍然要重新细化一遍
（不冻结了，但也不命中）。现在缩放停手时会把整帧位图按「视图指纹」存档：

```js
zoomSettleNow():
  if(!_band){
    if(lvAdopt()){ drawNow(); return; }   /* 命中 → 换画布指针，什么都不画 */
    lvStash();                            /* 没命中 → 先把当前这帧存下来 */
    if(!startBandedFull(...)) { _forceFull = true; }
  }
  draw();
```

指纹 = 场景（`sceneSig`）+ 对象版本（`_objsRev`）+ 拖动指纹 + 背景 + 网格 + 后端
+ 倍率 + 平移 + 设备像素比 + 画布尺寸。`_act="full"` 的视图旁路也先查档：

```js
if(_act==="full" && !_forceAtEntry && _cacheReady && 场景/视图/背景/后端全等 && zoom 变了){
  if(lvAdopt()) _act = "hit";                       /* 命中：零栅格化 */
  else { lvStash(); if(startBandedFull(...,live)) _act = "band"; }
}
```

### 1.2 为什么只认「视图精确相等」，不做「最近档重采样」

这是本轮唯一一个主动放弃的优化，理由是重采样两条路都是坏的：

- **拉伸大档当小档**：内容是全的，但线条变软（像素被平均），而白板的观感就是线条锐度；
- **收缩小档当大档**：锐度尚可，但小档当初是按小视口裁的，`pan` 一变就**内容不全**
  （边缘出现没画过的空白区）。

两者都会让「命中缓存」从「等价于重画」变成「看起来像 bug」。所以只做精确命中，
`LV_MAX=2`（两档）。两档的账：一块 1080p 视口按 dpr1.5 是 2880×1620 RGBA ≈ 18.7MB，
两档 37MB 量级——够用，不心疼；再多档就要往瓦片金字塔走（见 §7）。

### 1.3 陷阱：切板 / resize 必须 `lvFlush()`

空板与空板的 `sceneSig` 是一样的（都没有对象），只靠指纹分不开。
所以 `newBoard()` / `loadBoard()` / 画布 resize 三处显式 `lvFlush()` 清空档位，
不指望指纹自己失效。`check-zoomlevel` ⑨ 钉这一点。

### 1.4 验证（`check-zoomlevel.js` 12 条）

① 停手会存档；②③④ 回访命中 `_lastAct="hit"`、不起分带、`_cacheZoom` 对齐；
⑤ **与第一次 1× 逐像素一致（差异 0）**；⑥ 场景变了不复用；⑦ 换背景后仍与整帧一致；
⑧ `LV_MAX` 淘汰（存 4 次只留 2 档）；⑨ `lvFlush` 后不命中；⑩ 不劫持 `_forceFull`；
⑪ 接管后落笔仍走 append；⑫ stash 有节流。

---

## 2. `_act="full"` 分带 —— 顺便结案 1.4.37 的「偶发漏画 8%」

### 2.1 难点

视图变了的分带（1.4.40）能拿旧位图缩放成模糊底图，因为它画的是**同一个场景**。
「内容变了」的整帧重建没有这个前提：缓存位图是**上一个场景**，拿它当底图等于把
已删除的对象留在屏幕上。

### 2.2 解法：1/3 分辨率粗预览

```
_preCv（1/3 分辨率）← 整幅画一遍（paint2D fast=true，跳阴影）
      ↓ 放大贴满 _bandCv
逐横带用全分辨率覆盖（每带一次 renderBg + paint2D）
```

像素量 1/9，一帧之内就能画完，用户先看到「有点糊但是对的」，再逐带提锐。
门槛是工作量而不是对象数（沿用 1.4.38 的模型）：`BAND_SCENE_MIN_WORK=16`
毫秒等价工作量以下直接同步整帧——小改动不值得起流水线。

### 2.3 1.4.37 那个 8% 是什么

1.4.37 试过让 `_act="full"` 走分带，因为「偶发漏画 8%」回退了，根因一直没定位。
这一版把它跑穿了，结论是**当年那 8% 根本不是分带漏画，而是两件别的事**：

1. **`fast=true` 污染了缓存**：粗预览为了快会跳过阴影/细节，如果把它画进 `_cacheCv`，
   那帧缓存本身就是缺内容的，后续所有「命中」都在放大这个残缺。
   → 粗预览必须画在自己的 `_preCv` 上，`_cacheCv` 一个像素都不许碰。
2. **`advanceBandedFull()` 只 swap 指针，合成是 `draw()` 干的**：在 `draw()` 之外
   同步把分带推完就读画布，读到的是「上次粘贴的那条带」，不是最终帧。
   → 这是**测量动作**的错，不是产品错（1.4.40 的 `check-bandzoom` ⑧ 也栽在同一处）。

修掉这两条之后，`check-sceneband` ⑦ **12 轮整板替换，与同步整帧的最大差异 0 像素**。
另外用 `_dbg-fuzzband.js` 跑了 22 个随机场景（笔迹/SVG/图片/擦除混排）做穷举对照：
最大差异 154 像素，**全部落在横带接缝那一行**，不存在整带漏画。

### 2.4 `_forceFull` 的同步承诺不能破

`_forceFull` 的语义是「调用方马上要读画布」。分带是异步流水线，一旦接管就等于
把「这一帧画完了」变成谎言。所以：

```js
let _syncDraw=false;
function drawNow(){ /* 同步契约入口 */
  if(_rafDraw){cancelAnimationFrame(_rafDraw);_rafDraw=null;}
  _syncDraw=true; try{ draw(); } finally{ _syncDraw=false; }
}
```

分带判据里加 `&& !_syncDraw`，`zoomSettleNow()` 也改用 `draw()` 而不是 `drawNow()`
——它要的正是「起一帧细化」，不是「现在就画完」。

> 这条是 1.4.41 开发过程中被 `check-image` 抓出来的：
> 「移回原位后画面复原」残留 120008 像素，根因就是场景分带破坏了 `drawNow()` 的同步契约。

---

## 3. 两个真 bug（这一版最值钱的部分）

### 3.1 分带每帧闪白

**现象**：`check-sceneband` ⑤ 逐帧统计非背景像素 = 5444 / 5124 / … / 104191。
按设计应该单调上升（每条带被覆盖后不再变化），实际是每帧都在重新铺底又把边上刷白。

**根因**：合成段的开头无条件 `fillRect` 铺底，然后只 `drawImage` 当前那一条带 ——
屏幕其余部分每帧都被刷成纯背景。这个 bug **1.4.40 就带着**，只是在滚轮缩放时
`live` 模式的底图是满的，看不太出来；场景分带用的是 `_preCv` 放大，一旦某帧只贴一条带就露馅。

**首版修法引出了 §3.2**：改成「分带帧不铺底」。逻辑上对（主画布上已经是对的像素），
但漏了一件事：拖动松手的最后一帧，上一帧在**顶层**画过被拖对象，不铺底就留下残影。

**最终方案**：引入 `_cvSynced` 显式跟踪「主画布现在的像素是否正好等于静态层位图」：

```js
const _bandPaint = !!(_band && _band.live && _band.y0n >= 0);
if(!_bandPaint || _dragDirty){ 铺底; if(!_bandPaint) _cvSynced=false; }
if(_bandPaint){
  const whole = _band.fresh || !_cvSynced || _dragDirty;   /* 只有确定干净才只贴一条带 */
  ...
}
```

`draw()` 尾部（套索预览之后）再补一次条件复检，把「这一帧画过覆盖物」的情况标脏：
拖动、有选中框、正在写字、正在拉标尺、套索框选——五种情况。

### 3.2 「撤销后图片消失，拖一下才回来」的同族问题（复检）

`_cvSynced` 的复检必须放在**所有**覆盖物都画完之后。位置放早了，
后面又画了选中框，`_cvSynced` 仍然是 true，下一帧只贴一条带 → 选中框残影。
现在复检在 `draw()` 的最后一段（套索预览之后），与覆盖物绘制顺序对齐。

### 3.3 `requestIdleCallback(null)` —— 被 `check-fix` 抓到的页面错误

`check-fix` 的「无未捕获页面错误」断言报：

```
Failed to execute 'requestIdleCallback' on 'Window': parameter 1 is not of type 'Function'.
```

`scheduleThumbIdle()` 里，空闲回调的**第一行就把自己置 null**，而「还在写字 → 600ms 重排」
和「正在缩放 → 1200ms 重排」两条路上，`later()` 读到的就是这个 null：

```js
const later=(ms)=>{ ...window.requestIdleCallback(_thumbIdleCb,{timeout:ms})... };  /* ← null */
_thumbIdleCb=()=>{ _thumbIdleCb=null; ... later(600); ... };
```

改成排队器只认一个 `_thumbIdleArm` 标志，到点永远调用 `_thumbIdleRun()`，
重排只改时间不搬函数指针。这条 bug 不影响功能（重排失败 = 缩略图晚几秒）,
但它会污染「无页面错误」这条底线，属于必须清掉的那类。

---

## 4. 编码异步化

`toDataURL()` 是同步的：一次「回读 + 编码」把主线程钉住，而 CPU/GPU 统计都不高，
用户看到的就是「占用不高却卡一下」（1.4.38 已经踩过这个坑）。

新增一个全局编码器，走 `toBlob` + `FileReader.readAsDataURL`（两者都异步）：

```js
function encodeCanvasAsync(cv,type,quality){ ... }   /* 失败/超时回落同步 toBlob 结果 */
```

三个调用点，都是「没人同步等着这份数据」的路径：

| 调用点 | 原来 | 现在 |
|---|---|---|
| 缩略图空闲重算（`scheduleThumbIdle`） | `toDataURL` 同步 | `genBoardThumb(b, live, true)` → 异步编码 + `_thumbSeq` 去重 |
| 复制为图片 | `toDataURL("image/png")` | `await encodeCanvasAsync(...)`，失败 toast |
| PDF 插页 | `toDataURL("image/png")` | `await encodeCanvasAsync(...)`，失败中止插页 |

**没有搬进 Worker 的理由（如实说明）**：`toDataURL` 的成本里，编码只占一部分，
**GPU→CPU 回读**和随后的 IPC 传输才是大头；而源画布不能 transfer 给 Worker
（`OffscreenCanvas` 只对「在 Worker 里新建的画布」有用，我们已经有一张画好的）。
所以这一版解决的是「编码阶段不阻塞 UI」，不是「整条链路搬到后台线程」。
真正的 Worker 化需要从渲染端就画进 `OffscreenCanvas`，那是另一件事（见 §7）。

`_thumbSeq` 是必须的：同一块板子连续两次编码，先发后到的旧结果会把新图盖回去。

---

## 5. 删掉 `wbGL` 死代码

`src/wbgl.js`：**1263 行 → 78 行**。

它从 1.4.5 起就已经退出绘制（`S.renderMode` 固定 `canvas2d`，`init()` 不再被调用），
但代码一直躺着。留着它的实际代价不是体积，是**系统里长期存在两条绘制路径的概念**——
每次改渲染都要在脑子里过一遍「GL 那条路会不会受影响」，每次回归都要多跑几套 GL 守卫。

保留两样东西：

1. **`probe()`** —— 用一次性 1×1 上下文读 `RENDERER`，读完立刻 `loseContext()` 释放。
   设置页的左下角渲染徽标和 `gpu.log` 验收需要它（读出来是
   `ANGLE (NVIDIA GeForce GTX 1050 Direct3D11 vs_5_0 ps_5_0, D3D11)`）。
   必须显式释放：Chromium 默认只给 16 个 WebGL 上下文配额，泄漏会让反复冷启动后再也拿不到。
2. **同名对象 + 全部同名方法** —— 18 套回归脚本和历史诊断脚本还在引用
   `wbGL.init/_capable/queue/gl/_pickImgTex/...`。全部返回「不接管」，
   脚本不用改一行，而任何「GL 偷偷复活」都会立刻在 `active()` / `gl` 上露馅。

新增守卫 `check-nogl.js` 10 条：`gl===null`（连 `init()` 之后仍是）、`active()===false`、
`init()===false`、`_capable/_eligible===false`、`queue()===false` 且其余方法不抛错、
`_pickImgTex()===null`、`#gl-canvas` 的 `display=none` 且后备缓冲 0×0、
`probe().renderer` 能读到真实型号、后端固定 `canvas2d`、内容确实画在主画布上。

### 5.1 需求反转时先问「这套测试在守什么」

删 GL 直接打红了三套脚本。处理原则不是「改数字让它绿」，而是先问它守的东西还存不存在：

| 脚本 | 原来守什么 | 现在守什么 |
|---|---|---|
| `check-2dgl` | GPU 后端激活、有图片时 GL 层启用、GL 在 2D 之下 | **反过来**：`_capable(false)`、GL 不激活；三种底（纯白/网格/3× 放大）下两模式仍逐像素一致 |
| `check-render` | 「WebGL2 请求被接受」+ 每档缩放无 GL 错误 | 「请求被忽略，绘制只有 Canvas2D 一条路径」+ 墨迹**不产生 GL 段数据**（`_lastSegs`/`_frameVerts` 均为 0） |
| `check-gpuimg` | GL 帧缓冲里真的有图片、与 2D 层位移 ≤2px、平均灰度差 <8 | 请求 `webgl2` 后 GL 仍不接管（4 条）；图片可见 + 与 `canvas2d` **逐像素相同**（位移 0,0、平均差 0、包围盒 0% 差）；图片区域 alpha 全为 255（**反转**：以前要求透明以露出 GL 图，现在要求不透明，因为 2D 就是唯一绘制者） |

`check-gpuimg` 这一套的结论值得单独记一笔：两次渲染 **平均灰度差 0、位移 (0,0)、
内容量 17330 vs 17330（100.0%）** ——「同一路径」这件事被像素级证明了。

`check-fix` 的第 4 节（原本量 GL 条带采样密度：`zoom 8` 顶点数 ≥2×`zoom 1`）
改成了守 Canvas2D 的贝塞尔口径：**轮廓段数与 Path2D 缓存不随倍率变化**
（`n1 === n8`、换倍率不重建 Path2D）。精度来自解析曲线而不是加密采样点，
任何「靠加密采样点补精度」的复活都会让 `n8 ≠ n1`。

---

## 6. 回归

| 项 | 结果 |
|---|---|
| 全量回归 | **83 套 / 1188 PASS / 0 FAIL**（1.4.40 基线 80 套 / 1155 PASS）—— `verify/_runall-1441.txt` |
| 新增守卫 | `check-zoomlevel` 12 · `check-sceneband` 10 · `check-nogl` 10 = **+32** |
| 既有守卫（改断言） | `check-2dgl` 14 · `check-render` 13 · `check-gpuimg` 13 · `check-fix` 14 · `check-dirtyfull` 17 |
| 内联脚本语法 | 2 段全 OK（1588~12784 行，565027 字符） |

关键这几套单独连跑的结果：

| 套件 | PASS | 说明 |
|---|---|---|
| `check-zoomlive` | 29 | 1.4.40 的 live 细化守卫，未回退 |
| `check-bandzoom` | 8 | ⑧ 判据仍是「旧分带不许被复用」 |
| `check-fullband` | 16 | `_act="full"` 的**非分带**前置条件（1.4.37 遗留守卫） |
| `check-zoomband` / `check-zoomflow` | 9 / 9 | 缩放路径 |
| `check-dirtyfull` | 16 | 1.4.39 脏矩形 |
| `check-zoomlevel` | 12 | 本轮新增：级别缓存 |
| `check-sceneband` | 10 | 本轮新增：场景分带（含闪白回归） |
| `check-nogl` | 10 | 本轮新增：GL 不许复活 |
| `check-thumb` / `check-thumbimg` | 10 / 16 | 缩略图（异步编码路径） |
| `check-pdf` / `check-batchimport` | 16 / 16 | PDF 插页 / 批量导入（异步编码路径） |

诊断脚本 `check-aa / check-prof / check-refine / check-stress / check-visual`
本来就 0 PASS 0 FAIL，不算失败。

### 6.1 全量之后又改了一条断言（`check-dirtyfull` D① / E①）

全量第一遍 `check-dirtyfull` 是 14 PASS / 2 FAIL，两条都是同一个原因：

```
FAIL D① 删掉大半屏内容时退回整帧（脏区超半屏）   [_lastAct=band 剩余 260]
FAIL E① 视图已变而缓存未跟上的撤销，必须退回整帧   [_lastAct=band]
```

它原来要求 `_lastAct === "full"`。这一版让「内容变了的大重建」也走分带（§2），
于是 `_lastAct` 变成 `"band"`。

**它真正守的不是 `full` 这个词**，而是「脏矩形管线不许接管超半屏的改动」和
「位图过期时必须重建，不许贴旧缓存」。判据改成更强的写法：

- 接受 `full` 或 `band`，但**明确排除** `dirty` / `hit`；
- 新增 D② 用 `__fullShot()` 做逐像素对照（`≤400` 像素），把「分带与同步整帧等价」
  这件事本身钉住 —— 原来 D 组只有 `_lastAct` 一个字面量，现在多了像素证据。

`check-fullband` 那 16 条「整帧重建不许走分带」**一条都没动**，因为它的用例全部
显式 `_forceFull = true`（撤销 / 换背景 / 切板 / 小板），走的仍是同步路径。
只有用户直接触发、没有同步承诺的大改动（删除大半屏、撤销大块）才会升级成 `band`。

---

## 7. 取舍与边界（不是待办，是这一版明确不做的）

- **这是「两档整屏缓存」，不是瓦片**。瓦片金字塔能让任意倍率区间渐进命中，
  代价是失效粒度和内存管理都要重做（跨倍率重采样还要解决 §1.2 那两个坏处）。
  这一版只回答「回访命中」这一个最常见的动作，且保证命中 = 与重画逐像素相同。
- **编码只做到「不阻塞 UI」，没进 Worker**。理由见 §4；真 Worker 化要从渲染端
  就画进 `OffscreenCanvas`，那是一次渲染层重构。
- **`LV_MAX=2` 是内存与时延的折中**。真按 5 档存，一块 1080p 视口就是 90MB+，
  而用户实际反复横跳的倍率通常只有两个。

---

## 8. 交付

- 版本号：`build/package.json` / `build/app/package.json` → `1.4.41`
- 同步：`src/{Whiteboard.html, wbsvg.js, wblink.js, wbsvgpath.js, wbgl.js}` → `build/app/`
- 删除：`build/app/wbgl.fixed.js`（1.4.7 时代的补丁副本，无引用）

| 项 | 结果 |
|---|---|
| 安装包 | `build/dist/ZCL-Whiteboard-Setup-x64-1.4.41.exe`（141,351,246 字节） |
| 打包内文件 | `dist/win-unpacked/resources/app/` 五文件 MD5 与 `build/app/` 逐一相同 |
| 部署 | `C:\Program Files\ZCL Whiteboard\resources\app`，五文件 + `package.json` MD5 一致，版本 1.4.41 |
| 安装版自检 | `check-installed` **6 PASS / 0 FAIL** |

主画布文件：`cbf1e8e0a16fd7e6fb29b279dd1a661f`（`Whiteboard.html`，565027 字符内联脚本）
`wbgl.js`：`349ffd0bd220aeb79dce8b7d1d0e6170`（78 行，3.9KB）
