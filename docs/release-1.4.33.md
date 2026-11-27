# 1.4.33：缩略图画出画板里的图片

日期：2026-11-08　基线：1.4.32（69 套 / 990 断言 / 0 FAIL）

用户反馈一句话：

> 「缩略图不渲染画板里的图片」

---

## 1. 先说结论

缩略图**能**画图片，问题在于**它画得太早、而且画完之后没人再叫它重画**。

| 环节 | 事实 |
| --- | --- |
| `drawThumb` 里的 image 分支 | 存在，但条件是 `o.imgLoaded` 为真 |
| 板记录的 `b.objs` | 是 `snapObjs()` 的**快照副本**，`img / imgLoaded / imgError` 这些运行时字段被剥掉 |
| 板子重开时 | 图片本体在 IndexedDB / 本地文件里，要等 `hydrateBoardImages` + `ensureImg` 异步回填 |
| 进画廊时 | `flushStaleThumbs(true)` 同步生成缩略图 → 此刻图片还没回来 → 把「不带图片的版面」编码进 `b.thumb` |
| 图片回来后 | `ensureImg` 的 load 回调只做 `genThumb(o)`（对象级小图）+ `draw()`（画布），**没有任何人重算板级缩略图** |

所以卡片上就永远是那张缺图的版本 —— 除非用户再改点东西触发下一次保存。

实测三种状态（200×200 纯品红图，数缩略图里的品红像素）：

```
A 刚插入（imgLoaded=true）              78399  ✅
B img 引用被剥离、dataUrl 还在            0  ❌  ← 旧代码：不画，也不标脏
C 只剩 IndexedDB 引用（真·重开）          0  ❌  ← 旧代码：空白缩略图被当真结果落盘
```

## 2. 改法

| 改动 | 说明 |
| --- | --- |
| 生成前先恢复图片 | `thumbPrepImgs()` 对每张 `type:"image"` 先调 `ensureImg`（走 `imgCache` / `idbPull` / 本地文件），仍不可画的记进 `_thumbMiss` |
| 缺图不算定稿 | `refreshBoardThumb` / `scheduleThumbIdle` 生成后按 `_thumbMiss` 决定 `_thumbStale` —— 别再落一张"半成品"当最终结果 |
| 图到货自动重算 | `ensureImg` 的所有就绪路径（load / error / **imgCache 命中已解码**）都调 `thumbImgReady(o)`，260ms 合并后重算 → 立刻换卡片图 → 落盘 |
| 缺图时不顶掉旧图 | `_thumbMiss` 且已有 `b.thumb` 时直接返回，保留上一张（图片暂时读不到时，旧图至少看得出内容） |
| 当前板用活对象 | `genBoardThumb(b, objsOverride)`：`saveAll` 之后 `b.objs` 是快照，`img/imgLoaded` 全被剥；缩略图改用 `S.objs`，刚插入的图片状态是准的，不再"晚一拍" |
| 画廊页也要重算 | 旧代码有一句 `S.page!=="canvas"` 就 return —— 而画廊正是要用这张图的地方；已去掉 |
| 卡片就地换图 | 卡片加 `data-bid`，`refreshCardThumb()` 只换那张卡的 `<img>.src`（`renderBoards()` 会让 40 张卡重播入场动画） |
| 坏图可见 | `imgError` 的图片在缩略图里画浅灰占位，不再是一片空白让人以为丢了 |

`imgCache` 命中那条是关键：缓存里的 `Image` 已经 `complete`，不会触发 `load` 事件，
旧路径直接 `return` → 从 IndexedDB 回填图片后永远等不到"图到货"的通知。

## 3. 时序（修复后）

```
进画廊（图片还在 IndexedDB）
  └ refreshBoardThumb(force) → 缺图 → 已有一张旧缩略图就保留，标记 _thumbStale=true
       └ idbPull 回填 dataUrl → ensureImg 建 Image → load
            └ thumbImgReady → 260ms 合并 → 重算 → 换卡片 <img> → persistThumbsSoon
```

用户看到的是：卡片先显示旧图（或空白占位），约 0.3~1 秒内自动变成带图的那张，**不需要手动刷新**。

## 4. 验证

新增 `verify/check-thumbimg.js` **16 条断言**：

1. 图片已加载 → 缩略图里有图片像素（78399 个）
2. 运行时缓存被剥离（`img` 清空、`dataUrl` 还在）→ 靠 `ensureImg` 重建也能画，且不留下脏标记
3. 只剩 `idbKey` 就进画廊 → 允许暂时缺图，但必须 `_thumbStale=true`（不把半成品当定稿）
4. 图片回填后自动重算 → 有图 + 脏标记消失
5. 猜不出图时保留上一张缩略图，不写空白版
6. 卡片带 `data-bid`；补算后卡片 `<img>` 就地换图
7. 多图板：品红 + 绿两张都在（各 32041 像素）
8. 坏图（`data:image/png;base64,AAAA`）→ 缩略图里浅灰占位 78401 像素、品红 0
9. 运行时等待集合（`_thumbWant/_thumbMiss/_thumbStale`）不进板 JSON

`check-thumb` 原 10 条断言全部仍通过（保存即刷新、落盘一致、重开后一致、擦空变白、脏标记不落盘）。

全量回归：**70 套 / 1006 PASS / 0 FAIL**（1.4.32 基线 69 套 / 990），日志 `verify/_runall-1433.txt`。

## 5. 性能

- 重算只发生在"图片真正到货"这一刻，260ms 窗口内多张图合并成一次；
- 大板（>800 对象）仍不在空闲里重算，只有图片到货这条路会立刻算（此时用户在等这张图）；
- 用户正在落笔/拖动时不算，等手停；
- 卡片换图是改 `<img>.src`，不重建 DOM，不重播入场动画。

## 6. 遗留

- `b.objs` 是快照、`S.objs` 是活对象，两套数据靠 `b.id===S.boardId` 关联。这套约定容易踩（这次就是踩在它上面）。
  彻底解决要给对象加稳定 id 并共用一份运行时状态表，属于数据层改造，本次没动。
- 板里有大量图片时，进画廊会在图片陆续到货时触发多次重算（每次 15~40ms）。目前靠 260ms 合并 + 6s 节流压住，
  真遇到几十张图的板可以再按"最后一张到货后统一算一次"优化。
