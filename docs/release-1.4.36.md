# 1.4.36 发布说明（性能修复）

主题：**"操作做完后卡死好几秒"的真凶定位与修复**（附带一份完整性能审计）

用户原话：

> 请全面检查这版代码的架构与性能问题，重点排查：当文本内容或绘制元素增多时导致严重卡顿甚至无法正常使用的具体原因……
> 经常我一个操作要好几秒才响应
> 有没有可能是一个操作后，软件卡死了，好几秒后才反应过来？

**是的，而且能定位到毫秒。** 完整审计见 `docs/perf-audit-1.4.35.md`（含实测表、根因、优化路线）。

---

## 结论

不是渲染慢，是**崩溃兜底快照**：

`currentSnapshot()` 把非图片对象**按引用**放进快照，于是墨迹轮廓缓存 `_inkOl`（整条笔画的轮廓段
数组）、`Path2D` 缓存 `_inkPath`、`_inkKey` 一起进了 IPC 的结构化克隆。实测一个 **5.1 MB** 的板，
快照序列化后 **92.5 MB（18 倍）**，`autosaveBridge.write` 单次 **1954~3263 ms**，紧跟 **900 ms GC**，
而且**每 2.5 秒**来一次（保存 1.5s 防抖 + 兜底 2.5s 定时器 = 正好压在用户停手之后）。

用真实鼠标在 1500 笔 / 18 万点的板上连写 12 笔、停手静置 12 秒，16ms 心跳记录到：

```
+10597 ms  卡 2840 ms   ← 停手之后
归因：pushAutosave 定时器 785ms / IPC 结构化克隆 305ms / GC 914ms / snapCloneObj 214ms
```

---

## 本版改动

| # | 改动 | 实测 |
|---|---|---|
| 1 | `currentSnapshot()` 改走 `snapCloneObj`，剥掉 `_inkOl/_inkPath/_inkKey` 等运行时字段 | 快照 **92.5MB → 5.1MB**，写入 **3263ms → 304ms** |
| 2 | 新增 `writeText / writeTextSync` 字符串通道（preload + main）：先 stringify，IPC 只传字符串 | 写入 → **38.8~60ms**（传对象要遍历整棵对象图，传字符串是 memcpy） |
| 3 | 兜底节流：2.5s → **停手 8s + 最小间隔 30s + `requestIdleCallback`**，内容相同直接跳过 | 冻结次数 ↓ 90%，不再和书写抢帧 |
| 4 | `beforeunload` 走 `writeTextSync`（预序列化），关窗不再让主进程二次 stringify | 关窗停顿 1~2s → 数十 ms |
| 5 | `wblink.cached` 加**全局 LRU**（按 `inkKey`，上限 1500 条） | 撤销/导出不再整板重算 `outline+gauss1d`；`undo` **777ms → 120ms** |

**修复后同一场景复测**：停手后 ≥120ms 的主线程空档 **0 次**；堆 527MB → 497MB（剩下的 3 份副本
留待第二批）；全量回归 **76 套 / 1083 PASS / 0 FAIL**（与 1.4.35 一致）；安装版 6 PASS。

---

## 未做的部分（已在审计文档里量化并排期）

1. `b.objs = snapObjs()` 每次保存都深拷贝全部点（点数据同时存 4 份：活对象 / 板存档 / 历史 / 轮廓缓存）。
   换 `S.objs.slice()` 有风险：`persistBoardsIdb` 是分片异步序列化的，期间对象被改会写出"半新半旧"
   的内容 → 必须配合版本号/重写标记，并用 `check-serialize`(18) + `check-dirtysave`(9) 逐字节验证。
2. 历史 = 全量快照（`pushHist` 15ms@14.4 万点、`undo` 777ms）→ 结构共享 points（改动处 COW）。
3. `_act==="full"` 只有"缩放停手"走了分带，其余整帧重建入口仍同步（1500 笔 295ms）。
4. 文本无布局缓存：`drawText` 每帧 `split("\n")`、`objBounds` 每帧算行数、`textVisibleBox` 每对象
   `measureText`、改字体族不失效 `o.tw`。
5. `updateSelBox → lassoTBShow` 读 `offsetWidth/offsetHeight`，每次 pointermove 一次强制 reflow。
6. `dragSig()` 每帧拼上千个临时字符串；`alignmentGuides` 用 `S.sel.includes` 造成 O(n·sel)。
7. 没有空间索引：视口裁剪/命中/套索/对齐全线性全表。

---

## 新增探针（`build/verify/`，不进回归）

| 脚本 | 用途 |
|---|---|
| `_dbg-freeze.js` | 16ms 心跳 + 真实鼠标连写 + 停手静置 → 证明/复验"延迟冻结" |
| `_dbg-slow.js --n=1200` | 逐项操作墙钟 + longtask + 最慢 4 项 CPU 归因 |
| `_dbg-save-stage.js` | 保存链路分段（snapObjs / stringify / IDB / 快照 / IPC） |
| `_dbg-fix-proj.js` | 修法 A/B/C/D 投影（92.5MB/3263ms → 5.1MB/38.8ms） |

> 判定"卡"的铁律：**静默窗口里 rAF / LoAF 都会虚报**（实测假长帧 1000~1500ms），
> 只认「页面内 16ms 定时器的实际回调间隔」或「页面内同步函数计时」。
