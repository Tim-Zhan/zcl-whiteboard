<div align="center">

# ZCL Whiteboard — Microsoft Whiteboard 平替

**永久免费 · 实时无限画布 · 多人协作 · Windows / Android / 浏览器 / iPad 四端同步 · 无需登录**

[![Windows](https://img.shields.io/badge/Windows-10%20%2F%2011%20x64-0078D6?style=flat-square)](#开始用)
[![Android](https://img.shields.io/badge/Android-1.0.21%20APK-3DDC84?style=flat-square)](#开始用)
[![Web](https://img.shields.io/badge/网页版-浏览器直接开-0C34FA?style=flat-square)](https://zcl-whiteboard.pages.dev/)
[![iOS](https://img.shields.io/badge/iOS%20%2F%20iPadOS-描述文件安装-000000?style=flat-square)](https://zcl-whiteboard.pages.dev/ZCL-Whiteboard.mobileconfig)
[![Free](https://img.shields.io/badge/永久免费-MIT-2ea44f?style=flat-square)](LICENSE)
[![Collaboration](https://img.shields.io/badge/多人协作-实时点对点-e11d48?style=flat-square)](#功能一览看得懂版)
[![Tests](https://img.shields.io/badge/回归-179%20脚本%20%2F%20约%202200%20断言-orange?style=flat-square)](#测试不是单元测试)
[![License](https://img.shields.io/badge/License-MIT-black?style=flat-square)](LICENSE)

<img src="docs/screenshot-canvas.png" width="880" alt="ZCL Whiteboard 实时无限画布">

网页版：<https://zcl-whiteboard.pages.dev/>，浏览器打开就写，电脑上也能用。

iPad / iPhone：装一下这个描述文件 <https://zcl-whiteboard.pages.dev/ZCL-Whiteboard.mobileconfig>，主屏会多一个全屏图标，不用去 App Store。

</div>

---

## 30 秒看懂

做这个的起因很小：Microsoft Whiteboard 导出的东西回不去，SVG 也导不进去。所以第一件事是把「导出还能拖回来接着改」做通，之后才是写字本身。

- **平替**：沿用你熟悉的底部胶囊工具栏、双击改字、滚轮平移、Ctrl+滚轮缩放，上手几乎零成本。
- **永久免费**：MIT 开源，没有登录墙、没有试用期、没有 Pro 弹窗。
- **多人协作**：输入房间号就能和同事同时写同一块板；局域网直连，跨网走信令，打不通才转中继。断开或退出后，两端各自保留本地副本。
- **四端同步**：电脑、手机、浏览器、iPad 进同一个房间号就是同一块板；接同一个网盘，这边写、那边打开接着写。
- **实时白板**：笔随手写、多人同步即写即见；压感笔锋、局部擦除、缩放不糊都有专门实现，不是「能画就行」。
- **同款引擎**：界面图标和手写字体取自**微软白板官方安装包**，手写分析走**微软自己的墨迹引擎**（和 OneNote 同一套），计算器跑**卡西欧真固件** —— 不是拿开源库拼的近似实现。见下面「引擎从哪来」。

**[下载 Windows 安装包](https://github.com/Tim-Zhan/zcl-whiteboard/releases/latest)** · **[下载 Android APK](https://github.com/Tim-Zhan/zcl-whiteboard/releases/latest)** · **[用网页版](https://zcl-whiteboard.pages.dev/)** · **[装 iOS 描述文件](https://zcl-whiteboard.pages.dev/ZCL-Whiteboard.mobileconfig)** · **[看完整功能表](#功能一览看得懂版)**

---

## 引擎从哪来

不是「照着截图仿的」。能拿到真东西的地方都用了真的，下面挑能说清的说：

| 部分 | 我们用的 | 说明 |
|---|---|---|
| 界面图标 / 手写字体 | 微软白板官方安装包里的 `FullMDL2Assets` / `Ink Free` / `Comic Sans` | 打包时子集化（848 KB → 3.4 KB），字形一个不少；版权归 Microsoft / Monotype，只在本机渲染 |
| 手写识别 | Windows 自带的墨迹分析（`Microsoft.Ink.Analysis`，OneNote 同款 Inker） | 不用自己写 OCR；封装它的 `InkAnalyzerHelper.exe` 需自行编译，缺了只隐藏该功能 |
| 计算器 | 卡西欧 fx-991 真固件，编译成 WebAssembly 跑同一颗 ROM | 界面是仿的，内核是真的；固件版权归卡西欧，不随源码分发 |
| PDF | PDF.js 渲染成原生分辨率位图，按真实尺寸 1:1 贴进画布 | 零重采样，不是整页缩放糊掉的截图；页面大小按 PDF 里写的来 |
| Office 版式 | 直接读 OOXML 真值：`sectPr` / `pgMar` / `sldSz` | Word 行高、PPT 画幅按文件里写的来，不猜 |
| 笔迹手感 | 笔锋锥化、手势阈值、缩放曲线拿同类产品的实测 / 逆向数据反推 | 目标是换过来手不生，不是参数自己拍脑袋 |
| 工具栏与命令名 | 从官方 `WhiteboardWRT.dll` 里提 UTF-16 字符串，对齐命令表与文案 | 所以菜单叫法、快捷键习惯能和原版对上 |

> 只做「行为对齐」，不打包别人的可执行文件：上面提到的官方二进制品都在本机、由用户自己提供，仓库里只有代码和字体子集。

---

## 功能一览（看得懂版）

下表覆盖当前版本全部对外功能。左列是你平时说的功能，中列是官方叫法或背后的引擎 / 技术依据，右列是它对你有什么用、比同类强在哪。

| 功能 | 官方功能名 / 引擎 · 技术依据 | 用户价值 | 同类对比优势 |
|---|---|---|---|
| **压感手写** | 数字墨迹（Digital Ink）· 向心 Catmull-Rom 转贝塞尔 + 压感采样、锥化、防抖 | 笔锋随力度变，放大不锯齿；笔按钮可当橡皮，支持低延迟模式 | 常见替代品只是把采样点连成折线，放大就露棱角 |
| **荧光笔 / 直尺** | 高亮笔 + 直尺辅助 · 特效笔不进合批 | 马克笔式标注、画直线不抖 | 特效笔单独处理，不为性能把效果糊掉 |
| **局部擦除** | 遮罩擦除 · `emPaths()` 几何 + 擦除缺口写回白名单 | 一条长线只擦掉中间一小段，能只擦半个字 | 很多白板只能"整笔消失" |
| **手掌擦除** | 接触面 ≥ 42px 且非双指 · 700ms 防误触窗口（希沃轻白板实测判据） | 手掌压屏直接擦，不用切工具；写字时手掌压在板上也不会乱画 | 阈值来自逆向实测，不是拍脑袋定的像素数 |
| **撤销 / 重做** | 60 步本地历史 · 协作期主动禁用 | 写错一键退回；多人同时写时不会把两端改分叉 | 明确禁用比"看着能撤销、其实毁数据"更可靠 |
| **自由套索** | Lasso select · 画出的形状按包含关系判定 | 画个圈就选圈里的对象，拉直线退回矩形框选 | 形状识别贴近手写习惯，不会"看着套住其实没选中" |
| **便签与文字** | Sticky notes / Text · 双击直接改字 | 想法随手写、随时改 | 不用先建文本框再点编辑 |
| **形状与箭头** | Shape / Connector · 旋转状态单独保存 | 框图、流程、箭头一次画好，缩放旋转不回正 | 旋转后再缩放不会偷偷归零 |
| **图片插入** | 轴对齐 / 不透明 / 比例一致 → `tryDirectImage()` 零重采样 | 放到 800% 还是原始像素 | 同类常把图重采样成糊片 |
| **无限画布 + 内容地图** | Infinite Canvas · 分带绘制（帧成本只和视口有关）+ 右下角缩略图导航 | 写几十屏也不迷路，拖动大板不卡 | 对象越多越卡是同类通病；这里成本跟对象总量解耦 |
| **画布外观** | 点阵 / 方格 / 坐标纸 / 菱形 / 三角 5 种背景 · 暗亮双主题 · 液态玻璃 UI | 板书、草稿、数学坐标各用各的底，晚上不刺眼 | 不只换色，工具栏还能挪到顶部或左侧 |
| **SVG 导入且可编辑** | 浏览器原生 SVG 渲染 · `getComputedStyle` 取样式、变换矩阵取几何 | 矢量图进来仍是线、文字、形状，能选中改色、擦除、接着写 | 多数同类要求先转 PNG，一转就成糊掉且不可编辑的死图 |
| **PDF / Word / PPT 导入** | `sectPr` / `p:sldSz` 版式还原 · PDF 按页选择 | 课件和文档按原版式进白板，直接批注 | 不是把文件截图贴上去 |
| **可回环导出** | `.zclboard` + SVG `stroke` 白名单 · 压感 / 笔宽 / 锥化 / 擦除缺口原样保留 | 导出后再拖回来还是白板，笔迹还能改 | 原版已砍 SVG 导出；PDF / PNG 是压平格式，回不去 |
| **复制为图片** | 剪贴板位图 · 直接粘进微信 / Word | 一段结论发出去不用再开截图工具 | 导出链路和本地存档分开，不破坏可编辑原稿 |
| **本地文件关联** | `.zclboard` 自包含存档（图 + JSON）· 双击打开 | 能扔 U 盘、发微信、进 Git，就是一块实体文件 | 云端白板通常只有"某台服务器上的一块板" |
| **多人实时协作** | WebRTC DataChannel + 加密信令 · 白名单指纹一致校验 · 笔迹 / 操作 / 视角全通道 60fps | 房间号即连，多人同写同一块板；断开或退出后本地仍保留完整白板 | 不需要账号，也没有"服务一停板就没了"的问题 |
| **协作视角跟随** | 视口中心世界坐标同步 · 每端按自身相机还原 | 点一下某个人的名字就跟着他的视角走，1 对多可选人；自己手动缩放或拖画布即退出 | 只传平移量的方案在窗口尺寸不同的两端必然错位 |
| **用户名与重名排号** | 进房时刻排序 · 张三 / 张三(1) / 张三(2) | 进房间前必须填名字，两端算出的显示名逐字一致；名字记在本机，下次自动填回 | 重名不排号时"跟随谁"会选错人 |
| **Windows / Android / 浏览器 / iOS 四端协作** | 四端共用房间号、传输层与信令 | 电脑上写一半，手机或 iPad 接着写；断开后各自留本地副本 | 同类大多只做单平台或需要账号体系 |
| **自带网盘的云端同步** | 123 云盘 / 任意 WebDAV（坚果云、群晖、Nextcloud）· sha1 内容指纹增量 + 写后校验 | 同一网盘账号四端互读；历史版本、冲突副本、云端回收站都在 | 没有自己的中转服务器，换网盘不用搬家 |
| **凭据安全** | Windows `safeStorage` / DPAPI 加密 · Android 网页登录抓令牌，不存明文密码 | 网盘密码和令牌不落明文，渲染进程也拿不到 | 不要求你把网盘密码交给第三方白板服务 |
| **手绘图形识别** | `plotink.js` 几何兜底识别 · 方向桶 / 相交区间 / 整体包围盒切分 | 画歪的线、圆、箭头一键变标准图形 | 不依赖云端识别，本地离线可用 |
| **手写公式识别** | CoMER + ONNX · `latexToExpr()`，LaTeX 是唯一权威表示 | 手写公式转成可编辑 LaTeX | 可选组件，模型不随包；不用时可以完全不装 |
| **函数绘制器** | `plot.js` 独立窗口 · `st={cx,cy,span}` 为唯一视图权威 | 输入函数出图，一键插进白板继续批注 | 独立窗口不占画布，滚轮缩放挂在捕获阶段 |
| **真固件计算器** | CasioEmuNeo + 真机 ROM（WebAssembly）· 同源对比度补丁 | Windows 与 Android 是同一颗卡西欧计算器，不是仿制界面 | 按键、点阵、运算逻辑都来自固件；固件需使用者自行提供 |
| **大板性能** | Canvas2D 稳态 + 分带绘制 + WebGL 过渡层 + 批量贴图 | 十万级对象下拖动仍跟手，缩放一帧内清晰、不闪花屏 | 不做"永远开 GPU 合成"那种让平移发糊的偷懒方案 |
| **离线与本地优先** | IndexedDB 本地库 · `local-first` | 断网照写，打开就能用，不需要注册 | 不依赖账号和服务可用性 |
| **检查更新** | GitHub Releases 版本比对 · 只提示、不下载、不替换 exe | 有新版本自己决定要不要装 | 不会在后台偷偷改你的安装包 |
| **回归质量** | 179 个脚本 / 约 2200 条断言 · Playwright + CDP 真机真像素 | 修一个点不会悄悄弄坏另一个点 | 判据是屏幕上的真实像素，不是"函数返回 true" |

> 百度网盘两端都未联调，不在可用渠道里；iOS 当前没有可安装包。其余功能在 Windows 与 Android 同源。

---

## 为什么现在需要平替

Microsoft 已宣布独立版 Microsoft Whiteboard 停用：个人微软账户自 **2026 年 8 月 22 日**起不能新建或编辑白板，老白板在 **2026 年 9 月 5 日**之后被永久删除且不可迁移。（出处：微软官方支持文档 *Retirement of the standalone Microsoft Whiteboard apps* 与 M365 消息中心 MC1441775。）

这里要做的不是"再造一个白板"，而是**把一把用惯了的笔，接到一个还能用的笔杆上**：操作手感尽量沿用原版，再把原版一直不给、后来直接砍掉的能力补上。

---

## 肌肉记忆，不用重学

| 你的习惯 | 这里一模一样 |
|---|---|
| 底部居中胶囊工具栏：笔 → 荧光笔 → 橡皮 → 套索 → 添加 | 一样，还能挪到顶部横排或左侧竖排 |
| 拿起笔直接在画布上写字，不用先点工具 | 一样（触屏 / 数位板自动识别笔） |
| 双击便签 / 双击文字 → 直接改字 | 一样 |
| 选中对象浮出小工具条，长按出上下文菜单 | 一样 |
| 滚轮上下平移、Ctrl+滚轮缩放、鼠标中键拖着走 | 一样 |
| 右上角齿轮 → 设置栏，右下角「?」→ 帮助 | 一样，设置是一栏到底，不再跳三个弹窗 |
| 左下角撤销 / 重做 | 一样，60 步 |

**上手成本接近零：不用学新软件，只要把旧的那个换掉。**

---

## 三件原版做不到的事

### ① 它不能导入 SVG，这里可以

从 Figma、Illustrator、draw.io、课件、论文里导出的矢量图，在原版只能先转 PNG——一转就是死图：糊、不可编辑、不能改字。这里直接吃 `.svg`，把墨迹、形状、文字、位图拆成可编辑对象；PDF / Word / PPT 同理，按 `sectPr` / `sldSz` 还原真实版式。

### ② 它导出的东西回不去，这里能回去

原版新版砍掉了 SVG 导出，PDF / PNG 在官方口径里是"保存用格式，不是无损迁移"，没有任何应用能把它们重新打开成可编辑的白板对象。这里是可回环的：

```
画板  →  导出 SVG / .zclboard  →  再拖回来  →  还是画板
```

笔迹回来时仍是 `type:"stroke"`，压感采样、笔宽、锥化曲线、荧光笔特效、擦除缺口全在原样。不是"看起来一样"，是"数据一样"。

### ③ 它没有一个能双击打开的本地文件，这里有

个人版画板活在云端，你手里没有文件。这里每块白板都能存成 `.zclboard`（图 + JSON 的自包含包），装完注册文件关联，**双击直接打开**。可以扔 U 盘、发微信、进 Git，它就是一个文件。

---

## 一台电脑、一台手机、一个浏览器，同一块板

- **同源页面**：Android 版、网页版和 Windows 版共用同一份 `Whiteboard.html` 与原生桥接口，不是缩水重做。手写、擦除、套索、识别、函数绘制器、计算器都与桌面一致（网页版少了依赖本机能力的那几项，见下）。
- **同一颗计算器**：桌面与安卓跑同一颗卡西欧真固件（同源内核编译成 WebAssembly），对比度补丁相同，不是 JS 仿制界面。
- **同一套云**：**123 云盘（内置登录）** 与 **任意 WebDAV**（坚果云 / 群晖 / Nextcloud 等）四端通用；目录结构 `ZCL-Whiteboard-Backup/{manifest.json, boards/<id>.json, thumbs/}`、内容指纹、历史版本、回收站同口径 —— 所以四端登同一个网盘就是同一批白板。阿里云盘、夸克、百度的登录入口已留，文件接口尚未联调（用不了就先选 123 或 WebDAV）。
- **同一房间号**：四端走同一套传输层 —— 同一 Wi-Fi 走局域网直连，不同网络走加密点对点（WebRTC DataChannel），打不通自动转中继。
- **打开即备份**：Windows 在退出或托盘触发时备份（10 分钟去重）；Android 没有可靠退出时机，改为启动后与回前台时触发（同样 10 分钟去重）。

平台差异只有三处：安卓没有局域网扫描（协作自动转公网信令），也没有 Win32 窗口聚焦能力；网页版（以及和它同源的 iOS 端）不能导入 PDF、不能导出 PDF、没有离线 OCR / 计算器 / 本机文件夹备份（这些按钮会自动隐藏）。

---

## 开始用

**Windows（推荐）**：到 [Releases](https://github.com/Tim-Zhan/zcl-whiteboard/releases/latest) 下载 `ZCL-Whiteboard-Setup-x64-1.4.173.exe`，双击安装。安装包含 Electron 运行时，不用装 Node.js。

**Android**：同一个 Release 页下载 `ZCL-Whiteboard-Android-1.0.21-debug.apk`。是 debug 签名，安装时系统会提示"未知来源"，允许即可。

**网页版 —— 浏览器直接开**

<https://zcl-whiteboard.pages.dev/>。电脑上的 Chrome / Edge / Safari 都能用，不用安装、不用注册。iPad / iPhone 上直接在标签页里也能写，但会占掉地址栏和工具栏两段高度；想要全屏体验就装下面的 iOS 端。

**iOS / iPadOS 端 —— 装一个描述文件，主屏多一个全屏应用**

下载：<https://zcl-whiteboard.pages.dev/ZCL-Whiteboard.mobileconfig>（18 KB；站点给的 MIME 就是安装用的，Safari 里点一下直接弹安装）
备用：本仓库 Releases 里的 `ZCL-Whiteboard.mobileconfig` 附件，内容相同（GitHub 只会先把它存进「文件 → 下载」，点一下同样进安装流程）

1. 用 **Safari** 打开上面的链接。**别用微信 / QQ 内置浏览器**——它们不认这个文件类型，会当成坏文件。
2. 弹出「此网站正尝试下载一个配置描述文件」→ 点 **允许**。
3. 打开 **设置**：顶部会出现「已下载描述文件」；没看到就走 **通用 → VPN 与设备管理**。
4. 点这个描述文件 → 右上角 **安装** → 输锁屏密码 → 再点一次 **安装**。
5. 回主屏，图标已经在那儿了（名字叫「白板」），点开就是全屏白板，没有地址栏、没有 Safari 工具栏。

第一次进入会先看到白板列表和新手引导，点「跳过」→「＋新建」即可开始；Apple Pencil 直接写，压感由系统上报。

**装完和网页版差在哪**：图标是独立的全屏应用（不是网页截图档），并且 iOS 对「主屏应用」有存储豁免——不会因为「7 天没打开」被清掉本地数据，板子不会无故消失。其余功能与网页版完全同源。

**不想要了**：长按图标删除即可卸载。

> 这个描述文件里只有三样东西：一个网址（`https://zcl-whiteboard.pages.dev/`）、一个显示名（白板）、一张图标（就是仓库里的 `icon.png`）。它**不改系统设置、不装任何二进制、不申请任何权限**，生成器源码在 `tools/ios-webclip.js`（`node tools/ios-webclip.js --url=https://你的地址/`），你也可以自己生成一份指向自己的地址。
>
> 实在不想装描述文件：Safari 打开 <https://zcl-whiteboard.pages.dev/> → 分享 → 添加到主屏幕，也能得到全屏效果，只是图标是网页截图风格、也没有主屏应用的存储豁免。

**网页版与 iOS 端能做什么、不能做什么**

| 能做 | 不能做（按钮会自动隐藏，不会点了没反应） |
|---|---|
| 书写 / 荧光笔 / 橡皮 / 套索 / 形状 / 文本 / 便签 | 导入 PDF、导出 PDF |
| 图片与 SVG 导入；导出 PNG / SVG | 离线 OCR |
| 多人协作（房间号，和桌面、安卓互通） | 计算器（卡西欧固件是本地进程） |
| 网盘同步（123 云盘 / 任意 WebDAV） | 本机文件夹备份、微信分享、检查更新 |

**想改代码**：需要 Node.js 18+。

```bash
git clone https://github.com/Tim-Zhan/zcl-whiteboard.git
cd zcl-whiteboard
npm install
npm start
```

**只想看看界面**：直接用线上版 <https://zcl-whiteboard.pages.dev/>；或者用 Chrome / Edge 打开仓库里的 `src/Whiteboard.html`（浏览器里没有本地文件与网盘能力，其余功能可玩）。

**自己打包**：

```bash
npm run dist
# dist/ZCL-Whiteboard-Setup-x64-<version>.exe
```

设置栏 → 帮助 → **检查更新**：有新版本只打开 Release 页面，软件自己绝不下载、绝不替换 exe；没网时静默失败，不打扰你。

---

## 技术细节（想看原理再看）

### 云端：不做云，让云归你

```text
ZCL Whiteboard  ──直连──▶  你的网盘（123 云盘 / 任意 WebDAV）
      │                          │
      └── 本地 IndexedDB ────────┘   两边都是你的
```

客户端直接用各家网盘的协议读写，没有中转服务器，同步的是普通文件。

| 机制 | 做法 |
|---|---|
| **增量同步** | 每块板算内容指纹（sha1，刻意排除板级 `updated` 时间戳，否则"打开看一眼"也会被当成改过）；指纹没变就不传 |
| **写后校验** | 传完立刻读回比对，字节不对就当没传成功，不会出现"显示已备份，云端是空的" |
| **版本历史** | 同一块板保留多个历史版本，误删误改可以往回捞 |
| **冲突副本** | 两台机器同时改同一块板，不覆盖、不静默丢数据，各留一份副本（最多 20 份） |
| **云端回收站** | 本地删掉的板进 `deleted/`，不是当场灰飞烟灭 |
| **凭据加密** | 网盘密码 / token 用 Windows DPAPI（`safeStorage`）加密落盘，绑定当前 Windows 用户；Android 只抓网页端令牌 |
| **配额守卫** | 上传前先看剩余空间，空间不够就停下来说清楚，不留半截文件 |

换网盘不用搬家（数据就是普通文件），网盘关了本地也还在；不想用云就把同步关掉。

### 性能：一帧的成本只跟屏幕有关

普通白板每帧把整块板画一遍，对象越多越卡。这里用**分带绘制**：只画视口覆盖到的几条带，帧成本 ∝ 带高，跟板里有多少对象解耦。

缩放时只有两个状态：**粗预览**或**最终锐利**，中间半成品不上屏。`wbglx.js` 这个 WebGL 覆盖层只在缩放 / 分带 / 手势未落定的几十毫秒里顶着画面，稳态立刻让位回 Canvas2D 精确绘制。

写字这条路单独走：活笔用 GPU 三角带（覆盖率是面积积分，亚像素笔宽也不会出硬边），抬笔落回 2D 矢量层；墨迹是向心 Catmull-Rom 拟合的贝塞尔；离屏画布只放大到"要贴回去的那一小块"。真正压不下去的是「画布 → 画布」的贴图次数，那是 GPU 同步点，所以能合批的擦除、图形、贴图都合成一次；半透明、荧光笔、箭头、旋转、拖动中、活笔不合批，因为合了就会错。

### 一个文件就是整个应用

```text
src/
  Whiteboard.html   2.2 MB / 2.8 万行 —— UI + 绘制引擎 + 数据层，零构建零框架
  main.js           Electron 主进程（窗口、文件、PDF/OCR、网盘同步、检查更新）
  preload.js        IPC 桥（只暴露最小接口）
  wbglx.js          缩放过渡期的 GPU 图层
  wblink.js         笔迹几何与预测
  wbsvg.js          SVG 导入 / 导出
  plot.js           函数绘制器
  plotink.js        手绘图形识别
  js/               pdf.js · JSZip · Lottie
test/               179 个回归脚本
docs/               发布说明
```

没有 `dist/` 里那坨压缩过的黑箱，右键「查看源代码」就能看完整个软件。

### 测试不是单元测试

`test/` 下 179 个脚本、约 2200 条断言，全部通过 Playwright + CDP **驱动真实的 Electron 进程**：真窗口、真鼠标、真 GPU 上传、真像素截图。

```bash
cd test
node check-syntax.js      # 单文件完整性（8 段内联脚本 + 主脚本字符数）
node check-update.js      # 检查更新：桥的形状 / 版本号来源 / 失败不炸 / 回归不联网
node check-ui.js          # 界面布局与工具栏三态
node check-windrag.js     # 顶栏拖窗（真的去问 Windows WM_NCHITTEST）
```

判定标准不是"函数返回 true"，是"屏幕上的像素是不是该变"：旋转一张 600×150 的图，就去读 GPU 顶点缓冲，断言顶点变成 150×600；拖动窗口，就去问系统这一下返回 `HTCAPTION` 还是 `HTCLIENT`。

这套脚本抓过的东西包括：旋转的图片在缩放过渡层里偷偷"回正"、拖动留下的残影、套索"看着套住了其实没套中"、笔迹预测自己把开关关了还写进存档。

### 可选组件

仓库只含白板本体。以下二进制不随仓库分发，缺失时对应功能自动隐藏或提示：

| 功能 | 依赖 |
|---|---|
| 手写公式识别 | `ink/`（ONNX 模型 + onnxruntime） |
| 函数计算器 | `casio/`（真机 ROM；桌面 / 安卓均需使用者本地提供） |
| 系统墨迹分析 | `InkAnalyzerHelper.exe`（需自行编译） |

---

## 也说点实话

- 桌面安装包是 Windows x64；Android 版在 Releases 提供 APK；**iOS 端走描述文件 + 主屏应用**（不上架 App Store，也不出 `.ipa`，原因见「开始用」）。
- 阿里云盘、夸克、百度的登录入口在，但文件接口还没联调；现在可用的是 **123 云盘**与**任意 WebDAV**。安卓没有局域网发现，协作自动转公网信令。
- 协作是点对点的：同一网段直接连，跨网才用信令服务器牵线（只转发握手，不存你的板）。**退出房间或关掉软件不会把板删除——两端各自把当前板写进本地库，重开软件仍在白板画廊里；配了网盘才额外上传备份。** 它真正的限制是：没有云端历史版本，也没有跨时区的长时间会话托管——房间关掉后别人不能随时连进来续写，但你自己的板一直都在。
- 极端巨大的板子（十万级对象）仍然吃内存：分带绘制保得住**拖动**，保不住**全览导出**。
- 手写公式识别需要额外模型，安装包里没带；计算器固件版权归卡西欧所有，不随源码分发。

---

## 关键词

方便搜索用的叫法（如果你在找一个能替代 Microsoft Whiteboard 的东西，这些词都指向本仓库）：

微软白板替代品 · Microsoft Whiteboard 替代 · M365 白板 · Office 白板 · 开源白板软件 · 免费白板 ·
电子白板 · 无限画布白板 · 白板 App · Windows 白板 · 手写白板 · 压感手写 · 数字墨迹 · 手写笔记 ·
会议白板 · 教学白板 · 教师白板 · 数学板书 · SVG 导入 · PDF 标注 · Word 导入 · PPT 导入 ·
本地存档 · 离线可用 · 无需登录 · 数据在自己电脑上 · 多人协作白板 · 实时白板 ·
网页版白板 · iPad 白板 · iOS 白板 · 浏览器白板 · 不用装 App · 网盘同步白板 · Android 白板 ·
whiteboard alternative · microsoft whiteboard replacement · infinite canvas · handwriting ·
pressure sensitive · digital ink · stylus · note taking · whiteboard app for Windows ·
whiteboard for iPad · web whiteboard · browser whiteboard · open source whiteboard ·
local-first whiteboard · real-time collaboration

---

## 字体与第三方声明

- 界面图标使用 `Segoe Fluent Icons` / `Segoe MDL2 Assets`，手写体使用 `Ink Free` / `Comic Sans MS` / `Rockwell`。版权归 **Microsoft Corporation / Monotype**，本项目仅用于本机界面渲染，**不主张任何权利**。Windows 10/11 自带；其他系统自动回退。
- [pdf.js](https://github.com/mozilla/pdf.js) — Apache-2.0
- [JSZip](https://github.com/Stuk/jszip) — MIT / GPLv3
- [Lottie Web](https://github.com/airbnb/lottie-web) — MIT

**本项目与 Microsoft 无任何关联，不是微软产品，也未获得微软背书。** "Microsoft Whiteboard" 是微软的商标，此处仅用于说明操作习惯的来源与历史背景。

---

## 许可

[MIT](LICENSE) © 2026 **ZCL**

<div align="center">

**如果这个项目帮你救回了一块白板上的东西，给颗 ⭐ 就是最好的回报。**

<sub>Developed by ZCL · 版本 1.4.173 / Android 1.0.21 / 网页版 zcl-whiteboard.pages.dev / iOS 描述文件同站点</sub>

</div>
