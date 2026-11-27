# ZCL Whiteboard 架构与性能审计（1.4.35 代码基线）

> 目的：回答两个问题 ——「内容量增大后为什么卡」与「为什么一个操作做完，几秒后反倒卡死」。
> 方法：全部结论都有实测数字支撑（`build/verify/_dbg-slow.js`、`_dbg-freeze.js`、
> `_dbg-save-stage.js`、`_dbg-fix-proj.js`），不靠读代码猜。
> 环境：Windows 10 / Electron 45.2.1 / DPR 1 / 渲染后端 canvas2d（GL 已退役）/ 单板单画布。
>
> **状态**：§6「已实施」的 5 项已经落地为 1.4.36（快照 92.5MB/3263ms → 5.1MB/约 60ms）；
> 第二批（§6 第二批表，编号 6~11）已在 1.4.37 处理完毕 —— **实施 4 项、试过又回退 2 项**，
> 每一项都在表里写明了回退原因（#8 full 分带偶发漏画、#11 的 `Set` 负优化）；
> 第三批（架构级 12~15）仍未动。本文保留 1.4.35 的原始实测数据作为基线。

---

## 0. 一句话结论

**主因不是渲染，是"保存链路把整板数据在主线程上反复全量复制"。**

其中最大的一笔是崩溃兜底快照 `pushAutosave()`：它把对象**按引用**塞进快照，连墨迹轮廓缓存
`_inkOl`、`Path2D` 缓存 `_inkPath` 一起送进 IPC 结构化克隆。实测一个 **5.1 MB** 的板，
快照序列化后是 **92.8 MB**，克隆耗时 **1.9~3.3 秒**，每 2.5 秒一次。
用户视角就是："我刚写完字，过了几秒整个软件卡死，然后才缓过来。"

在 1500 笔 / 18 万点的板上用真实鼠标连写 12 笔，然后停手静置 12 秒，心跳记录到：

```
主线程空档（≥120ms）：
   +10597 ms   卡 2840 ms   ← 停手之后！
CPU 归因：anonymous @Whiteboard.html:5973（pushAutosave 定时器）785ms
          write @preload.js:29（IPC 结构化克隆）        305ms
          garbage collector                           914ms
          snapCloneObj @4489（保存时整板深拷贝）        214ms
内存堆：527 MB
```

### 0.1 两种"卡"要分开看

| 形态 | 判据 | 本例中的代表 |
|---|---|---|
| **A. 操作本身就慢** | 手指按下/落下那一刻就开始慢，操作结束就恢复 | 大板全量重绘 295ms、导出 PNG 526ms、撤销 777ms |
| **B. 延迟冻结**（用户说的"卡死了，几秒后才反应过来"） | 操作已经做完了，界面还正常，**过 2~8 秒突然整屏不动**，然后一口气把积压的输入全执行 | `pushAutosave`：保存后 2.5s 定时器触发 1.9~3.3s 的结构化克隆 |

B 最容易被误判成"渲染慢/显卡问题"，因为它发生在用户已经停手之后。**用 16ms 心跳记录空档时刻**
是唯一可靠的识别办法（静默窗口里 rAF 会报 1000~1500ms 的假长帧，不能用来判断）。

---

## 1. 实测总表

单位 ms（同步墙钟）。"—" 表示该规模未测。

| 操作 | 600 笔 / 7.2 万点 | 800 笔 / 9.6 万点 | 1200 笔 / 14.4 万点 | 1500 笔 / 18 万点 |
|---|---:|---:|---:|---:|
| 全量重绘 `drawNow(full)` | 50.7 | — | 41 | **295** |
| 平移 1 帧 | 1.6 | — | 1.8 | — |
| 单击命中（一次） | 0.6 | — | 0.8 | — |
| 选中 50 个后单次移动（吸附） | 2.8 | — | — | 14（全选 1600） |
| `commit + pushHist` | 6.9 | 9.6 | 15 | 15 |
| **`undo`** | **422** | — | — | **777** |
| **`autosaveBridge.write`** | **1261** | **1954** | **2741** | **2792** |
| `saveAll()` 全链路 | 714 | — | — | **>60000（堵死）** |
| 缩略图重算 | 10.2 | 0 | 0.2 | — |
| **导出 PNG 1600** | **386** | — | — | **526** |
| 导出 SVG | 87 | — | — | — |
| 进画廊 `goList` | 14.6 | — | 32.5 | — |
| `JSON.stringify(单板)` | — | 82.5 | 126 | — |
| `JSON.stringify(快照，现状)` | — | **743（92.8MB）** | 862 | — |
| 内存堆 | 159 MB | **391~441 MB** | — | **527 MB** |

**结论：整条链路的成本几乎全部与"总点数"线性相关，而点数随写字线性增长，且被复制了 4 份。**

### 1.1 按你列的五个维度对照

| 维度 | 实际发现 | 严重度 |
|---|---|---|
| **渲染机制** | 墨迹走 Canvas2D + 世界坐标 `Path2D` 缓存（缩放不重建），设计是对的；真正的浪费是**轮廓段落不在对象之间复用**（撤销/导出整板重算） | P0（已修一半） |
| **数据更新** | 一次编辑触发 4 次整板级复制：`pushHist` / `b.objs=snapObjs()` / `boardToJsonAsync` / `currentSnapshot` | **P0** |
| **重绘触发** | `_act` 状态机本身很细（hit/append/patch/erase/drag/reanchor/pan/zoom/band），但**只有"缩放停手"走了分带**，其余 `full` 入口仍一次性同步重建 | P0/P1 |
| **内存占用** | 同一份点数据存 4 份（活对象 / 板存档 / 历史 / 轮廓缓存），18 万点 = 527MB | **P0** |
| **循环嵌套** | `paint2D` 每帧对全部对象算包围盒；命中/套索/对齐全线性全表；`alignmentGuides` 用 `S.sel.includes(o)` 造成 O(n·sel)（实测全选 1600 只 17ms，因为命中快，但"选中少量 + 大板"时是 120k 次比较） | P1 |

还有一个容易被忽略但**直接造成"卡死几秒"**的维度：**IPC / 序列化**。
它不属于上面任何一类，但对用户是体感最强的（见 P0-1）。

---

## 2. P0 问题（直接造成"卡死几秒"）

### P0-1 崩溃兜底快照：把运行时缓存一起克隆（最主要，1.9~3.3 秒 / 次）

**位置**：`Whiteboard.html:5954 currentSnapshot()`、`:5973 pushAutosave()`、`preload.js:29`、`main.js:88`

```js
// 现状（5957 行）：非图片对象【按引用】直接进快照
const slim=live.map(o=>{
  if(!o||o.type!=="image")return o;      // ← 引用，连 _inkOl / _inkPath / _inkKey 一起带上
  ...
});
```

对象上挂着 4 个运行时字段（实测快照首对象的键：`_inkOl,_inkKey,_inkPath,_inkPathKey`）。
`_inkOl` 是整条笔画的轮廓段数组（每条 120 点 ≈ 数百个浮点），于是：

| | 现状 | 正确裁剪后 |
|---|---:|---:|
| 快照 JSON 体积 | **92.8 MB**（板的 5.1MB → 18 倍膨胀） | **5.1 MB** |
| `JSON.stringify` | 743~862 ms | 22~100 ms |
| `autosaveBridge.write`（结构化克隆） | **1954~3263 ms** | **38.8~266 ms** |

而且 `write` 之后立刻产生 **900 ms 级 GC 停顿**（一次性分配几十 MB 对象图）。

**为什么会卡在"操作几秒后"**：`saveAll()` → `pushAutosave()` 是 `setTimeout(2500)`。
用户写完最后一笔 → 1.5s 后保存 → 2.5s 后开始克隆 → 正好是"停手几秒后整个界面不动"。

**修法（当天可上，收益 12~84 倍，零功能变化）**

1) 快照必须走 `snapCloneObj`（它已经会剥 `_` 前缀和 `SNAP_SKIP`，并复制 points）：

```js
function currentSnapshot(){
  const live=S.objs.slice();
  if(S.drawing&&S.drawing.points&&S.drawing.points.length>1)live.push(S.drawing);
  /* 改：一律走 snapCloneObj —— 运行时缓存（_inkOl/_inkPath…）绝不进快照 */
  const slim=live.map(o=>{
    if(!o)return o;
    if(o.type==="image"){                      /* 图片仍不传 dataUrl（IDB 里有） */
      const c=snapCloneObj(o);delete c.dataUrl;return c;
    }
    return snapCloneObj(o);
  });
  ...
}
```
> 注意：`snapCloneObj` 会复制 points（9.6 万点约 10ms），这是必要的——快照必须与活对象解耦，
> 否则主进程那边的克隆仍会拖上后续追加的点。

2) 传**字符串**而不是对象（IPC 传字符串是 memcpy，不做对象图遍历）：

```js
// preload.js
contextBridge.exposeInMainWorld("autosaveBridge",{
  writeText:(json)=>ipcRenderer.invoke("autosave-write-text", json),
  ...
});
// main.js
ipcMain.handle("autosave-write-text",(evt,json)=>{
  autosaveQueue=autosaveQueue.then(()=>new Promise(res=>{
    fs.writeFile(autosavePath, typeof json==="string"?json:JSON.stringify(json), err=>res());
  }));
  return {ok:true};
});
```
（读回路径 `main.js:430` 本来就是 `JSON.parse(fs.readFileSync(...))`，格式不变，无需改。）

3) 降低频率 + 只在真空闲时写。兜底快照的意义是"防崩溃丢数据"，而 IDB 主存储 1.5s 就已经写完了，
2.5 秒一次的兜底属于过度保护：

```js
const AUTO_IDLE_MS=8000, AUTO_MIN_GAP=30000;   // 停手 8s 且距上次 ≥30s
function pushAutosave(){
  if(!window.autosaveBridge)return;
  if(_autoTimer)clearTimeout(_autoTimer);
  _autoTimer=setTimeout(()=>{
    _autoTimer=null;
    if(S.drawing||dragMode){pushAutosave();return;}          /* 书写中不抢帧 */
    const idle=window.requestIdleCallback||(f=>setTimeout(f,50));
    idle(()=>{
      try{
        const json=JSON.stringify(currentSnapshot());        /* 已裁剪 → 20~100ms */
        if(json===_autoLast)return; _autoLast=json;
        window.autosaveBridge.writeText(json);
      }catch(e){}
    },{timeout:2000});
  },AUTO_IDLE_MS);
}
```

**验收**：`check-backup`（30 条）应全绿；新增断言"快照 JSON 不含任何 `_` 前缀键"、
"快照体积 ≤ 板体积 ×1.3"。手工验收：大板上写字 → 停手 → 观察 8s 后无卡顿。

---

### P0-2 保存链路把整板复制 3 份，内存 500 MB+

同一份点数据在内存里同时存在：

| 副本 | 来源 | 生命周期 |
|---|---|---|
| `S.objs` | 活对象 | 永久 |
| `b.objs` | `saveAll()` 里 `b.objs=snapObjs()`（**深拷贝点**） | **永久**（存进 S.boards 一直挂着） |
| `S.history[*]` | `pushHist()` 每次 commit 全量快照（深拷贝点） | 最多 400 万点预算 |
| `_inkOl / _inkPath` | 每条笔画的轮廓段 + Path2D | 永久（每笔一份） |

实测 800 笔 / 9.6 万点：**堆 391~441 MB**；1500 笔 / 18 万点：**527 MB**。
这条线继续走，2000~3000 笔就会撞上 V8 的堆上限，表现为"什么都慢、GC 一直跑、偶尔白屏几秒"。

**修法**

1) `b.objs` 不要深拷贝点。它在 `saveAll` 里立刻被 `persistBoardsIdb` 序列化，用**浅拷贝数组**即可：

```js
// 5828 行
b.objs=S.objs.slice();      // 只复制数组壳，points 按引用共享
```
> 风险点：`persistBoardsIdb` 是分片异步序列化的（`boardToJsonAsync`），期间如果用户继续写字，
> 后面的分片会序列化到新内容 —— 结果是"多存了一点"，不会丢数据。
> 真正的防错是 `b.updated` 与指纹：下一次 commit 会再写一遍。**但必须验证**
> `check-serialize`（18 条，逐字节比对）与 `check-dirtysave`（9 条）仍然全绿。

2) `_inkOl` 改成**全局 LRU**（按 `inkKey` 索引），而不是挂在每个对象上：

```js
const INK_LRU=new Map(), INK_LRU_MAX=1200;      /* 只留视口附近的 */
function inkOutline(o){
  const key=inkKeyOf(o);                        /* 496 行那个 key 逻辑抽出来 */
  let ol=INK_LRU.get(key);
  if(ol){INK_LRU.delete(key);INK_LRU.set(key,ol);return ol;}
  ol=wbInk.outline(...); INK_LRU.set(key,ol);
  if(INK_LRU.size>INK_LRU_MAX)INK_LRU.delete(INK_LRU.keys().next().value);
  o._inkKey=key;                                /* 只留 key，不留大数组 */
  return ol;
}
```
收益：内存降一档；**并且撤销后不必重算轮廓**（P0-4）。

3) 历史（见 P0-3）。

---

### P0-3 历史 = 全量快照，且快照丢缓存 → `undo` 422~777 ms

`pushHist()` 每次都 `snapObjs()`：把 **每个点** 都 `Object.assign({},p)` 复制一遍（`:4489`）。
18 万点 → 每次 commit 分配 18 万个对象。`undo` 反向再来一遍（`histEntryToObjs`），
而且因为 `snapCloneObj` 跳过所有 `_` 前缀字段，**撤销回来的对象没有 `_inkOl/_inkPath`** →
下一帧整板墨迹要重新算轮廓（`outline`+`gauss1d`，1500 笔约 200~300ms）。

**修法（分两步，第一步风险极低）**

- 第一步：历史快照改成**结构共享**：`points` 数组按引用共享，只在真正修改点数的地方复制
  （`translateObjs`/`scaleObjs`/擦除切分/追加点）。因为快照里 `points` 之后不会再被原对象改写，
  共享是安全的；不确定的路径用 `points.slice()` 兜住。收益：`pushHist` 6.9~15ms → **<1ms**，内存降一半。
- 第二步：历史改「命令日志 + 周期全量」：记录 `{op:"add"|"del"|"move"|"style", ids, params}`，
  撤销时反做。60 步日志的总开销是 O(变更数) 而不是 O(整板)。

---

### P0-4 撤销/导出时整板重算墨迹轮廓

`drawStroke` 的 `Path2D` 缓存（`_inkPath`）挂在对象上、`_inkOl` 也挂在对象上。凡是从快照/存档/
`b.objs` 回来的对象都没有这些字段（`SER_RUNTIME` 与 `SNAP_SKIP` 都会剥掉）→ 一次性重算全部轮廓。

实测（1500 笔 / 18 万点）：`undo` 777ms，导出 PNG 526ms，其中 `outline` 124ms、`gauss1d` 103ms、
`crToBezier` 21ms 都在 wblink 里。

**修法**：P0-2 的全局 LRU 直接解决 —— 轮廓几何只跟「点序列 + 宽度 + 压力/锥化」有关，
与对象身份无关，撤销回来几何没变 → 命中缓存。

---

### P0-5 全量重绘仍是同步一次性（分带只覆盖了"缩放停手"这一条路）

1.4.35 的分带推进（`startBandedFull/advanceBandedFull`）只挂在 `_zoomSettleT` 里。
其它所有 `_act="full"` 的入口仍然是同步一次性重建：切板、换背景/网格、撤销、插入对象触发的失效、
从列表页返回、窗口尺寸变化…… 实测 1500 笔 **295ms**、2000+ 笔 500~900ms，每次都是一次硬停顿。

**修法**：把"要不要分带"的判定从"缩放停手"提升到 `_act==="full"`：

```js
}else if(_act==="full"){
  ensureCacheCanvas();
  /* 只有"对象多 + 不是立刻要正确结果"的场合才分带；swallow 这类需要同帧正确的场景传 fast=true 时仍走一次性 */
  if(!fast && _list.length>=BAND_MIN_OBJS && startBandedFull(_sig.all,_list,fast,dragSig())){
    _cachePan={x:S.pan.x,y:S.pan.y};_cacheZoom=S.zoom;_zoomPending=true;   /* 期间按旧位图贴出 */
    advanceBandedFull()||reqDraw();
  }else{
    ... 现有一次性路径 ...
  }
}
```

> **⚠️ 1.4.37 实测结果：这条按上面这么改是错的，已回退，别照抄。**
> 按此实现后 1200 笔从 59.4ms 降到 20.0ms 首帧，但 `check-bandzoom` ⑧ 约 1/6 次出现
> **内容区约 8% 整块没画**（每次差异的 sum 都不同）。定位过程：加 `settle` 循环 drain 仍复现 →
> 在 evaluate 里同步连续 `advanceBandedFull()` 稳定复现 → 同场景改 rAF 逐帧推进则 6/6 全对。
> 即"**同一个任务里同步跑完整条分带**"是坏路径，但根因（`swapBanded` 指针交换 / `_cacheCv` 与 `ctx`
> 的引用关系 / `clip` 残留）没能证伪到具体一行。渲染缺失 + 根因不明 = 上线后用户会说
> "撤销后有些笔画不见了"且无法复现，比 39ms 卡顿严重得多。
> 现在的状态：`_act==="full"` 保持同步整帧；`check-fullband.js` 16 条反向守着
> （`band` 出现次数必须为 0 + 画面与再重建一次逐像素一致）。这条路线要重启，
> 先得把"同步连续推进"为什么漏画查清。
注意 `_zoomPending=true` 在非缩放场景下会让画面短暂"糊一下"，需要通过 `_band` 结束时的
`_zoomPending=false` 收尾；视觉上比 300ms 白屏好得多。

---

## 3. P1 问题（规模增大后逐项恶化）

### P1-1 文本：每帧重新 split、每对象重新 measure

- `drawText`（`:2442`）：`String(o.text).split("\n")` **每帧每个文本对象**都执行一次（分配数组）。
- `objBounds`（`:2952,2958`）：文本分支每次调用都 `split("\n")` 算行数。
- `textVisibleBox`（`:3019`）：每次 `measureText` 每行一次（导出、选中框、对齐都会走）。
- `o.tw` 缓存在改文字（8094）和改字号（8214）时会 `delete`，但**改字体族时没有失效**
  （`S.textFont` 路径只改 `done` 的 style，不删 `o.tw`）→ 选中框/对齐会按旧字体宽度算。

**修法**：给文本加版本化布局缓存。

```js
function textLayout(o){                     /* 只算一次；键 = 内容+字号+字体+字重 */
  const key=o.text+"|"+o.fontSize+"|"+o.fontFamily+"|"+(o.fontWeight||"400");
  if(o._tlKey===key)return o._tl;
  const lines=String(o.text).split("\n");
  ctx.save();ctx.font=(o.fontWeight||"400")+" "+(o.fontSize||18)+"px "+(o.fontFamily||"Segoe UI");
  let mw=0,asc=0,dsc=0;
  for(const l of lines){const m=ctx.measureText(l);mw=Math.max(mw,m.width);asc=Math.max(asc,m.actualBoundingBoxAscent||0);dsc=Math.max(dsc,m.actualBoundingBoxDescent||0);}
  ctx.restore();
  const lh=(o.fontSize||18)*1.25;
  o._tl={lines,mw,asc,dsc,lh,h:lines.length*lh+6,key};o._tlKey=key;
  return o._tl;
}
```
`drawText`/`objBounds`/`textVisibleBox` 全部改读它（`_tl` 带 `_` 前缀，序列化自动剥离）。
收益：400 个文本对象时，每帧从"400 次 split + 400 次 font 字符串拼接"降到 0。

### P1-2 每次 pointermove 都有一次强制重排

`updateSelBox()`（`:7720`）→ `lassoTBShow()`（`:7749`）里有 `tb.offsetWidth/offsetHeight` ——
**读写几何会强制同步 reflow**，而它挂在每次 pointermove 上（拖动/套索/旋转全程）。
选中 500 个对象时，`selBoxRect()` 还要做 500 次 `objBounds`。

**修法**：① 宽高首次测量后缓存（工具栏尺寸固定，只在字体变化时重测）；
② `updateSelBox` 用 rAF 合并（一帧最多一次），并把 `selBoxRect` 的结果复用给 `draw()` 的蓝框。

### P1-3 每帧的字符串指纹（`dragSig`）

`dragSig()`（`:3476`）对每个选中对象做 4 次 `toFixed(2)` + 4 次 `toFixed(1)` 并拼字符串，
再拼 `objBounds` 的 4 个值 —— 拖动 500 个对象时每帧生成上千个临时字符串。

**修法**：改成数值累积哈希（`h = (h*31 + (v*8|0))|0`），零字符串分配。
`sceneSig` 同理已经是数值哈希，但每帧 O(n)，可以只在 `_objsRev` 变化时重算。

### P1-4 无空间索引：命中 / 裁剪 / 套索 / 对齐全是线性全表

- `paint2D`（`:3729`）：**每个对象**都算包围盒再判视口。缩小到 10% 看全图时，2000 个对象
  只有几十个可见，剩下 1900 次白算。
- `hitTest` / 单击（`:6902,6925,6974,7679`）：`S.objs.map(...)` 全表 + `sort`。
- 套索：每个对象再遍历 points（O(n·pts)）。
- `alignmentGuides`（`:2850`）：`S.objs.forEach` + `S.sel.includes(o)`（**O(n·sel)**，Set 缺失）。

**修法**：加一层均匀网格（cell 512 世界单位），`Map<cellKey, objIndices>`，对象几何变化时
`_gridRev++` 失效重建（重建本身 O(n)）。命中/裁剪/套索只查覆盖视口的那几个 cell。
对齐吸附用 `Set(S.sel)` 替代 `includes`（一行改动，立即生效）。

### P1-5 其它零散热点

| 位置 | 问题 | 修法 |
|---|---|---|
| `:3567 maskedStrokeCount()` | 每次收尾橡皮都全表扫 | 维护一个计数器（擦除时增减），或缓存 `_maskCount` 与 `_objsRev` |
| `:6055 drawThumb` / `renderBoards` | 每次保存重建全部卡片 DOM | 只更新变化的那张（已有 `refreshCardThumb`，`renderBoards` 仍全量） |
| `:5810 saveAll` | 每次保存都 `savePenPrefs()` 写 localStorage + 调缩略图 | 设置没变就不写；缩略图走已有 500ms 节流 |
| `:5643 boardToJsonAsync` | 分片 100 对象/片，但每片仍整体 `JSON.stringify` | 片大小按点数自适应（大板 50，小板 500） |
| `:3748 draw` | 每帧 `applyGlPlan(planGlLayer())` + `sortedObjs` + `sceneSig` | GL 已退役（`renderMode` 被强制 canvas2d），整段可条件短路 |

---

## 4. 结构性冗余与不合理设计

1. **序列化口径有 4 套，且互不知情**
   `serReplacer`（导出/IDB）、`serBoardReplacer`（单板）、`serStore`（localStorage 兜底）、
   `snapCloneObj` + `SNAP_SKIP`（历史/存档）、`SER_RUNTIME`（运行时字段表）。
   本次 P0-1 就是"少走了一套"造成的 18 倍膨胀。**建议收敛到一个 `serialize(obj, mode)`**，
   mode 只区分 `disk | history | file`，字段表集中在同一处，并用测试钉住（"任何模式都不许带 `_` 前缀"）。

2. **绘制/导出有 4 条管线**
   `drawObj`（屏幕）、`renderPNGCanvas`（复用 drawObj 但换 ctx）、`buildSVG`（另一套几何）、
   `drawThumb`（第三套简化画法）、`wbGL`（已退役）。任何新对象类型要在 3~4 处同时实现，
   极易漂移（历史 bug：缩略图里 svgpath 画成 fillRect、导出漏 eraseMask）。
   **建议**：把"取几何"抽成 `geomOf(obj)`，屏幕/导出/缩略图/GL 共用，只保留不同的后端。

3. **所有语义挤在一个 `S.objs` 数组里**
   层级靠 `zKey` 偏移 hack（`backdrop −2e14 / image −1e14 / normal / zLifted +1e14`），
   类型靠 `o.type` 字符串分派，缓存靠 `_` 前缀约定。这套约定目前靠注释与回归维持，
   新增字段一旦忘了进 `SER_RUNTIME` 就会重演 P0-1。**建议**：对象 schema 化（白名单字段），
   序列化按白名单而不是黑名单。

4. **缓存失效靠"注释约定"而不是不变量**
   `_cacheN / _cachePreSig / _cacheSig / _cacheRev / _cacheDrag / _zoomPending / _band` 之间
   有隐含顺序（例如"`_zoomPending` 在分带期间必须保持 true"）。这类状态机最难维护，
   也是 1.4.33~1.4.35 连续多个"撤销后图片消失/擦掉又长回来"类 bug 的温床。
   **建议**：把静态层封装成对象（`Layer{ sig, rev, pan, zoom, ready, rebuild(mode) }`），
   所有字段只通过方法改，减少跨函数直接写。

5. **事件层是"胖 handler"**
   `pointermove`（`:7018`）里同时做：长按判定、笔按钮、掌拒、平移兜底、激光、书写采样、
   预测、擦除路径、对齐吸附、选中框 DOM 同步、绘制请求。任何一处慢都会拖垮书写手感，
   而且无法单独测试。**建议**：拆成 `onPenMove / onPanMove / onSelectMove / onEraseMove`，
   按 `dragMode` 早分发。

6. **死代码**：`wbGL`（1263 行）在 `renderMode` 被强制 `canvas2d` 后永不激活，但每帧仍走
   `planGlLayer()/applyGlPlan()`；`shapePath` 每次都新建 `Path2D`（形状可缓存）。

---

## 5. 容量预算（当前代码的拐点）

基于实测外推（成本 ≈ 线性于总点数，内存 ≈ 4 份）：

| 总点数 | 典型场景 | 现状体验 |
|---|---|---|
| < 2 万 | 20~40 笔手写 | 正常 |
| 5 万 | 200 笔 | 保存/兜底有 300~600ms 停顿 |
| 10 万 | 400~800 笔 | **每 2.5s 一次 1~2s 冻结**（用户开始报"卡死几秒"） |
| 18 万 | 1500 笔 | **2.8s 冻结 + 撤销 0.8s + 导出 0.5s，堆 527MB** |
| 30 万+ | 2500 笔 / 大量文本 | 内存接近 1GB，GC 抖动明显，随时可能触发堆上限 |

> 文本对象本身很便宜（每帧 split + fillText），真正的成本是"文本数 × 每帧调用次数"和
> 它参与的全表遍历（对齐/命中/导出）。**文本 → 选中框/对齐 → objBounds** 这条链是文本场景的主要热点。

---

## 6. 落地路线（按性价比排序）

### 已实施（本次改动，1.4.36）

| # | 改动 | 文件 | 实测 |
|---|---|---|---|
| 1 | `currentSnapshot()` 改走 `snapCloneObj`，剥掉 `_inkOl/_inkPath/_inkKey` 等运行时字段 | Whiteboard.html:5954 | 快照序列化 **92.5MB → 5.1MB**，写入 **3263ms → 304ms** |
| 2 | 新增字符串通道 `writeText / writeTextSync`，渲染进程先 stringify，IPC 只传字符串 | preload.js、main.js | 写入 **3263ms → 38.8~60ms**（预序列化后过 IPC 只要 38ms） |
| 3 | 兜底节流：2.5s → **停手 8s + 最小间隔 30s + requestIdleCallback** | Whiteboard.html:5970 | 冻结次数 ↓ 90%；不再与书写抢帧 |
| 4 | 关闭窗口走 `writeTextSync`（预序列化字符串），不再让主进程二次 stringify | Whiteboard.html:beforeunload | 关窗停顿 1~2s → 数十 ms |
| 5 | 墨迹轮廓加**全局 LRU**（按 `inkKey` 跨对象复用，上限 1500 条） | wblink.js:356 | 撤销/导出不再整板重算 `outline`（undo 里 outline 占 ~250ms） |

第一批实测（800 笔 / 9.6 万点）：快照 **92.5MB / 3263ms → 5.1MB / 约 60ms**（84 倍），
进程堆 **440.6MB → 189.8MB**。

**同一场景复测（1500 笔 / 18 万点，真实鼠标连写 12 笔 + 停手静置 14 秒）：**

| | 修复前 | 修复后 |
|---|---|---|
| 停手后的主线程空档 | **+10.6s 处卡 2840 ms** | **无（≥120ms 的空档 0 次）** |
| `undo` | 777 ms | **120 ms**（轮廓 LRU 命中） |
| `autosave` 写入（传对象的老通道） | 2792 ms | 388 ms |
| 堆 | 527 MB | 497 MB（剩下的 3 份副本待第二批） |

只剩书写期间的一次 900ms（首帧要建 1500 条轮廓 + 首次保存），属于"操作本身慢"的 A 类，
不是延迟冻结；第二批的结构共享与空间索引会继续压它。

### 第二批（1.4.37：实施 4 项，试过又回退 2 项）

| # | 项 | 状态 |
|---|---|---|
| 6 | `b.objs = S.objs.slice()` 去掉保存时的整板深拷贝点 | ✅ **已实施**。配套 `boardToJsonAsync` 的 `_objsRev` 守卫：分片期间场景变了就返回 `null`，`persistBoardsIdb` 放弃整轮（不更新指纹），下一轮重写 —— 这样"半新半旧"的 JSON 永远不会落盘。 |
| 7 | 历史结构共享（points 按引用，改动处 COW） | ❌ **未做**。原地改点的地方（橡皮切段、拖动、缩放、导入回填、外部脚本）太多，漏一处就是"撤销后内容错乱"，风险与收益不成比例。现状靠 `wblink.cached` 的 LRU（1.4.36）把 undo 从 777ms 压到 120ms，可接受。 |
| 8 | `_act==="full"` 也走分带 | ⚠️ **试过、量到收益（59.4ms → 20.0ms 首帧）、然后回退了**。原因：900 笔的板反复"强制整帧 + 同步推进分带"约 1/6 次会**漏画约 8%**（差异铺满内容区、每次 sum 不同），同一场景改成 rAF 逐帧推进则 6/6 全对 —— 即"同一任务里同步跑完整条分带"是坏路径，但根因未定位。"撤销后笔画不见了"比 39ms 卡顿严重得多，故回退。`check-fullband.js` **16 条反向守卫**："这条路径不许再走分带"。同批改动里正确的部分保留了：`startBandedFull` 的新幂等语义、`advanceBandedFull` 的 `try/finally restore`。 |
| 9 | 文本布局缓存 `textLayout()` | ✅ **已实施**。`drawText / objBounds / textVisibleBox / openTextEditObj` 四处共用，按 `(text, fontSize, fontWeight, fontFamily)` 自动失效 —— 顺带修掉旧 `o.tw` 的 bug（改字体族不失效 → 包围盒按旧宽度算）。`check-textedit` 加 2 条守卫。 |
| 10 | 均匀网格索引 + 可见集缓存 | ❌ **未做（重新评估后降级）**。常态帧（写字/拖动/擦除/平移）已经全部走增量，根本不调 `paint2D`；只有 full / band 才全表遍历，而这两条已经分帧到 ≤9ms/帧。空间索引只在"50k 点 + 每帧全量重绘"时才划算，收益不足以承担正确性风险。 |
| 11 | `dragSig` 数值化；`lassoTBShow` 尺寸缓存；`alignmentGuides` 用 `Set` | ✅ 前两项**已实施**：`dragSig` 改双 32 位哈希（2.81ms→1.54ms，每帧零字符串分配）；浮动栏宽度按"解除锁定按钮显隐"缓存（0.06ms→0.01ms，`pointermove` 不再强制 reflow）。❌ **`alignmentGuides` 的 Set 实测负优化已回退**：全选 1200 个时 `new Set()` 要 1.5ms，而 `includes` 第 0 个元素就命中只要 0.2ms（慢 7.5×）。 |

### 第三批（架构）
12. 序列化收敛成单一 `serialize(obj, mode)` + 字段白名单
13. 静态层按 512×512 tile 缓存（局部失效，拖动/擦除只重画相交 tile）
14. 保存链路 Worker 化（序列化 + 写盘都在 Worker/主进程，渲染进程只交 dirty 集合）
15. 删除 `wbGL` 死代码与 `planGlLayer/applyGlPlan`

---

## 7. 新增的性能守卫（建议进回归）

现有 76 套回归全部是"功能正确性"，没有一条守性能。建议加 `check-perf-budget.js`：

```
给定 1200 笔 / 14.4 万点的板：
  ① 全量重绘 ≤ 120ms                    （现状 41~295ms）
  ② 按住拖动连续 30 帧，单帧 ≤ 25ms      （现状 1.6ms/帧，真实事件下另测）
  ③ 保存链路（saveAll + 800ms）≤ 300ms   （现状 714ms，1500 笔时 >60s）
  ④ 兜底快照 write ≤ 120ms               （现状 1261~3263ms）
  ⑤ undo ≤ 250ms                        （现状 422~777ms）
  ⑥ 快照 JSON 体积 ≤ 板体积 × 1.3        （现状 ×18）
  ⑦ 快照内不含任何 `_` 前缀键             （现状含 4 个）
  ⑧ 1500 笔时堆 ≤ 250MB                 （现状 527MB）
```
这些阈值都是**当前实测值的一半左右**，先钉住"不再恶化"，再逐步收紧。

---

## 8. 附：探针清单（都在 `build/verify/`）

| 脚本 | 用途 |
|---|---|
| `_dbg-slow.js --n=1200` | 逐项操作墙钟 + longtask + 最慢 4 项的 CPU 归因 |
| `_dbg-freeze.js --n=1500` | **证明"操作后延迟冻结"**：16ms 心跳 + 真实鼠标连写 + 静置，输出"+10.6s 卡 2.84s" |
| `_dbg-save-stage.js --n=1200` | 保存链路分段（snapObjs / stringify / IDB / 快照 / IPC） |
| `_dbg-fix-proj.js --n=800` | 三种修法的 A/B 投影（92.8MB/3263ms → 5.1MB/38.8ms） |
