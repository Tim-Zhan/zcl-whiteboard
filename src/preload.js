/* preload：暴露官方墨迹分析引擎桥 + 文件导出保存桥（IPC 直存，修复导出弹框后存不出文件） */
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("inkBridge", {
  analyze: (json) => ipcRenderer.invoke("ink-analyze", json),
  /* 1.4.74：引擎调用指标（池命中/缓存命中/冷启动/平均耗时），给诊断与回归读。
     `reset` 只清计数与缓存，不动进程池 —— 测"冷启动 vs 池命中"时用得上。 */
  warm: () => ipcRenderer.invoke("ink-warm"),
  stats: () => ipcRenderer.invoke("ink-analyze-stats"),
  clearPool: () => ipcRenderer.invoke("ink-pool-clear"),
  reset: () => ipcRenderer.invoke("ink-analyze-reset")
});

contextBridge.exposeInMainWorld("saveFileBridge", {
  save: (payload) => ipcRenderer.invoke("save-file", payload)
});

/* 启动参数导入桥：官方文件导入器拉起 ZCL 时，把转换好的白板数据（ZCL 备份格式）交到页面 */
contextBridge.exposeInMainWorld("importBridge", {
  getInitial: () => ipcRenderer.sendSync("get-initial-import")
});

/* PDF 导入桥：file:// 下 Worker 加载受限，由主进程读取 pdf.worker 代码返回 renderer 建 Blob Worker */
contextBridge.exposeInMainWorld("pdfWorkerBridge", {
  getWorkerCode: () => ipcRenderer.sendSync("get-pdf-worker-code")
});

/* 超链接对象（官方 WebObj）：打开外部链接 */
contextBridge.exposeInMainWorld("shellBridge", {
  openExternal: (url) => ipcRenderer.invoke("open-external", url)
});

/* 检查更新（1.4.146）：最新版 = GitHub Releases 的 latest。
   页面只拿到 {ok,current,latest,newer,url}，拿不到 token、不发任意请求 ——
   请求固定在主进程里对着 package.json 的 repository 那一个地址发。 */
contextBridge.exposeInMainWorld("updBridge", {
  check: () => ipcRenderer.invoke("update-check"),
  version: () => ipcRenderer.sendSync("get-app-version")
});

/* 崩溃/闪退兜底桥：磁盘快照写入 + 启动恢复通知
   1.4.36：新增 writeText / writeTextSync —— 渲染进程先 JSON.stringify 好，只把【字符串】过 IPC。
   旧实现传对象，Electron 要对整棵对象图做结构化克隆（实测 800 笔 / 9.6 万点时单次 1.9~3.3 秒，
   还把 _inkOl 轮廓缓存一起拖过去，快照体积 5.1MB→92.8MB）。字符串通道是 memcpy，实测 38.8ms。 */
contextBridge.exposeInMainWorld("autosaveBridge", {
  write: (data) => ipcRenderer.invoke("autosave-write", data),
  writeSync: (data) => ipcRenderer.sendSync("autosave-write-sync", data),
  writeText: (json) => ipcRenderer.invoke("autosave-write-text", json),
  writeTextSync: (json) => ipcRenderer.sendSync("autosave-write-text-sync", json),
  clear: () => ipcRenderer.invoke("autosave-clear"),
  exists: () => ipcRenderer.invoke("autosave-exists"),
  onAvailable: (cb) => ipcRenderer.on("autosave-available", (e, d) => cb(d))
});

/* 图片落盘兜底桥（用户要求：图片存本地文件夹，每次启动调用读回） */
contextBridge.exposeInMainWorld("fileBridge", {
  saveImage: (name, dataUrl) => ipcRenderer.invoke("img-save", name, dataUrl),
  loadImage: (name) => ipcRenderer.invoke("img-load", name),
  listImages: () => ipcRenderer.invoke("img-list"),
  deleteImage: (name) => ipcRenderer.invoke("img-delete", name)
});

/* GPU 状态桥：渲染进程上报实际渲染器名（写启动日志 gpu.log）→ 核显时主进程弹窗引导 */
contextBridge.exposeInMainWorld("gpuBridge", {
  report: (info) => ipcRenderer.send("gpu-report", info),
  warn: (info) => ipcRenderer.send("gpu-warn", info)
});

/* 备份 / 批量导入桥（1.4.12）：选文件夹、扫 SVG、读写备份
   渲染进程没有 fs 权限，只通过这里的最小接口访问主进程。 */
contextBridge.exposeInMainWorld("backupBridge", {  pickFolder: (title) => ipcRenderer.invoke("pick-folder", title),
  openPath: (p) => ipcRenderer.invoke("open-path", p),
  scanSvgs: (dir) => ipcRenderer.invoke("scan-svgs", dir),
  readText: (p) => ipcRenderer.invoke("read-text-file", p),
  write: (payload) => ipcRenderer.invoke("backup-write", payload),
  scan: (dir) => ipcRenderer.invoke("backup-scan", dir),
  read: (dir, file) => ipcRenderer.invoke("backup-read", dir, file)
});

/* 存储自愈桥：IndexedDB backing store 损坏（leveldb MANIFEST 丢失）时 open/deleteDatabase
   都会失败，渲染进程没有文件系统权限 → 交给主进程把损坏目录改名备份并重建，然后 reload。 */
contextBridge.exposeInMainWorld("storeBridge", {
  repairIdb: () => ipcRenderer.invoke("idb-repair")
});

/* 剪贴板桥（1.4.26）：把选中内容渲染成 PNG 直接放进系统剪贴板，
   方便粘到微信 / Word / PPT（file:// 下 navigator.clipboard 不可靠，走主进程最稳）。 */
contextBridge.exposeInMainWorld("clipboardBridge", {
  writeImage: (dataUrl) => ipcRenderer.invoke("clipboard-write-image", dataUrl),
  /* 1.4.58：读回系统剪贴板里的图片（右键"粘贴"导入外部图片用） */
  readImage: () => ipcRenderer.invoke("clipboard-read-image"),
  /* 1.4.81：读回剪贴板内容（图片优先，其次文字）—— 右键"粘贴"不再只认图 */
  read: () => ipcRenderer.invoke("clipboard-read")
});

/* 微信分享桥（1.4.58）：导出的 PNG 直接进系统剪贴板 + 把微信切到前台，
   全程不写本地文件。返回 { ok, clipboard, focused, launched, error }。 */
contextBridge.exposeInMainWorld("wechatBridge", {
  shareImage: (dataUrl) => ipcRenderer.invoke("wechat-share-image", dataUrl)
});

/* 计算器桥（1.4.60）：白板右侧按钮 → 选型号 → 拉起 CasioEmuNeo。
   主进程负责：复制到可写的工作目录、改 config.ini 的 model、只留 fx-991 窗口、
   其余隐藏、置顶。返回 { ok, keep, hidden, total, error, model }。 */
contextBridge.exposeInMainWorld("calcBridge", {
  state: () => ipcRenderer.invoke("calc-state"),
  launch: (key) => ipcRenderer.invoke("calc-launch", key),
  raise: () => ipcRenderer.invoke("calc-raise"),
  close: () => ipcRenderer.invoke("calc-close")
});

/* 存档文件桥（1.4.65）：文件关联双击 → 主进程把 [图片+JSON] 的 .zclboard 读成 base64
   发过来，渲染端 unpackBoardText() 取出 JSON 再走正常的导入链路。
   只做"读"，不在这里做解析 —— 解析必须和"拖入文件"共用同一条 importBoardText。 */
contextBridge.exposeInMainWorld("boardFileBridge", {
  onOpen: (cb) => ipcRenderer.on("wbfile-open", (e, d) => cb(d))
});

/* 函数绘制器桥（1.4.61）：点按钮开一个**单独窗口**（plot.html），
   窗口里画完点「插入到白板」→ 主进程把 PNG 转给白板窗口插入画布。
   onImage 只在白板窗口有意义，绘制器窗口收不到也挂着不影响。 */
contextBridge.exposeInMainWorld("plotBridge", {
  open: () => ipcRenderer.invoke("plot-open"),
  insert: (dataUrl, w, h) => ipcRenderer.invoke("plot-insert", { dataUrl: dataUrl, w: w, h: h }),
  copy: (dataUrl) => ipcRenderer.invoke("plot-copy-image", dataUrl),
  close: () => ipcRenderer.invoke("plot-close"),
  onImage: (cb) => ipcRenderer.on("plot-image", (e, d) => cb(d))
});

/* 窗口全屏桥（1.4.70）：把窗口级全屏交给主进程（页面的 requestFullscreen 会吞掉 Esc，
   且部分驱动下不覆盖任务栏）。状态以主进程的 enter/leave-full-screen 事件为唯一权威 —
   页面只监听、不自己记账，否则按钮状态会和真实窗口状态分叉。 */
contextBridge.exposeInMainWorld("winBridge", {
  setFullscreen: (on) => ipcRenderer.invoke("win-fullscreen-set", on),
  toggleFullscreen: () => ipcRenderer.invoke("win-fullscreen-toggle"),
  getFullscreen: () => ipcRenderer.invoke("win-fullscreen-get"),
  onFullscreen: (cb) => ipcRenderer.on("win-fullscreen-changed", (e, v) => cb(!!v))
});

/* 离线 OCR 桥（1.4.91）：图片 PNG → 系统 Windows.Media.Ocr。
   主进程负责落临时文件、起 ocr.ps1、读回 UTF-8 JSON；渲染进程拿不到任何路径/进程。
   返回 {ok,engine,lang,ms,w,h,lines:[{t,words:[{t,x,y,w,h}]}],langs}。 */
contextBridge.exposeInMainWorld("ocrBridge", {
  recognize: (payload) => ipcRenderer.invoke("ocr-image", payload || {}),
  langs: () => ipcRenderer.invoke("ocr-langs")
});

/* PDF 栅格化桥（1.4.92）：Windows.Data.Pdf。
   load: base64 PDF → {ok,id,pageCount,pages:[{no,w,h}]}（PDF 只传这一次）
   render: {id,pages:[no],maxW,dpi} → {ok,pages:[{no,w,h,dataUrl}]}
   close: 释放临时文件；stat: 引擎是否可用（诊断/回归用）
   ⚠ 名字必须是 pdfRaster：`pdfBridge` 已被下面那个**导出**桥占用（printToPDF）。
     exposeInMainWorld 撞名会直接抛 "Cannot bind an API on top of an existing property"，
     而且 preload 一抛就**整个桥全废**（页面上所有 *Bridge 都不存在）。 */
contextBridge.exposeInMainWorld("pdfRaster", {
  load: (payload) => ipcRenderer.invoke("pdf-native-load", payload || {}),
  render: (payload) => ipcRenderer.invoke("pdf-native-render", payload || {}),
  close: (payload) => ipcRenderer.invoke("pdf-native-close", payload || {}),
  stat: () => ipcRenderer.invoke("pdf-native-stat")
});

/* 回归专用桥（1.4.89）：只在带 --remote-debugging-port 的会话里暴露，
   给 check-close 触发"点 X"（应收进托盘）与"托盘退出"（应真退出）两条主进程行为。
   正常双击启动时 window.wbTestBridge 不存在。 */
if (process.argv.slice(1).some((a) => /^--remote-debugging-port/.test(a))) {
  contextBridge.exposeInMainWorld("wbTestBridge", {
    close: () => ipcRenderer.invoke("wb-test-close"),
    show: () => ipcRenderer.invoke("wb-test-show"),
    state: () => ipcRenderer.invoke("wb-test-state"),
    quit: () => ipcRenderer.invoke("wb-test-quit")
  });
}

/* 123 云盘 WebDAV 备份桥（1.4.118）：登录窗口、凭据、增量同步、云端回收站。
   凭据解密只发生在主进程；渲染进程拿不到密码明文，只能拿到"是否已连接"。 */
contextBridge.exposeInMainWorld("cloudBridge", {
  state: () => ipcRenderer.invoke("cloud-state"),
  selftest: () => ipcRenderer.invoke("cloud-selftest"),
  test: (cfg) => ipcRenderer.invoke("cloud-test", cfg),
  save: (cfg) => ipcRenderer.invoke("cloud-save", cfg),
  login: (req) => ipcRenderer.invoke("cloud-login", req || {}),
  renew: (req) => ipcRenderer.invoke("cloud-renew", req || {}),
  loginClose: () => ipcRenderer.invoke("cloud-login-close"),
  profile: () => ipcRenderer.invoke("cloud-profile"),
  dev: (o) => ipcRenderer.invoke("cloud-dev", o),
  clipboardPass: () => ipcRenderer.invoke("cloud-clipboard-pass"),
  clipboardUrl: () => ipcRenderer.invoke("cloud-clipboard-url"),
  setFreq: (freq) => ipcRenderer.invoke("cloud-set-freq", freq),
  /* 1.4.136：备份频率 = "关闭软件时"。主进程拦 before-quit 后推一条，
     页面跑完增量备份必须回执 —— 不回执就靠主进程那条 9s 超时兜底。 */
  onQuitBackup: (cb) => {
    if (typeof cb !== "function") return () => { };
    const h = () => { try { cb(); } catch (e) { } };
    try { ipcRenderer.on("cloud:quit-backup", h); } catch (e) { return () => { }; }
    return () => { try { ipcRenderer.removeListener("cloud:quit-backup", h); } catch (e) { } };
  },
  quitBackupDone: () => { try { ipcRenderer.send("cloud:quit-backup-done"); } catch (e) { } },
  /* 1.4.156：托盘菜单的「立即备份到云端 / 云端同步并关闭」。
     走的是同一条增量同步（clSync），只是由主进程发起、并且要带结果回执 ——
     "同步并关闭"只在成功时才允许退出，失败必须留在界面上。 */
  onTrayBackup: (cb) => {
    if (typeof cb !== "function") return () => { };
    const h = (evt, payload) => { try { cb(payload || {}); } catch (e) { } };
    try { ipcRenderer.on("cloud:tray-backup", h); } catch (e) { return () => { }; }
    return () => { try { ipcRenderer.removeListener("cloud:tray-backup", h); } catch (e) { } };
  },
  trayBackupDone: (res) => { try { ipcRenderer.send("cloud:tray-backup-done", res || {}); } catch (e) { } },
  /* 1.4.125：会话保活（夸克掉登录的兜底） */
  setKeep: (on) => ipcRenderer.invoke("cloud-set-keep", on),
  logout: (op) => ipcRenderer.invoke("cloud-logout", op),
  sync: (payload) => ipcRenderer.invoke("cloud-sync", payload),
  list: () => ipcRenderer.invoke("cloud-list"),
  fetch: (req) => ipcRenderer.invoke("cloud-fetch", req),
  /* 1.4.137：版本历史 + 冲突副本。只读列表；取内容仍走 fetch（带 ver / conflict 字段） */
  versions: (req) => ipcRenderer.invoke("cloud-versions", req || {}),
  snapshot: (req) => ipcRenderer.invoke("cloud-snapshot", req || {}),
  conflicts: () => ipcRenderer.invoke("cloud-conflicts"),
  restore: (req) => ipcRenderer.invoke("cloud-restore", req),
  trashOne: (req) => ipcRenderer.invoke("cloud-trash-one", req),
  /* 1.4.119：登录窗口抓到令牌后主进程主动推一次，页面不用死轮询。
     只回调"验过身份的结果"（含账号名/头像），不回传令牌本身 —— 令牌不出主进程。 */
  onToken: (cb) => {
    if (typeof cb !== "function") return () => { };
    const h = (evt, payload) => { try { cb(payload || {}); } catch (e) { } };
    ipcRenderer.on("cloud-token", h);
    return () => { try { ipcRenderer.removeListener("cloud-token", h); } catch (e) { } };
  }
});

/* PDF 导出桥（1.4.73）：页面把"要打印的 HTML"交给主进程，主进程用 printToPDF 出矢量 PDF。
   页面算不出 PDF，也不该自己写文件；这里只开一个最小接口。 */
/* 数位板检测桥（1.4.77）：页面问"现在有没有接数位板"。
   只暴露探测/读缓存两个方法，页面拿不到任何设备列表之外的系统信息。 */
contextBridge.exposeInMainWorld("penBridge", {
  probe: () => ipcRenderer.invoke("pen-device-probe"),
  cached: () => ipcRenderer.invoke("pen-device-cached")
});

contextBridge.exposeInMainWorld("pdfBridge", {
  export: (html, defaultName, targetPath) =>
    ipcRenderer.invoke("pdf-export", { html: html, defaultName: defaultName, path: targetPath || null })
});

/* 主题桥（1.4.127）：窗口底衬跟着皮肤走。
   只传 light/dark 两个字面量，主进程按白名单取色 —— 页面拿不到"任意改窗口色"的能力。 */
contextBridge.exposeInMainWorld("themeBridge", {
  set: (t) => ipcRenderer.send("set-theme", t)
});

/* 协作桥（1.4.148）：局域网直连。房间号 → UDP 广播发现 → TCP 直连。
   渲染进程拿不到 socket，也拿不到对端 IP 列表的写权限，只能收发消息。 */
contextBridge.exposeInMainWorld("collabBridge", {
  host: (req) => ipcRenderer.invoke("collab-host", req || {}),
  join: (req) => ipcRenderer.invoke("collab-join", req || {}),
  send: (msg) => { try { ipcRenderer.send("collab-send", msg); } catch (e) { } },
  state: () => ipcRenderer.invoke("collab-state"),
  reannounce: () => ipcRenderer.invoke("collab-reannounce"),
  stop: () => ipcRenderer.invoke("collab-stop"),
  onEvent: (cb) => {
    if (typeof cb !== "function") return () => { };
    const h = (evt, payload) => { try { cb(payload || {}); } catch (e) { } };
    ipcRenderer.on("collab:event", h);
    return () => { try { ipcRenderer.removeListener("collab:event", h); } catch (e) { } };
  }
});

/* 跨网协作信令 + 中继（1.4.150）：主进程同时持有 Cloudflare 长轮询与公共 MQTT 连接，
   密钥也在主进程。渲染层只收发明文对象 —— 拿不到 socket、拿不到密钥，
   也就没法把内容发到别的房间去。 */
contextBridge.exposeInMainWorld("collabSignal", {
  open: (req) => ipcRenderer.invoke("collab-remote-open", req || {}),
  send: (msg) => { try { ipcRenderer.send("collab-remote-send", msg); } catch (e) { } },
  /* 中继：打洞失败时用同一条通道转发白板数据（payload 几百字节，够用） */
  sendData: (msg) => { try { ipcRenderer.send("collab-relay-send", msg); } catch (e) { } },
  info: () => ipcRenderer.invoke("collab-remote-info"),
  close: () => ipcRenderer.invoke("collab-remote-close"),
  onSignal: (cb) => {
    if (typeof cb !== "function") return () => { };
    const h = (evt, payload) => { try { cb(payload || {}); } catch (e) { } };
    ipcRenderer.on("collab:signal", h);
    return () => { try { ipcRenderer.removeListener("collab:signal", h); } catch (e) { } };
  }
});
