const { app, BrowserWindow, dialog, ipcMain, protocol, Tray, Menu, nativeImage, safeStorage, clipboard } = require("electron");
const path = require("path");
const os = require("os");
const fs = require("fs");
const https = require("https");
const httpMod = require("http");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");

/* ══════════════════ 1.4.124 调试实例必须换 userData（真实事故的根因）══════════════════
   事故：上一轮排查留下一个 `--remote-debugging-port=9333` 的实例没关，用户随后正常双击 exe
   又起了一个。两个进程共用同一个 userData 目录，而 IndexedDB / localStorage 的 leveldb
   是**单进程独占**的 —— 后启动的那个读不到任何键：
     · localStorage 里 wbc.welcome.v1 读成 null  ⇒ 每次启动都弹「软件使用说明」（像刚装）
     · IndexedDB 读不到板                        ⇒ 画廊一张本地板都没有，
       等云端清单回来就整屏「☁ 未下载」，用户看到的是"我的板全丢到云上了"。
   根因不是云优先级，是**两个进程抢同一个存储**。所以带调试端口的实例一律换到临时目录，
   想用真实数据取证时必须显式传 --user-data-dir。 */
if (process.argv.some((a) => a.indexOf("--remote-debugging-port") === 0)
  && !process.argv.some((a) => a.indexOf("--user-data-dir") === 0)) {
  try { app.setPath("userData", path.join(os.tmpdir(), "zclwb-dbg-" + process.pid)); } catch (e) { }
}

/* ══════════════════ 1.4.62 自定义协议 wbapp://（给手写公式识别用） ══════════════════
   ONNX Runtime Web 必须用 fetch() 拉 .wasm，还需要 ES module import —— 这两样在
   file:// 下都被 Chromium 硬禁（origin 为 null，CORS 直接拒），无论 webSecurity 怎么开。
   所以只把「函数绘制器」这一个窗口改成用 wbapp:// 加载；白板主窗口仍然 file://，
   主绘制链路、分带、擦除遮罩一行都不动。
   privileges 必须 standard+secure+supportFetchAPI，否则 fetch 与 wasm 编译都不放行。 */
const WBAPP = "wbapp";
protocol.registerSchemesAsPrivileged([{
  scheme: WBAPP,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
}]);
const WBAPP_MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".wasm": "application/wasm",
  ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".ttf": "font/ttf", ".map": "application/json"
};
/* 用 fs 读 + 手工 MIME，不依赖 net.fetch 对 file:// 的支持（各家 Electron 行为不一致）。
   16MB 的 wasm 每次读一遍没关系，命中由 Chromium 的 HTTP 缓存兜住。 */
function wbappHandle(req) {
  try {
    const u = new URL(req.url);
    let rel = decodeURIComponent(u.pathname || "/");
    if (rel === "/" || rel === "") rel = "/plot.html";
    const f = path.normalize(path.join(__dirname, rel));
    if (!f.startsWith(path.normalize(__dirname + path.sep))) return new Response("forbidden", { status: 403 });
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) return new Response("not found", { status: 404 });
    const ext = path.extname(f).toLowerCase();
    const buf = fs.readFileSync(f);
    return new Response(buf, {
      status: 200,
      headers: {
        "content-type": WBAPP_MIME[ext] || "application/octet-stream",
        "content-length": String(buf.length),
        "cache-control": "no-cache"
      }
    });
  } catch (e) { return new Response("error", { status: 500 }); }
}

/* 自动化回归静默模式（与 createWindow 里那条同口径，提到模块级给其它窗口复用）：
   带 --remote-debugging-port 且没加 --wb-show → 窗口全透明、不抢焦点、不进任务栏。 */
const _MAIN_ARGV = process.argv.slice(1);
const QUIET = _MAIN_ARGV.some(a => /^--remote-debugging-port/.test(a)) && _MAIN_ARGV.indexOf("--wb-show") < 0;

/* ===== GPU 硬件加速强化 v3（2026-10-31，强制独显组合拳）=====
   根因（诊断）：Chromium 的 GPU 进程启动时全局选择一个 adapter（多 GPU 笔记本默认
   核显），之后所有 WebGL/窗口合成共用它——powerPreference 只是 WebGL 上下文的
   "请求提示"，不改变进程级 adapter 选择 → v12 的 blocklist/注册表/powerPreference
   用户实测仍走核显。
   本次真正强制的开关：
   1) force-high-performance-gpu + enable-features=ForceHighPerformanceGpu：
      Chromium 官方"强制使用高性能 GPU"机制（chrome://flags/#force-high-performance-gpu，
      WebGPU/WebGL 官方文档确认该 flag 强制用高性能 GPU）。switch 名 + feature 名双传，
      保证被 GPU 进程识别 → 直接选独显（若系统有）。
   2) use-angle=d3d11（Windows）：强制 D3D11 后端，杜绝软件渲染/其他后端兜底
   3) disable-software-rasterizer：禁软件渲染
   保留：ignore-gpu-blocklist / enable-gpu-rasterization / 注册表 GpuPreference=2
   （注册表 exe 名 = 安装 exe "ZCL Whiteboard.exe"，与 NSIS 安装名一致，已核对） */
app.commandLine.appendSwitch("force-high-performance-gpu");
app.commandLine.appendSwitch("enable-features","ForceHighPerformanceGpu");
app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.commandLine.appendSwitch("enable-gpu-rasterization");
if(process.platform==="win32"){
  app.commandLine.appendSwitch("use-angle","d3d11");
  app.commandLine.appendSwitch("disable-software-rasterizer");
  try{
    const exeName=path.basename(process.execPath||"ZCL Whiteboard.exe");
    const regKey='HKCU\\Software\\Microsoft\\DirectX\\UserGpuPreferences';
    execFile("reg",["add",regKey,"/v",exeName,"/d","GpuPreference=2;","/f"],{timeout:5000},()=>{});
  }catch(e){}
}

/* GPU 状态上报 → 启动日志（打包 exe 无控制台，写 userData/gpu.log 作为验证证据）
   2026-11-01 二次修复：这里又变回了 writeFileSync（覆盖写）—— 它会把同一文件里
   "IndexedDB 损坏已重建" 这类修复记录整行冲掉，启动日志必须累积，只能用 append。
   （check-store 的"启动日志记录了修复原因"就是专门盯这一条的断言。） */
ipcMain.on("gpu-report",(evt,info)=>{
  try{
    const logPath=path.join(app.getPath("userData"),"gpu.log");
    const line=`[${new Date().toLocaleString()}] platform=${process.platform} electron=${process.versions.electron} renderer=${(info&&info.renderer)||"?"} vendor=${(info&&info.vendor)||"?"} gl=${(info&&info.version)||"?"}`;
    fs.appendFileSync(logPath,line+"\n");
  }catch(e){}
});
/* 核显检测 → 弹窗引导用户去 Windows 图形设置指定高性能（兜底手段） */
ipcMain.on("gpu-warn",(evt,info)=>{
  if(process.platform!=="win32")return;
  try{
    dialog.showMessageBox({
      type:"warning",
      title:"ZCL Whiteboard：当前使用核显",
      message:`检测到当前 GPU：${(info&&info.renderer)||"Intel 核显"}\n\n已自动写入 Windows 图形设置的“高性能”偏好（注册表）。为获得最佳性能，建议手动确认：\n\n1) 打开 设置 → 系统 → 显示 → 图形\n2) 找到 “ZCL Whiteboard”，选项设为“高性能”\n3) 完全退出并重新打开本程序\n\n若仍未生效，请更新显卡驱动后重试。`,
      buttons:["知道了"]
    });
  }catch(e){}
});

app.setName("ZCL Whiteboard");

let win = null;

/* 启动参数导入：ZCL Whiteboard --import <file.json>
   供官方文件导入器自动拉起时使用：文件内容是 ZCL 白板备份（zclBoards 数组），启动时并入画廊 */
let initialImport = null;
(function parseImportArg() {
  const a = process.argv;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--import" && a[i + 1]) {
      try { initialImport = JSON.parse(fs.readFileSync(a[i + 1], "utf-8")); }
      catch (e) { console.error("import arg parse failed:", e.message); }
      break;
    }
    if (a[i] && a[i].startsWith("--import=")) {
      try { initialImport = JSON.parse(fs.readFileSync(a[i].slice(9), "utf-8")); }
      catch (e) { console.error("import arg parse failed:", e.message); }
      break;
    }
  }
})();
/* 启动参数导入：渲染进程用 sendSync 索取初始导入数据。
   必须【只注册一次】（模块加载时）——旧代码放在 createWindow 里，activate 重建窗口会重复注册，
   监听器只增不减（MaxListenersExceededWarning），同步 IPC 被多次回写。 */
ipcMain.on("get-initial-import", (e) => { e.returnValue = initialImport; });

/* ===== 崩溃/闪退兜底：磁盘快照 =====
   渲染进程每 ~2s + 每次保存 + 书写中节流推送全量快照（含正在书写的笔画/编辑草稿）；
   正常退出时主进程清理快照；渲染进程崩溃/卡死/强杀时快照保留 → 下次启动提示恢复。 */
let autosavePath = null;
function initAutosavePath(){ autosavePath = path.join(app.getPath("userData"), "autosave.json"); }
/* 快照写盘：异步（不阻塞主进程）；用队列串行化 + 只保留最新一份，避免高频写叠积 */
let autosaveQueue = Promise.resolve();
ipcMain.handle("autosave-write", (evt, data) => {
  if (!autosavePath) initAutosavePath();
  const dir = path.dirname(autosavePath);
  try { if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  /* 串行队列 + 尾写：连续推送只落最后一次 */
  /* 队列一旦 rejected，后面所有 .then 全短路 —— 崩溃快照从此永远不落盘（直到重启）。
     JSON.stringify 在 executor 里抛（循环引用/BigInt）就会造成这种"永久中毒"，
     旧代码还把磁盘错误当成功（err => res()）。这里：序列化失败跳过、写失败记日志、链尾兜底。 */
  autosaveQueue = autosaveQueue.then(() => new Promise(res => {
    let text;
    try { text = JSON.stringify(data); } catch (e) { console.error("autosave stringify:", e && e.message); return res(); }
    fs.writeFile(autosavePath, text, err => { if (err) console.error("autosave write:", err.message); res(); });
  })).catch(e => { console.error("autosave queue:", e && e.message); });
  return { ok: true };
});
ipcMain.on("autosave-write-sync", (evt, data) => {
  try {
    if (!autosavePath) initAutosavePath();
    const dir = path.dirname(autosavePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(autosavePath, JSON.stringify(data));
  } catch (e) { console.error("autosave sync:", e.message); }
});
/* 1.4.36：字符串通道。渲染进程已 JSON.stringify 好，这里直接落盘，不再序列化一遍。
   为什么要单独开一条：传对象的 IPC 要在渲染进程主线程做整棵对象图的结构化克隆，
   实测 800 笔 / 9.6 万点时单次 1.9~3.3 秒（还带上 _inkOl 轮廓缓存，5.1MB 的板膨胀到 92.8MB）。
   字符串通道实测 38.8ms。读回路径不变（did-finish-load 里仍是 JSON.parse）。 */
const _asText = (json) => (typeof json === "string" ? json : JSON.stringify(json));
ipcMain.handle("autosave-write-text", (evt, json) => {
  if (!autosavePath) initAutosavePath();
  const dir = path.dirname(autosavePath);
  try { if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  const text = _asText(json);
  autosaveQueue = autosaveQueue.then(() => new Promise(res => {
    fs.writeFile(autosavePath, text, err => { if (err) console.error("autosave text write:", err.message); res(); });
  })).catch(e => { console.error("autosave text queue:", e && e.message); });
  return { ok: true };
});
ipcMain.on("autosave-write-text-sync", (evt, json) => {
  try {
    if (!autosavePath) initAutosavePath();
    const dir = path.dirname(autosavePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(autosavePath, _asText(json));
  } catch (e) { console.error("autosave text sync:", e.message); }
});
ipcMain.handle("autosave-clear", () => {
  try { if (autosavePath && fs.existsSync(autosavePath)) fs.unlinkSync(autosavePath); return { ok: true }; }
  catch (e) { return { error: String((e && e.message) || e) }; }
});
ipcMain.handle("autosave-exists", () => {
  try { if (!autosavePath) initAutosavePath(); return fs.existsSync(autosavePath) ? { exists: true, ts: fs.statSync(autosavePath).mtimeMs } : { exists: false }; }
  catch (e) { return { exists: false }; }
});


/* ===== IndexedDB 完整性自检 / 损坏自愈（2026-10-31 新增）=====
   现场事故：用户 IndexedDB 的 leveldb 目录里 CURRENT 指向 MANIFEST-000001，而该文件
   已不存在 → 渲染进程 indexedDB.open() 直接抛 UnknownError（Internal error opening
   backing store），连 deleteDatabase() 都失败，渲染层完全无法自救。
   后果链：IDB 永久不可用 → 所有保存退回 localStorage（该用户 49.7MB / 38 块板）
   → 每次保存同步 stringify+setItem 几十 MB，主线程卡 1~2 秒；存满后抛配额异常
   → 用户看到"本地空间不足，无法保存"。
   这里在窗口创建前检查 leveldb 的 CURRENT→MANIFEST 链，断了就把整个 IndexedDB
   目录改名备份（不删，留着人工可捞）并重建空库。板数据在 localStorage 里仍有完整
   一份，下一次保存会重新灌进 IDB 并清掉 localStorage 那份。 */
function idbBrokenReason(){
  try{
    const base=path.join(app.getPath("userData"),"IndexedDB");
    if(!fs.existsSync(base))return null;
    for(const dir of fs.readdirSync(base)){
      /* 只看真正的 leveldb 目录：同级的 *.indexeddb.blob 是二进制大对象目录，
         本来就没有 CURRENT/MANIFEST，按同样的规则判断会把它误判成损坏。 */
      if(!/indexeddb\.leveldb$/i.test(dir))continue;
      const p=path.join(base,dir);
      try{ if(!fs.statSync(p).isDirectory())continue; }catch(e){ continue; }
      let files=[];
      try{ files=fs.readdirSync(p); }catch(e){ continue; }
      if(!files.length)continue;                       /* 空目录＝还没建库，不算损坏 */
      const cur=path.join(p,"CURRENT");
      if(!fs.existsSync(cur))return dir+" 缺少 CURRENT";
      let man="";
      try{ man=fs.readFileSync(cur,"utf8").trim(); }catch(e){}
      if(!man)return dir+" 的 CURRENT 为空";
      if(!fs.existsSync(path.join(p,man)))return dir+" 的 CURRENT 指向 "+man+"（该文件不存在）";
    }
    return null;
  }catch(e){ return "自检异常："+String((e&&e.message)||e); }
}
function repairIndexedDb(force){
  try{
    const base=path.join(app.getPath("userData"),"IndexedDB");
    const why=idbBrokenReason();
    if(!why&&!force)return {ok:false,why:"未发现损坏"};
    if(!fs.existsSync(base))return {ok:false,why:"没有 IndexedDB 目录"};
    const bak=base+"-corrupt-"+Date.now();
    let moved=false;
    /* 目录可能被 Chromium 短暂持有：同步小睡后重试几次 */
    for(let i=0;i<8&&!moved;i++){
      try{ fs.renameSync(base,bak); moved=true; }
      catch(e){ try{ Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,150); }catch(e2){} }
    }
    if(!moved)return {ok:false,why:"目录被占用，改名失败（需重启后自动重试）"};
    try{ fs.mkdirSync(base,{recursive:true}); }catch(e){}
    try{
      fs.appendFileSync(path.join(app.getPath("userData"),"gpu.log"),
        `[${new Date().toLocaleString()}] IndexedDB 损坏已重建：${why||"强制重建"} → 备份 ${bak}\n`);
    }catch(e){ console.warn("[idb-repair] 日志写入失败:", String((e&&e.message)||e)); }
    console.warn("[idb-repair]",why||"强制重建","→ 已备份到",bak);
    return {ok:true,why:why||"强制重建",bak};
  }catch(e){ return {ok:false,why:String((e&&e.message)||e)}; }
}
/* 渲染进程发现 open 失败（且删库也失败）时调用：强制重建，让它 reload 后恢复正常 */
ipcMain.handle("idb-repair", () => repairIndexedDb(true));

/* ===== 图片落盘兜底（用户要求：图片存在本地文件夹，启动时调用读回）===== */
let imgDir = null;
function initImgDir(){ imgDir = path.join(app.getPath("userData"), "images"); try { fs.mkdirSync(imgDir, { recursive: true }); } catch (e) {} }
/* 文件名只留安全字符；"." / ".." 必须挡掉（path.join(images,"..") 会跑到 userData 根） */
const safeName = (n) => {
  let s = String(n || "img").replace(/[^a-zA-Z0-9_.-]/g, "_").slice(0, 120);
  if (s === "." || s === ".." || !s) s = "_";
  return s;
};
/* 统一出口：解析后必须仍在 imgDir 内（防路径逃逸） */
function imgPathOf(name) {
  const root = path.resolve(imgDir) + path.sep;
  const file = path.resolve(imgDir, safeName(name));
  return file.startsWith(root) ? file : null;
}
/* 回读的 MIME 必须按真实后缀给：写入端存的有 jpeg（缩略/压缩图），旧代码一律回 image/png，
   下游按 MIME 判型的路径（再喂 createFromDataURL、SVG 内嵌）会判错。 */
function imgMimeOf(file) {
  const e = path.extname(file).toLowerCase();
  if (e === ".jpg" || e === ".jpeg") return "image/jpeg";
  if (e === ".webp") return "image/webp";
  if (e === ".gif") return "image/gif";
  if (e === ".bmp") return "image/bmp";
  return "image/png";
}
ipcMain.handle("img-save", (evt, name, dataUrl) => {
  try {
    if (!imgDir) initImgDir();
    const file = imgPathOf(name);
    if (!file) return { error: "bad-name" };
    const b64 = String(dataUrl || "").replace(/^data:[^;]*;base64,/, "");
    fs.writeFileSync(file, Buffer.from(b64, "base64"));
    return { ok: true, file: safeName(name) };
  } catch (e) { return { error: String((e && e.message) || e) }; }
});
ipcMain.handle("img-load", (evt, name) => {
  try {
    if (!imgDir) initImgDir();
    const file = imgPathOf(name);
    if (!file || !fs.existsSync(file)) return { error: "not-found" };
    const buf = fs.readFileSync(file);
    return { ok: true, data: "data:" + imgMimeOf(file) + ";base64," + buf.toString("base64") };
  } catch (e) { return { error: String((e && e.message) || e) }; }
});
ipcMain.handle("img-list", () => {
  try {
    if (!imgDir) initImgDir();
    return { ok: true, files: fs.readdirSync(imgDir) };
  } catch (e) { return { error: String((e && e.message) || e) }; }
});
ipcMain.handle("img-delete", (evt, name) => {
  try {
    if (!imgDir) initImgDir();
    const file = imgPathOf(name);
    if (!file) return { error: "bad-name" };
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return { ok: true };
  } catch (e) { return { error: String((e && e.message) || e) }; }
});
/* ===== 1.4.12：备份文件夹 + 批量导入 SVG =====
   两个功能都要"选文件夹 / 读写任意路径"，渲染进程没有 fs 权限（contextIsolation），
   全部放在主进程，只暴露最小接口给 preload。

   备份的语义（用户明确要求）：这是【备份】，不是存储 ——
   · 每块白板一个文件，写最新版本，覆盖自己那一份；
   · 【永不删除】boards 下任何文件：白板在应用里被删掉时，这里那份仍然留着，
     所以换机器/重装后选择同一个文件夹能把删掉的板子也找回来；
   · 文件夹结构：<用户选的目录>/ZCL-Whiteboard-Backup/{manifest.json, boards/*.json, README.txt} */
const BACKUP_SUBDIR = "ZCL-Whiteboard-Backup";
const BACKUP_README = [
  "ZCL Whiteboard 备份文件夹",
  "",
  "这是【备份】，不是程序自己的数据文件夹 —— 程序照常把数据存在它自己的文件夹里。",
  "",
  "· boards\\  每块白板一个 .json（含图片本体，可单独拷走）",
  "· manifest.json  索引：白板 ID / 名称 / 修改时间",
  "",
  "删除应用里的白板不会删掉这里的文件（这正是备份的意义）。",
  "换电脑或重装后：打开 ZCL Whiteboard → 主页面右上角「设置」→「选择文件夹」，",
  "选中这个文件夹的上一级，就能把这里的白板导回画廊。"
].join("\r\n");

function backupRootOf(dir) {
  if (!dir) return null;
  const base = path.basename(dir).toLowerCase();
  return base === BACKUP_SUBDIR.toLowerCase() ? dir : path.join(dir, BACKUP_SUBDIR);
}
/* 读的时候两种都认：用户选的是父目录（常见），或者直接选到了备份子目录 */
function findBackupRoot(dir) {
  if (!dir) return null;
  const own = backupRootOf(dir);
  try { if (fs.existsSync(path.join(own, "manifest.json")) || fs.existsSync(path.join(own, "boards"))) return own; } catch (e) { }
  try { if (fs.existsSync(path.join(dir, "manifest.json"))) return dir; } catch (e) { }
  return own;
}

ipcMain.handle("pick-folder", (evt, title) => {
  try {
    const opts = { title: String(title || "选择文件夹"), properties: ["openDirectory", "createDirectory", "dontAddToRecent"] };
    const r = win ? dialog.showOpenDialogSync(win, opts) : dialog.showOpenDialogSync(opts);
    if (Array.isArray(r) && r.length) return { ok: true, path: r[0] };
    return { ok: false, canceled: true };
  } catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
});

ipcMain.handle("open-path", async (evt, p) => {
  try { const err = await require("electron").shell.openPath(String(p || "")); return err ? { ok: false, err } : { ok: true }; }
  catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
});

/* 递归扫 .svg（批量导入用）；限制深度/数量，避免误选到 C:\ 这种目录卡死 */
ipcMain.handle("scan-svgs", (evt, dir) => {
  const out = [];
  const LIMIT = 500;
  const walk = (d, depth) => {
    if (out.length >= LIMIT || depth > 6 || !d) return;
    let items = [];
    try { items = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    items.sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true }));
    for (const it of items) {
      if (out.length >= LIMIT) return;
      if (it.name.startsWith(".")) continue;
      const p = path.join(d, it.name);
      if (it.isDirectory()) {
        if (/^(node_modules|__MACOSX|\$RECYCLE\.BIN)$/i.test(it.name)) continue;
        walk(p, depth + 1);
      } else if (/\.svg$/i.test(it.name)) {
        let size = 0;
        try { size = fs.statSync(p).size; } catch (e) { }
        out.push({ path: p, name: it.name, size });
      }
    }
  };
  try { walk(String(dir || ""), 0); return { ok: true, files: out, truncated: out.length >= LIMIT }; }
  catch (e) { return { ok: false, err: String((e && e.message) || e), files: [] }; }
});

/* 读文本文件（SVG / 白板文本存档等）。
   1.4.78：原来硬编码 utf-8 —— 国内导出的老 SVG（Inkscape/Visio/Word 另存）大量是 GBK，
   读进来整段中文变乱码，且是"导入成功但文字全花"的那种静默错误。
   现在：先看 BOM；没有 BOM 就按 UTF-8 严格解码，解不动再退回 GBK。 */
ipcMain.handle("read-text-file", (evt, p) => {
  try {
    const f = String(p);
    const st = fs.statSync(f);
    if (st.size > 64 * 1024 * 1024) return { ok: false, err: "文件过大（>64MB）" };
    const buf = fs.readFileSync(f);
    let text = null;
    if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) text = buf.subarray(3).toString("utf-8");
    else if (buf.length >= 2 && buf[0] === 0xFF && buf[1] === 0xFE) text = buf.subarray(2).toString("utf-16le");
    if (text == null) {
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(buf); }
      catch (e2) {
        try { text = new TextDecoder("gbk").decode(buf); }
        catch (e3) { text = buf.toString("utf-8"); }
      }
    }
    return { ok: true, text };
  } catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
});

/* 写备份：先写各板文件，最后写 manifest（manifest 在=这批备份完整）。
   注意【不清理】boards 下多余的文件（删板不删备份）。 */
ipcMain.handle("backup-write", (evt, payload) => {
  try {
    const req = payload || {};
    const root = backupRootOf(String(req.dir || ""));
    if (!root) return { ok: false, err: "no-dir" };
    const bdir = path.join(root, "boards");
    fs.mkdirSync(bdir, { recursive: true });
    const list = [];
    for (const b of (req.boards || [])) {
      if (!b || !b.id) continue;
      const fname = String(b.id).replace(/[^a-zA-Z0-9_-]/g, "_") + ".json";
      const json = String(b.json || "");
      fs.writeFileSync(path.join(bdir, fname), json, "utf-8");
      list.push({ id: b.id, name: b.name || "", updated: b.updated || 0, file: "boards/" + fname, bytes: Buffer.byteLength(json) });
    }
    const man = { app: "zcl-whiteboard", kind: "backup", version: 1, savedAt: Number(req.savedAt) || Date.now(), count: list.length, boards: list };
    fs.writeFileSync(path.join(root, "manifest.json"), JSON.stringify(man, null, 1), "utf-8");
    const rd = path.join(root, "README.txt");
    if (!fs.existsSync(rd)) { try { fs.writeFileSync(rd, BACKUP_README, "utf-8"); } catch (e) { } }
    return { ok: true, dir: root, count: list.length, savedAt: man.savedAt };
  } catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
});

/* 读备份索引（不返回板内容，避免一次性把几百 MB 过 IPC）；
   板内容用 backup-read 一块一块取，渲染进程可以边读边导、顺带显示进度。

   【以磁盘上的文件为准】而不是只看 manifest：
   manifest 只索引"当前白板"，而删掉的白板文件仍然留在 boards/ 里（这就是备份的意义）。
   只看 manifest → 删掉的板子恢复不出来（用户要的正是"删了也能找回"）。 */
ipcMain.handle("backup-scan", (evt, dir) => {
  try {
    const root = findBackupRoot(String(dir || ""));
    if (!root) return { ok: true, exists: false, boards: [] };
    let man = null;
    try { man = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf-8")); } catch (e) { }
    const meta = new Map();
    if (man && Array.isArray(man.boards)) man.boards.forEach(b => { if (b && b.file) meta.set(String(b.file), b); });

    const out = [];
    let disk = [];
    try { disk = fs.readdirSync(path.join(root, "boards")).filter(f => /\.json$/i.test(f)); } catch (e) { disk = []; }
    for (const f of disk) {
      if (out.length >= 500) break;
      const rel = "boards/" + f;
      const m = meta.get(rel);
      if (m && m.id) { out.push({ id: m.id, name: m.name || "", updated: m.updated || 0, file: rel, bytes: m.bytes || 0 }); continue; }
      /* manifest 里没有（已被删除的板 / manifest 丢失）：读文件头拿 id/name */
      try {
        const p = path.join(root, rel);
        const st = fs.statSync(p);
        if (st.size > 200 * 1024 * 1024) continue;
        const b = JSON.parse(fs.readFileSync(p, "utf-8"));
        if (b && b.id) out.push({ id: b.id, name: b.name || "", updated: b.updated || 0, file: rel, bytes: st.size, orphan: true });
      } catch (e) { }
    }
    /* 目录读不出来（权限等）时退回 manifest */
    if (!out.length && meta.size) meta.forEach(b => out.push({ id: b.id, name: b.name || "", updated: b.updated || 0, file: String(b.file), bytes: b.bytes || 0 }));
    return { ok: true, exists: out.length > 0, root, savedAt: (man && man.savedAt) || 0, boards: out };
  } catch (e) { return { ok: false, err: String((e && e.message) || e), boards: [] }; }
});

ipcMain.handle("backup-read", (evt, dir, file) => {
  try {
    const root = findBackupRoot(String(dir || ""));
    if (!root) return { ok: false, err: "no-dir" };
    const p = path.resolve(root, String(file || ""));
    /* 旧实现用 startsWith(root)：file="../ZCL-Whiteboard-Backup-2/a.json" 解析后
       仍然以 root 开头 → 校验通过，可以读备份根的同名前缀兄弟目录。
       用 path.relative 判"是否真的在目录内"，并拒绝绝对路径。 */
    const rel = path.relative(path.resolve(root), p);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return { ok: false, err: "bad-path" };
    return { ok: true, json: fs.readFileSync(p, "utf-8") };
  } catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
});

/* ══════════════ 1.4.118：123 云盘 WebDAV 自动备份 ══════════════
   为什么走 WebDAV 而不是"抓网页 Cookie 调内部接口"：
   · 123 网页端的会话在 localStorage 里，不在 Cookie 里；且上传接口带签名与风控，
     第三方客户端直接调会被当成异常设备（官方文档写明"获取的 Token 算一个登录设备"）。
   · WebDAV 是它官方开放的标准协议（工具中心 → 第三方挂载 → WebDAV 授权管理），
     一次生成"应用密码"即可长期使用，改版不影响。登录窗口只负责"让你登录 + 拿应用密码"，
     传输全程不碰任何内部接口。

   云端目录（与本地备份文件夹同构，方便互相理解）：
     <webdav 根>/ZCL-Whiteboard-Backup/
       manifest.json            索引：每块板的 id / name / updated / bytes
       boards/<id>.json         板本体（含图片 dataUrl）
       thumbs/<id>.jpg          相册缩略图（新机器仅凭这个就能把画廊画出来）
       deleted/manifest.json    云端回收站索引（本地删掉的板移到这里，不进画廊）
       deleted/boards/<id>.json
       deleted/thumbs/<id>.jpg

   凭据用 safeStorage 加密后落盘（DPAPI，绑定当前 Windows 用户），明文不写任何文件。 */
const CLOUD_DIR = "ZCL-Whiteboard-Backup";
const CLOUD_CONF_FILE = () => path.join(app.getPath("userData"), "cloud-123pan.json");

/* 1.4.137：设备短名。manifest 里每条板记一个 dev，画廊据此显示"上次由谁改的" ——
   多台机器来回用时，用户才知道云端那份是不是别的设备刚推上来的。
   只取主机名第一段（去掉 .local / 域后缀），过长截断；不写用户名、不写任何路径。 */
let _devTag = "";
function devTag() {
  if (_devTag) return _devTag;
  try {
    _devTag = String(os.hostname() || "").replace(/\..*$/, "").trim().slice(0, 24) || "本机";
  } catch (e) { _devTag = "本机"; }
  return _devTag;
}

let cloudCfgCache = null;   /* { url, user, pass, avatar, account, freq, lastSyncAt } —— pass 只在内存在 */
let cloudLoginWin = null;

function cloudReadRaw() {
  try {
    const raw = JSON.parse(fs.readFileSync(CLOUD_CONF_FILE(), "utf-8"));
    return raw && typeof raw === "object" ? raw : null;
  } catch (e) { return null; }
}

/* 读配置（含解密后的密码，只在主进程内部用） */
function cloudCfg() {
  if (cloudCfgCache) return cloudCfgCache;
  const raw = cloudReadRaw();
  if (!raw) return null;
  let pass = "";
  try {
    if (raw.passEnc && safeStorage.isEncryptionAvailable()) {
      pass = safeStorage.decryptString(Buffer.from(raw.passEnc, "base64"));
    }
  } catch (e) { pass = ""; }
  /* 1.4.119：两种后端 —— "pan"（123 网页端接口，靠登录窗口抓到的令牌）与 "dav"（标准 WebDAV）。
     老配置没有 kind 字段，一律按 dav 解释，保证升级后原来能用的还能用。 */
  let token = "";
  try {
    if (raw.tokEnc && safeStorage.isEncryptionAvailable()) {
      token = safeStorage.decryptString(Buffer.from(raw.tokEnc, "base64"));
    }
  } catch (e) { token = ""; }
  /* 渠道凭据（目前只有阿里云盘用）：access/refresh token + drive_id + 设备级头。
     同样用 DPAPI 加密落盘 —— 里面含 refresh_token，等价于长期口令，不能明文。 */
  let cred = null;
  try {
    if (raw.credEnc && safeStorage.isEncryptionAvailable()) {
      cred = JSON.parse(safeStorage.decryptString(Buffer.from(raw.credEnc, "base64")));
    }
  } catch (e) { cred = null; }
  /* 每个渠道各存一份凭据：切换渠道不该把上一家的登录废掉。
     用户"都接"就意味着会来回切，切一次登一次是不可接受的。 */
  let creds = {};
  try {
    if (raw.credsEnc && safeStorage.isEncryptionAvailable()) {
      creds = JSON.parse(safeStorage.decryptString(Buffer.from(raw.credsEnc, "base64"))) || {};
    }
  } catch (e) { creds = {}; }
  /* 同步历史按渠道分开记：切换网盘不该把"上次备份时间 / 已同步清单"抹掉。
     没有它，切一次渠道面板就变成"还没有备份过"，还会全量重传一遍。 */
  const hist = (raw.hist && typeof raw.hist === "object" && !Array.isArray(raw.hist)) ? raw.hist : {};
  const chId0 = String(raw.channel || (raw.kind === "pan" ? "pan" : "dav"));
  const h0 = (hist[chId0] && typeof hist[chId0] === "object") ? hist[chId0] : null;
  cloudCfgCache = {
    kind: raw.kind === "pan" ? "pan" : "dav",
    /* 渠道 id：pan / baidu / aliyun / quark / dav。目前只有 pan 与 dav 有实测过的
       文件接口实现，其余渠道的登录入口先留着，接入前必须先真机取证（见 NOTE 1.4.121）。 */
    channel: chId0,
    token,
    cred,
    creds,
    hist,
    tokenAt: Number(raw.tokenAt) || 0,
    tokenExp: Number(raw.tokenExp) || 0,
    url: String(raw.url || "").replace(/\/+$/, ""),
    user: String(raw.user || ""),
    pass,
    avatar: String(raw.avatar || ""),
    account: String(raw.account || ""),
    freq: raw.freq || { mode: "off", hour: 3, weekday: 1 },
    /* 无 hist 的旧配置（1.4.121 及以前）沿用顶层字段，保证升级后原来的记录还在 */
    lastSyncAt: h0 ? (Number(h0.lastSyncAt) || 0) : (Number(raw.lastSyncAt) || 0),
    lastSync: (h0 && h0.lastSync) || (h0 ? null : (raw.lastSync || null)),
    /* 这台机器"曾经同步过"的板 id。用来区分"本地删掉了"和"新机器从没下载过" ——
       没有它，新机器第一次同步会把云端所有板当成本地已删，全部丢进回收站。 */
    syncedIds: Array.isArray(h0 && h0.syncedIds) ? h0.syncedIds.map(String)
      : (h0 ? [] : (Array.isArray(raw.syncedIds) ? raw.syncedIds.map(String) : [])),
    createdAt: Number(raw.createdAt) || 0
  };
  return cloudCfgCache;
}

/* 写配置。`patch` 里出现 pass 才动密码；传空串 = 清密码。 */
function cloudSaveCfg(patch) {
  const cur = cloudCfg() || { kind: "dav", channel: "dav", token: "", tokenAt: 0, tokenExp: 0, url: "", user: "", pass: "", avatar: "", account: "", freq: { mode: "off", hour: 3, weekday: 1 }, lastSyncAt: 0, lastSync: null, syncedIds: [], createdAt: Date.now() };
  const next = Object.assign({}, cur, patch || {});
  /* 换渠道：把这一家的同步历史装回来（没有就清空），别让上一家的时间/清单串到这一家 */
  const chKey = String(next.channel || (next.kind === "pan" ? "pan" : "dav"));
  const prevCh = String((cur && cur.channel) || "");
  const hist = Object.assign({}, (next && next.hist) || {});
  if (chKey !== prevCh) {
    const h = hist[chKey];
    next.syncedIds = Array.isArray(h && h.syncedIds) ? h.syncedIds.map(String) : [];
    next.lastSyncAt = Number(h && h.lastSyncAt) || 0;
    next.lastSync = (h && h.lastSync) || null;
  }
  /* 本次写入带了同步结果 → 记到当前渠道名下（切回来时才看得到自己那份） */
  const syncTouched = !!(patch && (
    Object.prototype.hasOwnProperty.call(patch, "syncedIds") ||
    Object.prototype.hasOwnProperty.call(patch, "lastSyncAt") ||
    Object.prototype.hasOwnProperty.call(patch, "lastSync")));
  if (syncTouched && chKey !== "dav") {
    hist[chKey] = {
      syncedIds: Array.isArray(next.syncedIds) ? next.syncedIds.map(String) : [],
      lastSyncAt: Number(next.lastSyncAt) || 0,
      lastSync: next.lastSync || null
    };
  }
  if (patch && Object.prototype.hasOwnProperty.call(patch, "pass")) next.pass = String(patch.pass || "");
  if (patch && Object.prototype.hasOwnProperty.call(patch, "token")) next.token = String(patch.token || "");
  let passEnc = "", tokEnc = "";
  try {
    if (next.pass && safeStorage.isEncryptionAvailable()) passEnc = safeStorage.encryptString(next.pass).toString("base64");
  } catch (e) { passEnc = ""; }
  try {
    if (next.token && safeStorage.isEncryptionAvailable()) tokEnc = safeStorage.encryptString(next.token).toString("base64");
  } catch (e) { tokEnc = ""; }
  let credEnc = "";
  try {
    if (next.cred && safeStorage.isEncryptionAvailable()) credEnc = safeStorage.encryptString(JSON.stringify(next.cred)).toString("base64");
  } catch (e) { credEnc = ""; }
  /* 按渠道存的那一份：{ pan:{token,cred,exp,account,avatar}, aliyun:{...} } */
  const credsMap = Object.assign({}, (next && next.creds) || {});
  const activeCh = String(next.channel || (next.kind === "pan" ? "pan" : "dav"));
  if (next.kind === "pan" && next.token && activeCh !== "dav") {
    credsMap[activeCh] = { token: String(next.token || ""), cred: next.cred || null, exp: Number(next.tokenExp) || 0, account: next.account || "", avatar: next.avatar || "" };
  }
  let credsEnc = "";
  try {
    if (Object.keys(credsMap).length && safeStorage.isEncryptionAvailable()) credsEnc = safeStorage.encryptString(JSON.stringify(credsMap)).toString("base64");
  } catch (e) { credsEnc = ""; }
  /* safeStorage 不可用（少数精简版 Windows）时不落盘密码：宁可每次要你重填，也不明文存 */
  const out = {
    kind: next.kind === "pan" ? "pan" : "dav",
    channel: next.channel || (next.kind === "pan" ? "pan" : "dav"),
    tokEnc, tokenAt: Number(next.tokenAt) || 0, tokenExp: Number(next.tokenExp) || 0, credEnc, credsEnc,
    url: next.url, user: next.user, passEnc, avatar: next.avatar, account: next.account,
    freq: next.freq, lastSyncAt: next.lastSyncAt, lastSync: next.lastSync, createdAt: next.createdAt,
    hist,
    syncedIds: Array.isArray(next.syncedIds) ? next.syncedIds : [],
    v: 2
  };
  try {
    fs.mkdirSync(path.dirname(CLOUD_CONF_FILE()), { recursive: true });
    fs.writeFileSync(CLOUD_CONF_FILE(), JSON.stringify(out, null, 1), "utf-8");
  } catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
  cloudCfgCache = next;
  /* 配置一变就重建托盘菜单：登录/换渠道/退出/改地址都要让那两项的亮灭立刻跟上，
     否则菜单状态冻结在启动那一刻（用户配好了网盘，右键一看还是灰的 —— 1.4.157 修的正是这个）。 */
  try { refreshTrayMenu(); } catch (e) { }
  return { ok: true, encrypted: !!passEnc };
}

function cloudForget() {
  cloudCfgCache = null;
  try { fs.unlinkSync(CLOUD_CONF_FILE()); } catch (e) { }
  try { refreshTrayMenu(); } catch (e) { }
}

/* ── WebDAV 底层 ──────────────────────────────────────────────────────────
   自己实现而不用第三方库：只需要 6 个方法（PROPFIND/MKCOL/PUT/GET/MOVE/DELETE），
   且必须能精确控制超时、重定向、Basic Auth。 */
function cloudUrl(conf, rel) {
  const base = String(conf.url || "").replace(/\/+$/, "");
  const segs = String(rel || "").split("/").filter(Boolean).map(encodeURIComponent);
  return base + (segs.length ? "/" + segs.join("/") : "") + (String(rel || "").endsWith("/") && segs.length ? "/" : "");
}

function cloudReq(conf, method, rel, opts) {
  const o = opts || {};
  return new Promise((resolve) => {
    let u;
    try { u = new URL(cloudUrl(conf, rel)); } catch (e) { return resolve({ ok: false, status: 0, err: "bad-url" }); }
    const isHttps = u.protocol === "https:";
    const mod = isHttps ? https : httpMod;
    const auth = "Basic " + Buffer.from(conf.user + ":" + (conf.pass || "")).toString("base64");
    const headers = Object.assign({
      "Authorization": auth,
      "User-Agent": "ZCL-Whiteboard/1.4.118 (WebDAV)",
      "Accept": "*/*"
    }, o.headers || {});
    let body = o.body;
    if (body != null && !Buffer.isBuffer(body)) body = Buffer.from(String(body), "utf-8");
    if (body != null) headers["Content-Length"] = String(body.length);

    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let req;
    try {
      req = mod.request({
        protocol: u.protocol, hostname: u.hostname, port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + (u.search || ""), method, headers
      }, (res) => {
        /* 301/302/307/308：WebDAV 对"目录少了尾斜杠"很常见，跟随一次 */
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && !o._redirected) {
          res.resume();
          const loc = res.headers.location;
          const nextUrl = /^https?:\/\//i.test(loc) ? loc : new URL(loc, u).toString();
          const tmpConf = Object.assign({}, conf, { url: nextUrl.replace(/\/[^/]*$/, ""), __full: nextUrl });
          /* 直接按绝对地址再发一次，避免把路径重复拼一遍 */
          return cloudReqAbs(tmpConf, method, nextUrl, o).then(finish);
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          finish({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, headers: res.headers, buf });
        });
        res.on("error", (e) => finish({ ok: false, status: res.statusCode || 0, err: String((e && e.message) || e) }));
      });
    } catch (e) { return finish({ ok: false, status: 0, err: String((e && e.message) || e) }); }

    req.setTimeout(o.timeout || 30000, () => {
      try { req.destroy(); } catch (e) { }
      finish({ ok: false, status: 0, err: "timeout" });
    });
    req.on("error", (e) => finish({ ok: false, status: 0, err: String((e && e.message) || e) }));
    if (body != null) req.write(body);
    req.end();
  });
}

/* 绝对 URL 变体（只给重定向用） */
function cloudReqAbs(conf, method, absUrl, opts) {
  const o = Object.assign({}, opts || {}, { _redirected: true });
  const fake = { url: absUrl, user: conf.user, pass: conf.pass };
  /* cloudUrl 会把 rel 拼在 url 后面；这里把 absUrl 拆成 base + 最后一段，保证拼回去还是原地址 */
  const m = /^(.*)\/([^/]+)$/.exec(absUrl);
  if (m) { fake.url = m[1]; return cloudReq(fake, method, m[2], o); }
  fake.url = absUrl.replace(/\/+$/, "");
  return cloudReq(fake, method, "", o);
}

function xmlEsc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/* 解析 PROPFIND 响应。命名空间前缀各家不同（D: / d: / 无前缀 / lp1:），
   所以所有标签都按"可选前缀 + 不区分大小写"匹配。 */
function cloudParseMultistatus(xml) {
  const out = [];
  const blocks = String(xml || "").split(/<(?:[\w.-]+:)?response\b/i).slice(1);
  for (const b of blocks) {
    const href = /<(?:[\w.-]+:)?href[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?href>/i.exec(b);
    if (!href) continue;
    let h = href[1].trim();
    try { h = decodeURIComponent(h); } catch (e) { }
    const isDir = /<(?:[\w.-]+:)?collection[\s>/]/i.test(b);
    const lm = /<(?:[\w.-]+:)?getlastmodified[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?getlastmodified>/i.exec(b);
    const len = /<(?:[\w.-]+:)?getcontentlength[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?getcontentlength>/i.exec(b);
    const etag = /<(?:[\w.-]+:)?getetag[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?getetag>/i.exec(b);
    /* href 去掉查询串（123 会带 ?xxx），取最后一段作为名字 */
    const clean = h.split("?")[0].replace(/\/+$/, "");
    const name = clean.split("/").filter(Boolean).pop() || "";
    out.push({
      href: h, path: clean, name, isDir,
      size: len ? Number(len[1]) || 0 : 0,
      mtime: lm ? Date.parse(lm[1].trim()) || 0 : 0,
      etag: etag ? etag[1].trim().replace(/^W\//, "").replace(/"/g, "") : ""
    });
  }
  return out;
}

const DAV_PROPFIND_BODY = '<?xml version="1.0" encoding="utf-8"?>' +
  '<D:propfind xmlns:D="DAV:"><D:prop>' +
  '<D:displayname/><D:getcontentlength/><D:getlastmodified/><D:getetag/><D:resourcetype/>' +
  '</D:prop></D:propfind>';

/* 列目录。目录不存在返回 {ok:false, missing:true}，交给调用方决定要不要建 */
async function cloudList(conf, rel) {
  /* 渠道分发：kind 都是 "pan"（复用网页会话的网盘），具体走哪家看 channel。
     三家共用同一套"逐级解析路径 + 定点失效"的缓存语义，只是接口不同。 */
  const vend = (conf && conf.kind === "pan") ? String(conf.channel || "pan") : "";
  if (vend === "aliyun") {
    const w = await aliWalk(conf, rel, { mk: false });
    if (!w.ok) {
      if (w.missing) return { ok: false, missing: true, items: [] };
      return { ok: false, auth: !!w.auth, err: w.err || "walk-failed", items: [] };
    }
    const l = await aliList(conf, w.file ? w.file.file_id : "root");
    if (!l.ok) return { ok: false, auth: !!l.auth, err: l.err, items: [] };
    return {
      ok: true, items: l.items.map((f) => ({
        name: f.name, isDir: String(f.type) === "folder", size: Number(f.size) || 0,
        mtime: Date.parse(f.updated_at) || 0, etag: String(f.file_id || ""), raw: f
      }))
    };
  }
  if (vend === "quark") {
    const w = await quarkWalk(conf, rel, { mk: false });
    if (!w.ok) {
      if (w.missing) return { ok: false, missing: true, items: [] };
      return { ok: false, auth: !!w.auth, err: w.err || "walk-failed", items: [] };
    }
    const l = await quarkList(conf, w.file ? w.file.fid : "0");
    if (!l.ok) return { ok: false, auth: !!l.auth, err: l.err, items: [] };
    return {
      ok: true, items: l.items.map((f) => ({
        name: f.file_name, isDir: !!f.dir, size: Number(f.size) || 0,
        mtime: Number(f.updated_at) || Number(f.l_updated_at) || 0,
        etag: String(f.fid || ""), raw: f
      }))
    };
  }
  if (conf && conf.kind === "pan") {
    const w = await panWalk(conf, rel, { mk: false });
    if (!w.ok) {
      if (w.missing) return { ok: false, missing: true, items: [] };
      return { ok: false, auth: !!w.auth, err: w.err || "walk-failed", items: [] };
    }
    const l = await panList(conf, w.file ? w.file.FileId : 0);
    if (!l.ok) return { ok: false, auth: !!l.auth, err: l.err, items: [] };
    return {
      ok: true, items: l.items.map((f) => ({
        name: f.FileName, isDir: Number(f.Type) === 1, size: Number(f.Size) || 0,
        mtime: Date.parse(f.UpdateAt) || 0, etag: f.Etag || "", raw: f
      }))
    };
  }
  const r = await cloudReq(conf, "PROPFIND", rel, {
    headers: { "Depth": "1", "Content-Type": "application/xml; charset=utf-8" },
    body: DAV_PROPFIND_BODY, timeout: 25000
  });
  if (r.status === 404) return { ok: false, missing: true, items: [] };
  if (r.status === 401) return { ok: false, auth: true, items: [], status: 401 };
  if (!r.ok) return { ok: false, status: r.status, err: r.err || ("HTTP " + r.status), items: [] };
  const all = cloudParseMultistatus(r.buf.toString("utf-8"));
  /* 第一条是目录自身 —— 按"path 等于请求路径"剔除，别用下标（有的服务器顺序不保证） */
  const selfPath = (() => {
    try { return decodeURIComponent(new URL(cloudUrl(conf, rel)).pathname).replace(/\/+$/, ""); } catch (e) { return null; }
  })();
  const items = all.filter((x) => !(selfPath && x.path.replace(/\/+$/, "") === selfPath));
  return { ok: true, status: r.status, items };
}

/* 逐级建目录。已存在（405/301）视为成功 */
async function cloudMkdirs(conf, rel) {
  if (conf && conf.kind === "pan" && String(conf.channel || "pan") === "aliyun") {
    const w = await aliWalk(conf, rel, { mk: true });
    return w.ok ? { ok: true } : { ok: false, auth: !!w.auth, err: w.err || "mkdir-failed" };
  }
  if (conf && conf.kind === "pan" && String(conf.channel || "pan") === "quark") {
    const w = await quarkWalk(conf, rel, { mk: true });
    return w.ok ? { ok: true } : { ok: false, auth: !!w.auth, err: w.err || "mkdir-failed" };
  }
  if (conf && conf.kind === "pan") {
    const w = await panWalk(conf, rel, { mk: true });
    return w.ok ? { ok: true } : { ok: false, auth: !!w.auth, err: w.err || "mkdir-failed" };
  }
  const segs = String(rel || "").split("/").filter(Boolean);
  let cur = "";
  for (const s of segs) {
    cur += "/" + s;
    const r = await cloudReq(conf, "MKCOL", cur, { timeout: 15000 });
    if (r.status === 405 || r.status === 301 || r.status === 302) continue;
    if (!r.ok && r.status !== 201) {
      if (r.status === 401) return { ok: false, auth: true };
      /* 有的服务器对"父目录已存在"返回 409，往下走一级也算数 */
      if (r.status === 409) continue;
      return { ok: false, status: r.status, err: r.err || ("MKCOL " + r.status) };
    }
  }
  return { ok: true };
}

async function cloudPutRaw(conf, rel, buf, mime) {
  if (conf && conf.kind === "pan" && String(conf.channel || "pan") === "aliyun") {
    const segs = String(rel || "").split("/").filter(Boolean);
    const name = segs.pop();
    if (!name) return { ok: false, err: "bad-path" };
    const w = await aliWalk(conf, segs.join("/"), { mk: true });
    if (!w.ok) return { ok: false, auth: !!w.auth, err: w.err || "mkdir-failed" };
    const pid = w.file ? w.file.file_id : "root";
    const up = await aliPutFile(conf, pid, name, buf);
    return up.ok ? { ok: true } : { ok: false, auth: !!up.auth, err: up.err || "put-failed" };
  }
  if (conf && conf.kind === "pan" && String(conf.channel || "pan") === "quark") {
    const segs = String(rel || "").split("/").filter(Boolean);
    const name = segs.pop();
    if (!name) return { ok: false, err: "bad-path" };
    const w = await quarkWalk(conf, segs.join("/"), { mk: true });
    if (!w.ok) return { ok: false, auth: !!w.auth, err: w.err || "mkdir-failed" };
    const pid = w.file ? w.file.fid : "0";
    const up = await quarkPutFile(conf, pid, name, buf);
    return up.ok ? { ok: true } : { ok: false, auth: !!up.auth, err: up.err || "put-failed" };
  }
  if (conf && conf.kind === "pan") {
    const segs = String(rel || "").split("/").filter(Boolean);
    const name = segs.pop();
    if (!name) return { ok: false, err: "bad-path" };
    const w = await panWalk(conf, segs.join("/"), { mk: true });
    if (!w.ok) return { ok: false, auth: !!w.auth, err: w.err || "mkdir-failed" };
    const pid = w.file ? w.file.FileId : 0;
    const up = await panPutFile(conf, pid, name, buf);
    return up.ok ? { ok: true } : { ok: false, auth: !!up.auth, err: up.err || "put-failed" };
  }
  /* 先确保父目录在（PUT 到不存在的目录一律 409） */
  const parent = String(rel).split("/").filter(Boolean).slice(0, -1).join("/");
  if (parent) {
    const mk = await cloudMkdirs(conf, parent);
    if (!mk.ok) return mk;
  }
  const r = await cloudReq(conf, "PUT", rel, {
    headers: { "Content-Type": mime || "application/octet-stream" },
    body: buf, timeout: 120000
  });
  if (r.status === 401) return { ok: false, auth: true };
  return { ok: r.ok, status: r.status, err: r.ok ? "" : (r.err || ("PUT " + r.status)) };
}

/* 1.4.137：写后校验。
   背景：四家的上传都是"服务端原子替换"，但**原子不等于完整** —— 断网、代理截断、
   网盘侧限流都可能让服务端只落了半个 body 却回 200。云端那份一旦是半截 JSON，
   下次同步会把它当完整板比对（h 对不上就重传，勉强自愈），但**新机器第一次拉**
   拿到的是坏文件，用户看到的就是"下载下来的板打不开"。
   做法：写完（必要时重试一次）后回查远端 size，只有**明确拿到 size 且不一致**才判失败；
   拿不到 size（部分服务器的列目录不带长度）一律放行 —— 软校验，绝不因为探不到而挡住正常备份。 */
async function cloudPut(conf, rel, buf, mime, opt) {
  const want = buf && buf.length ? buf.length : 0;
  let r = await cloudPutRaw(conf, rel, buf, mime);
  if (!r.ok) return r;
  if (!(opt && opt.verify) || want <= 0) return r;
  const chk = async () => {
    panCacheClear(); aliCacheClear(); quarkCacheClear();
    const s = await cloudStat(conf, rel);
    return (s.ok && s.size > 0) ? s.size : 0;
  };
  let got = await chk();
  if (got && got !== want) {
    r = await cloudPutRaw(conf, rel, buf, mime);
    if (!r.ok) return r;
    got = await chk();
    if (got && got !== want) return { ok: false, status: 0, err: "size-mismatch", expect: want, got };
  }
  return r;
}

/* 查一个远端文件的长度。走列父目录（三家网盘的 walk 都能定点，WebDAV 用 PROPFIND Depth:1），
   比"下载回来算 sha1"便宜两个数量级 —— 校验几十 MB 的板不该再付一遍流量。 */
async function cloudStat(conf, rel) {
  const segs = String(rel || "").split("/").filter(Boolean);
  const name = segs.pop();
  if (!name) return { ok: false, err: "bad-path" };
  const l = await cloudList(conf, segs.join("/"));
  if (!l.ok) return { ok: false, missing: !!l.missing, auth: !!l.auth, err: l.err };
  const it = (l.items || []).find((x) => x && x.name === name && !x.isDir);
  if (!it) return { ok: false, missing: true };
  return { ok: true, size: Number(it.size) || 0, mtime: Number(it.mtime) || 0 };
}

/* 1.4.137：剩余空间探测（RFC 4331）。
   只对 WebDAV 实现 —— 它把 quota-available-bytes 放在 PROPFIND 的标准属性里，
   坚果云等主流实现都给；三家网盘的配额要各自调私有接口，且返回口径不一致
   （有的算"已用"，有的算"可用"），在没真机取证的渠道上硬猜一个数字，
   比"不知道"更危险。所以非 WebDAV 一律返回 unknown，调用方据此**不做任何拦截**。 */
const DAV_QUOTA_BODY = '<?xml version="1.0" encoding="utf-8"?>' +
  '<D:propfind xmlns:D="DAV:"><D:prop>' +
  '<D:quota-used-bytes/><D:quota-available-bytes/>' +
  '</D:prop></D:propfind>';
async function cloudQuota(conf) {
  if (!conf || conf.kind === "pan") return { ok: false, unknown: true };
  try {
    const r = await cloudReq(conf, "PROPFIND", "", {
      headers: { "Depth": "0", "Content-Type": "application/xml; charset=utf-8" },
      body: DAV_QUOTA_BODY, timeout: 20000
    });
    if (!r.ok || !r.buf) return { ok: false, unknown: true, status: r.status };
    const xml = r.buf.toString("utf-8");
    const pick = (tag) => {
      const m = new RegExp("<[A-Za-z0-9._-]*:?" + tag + "\\s*>\\s*(\\d+)", "i").exec(xml);
      return m ? Number(m[1]) : -1;
    };
    const avail = pick("quota-available-bytes"), used = pick("quota-used-bytes");
    if (avail < 0) return { ok: false, unknown: true };
    return { ok: true, avail, used };
  } catch (e) {
    return { ok: false, unknown: true, err: String((e && e.message) || e) };
  }
}

/* ══ 1.4.137 版本历史 ══════════════════════════════════════════════════
   设计要点（为什么不做"每天存一份全量"）：
   · 板本体通常几 MB～几十 MB（含图片 dataUrl），全量快照 20 份就是几百 MB；
   · 而"上一个版本"其实**已经在云端的 boards/<id>.json 里**，只是马上要被覆盖。
   所以版本归档 = 覆盖前把那个文件 MOVE 进 versions/<id>/。MOVE 是服务端改目录项，
   **不产生任何上传流量**，成本接近于零。
   命名用被覆盖那一版的 updated（毫秒时间戳），天然按时间排序、网盘网页端也能看懂。 */
/* 这三个数字可以用环境变量覆盖 —— **只给回归用**：把"6 小时最多一份"缩到 0、
   把 8 份缩到 3，才能在几秒内跑完"归档 + 淘汰"两条路径。生产默认值不变。 */
function _envNum(k, def) {
  const v = process.env[k];
  if (v == null || v === "") return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}
const VER_KEEP = Math.max(1, Math.floor(_envNum("WB_VER_KEEP", 8)));          /* 每块板最多留 8 份 */
const VER_GAP_MS = Math.max(0, _envNum("WB_VER_GAP_MS", 6 * 3600 * 1000));    /* 同一块板 6 小时内最多归档一次 */
const CFLICT_KEEP = Math.max(1, Math.floor(_envNum("WB_CFLICT_KEEP", 20)));   /* 冲突副本全局最多留 20 份 */

function tsStamp(d) {
  const t = d ? new Date(d) : new Date();
  const p = (n) => String(n).padStart(2, "0");
  return "" + t.getFullYear() + p(t.getMonth() + 1) + p(t.getDate()) + "-" + p(t.getHours()) + p(t.getMinutes());
}

async function pruneVersions(conf, id, keep) {
  const dir = CLOUD_DIR + "/versions/" + id;
  const l = await cloudList(conf, dir);
  if (!l.ok) return 0;
  const files = (l.items || [])
    .filter((x) => x && !x.isDir && /\.json$/i.test(String(x.name || "")))
    .map((x) => Object.assign({}, x, { ts: Number(String(x.name).replace(/\.json$/i, "")) || Number(x.mtime) || 0 }))
    .sort((a, b) => a.ts - b.ts);
  const over = files.length - (keep || VER_KEEP);
  if (over <= 0) return 0;
  let n = 0;
  for (let i = 0; i < over; i++) {
    const d = await cloudDelete(conf, dir + "/" + files[i].name);
    if (d.ok || d.missing) n++;
  }
  return n;
}

async function pruneConflicts(conf, keep) {
  const dir = CLOUD_DIR + "/conflicts";
  const l = await cloudList(conf, dir);
  if (!l.ok) return 0;
  const files = (l.items || [])
    .filter((x) => x && !x.isDir && /\.json$/i.test(String(x.name || "")))
    .sort((a, b) => (Number(a.mtime) || 0) - (Number(b.mtime) || 0));
  const over = files.length - (keep || CFLICT_KEEP);
  if (over <= 0) return 0;
  let n = 0;
  for (let i = 0; i < over; i++) {
    const d = await cloudDelete(conf, dir + "/" + files[i].name);
    if (d.ok || d.missing) n++;
  }
  return n;
}

async function cloudGet(conf, rel) {
  if (conf && conf.kind === "pan" && String(conf.channel || "pan") === "aliyun") {
    const w = await aliWalk(conf, rel, { mk: false });
    if (!w.ok) {
      if (w.missing) return { ok: false, missing: true };
      return { ok: false, auth: !!w.auth, err: w.err || "walk-failed" };
    }
    if (!w.file) return { ok: false, missing: true };
    const g = await aliDownload(conf, w.file);
    return g.ok ? { ok: true, buf: g.buf } : { ok: false, auth: !!g.auth, err: g.err || "get-failed" };
  }
  if (conf && conf.kind === "pan" && String(conf.channel || "pan") === "quark") {
    const w = await quarkWalk(conf, rel, { mk: false });
    if (!w.ok) {
      if (w.missing) return { ok: false, missing: true };
      return { ok: false, auth: !!w.auth, err: w.err || "walk-failed" };
    }
    if (!w.file) return { ok: false, missing: true };
    const g = await quarkDownload(conf, w.file);
    return g.ok ? { ok: true, buf: g.buf } : { ok: false, auth: !!g.auth, err: g.err || "get-failed" };
  }
  if (conf && conf.kind === "pan") {
    const w = await panWalk(conf, rel, { mk: false });
    if (!w.ok) {
      if (w.missing) return { ok: false, missing: true };
      return { ok: false, auth: !!w.auth, err: w.err || "walk-failed" };
    }
    if (!w.file) return { ok: false, missing: true };
    const g = await panDownloadFile(conf, w.file);
    return g.ok ? { ok: true, buf: g.buf } : { ok: false, auth: !!g.auth, err: g.err || "get-failed" };
  }
  const r = await cloudReq(conf, "GET", rel, { timeout: 120000 });
  if (r.status === 401) return { ok: false, auth: true };
  if (r.status === 404) return { ok: false, missing: true };
  return { ok: r.ok, status: r.status, buf: r.buf, err: r.ok ? "" : (r.err || ("GET " + r.status)) };
}

async function cloudMove(conf, fromRel, toRel) {
  if (conf && conf.kind === "pan" && String(conf.channel || "pan") === "aliyun") {
    const src = await aliWalk(conf, fromRel, { mk: false });
    if (!src.ok) {
      if (src.missing) return { ok: false, missing: true, status: 404 };
      return { ok: false, auth: !!src.auth, err: src.err || "walk-failed" };
    }
    if (!src.file) return { ok: false, missing: true, status: 404 };
    const toSegs = String(toRel || "").split("/").filter(Boolean);
    const toName = toSegs.pop();
    const dst = await aliWalk(conf, toSegs.join("/"), { mk: true });
    if (!dst.ok) return { ok: false, auth: !!dst.auth, err: dst.err || "mkdir-failed" };
    const pid = dst.file ? dst.file.file_id : "root";
    const mv = await aliMove(conf, src.file, pid, toName);
    if (!mv.ok) return { ok: false, auth: !!mv.auth, err: mv.err || "move-failed" };
    aliCacheClear();
    return { ok: true };
  }
  if (conf && conf.kind === "pan" && String(conf.channel || "pan") === "quark") {
    const src = await quarkWalk(conf, fromRel, { mk: false });
    if (!src.ok) {
      if (src.missing) return { ok: false, missing: true, status: 404 };
      return { ok: false, auth: !!src.auth, err: src.err || "walk-failed" };
    }
    if (!src.file) return { ok: false, missing: true, status: 404 };
    const toSegs = String(toRel || "").split("/").filter(Boolean);
    const toName = toSegs.pop();
    const dst = await quarkWalk(conf, toSegs.join("/"), { mk: true });
    if (!dst.ok) return { ok: false, auth: !!dst.auth, err: dst.err || "mkdir-failed" };
    const pid = dst.file ? dst.file.fid : "0";
    const mv = await quarkMove(conf, src.file, pid, toName);
    if (!mv.ok) return { ok: false, auth: !!mv.auth, err: mv.err || "move-failed" };
    QUARK.cache.delete(qkKey(src.parentId, src.name));
    QUARK.cache.set(qkKey(pid, toName), Object.assign({}, src.file, { file_name: toName }));
    return { ok: true };
  }
  if (conf && conf.kind === "pan") {
    const src = await panWalk(conf, fromRel, { mk: false });
    if (!src.ok) {
      if (src.missing) return { ok: false, missing: true, status: 404 };
      return { ok: false, auth: !!src.auth, err: src.err || "walk-failed" };
    }
    if (!src.file) return { ok: false, missing: true };
    const toSegs = String(toRel || "").split("/").filter(Boolean);
    const toName = toSegs.pop();
    const dst = await panWalk(conf, toSegs.join("/"), { mk: true });
    if (!dst.ok) return { ok: false, auth: !!dst.auth, err: dst.err || "mkdir-failed" };
    const pid = dst.file ? dst.file.FileId : 0;
    const mv = await panMoveFile(conf, src.file, pid);
    if (!mv.ok) return { ok: false, auth: !!mv.auth, err: mv.err || "move-failed" };
    PAN.cache.delete(panKey(src.parentId, src.name));
    PAN.cache.set(panKey(pid, toName), Object.assign({}, src.file, { FileName: toName }));
    return { ok: true };
  }
  const parent = String(toRel).split("/").filter(Boolean).slice(0, -1).join("/");
  if (parent) {
    const mk = await cloudMkdirs(conf, parent);
    if (!mk.ok) return mk;
  }
  const r = await cloudReq(conf, "MOVE", fromRel, {
    headers: { "Destination": cloudUrl(conf, toRel), "Overwrite": "T" },
    timeout: 30000
  });
  if (r.status === 401) return { ok: false, auth: true };
  return { ok: r.ok, status: r.status, err: r.ok ? "" : (r.err || ("MOVE " + r.status)) };
}

async function cloudDelete(conf, rel) {
  if (conf && conf.kind === "pan" && String(conf.channel || "pan") === "aliyun") {
    const w = await aliWalk(conf, rel, { mk: false });
    if (!w.ok) return { ok: !!w.missing, status: w.missing ? 404 : 0 };
    if (!w.file) return { ok: true, status: 404 };
    const t = await aliTrash(conf, w.file);
    if (t.ok) aliCacheClear();
    return { ok: !!t.ok, status: t.ok ? 200 : 0, auth: !!t.auth };
  }
  if (conf && conf.kind === "pan" && String(conf.channel || "pan") === "quark") {
    const w = await quarkWalk(conf, rel, { mk: false });
    if (!w.ok) return { ok: !!w.missing, status: w.missing ? 404 : 0 };
    if (!w.file) return { ok: true, status: 404 };
    const t = await quarkTrash(conf, w.file);
    if (t.ok) QUARK.cache.delete(qkKey(w.parentId, w.name));
    return { ok: !!t.ok, status: t.ok ? 200 : 0, auth: !!t.auth };
  }
  if (conf && conf.kind === "pan") {
    const w = await panWalk(conf, rel, { mk: false });
    if (!w.ok) return { ok: !!w.missing, status: w.missing ? 404 : 0 };   /* 不存在 = 已达成目的 */
    if (!w.file) return { ok: true, status: 404 };
    const t = await panTrashFile(conf, w.file);
    if (t.ok) PAN.cache.delete(panKey(w.parentId, w.name));
    return { ok: !!t.ok, status: t.ok ? 200 : 0, auth: !!t.auth };
  }
  const r = await cloudReq(conf, "DELETE", rel, { timeout: 30000 });
  return { ok: r.ok || r.status === 404, status: r.status };
}

/* 在两个区之间搬一块板：文件 + 缩略图 + 两边 manifest 的元数据，三样必须一起动。
   只 MOVE 文件而不动 manifest 的后果很隐蔽：list() 读的是索引，恢复完文件已在 boards/，
   索引里却还在 deleted/ ⇒ 看起来"恢复成功但画廊没有"，而且这块板永远不会被增量同步到。 */
async function cloudMoveBetween(c, id, toTrash) {
  const root = CLOUD_DIR;
  const fromBoard = toTrash ? root + "/boards/" : root + "/deleted/boards/";
  const toBoard = toTrash ? root + "/deleted/boards/" : root + "/boards/";
  const srcMf = toTrash ? root + "/manifest.json" : root + "/deleted/manifest.json";
  const dstMf = toTrash ? root + "/deleted/manifest.json" : root + "/manifest.json";

  const mv = await cloudMove(c, fromBoard + id + ".json", toBoard + id + ".json");
  if (!mv.ok) return { ok: false, err: mv.auth ? "auth" : (mv.err || ("MOVE " + mv.status)) };

  /* 缩略图两种扩展名都试（jpeg 板是 .jpg，截屏类可能是 .png）；404 无害 */
  for (const ext of ["jpg", "png"]) {
    const a = toTrash ? root + "/thumbs/" + id + "." + ext : root + "/deleted/thumbs/" + id + "." + ext;
    const b = toTrash ? root + "/deleted/thumbs/" + id + "." + ext : root + "/thumbs/" + id + "." + ext;
    await cloudMove(c, a, b);
  }

  const readMf = async (rel) => {
    const r = await cloudGet(c, rel);
    if (!r.ok || !r.buf) return { app: "zcl-whiteboard", version: 1, boards: [] };
    try { return JSON.parse(r.buf.toString("utf-8")) || { boards: [] }; } catch (e) { return { boards: [] }; }
  };
  const a = await readMf(srcMf), b = await readMf(dstMf);
  a.boards = Array.isArray(a.boards) ? a.boards : [];
  b.boards = Array.isArray(b.boards) ? b.boards : [];
  const rec = Object.assign({ id, name: "", updated: 0, bytes: 0, thumb: "" },
    a.boards.find((x) => String(x.id) === id) || {});
  a.boards = a.boards.filter((x) => String(x.id) !== id);
  b.boards = b.boards.filter((x) => String(x.id) !== id);
  if (toTrash) rec.deletedAt = Date.now(); else delete rec.deletedAt;
  b.boards.push(rec);
  await cloudPut(c, srcMf, Buffer.from(JSON.stringify(a), "utf-8"), "application/json; charset=utf-8");
  await cloudPut(c, dstMf, Buffer.from(JSON.stringify(b), "utf-8"), "application/json; charset=utf-8");
  /* 1.4.136：两张 manifest 刚被改写，路径缓存必须立刻作废 —— 否则"恢复到本地"
     或"永久删除"之后马上打开面板，读到的还是移动前那一版（板子在两边同时出现，
     或者删了还在）。同时打上"刚写过"的时刻，让 cloud-list 的退避重读生效。 */
  _cloudWroteAt = Date.now();
  panCacheClear(); aliCacheClear(); quarkCacheClear();
  return { ok: true };
}

/* ══════════════ 1.4.119：123 云盘"网页端接口"后端（不走 WebDAV）══════════════
   为什么需要它：123 的 WebDAV 是 VIP 专属（免费账号在「第三方挂载」页里连
   「WebDAV授权管理」这个 tab 都不会出现），而 123 开放平台（OpenAPI）不收个人开发者
   （要 ICP 备案 + 营业执照）。所以对个人用户只剩一条路：**复用登录窗口里的真实会话**，
   调网页端自己用的那套接口。

   代价（写在这里是为了以后别忘）：这套接口没有任何兼容承诺，123 改版就失效；
   且用你的账号做写操作，理论上存在被判定异常设备的风险。所以：
     · 不做"一改就传"，只在用户设定的频率上跑；
     · 每次只传"变过的那几块"，其余一律跳过；
     · 令牌只从登录窗口的真实请求头里抓，不存密码、不模拟登录接口。

   协议细节全部来自实测口径（OpenList drivers/123 的 web 驱动）：
     · Base = https://yun.123pan.com，接口在 /b/api/...
     · 每个请求必须带 auth-key 查询串：由东八区时间 "200601021504" 查表映射后取 CRC32
       作为键，再对 "时间戳|随机数|路径|web|3|时间签名" 取 CRC32 作为值。算错就鉴权失败。
     · 头：authorization: Bearer <token> / platform: web / app-version: 3
       外加 origin+referer 指到 yun.123pan.com（网页端就是这么发的）。
     · 目录 = type:1，创建目录也走 /file/upload_request。
     · 上传三步：upload_request → PUT 到 S3（或预签名 URL）→ upload_complete。
       小文件（白板 json 最大也就几 MB）一律单次 PUT，不做分片。
*/
/* ── 渠道注册表 ──────────────────────────────────────────────────────────
   "同原理"在这里落成数据。所有渠道走的是同一套流程：
     ① 在独立 partition 的窗口里用**官方网页**登录（不模拟登录接口、不存密码、不碰验证码）；
     ② 从页面 localStorage / 请求头里取到授权令牌（DPAPI 加密落盘）；
     ③ 之后用该渠道自己的文件接口做读写。
   渠道之间的差异只有三样：登录地址、令牌藏在哪个键、文件接口的实现。

   `ready:false` = 登录入口已经备好、但**文件接口还没在真实账号上取证过**。
   这种渠道绝不能放出去让用户点（点了会"登录成功但备份失败"，比不支持更糟）。
   接入流程写在 _rollback-198/NOTE-1.4.121.txt 第三节：登录一次 → 抓前端 bundle 拿
   postUrlPath 与请求头 → 用 pan-debug.flag 录一遍真实请求 → 照着写 6 个原语 → 真机验证。 */
const CLOUD_CHANNELS = [
  {
    id: "pan", name: "123 云盘", short: "123",
    loginUrl: "https://yun.123pan.cn/",
    partition: "persist:123pan",
    hostRe: /(^|\.)(123pan\.(com|cn)|123278\.com)$/i,
    /* 令牌在页面的 localStorage 里，键名两个都试（网页端历史版本用过两个名字） */
    tokenKeys: ["authorToken", "accessToken"],
    ready: true, note: "登录后自动接上，只传改动过的白板"
  },
  {
    id: "baidu", name: "百度网盘", short: "百",
    loginUrl: "https://pan.baidu.com/",
    partition: "persist:baidupan",
    hostRe: /(^|\.)(baidu\.com|baidupcs\.com|baidubce\.com)$/i,
    tokenKeys: ["access_token"],
    ready: false, note: "暂未开放"
  },
  {
    id: "aliyun", name: "阿里云盘", short: "阿",
    loginUrl: "https://www.aliyundrive.com/drive",
    partition: "persist:aliyunpan",
    hostRe: /(^|\.)(aliyundrive\.com|aliyundrive\.net|alipan\.com|aliyuncs\.com)$/i,
    /* 凭据是 localStorage["token"] 里的一坨 JSON（access/refresh/drive_id），不是单个字符串 */
    tokenKeys: ["token"], tokenJson: true,
    ready: true, note: "登录后自动接上，只传改动过的白板"
  },
  {
    id: "quark", name: "夸克网盘", short: "夸",
    loginUrl: "https://pan.quark.cn/",
    partition: "persist:quarkpan",
    hostRe: /(^|\.)(quark\.cn|aliyuncs\.com)$/i,
    /* 凭据是 Cookie，不是 localStorage —— 由 quarkReadCookie 从 partition 的 session 里取
       __puus + __pus 两枚（后者是 HttpOnly，页面脚本读不到，只能走 session API）。 */
    tokenKeys: [],
    ready: true, note: "登录后自动接上，只传改动过的白板"
  },
  {
    id: "dav", name: "WebDAV（坚果云 / 群晖 / Nextcloud）", short: "W",
    loginUrl: "", partition: "",
    hostRe: /$^/,
    tokenKeys: [],
    ready: true, note: "填地址 + 账号 + 应用密码即可"
  }
];
function cloudChannel(id) {
  return CLOUD_CHANNELS.find((c) => c.id === String(id || "")) || CLOUD_CHANNELS[0];
}
/* 对外只给"能不能点 + 文案"，不带 partition 之类的内部字段 */
function cloudChannelList() {
  return CLOUD_CHANNELS.map((c) => ({ id: c.id, name: c.name, short: c.short, ready: !!c.ready, note: c.note }));
}

const PAN_BASE = () => (process.env.WB_PAN_BASE || "https://yun.123pan.com");
const PAN_MAP = "adefghlmyijnopkqrstubcvwsz";   /* 与 Go 那边的 table 逐字对应 */

let PAN_CRC_TBL = null;
function panCrc32(buf) {
  if (!PAN_CRC_TBL) {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c; }
    PAN_CRC_TBL = t;
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ PAN_CRC_TBL[(c ^ buf[i]) & 0xFF];
  return ((c ^ -1) >>> 0);
}

/* auth-key：`<timeSign>=<ts>-<rnd>-<dataSign>`。
   timeSign 的原料是"东八区现在"格式化成 yyyyMMddHHmm，再逐位按 PAN_MAP 换字母；
   这一步不能省 —— 服务端会自己算一遍比对。 */
function panSign(pathname) {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  const p2 = (n) => String(n).padStart(2, "0");
  const raw = String(d.getUTCFullYear()) + p2(d.getUTCMonth() + 1) + p2(d.getUTCDate()) + p2(d.getUTCHours()) + p2(d.getUTCMinutes());
  let mapped = "";
  for (const ch of raw) { const i = ch.charCodeAt(0) - 48; mapped += (i >= 0 && i < PAN_MAP.length) ? PAN_MAP[i] : ""; }
  const timeSign = String(panCrc32(Buffer.from(mapped, "utf8")));
  const ts = String(Math.floor(Date.now() / 1000));
  const rnd = String(Math.round(1e7 * Math.random()));
  const dataSign = String(panCrc32(Buffer.from([ts, rnd, pathname, "web", "3", timeSign].join("|"), "utf8")));
  return timeSign + "=" + ts + "-" + rnd + "-" + dataSign;
}

/* 通用 HTTP（可绝对 URL、可跟随重定向、可发任意 body）—— WebDAV 那套 cloudReq 绑死了 Basic Auth，
   这里单独一份，避免把两种鉴权揉在一起。 */
function rawHttp(urlStr, o) {
  const opt = o || {};
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; resolve(v); } };
    let u;
    try { u = new URL(urlStr); } catch (e) { return fin({ ok: false, status: 0, err: "bad-url" }); }
    const isHttps = u.protocol === "https:";
    const mod = isHttps ? https : httpMod;
    const headers = Object.assign({}, opt.headers || {});
    if (opt.body != null) headers["content-length"] = String(opt.body.length);
    let req;
    try {
      req = mod.request({
        protocol: u.protocol, hostname: u.hostname, port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + (u.search || ""), method: opt.method || "GET", headers
      }, (res) => {
        const code = res.statusCode;
        if ([301, 302, 303, 307, 308].includes(code) && res.headers.location && (opt.maxRedir || 0) < 6) {
          res.resume();
          const loc = res.headers.location;
          const nx = /^https?:\/\//i.test(loc) ? loc : new URL(loc, u).toString();
          const drop = code === 301 || code === 302 || code === 303;
          return rawHttp(nx, Object.assign({}, opt, {
            maxRedir: (opt.maxRedir || 0) + 1,
            method: code === 303 ? "GET" : opt.method,
            body: drop ? null : opt.body
          })).then(fin);
        }
        const ch = [];
        res.on("data", (c) => ch.push(c));
        res.on("end", () => fin({ ok: code >= 200 && code < 300, status: code, headers: res.headers, buf: Buffer.concat(ch) }));
        res.on("error", (e) => fin({ ok: false, status: code || 0, err: String((e && e.message) || e) }));
      });
    } catch (e) { return fin({ ok: false, status: 0, err: String((e && e.message) || e) }); }
    req.setTimeout(opt.timeout || 30000, () => { try { req.destroy(); } catch (e) { } fin({ ok: false, status: 0, err: "timeout" }); });
    req.on("error", (e) => fin({ ok: false, status: 0, err: String((e && e.message) || e) }));
    if (opt.body != null) req.write(opt.body);
    req.end();
  });
}

/* 一次 123 接口调用。返回 {ok, code, message, data, auth}；ok 的判据是 code===0（HTTP 200 不够）。 */
async function panReq(conf, method, apiPath, query, body, opts) {
  const o = opts || {};
  const tok = String((conf && conf.token) || "");
  if (!tok) return { ok: false, code: "no-token", message: "未登录 123 云盘", auth: true, data: null };
  const q = [];
  const qq = query || {};
  for (const k of Object.keys(qq)) q.push(encodeURIComponent(k) + "=" + encodeURIComponent(String(qq[k])));
  const url = PAN_BASE() + apiPath + "?" + (q.length ? q.join("&") + "&" : "") + panSign(apiPath);
  const headers = {
    "origin": "https://yun.123pan.com",
    "referer": "https://yun.123pan.com/",
    "authorization": "Bearer " + tok,
    "platform": "web",
    "app-version": "3",
    "accept": "application/json, text/plain, */*",
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
  };
  let payload = null;
  if (body != null) { payload = Buffer.from(JSON.stringify(body), "utf-8"); headers["content-type"] = "application/json;charset=UTF-8"; }
  const r = await rawHttp(url, { method, headers, body: payload, timeout: o.timeout || 30000 });
  let j = null;
  try { j = JSON.parse((r.buf || Buffer.alloc(0)).toString("utf-8")); } catch (e) { j = null; }
  if (!j) return { ok: false, code: r.status, message: r.err || ("HTTP " + r.status), auth: r.status === 401, data: null, status: r.status };
  const code = Number(j.code);
  return { ok: code === 0, code, message: String(j.message || ""), data: j.data || null, status: r.status, auth: code === 401 || r.status === 401 };
}

/* ── 文件名 → FileId 的解析缓存 ────────────────────────────────────────────
   123 是"按 id 操作"的，我们上层全是"按路径"。每次操作都从根逐级列一遍会很慢，
   所以在一次同步里把 (父id, 名字) → 文件对象 缓存住，写操作后再定点失效。
   缓存里存 null 表示"确认不存在"（要和"没查过"区分开）。 */
const PAN = { cache: new Map() };
const PAN_THUMB = new Map();   /* 云端缩略图 dataURL 缓存：key = 路径|updated */
const panKey = (pid, name) => String(pid) + "|" + String(name).toLowerCase();
function panCacheClear() { PAN.cache.clear(); }

async function panList(c, parentId) {
  const items = [];
  const pid = Number(parentId) || 0;
  for (let page = 1; page <= 40; page++) {
    const r = await panReq(c, "GET", "/b/api/file/list/new", {
      driveId: 0, limit: 100, next: 0, orderBy: "file_id", orderDirection: "desc",
      parentFileId: String(pid), trashed: "false", SearchData: "", Page: String(page),
      OnlyLookAbnormalFile: 0, event: "homeListFile", operateType: 4, inDirectSpace: "false"
    }, null, { timeout: 25000 });
    if (!r.ok) return { ok: false, auth: r.auth, err: r.message || ("list " + r.code), items: [] };
    const d = r.data || {};
    const arr = Array.isArray(d.InfoList) ? d.InfoList : [];
    for (const f of arr) items.push(f);
    if (!arr.length || String(d.Next) === "-1") break;
  }
  for (const f of items) PAN.cache.set(panKey(pid, f.FileName), f);
  return { ok: true, items };
}

async function panChild(c, parentId, name) {
  const k = panKey(parentId, name);
  if (PAN.cache.has(k)) return PAN.cache.get(k);
  const l = await panList(c, parentId);
  if (!l.ok) return { __err: l };
  return PAN.cache.has(k) ? PAN.cache.get(k) : null;
}

async function panMkdir(c, parentId, name) {
  const r = await panReq(c, "POST", "/b/api/file/upload_request", null,
    { driveId: 0, etag: "", fileName: name, parentFileId: Number(parentId), size: 0, type: 1 },
    { timeout: 25000 });
  if (r.ok) {
    const d = r.data || {};
    const file = { FileId: d.FileId, FileName: name, Type: 1, Size: 0 };
    PAN.cache.set(panKey(parentId, name), file);
    return { ok: true, file };
  }
  /* 已存在时接口会报错（不同账号报的码不一样），这里退回"再查一次"而不是靠码判断 */
  PAN.cache.delete(panKey(parentId, name));
  const f = await panChild(c, parentId, name);
  if (f && !f.__err && f.FileId) return { ok: true, file: f };
  return { ok: false, auth: r.auth, err: r.message || ("mkdir " + r.code) };
}

/* 沿路径走：mk=true 会顺手把缺的目录建出来。
   返回 {ok, file}（末级存在）或 {ok:false, missing:true, parentId, name}（末级不存在且没让建）。 */
async function panWalk(c, rel, opt) {
  const segs = String(rel || "").split("/").filter(Boolean);
  let parentId = 0;
  for (let i = 0; i < segs.length; i++) {
    const name = segs[i];
    const isLast = i === segs.length - 1;
    let f = await panChild(c, parentId, name);
    if (f && f.__err) return { ok: false, auth: f.__err.auth, err: f.__err.err };
    if (f) {
      if (!isLast) { parentId = f.FileId; continue; }
      return { ok: true, file: f, parentId, name };
    }
    if (isLast && !(opt && opt.mk)) return { ok: false, missing: true, parentId, name };
    const mk = await panMkdir(c, parentId, name);
    if (!mk.ok) return { ok: false, auth: mk.auth, err: mk.err };
    parentId = mk.file.FileId;
    if (isLast) return { ok: true, file: mk.file, parentId: Number(mk.file.FileId), name, created: true };
  }
  return { ok: true, file: null, id: parentId };
}

/* ── AWS SigV4（123 的 S3 直传要用）─────────────────────────────────────────
   只实现"单次 PUT"，够用：白板单板最大也就几 MB，永远走不到分片。
   算法必须自己写（项目里没有 aws-sdk，也不该为了这个塞一个进来），
   正确性靠 AWS 官方 get-vanilla 测试向量在 check-pan123 里卡住。 */
function sha256hex(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }
function hmac(key, s) { return crypto.createHmac("sha256", key).update(s, "utf8").digest(); }
function s3UriEncode(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

/* 纯函数：给一组固定的输入算签名。测试脚本直接调它跟官方向量比。 */
function sigv4Sign(o) {
  const amzDate = o.amzDate;              /* 20150830T123600Z */
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = o.payloadHash;
  const headers = o.headers;              /* 已含 host / x-amz-date / ... */
  const lower = {};
  for (const k of Object.keys(headers)) lower[k.toLowerCase()] = String(headers[k]).trim();
  const names = Object.keys(lower).sort();
  const canonicalHeaders = names.map((n) => n + ":" + lower[n] + "\n").join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [o.method, o.canonicalUri, o.canonicalQuery || "", canonicalHeaders, signedHeaders, payloadHash].join("\n");
  const scope = dateStamp + "/" + o.region + "/" + o.service + "/aws4_request";
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256hex(Buffer.from(canonicalRequest, "utf8"))].join("\n");
  let k = hmac("AWS4" + o.secretKey, dateStamp);
  k = hmac(k, o.region);
  k = hmac(k, o.service);
  k = hmac(k, "aws4_request");
  const signature = crypto.createHmac("sha256", k).update(stringToSign, "utf8").digest("hex");
  return {
    signature,
    authorization: "AWS4-HMAC-SHA256 Credential=" + o.accessKey + "/" + scope +
      ", SignedHeaders=" + signedHeaders + ", Signature=" + signature,
    canonicalRequest, stringToSign
  };
}

/* 真发一次 S3 PUT。EndPoint 可能带协议也可能不带（aws-sdk 默认补 https），
   也可能带一段基础路径 —— 三种都按"协议 / 主机 / 基础路径"拆开再拼。 */
function s3Parts(endpoint) {
  let s = String(endpoint || "").trim();
  if (!s) return null;
  let proto = "https";
  if (/^http:\/\//i.test(s)) { proto = "http"; s = s.slice(7); }
  else if (/^https:\/\//i.test(s)) { proto = "https"; s = s.slice(8); }
  const slash = s.indexOf("/");
  const host = (slash >= 0 ? s.slice(0, slash) : s).replace(/\/+$/, "");
  const basePath = (slash >= 0 ? s.slice(slash) : "").replace(/\/+$/, "");
  if (!host) return null;
  return { proto, host, basePath };
}

async function s3Put(d, buf) {
  const part = s3Parts(d.endpoint);
  if (!part) return false;
  /* path-style：<基础路径>/<bucket>/<key> */
  const uri = part.basePath + "/" + s3UriEncode(d.bucket) + "/" + String(d.key).split("/").filter(Boolean).map(s3UriEncode).join("/");
  const now = new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const payloadHash = sha256hex(buf);
  const hdrs = {
    "host": part.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    "x-amz-security-token": d.sessionToken
  };
  const sg = sigv4Sign({
    method: "PUT", canonicalUri: uri, canonicalQuery: "", headers: hdrs,
    payloadHash, amzDate, region: "123pan", service: "s3",
    accessKey: d.accessKey, secretKey: d.secretKey
  });
  const r = await rawHttp(part.proto + "://" + part.host + uri, {
    method: "PUT",
    headers: {
      "x-amz-content-sha256": payloadHash,
      "x-amz-date": amzDate,
      "x-amz-security-token": d.sessionToken,
      "authorization": sg.authorization
    },
    body: buf, timeout: 180000, maxRedir: 0
  });
  return !!r.ok;
}

/* 上传一个文件到指定目录。三步：upload_request → PUT → upload_complete。
   命中秒传（Reuse=true）就直接算成功。 */
async function panPutFile(c, parentId, name, buf) {
  const etag = crypto.createHash("md5").update(buf).digest("hex");
  const req = await panReq(c, "POST", "/b/api/file/upload_request", null, {
    driveId: 0, duplicate: 2, etag, fileName: name,
    parentFileId: Number(parentId), size: buf.length, type: 0
  }, { timeout: 30000 });
  if (!req.ok) return { ok: false, auth: req.auth, err: req.message || ("upload_request " + req.code) };
  const d = req.data || {};
  panTrace({ t: Date.now(), upReq: d });
  if (d.Reuse) {
    PAN.cache.set(panKey(parentId, name), { FileId: d.FileId, FileName: name, Type: 0, Size: buf.length, Etag: etag });
    return { ok: true, reused: true };
  }
  let upOk = false, viaS3 = false, v2Done = false;
  if (d.AccessKeyId && d.SecretAccessKey && d.SessionToken && d.EndPoint && d.Bucket && d.Key) {
    viaS3 = true;
    upOk = await s3Put({ endpoint: d.EndPoint, bucket: d.Bucket, key: d.Key, accessKey: d.AccessKeyId, secretKey: d.SecretAccessKey, sessionToken: d.SessionToken }, buf);
  } else if (d.Key) {
    /* 没给临时密钥的账号走预签名：单文件 ≤16MB 只要一条 URL 就够 */
    const a = await panReq(c, "POST", "/b/api/file/s3_upload_object/auth", null,
      { StorageNode: d.StorageNode, bucket: d.Bucket, key: d.Key, partNumberEnd: 2, partNumberStart: 1, uploadId: d.UploadId },
      { timeout: 30000 });
    /* 真实返回是 {presignedUrls:{"1":"https://..."}}（小写开头、全小写 Url）——
       1.4.119 按 OpenList 的旧字段名写成 PreSignedUrls，导致永远 "no-presigned-url"。 */
    const psu = (a && a.ok && a.data && (a.data.presignedUrls || a.data.PreSignedUrls)) || {};
    const url = psu["1"] || psu[1] || "";
    panTrace({ t: Date.now(), s3auth: (a && a.data) || { ok: a && a.ok, code: a && a.code, msg: a && a.message } });
    if (!url) return { ok: false, auth: a.auth, err: "no-presigned-url" };
    const pr = await rawHttp(url, { method: "PUT", headers: {}, body: buf, timeout: 180000, maxRedir: 0 });
    panTrace({ t: Date.now(), putStatus: pr.status, putErr: pr.err || null });
    upOk = !!pr.ok;
    if (upOk) {
      /* 收尾只走 v2：真实服务端在 v2 成功之后就认这块文件了。
         1.4.119 之后又调了一次老的 upload_complete（{fileId}），它会回
         "该文件没有发起过上传请求" —— 上传明明成功却被判失败，正是这个原因。 */
      const v2 = await panReq(c, "POST", "/b/api/file/upload_complete/v2", null,
        { StorageNode: d.StorageNode, bucket: d.Bucket, fileId: d.FileId, fileSize: buf.length, isMultipart: false, key: d.Key, uploadId: d.UploadId },
        { timeout: 30000 });
      panTrace({ t: Date.now(), upCompleteV2: { ok: v2.ok, code: v2.code, msg: v2.message } });
      v2Done = v2.ok;
      if (!v2.ok) return { ok: false, auth: v2.auth, err: v2.message || ("upload_complete/v2 " + v2.code) };
    }
  }
  if (!upOk) return { ok: false, err: viaS3 ? "s3-put-failed" : "presigned-put-failed" };
  if (!v2Done) {
    /* 只有走 S3 直传（临时密钥）那条分支才需要老的 upload_complete */
    const done = await panReq(c, "POST", "/b/api/file/upload_complete", null, { fileId: d.FileId }, { timeout: 40000 });
    if (!done.ok) return { ok: false, auth: done.auth, err: done.message || ("upload_complete " + done.code) };
  }
  PAN.cache.set(panKey(parentId, name), { FileId: d.FileId, FileName: name, Type: 0, Size: buf.length, Etag: etag });
  return { ok: true };
}

/* 下载：download_info 给一条 DownloadUrl，里头有时套一层 base64 的 params；
   真身是 302 到 CDN，或者回一个 JSON 带 redirect_url —— 两种都接住。 */
async function panDownloadFile(c, file) {
  const r = await panReq(c, "POST", "/b/api/file/download_info", null, {
    driveId: 0, etag: file.Etag || "", fileId: file.FileId, fileName: file.FileName,
    s3keyFlag: file.S3KeyFlag || "", size: file.Size || 0, type: file.Type || 0
  }, { timeout: 30000 });
  if (!r.ok) return { ok: false, auth: r.auth, err: r.message || ("download_info " + r.code) };
  let u = String((r.data || {}).DownloadUrl || "");
  if (!u) return { ok: false, err: "no-download-url" };
  try {
    const p = new URL(u).searchParams.get("params");
    if (p) u = Buffer.from(p, "base64").toString("utf-8");
  } catch (e) { }
  const ref = (() => { try { const x = new URL(u); return x.protocol + "//" + x.host + "/"; } catch (e) { return "https://yun.123pan.com/"; } })();
  const g = await rawHttp(u, { method: "GET", headers: { referer: ref, "user-agent": "Mozilla/5.0" }, timeout: 180000 });
  if (g.ok && g.buf && g.buf.length) {
    const head = g.buf.slice(0, 200).toString("utf-8").trim();
    if (head.startsWith("{")) {
      try {
        const j = JSON.parse(g.buf.toString("utf-8"));
        const nx = j && j.data && j.data.redirect_url;
        if (nx) {
          const g2 = await rawHttp(nx, { method: "GET", headers: { referer: ref, "user-agent": "Mozilla/5.0" }, timeout: 180000 });
          return g2.ok ? { ok: true, buf: g2.buf } : { ok: false, err: "redirect-get " + g2.status };
        }
      } catch (e) { }
    }
    return { ok: true, buf: g.buf };
  }
  return { ok: false, err: g.err || ("download " + g.status) };
}

/* 移动 = mod_pid（按 id 换父目录） */
async function panMoveFile(c, file, dstParentId) {
  const r = await panReq(c, "POST", "/b/api/file/mod_pid", null,
    { fileIdList: [{ FileId: file.FileId }], parentFileId: Number(dstParentId) }, { timeout: 30000 });
  if (!r.ok) return { ok: false, auth: r.auth, err: r.message || ("mod_pid " + r.code) };
  return { ok: true };
}

/* 删除 = 移进 123 自己的回收站（可恢复，比物理删除安全）。
   注意接口要的是完整文件对象，不是一个 id。 */
async function panTrashFile(c, file) {
  const r = await panReq(c, "POST", "/b/api/file/trash", null,
    { driveId: 0, operation: true, fileTrashInfoList: [file] }, { timeout: 30000 });
  if (!r.ok) return { ok: false, auth: r.auth, err: r.message || ("trash " + r.code) };
  return { ok: true };
}

/* 验身份 / 拿账号信息与头像。WebDAV 那边没有这个接口，只用 pan。 */
async function panProbe(c) {
  const r = await panReq(c, "GET", "/b/api/user/info", null, null, { timeout: 20000 });
  if (!r.ok) return { ok: false, auth: r.auth, err: r.auth ? "auth" : (r.message || ("user/info " + r.code)) };
  const dd = r.data || {};
  return {
    ok: true, ready: true,
    account: String(dd.Nickname || dd.Passport || dd.Mail || "").slice(0, 40),
    avatar: String(dd.HeadImage || dd.HeadImageUrl || dd.Avatar || dd.Photo || ""),
    spaceUsed: Number(dd.SpaceUsed) || 0,
    spaceTotal: (Number(dd.SpacePermanent) || 0) + (Number(dd.SpaceTemp) || 0)
  };
}


/* ── 登录窗口 ────────────────────────────────────────────────────────────
   独立 partition（persist:123pan），登录态持久化在 userData/Partitions 下 ——
   用户登录一次，下次点图标直接是登录态，不用再登。

   1.4.119 起这个窗口的职责变了：**它是"拿令牌"的唯一入口**。
   做法是给这个 partition 挂一个请求头监听，网页端自己发请求时顺手把
   `authorization: Bearer xxx` 抄下来（加密落盘）。这样：
     · 不存明文密码、不模拟登录接口、不碰验证码；
     · 拿到的就是网页端当前正在用的那把令牌，行为跟正常网页操作一致；
     · 令牌过期 → 重新打开窗口登一次就换新，不需要用户做别的事。
   仍然保留「从剪贴板填入应用密码」这条老路，给用 WebDAV 的人。 */
let cloudTokSeen = "";
const cloudHookedSes = new Set();   /* 每个 partition 只挂一次监听 */
/* 观察到的"设备级"请求头，按渠道记。只在绑定凭据那一刻读一次，不落进配置文件以外的地方。 */
const cloudHdrSeen = Object.create(null);
let cloudTokPollT = null;

/* 1.4.120：抓令牌不能靠"猜接口域名"。
   1.4.119 的过滤器写死 `*://*.123pan.com/*`，但真实接口在 api.123278.com / yun.123pan.cn 上，
   监听器一次都没触发过 —— 用户登录成功却永远"未连接"就是这个原因。
   现在改成：① 监听全部域名，只处理 123 系主机；② 主路径直接从页面 localStorage 读 authorToken。
   ③ WB_PAN_TRACE=1 时把请求逐行写 pan-trace.log（平时不落盘，零开销）。 */
function panTrace(o) {
  if (!process.env.WB_PAN_TRACE && !panDbgFlag()) return;
  try { fs.appendFileSync(path.join(app.getPath("userData"), "pan-trace.log"), JSON.stringify(o) + "\n", "utf-8"); } catch (e) { }
}
/* 开发取证开关：userData 下放一个 pan-debug.flag 就开启，删掉即关闭。正常用户不受影响。 */
function panDbgFlag() {
  try { return fs.existsSync(path.join(app.getPath("userData"), "pan-debug.flag")); } catch (e) { return false; }
}

/* ══ 阿里云盘（复用网页会话）══════════════════════════════════════════════
   口径全部来自真机取证（1.4.122，22 条真实请求 + localStorage）：
     · 凭据在 localStorage["token"]，是一个 JSON：
       access_token(864) / refresh_token(32) / default_drive_id(9) / device_id(32)
       / user_id(32) / expires_in=7200 / token_type=Bearer / expire_time(ISO) / user_name
     · 每个 API 请求都带 5 个头：Authorization: Bearer、X-Canary、x-device-id、
       x-signature、Content-Type。其中 **x-signature 是设备级的、21 个请求同一个值**
       （不是逐请求签名），所以直接连同 device_id 一起存下来复用，不去猜签名算法。
     · 接口域：api.aliyundrive.com（新域名 api.alipan.com，失败时自动换）。
     · access_token 2 小时过期，靠 refresh_token 换；换不到就退回"开页面让网页端自己换"。
   单位与命名都按我们上层的 rel 路径来，逐级 walk 的方式与 123 那条完全一致。 */
const ALI = { cache: new Map(), base: "https://api.aliyundrive.com" };
const aliKey = (pid, name) => String(pid || "root") + "|" + String(name).toLowerCase();
function aliCacheClear() { ALI.cache.clear(); }
const ALI_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

/* 从页面 localStorage["token"] 的 JSON 里抽出我们需要的字段。
   字段名写死在这里，是因为它们已经过实测（见上）；返回 null = 不是有效凭据。 */
function aliCredFromToken(raw, extra) {
  let j = null;
  try { j = typeof raw === "string" ? JSON.parse(raw) : raw; } catch (e) { return null; }
  if (!j || typeof j !== "object") return null;
  const at = String(j.access_token || "");
  if (at.length < 40) return null;
  const ex = extra || {};
  return {
    at,
    rt: String(j.refresh_token || ""),
    drive: String(j.default_drive_id || j.default_sbox_drive_id || ""),
    dev: String(j.device_id || ex.dev || ""),
    sig: String(ex.sig || ""),
    canary: String(ex.canary || "client=web,app=adrive,version=v6.8.12"),
    uid: String(j.user_id || ""),
    name: String(j.user_name || ""),
    avatar: String(j.avatar || ""),
    exp: Number(j.expires_in) > 0 ? Math.floor(Date.now() / 1000) + Number(j.expires_in) : 0
  };
}

async function aliReq(c, method, apiPath, body, opt) {
  const cr = (c && c.cred) || {};
  if (!cr.at) return { ok: false, auth: true, code: "no-token", message: "未登录阿里云盘" };
  const o = opt || {};
  const h = {
    "authorization": "Bearer " + cr.at,
    "accept": "application/json, text/plain, */*",
    "origin": "https://www.aliyundrive.com",
    "referer": "https://www.aliyundrive.com/",
    "user-agent": ALI_UA,
    "x-canary": cr.canary || "client=web,app=adrive,version=v6.8.12"
  };
  if (cr.dev) h["x-device-id"] = cr.dev;
  if (cr.sig) h["x-signature"] = cr.sig;
  let payload = null;
  if (body != null) { payload = Buffer.from(JSON.stringify(body), "utf-8"); h["content-type"] = "application/json;charset=UTF-8"; }
  const r = await rawHttp(ALI.base + apiPath, { method, headers: h, body: payload, timeout: o.timeout || 30000 });
  let j = null;
  try { j = JSON.parse((r.buf || Buffer.alloc(0)).toString("utf-8")); } catch (e) { j = null; }
  const bad = r.status >= 400 || (j && j.code && String(j.code) !== "Success");
  /* 2xx 但没有正文是正常的（recyclebin/trash 就回 204）—— 不能当成失败 */
  if (!bad && !j) {
    if (r.status >= 200 && r.status < 300) return { ok: true, data: null, status: r.status };
    return { ok: false, code: r.status, message: r.err || ("HTTP " + r.status), auth: r.status === 401 };
  }
  if (bad) {
    const code = String((j && j.code) || r.status || "");
    const auth = /AccessTokenInvalid|TokenExpired|Unauthorized|401/i.test(code) || r.status === 401;
    return { ok: false, code, message: String((j && (j.message || j.Message)) || r.err || ""), auth, status: r.status, data: j };
  }
  return { ok: true, data: j, status: r.status };
}

/* 换新 access_token。两条路：先试官方 auth 接口（不碰密码），失败再开页面让网页端自己换。
   两条都失败才算真过期。 */
/* 60 秒去重：一次操作里可能有好几个请求同时 401（探测 + 列目录 + 上传），
   不设保护会连着换好几次，白白撞风控。复用条件还要求 refresh_token 一致，
   避免把 A 账号刚换的令牌套到 B 账号的请求上。 */
let _aliRefreshAt = 0, _aliRefreshCred = null;
async function aliRefresh(c) {
  const cr = (c && c.cred) || {};
  if (!cr.rt) return { ok: false, err: "no-refresh-token" };
  if (_aliRefreshCred && String(_aliRefreshCred.rt) === String(cr.rt) && Date.now() - _aliRefreshAt < 60000) {
    return { ok: true, cred: _aliRefreshCred, cached: true };
  }
  const tries = ["https://auth.aliyundrive.com/v2/account/token", "https://auth.alipan.com/v2/account/token"];
  for (const u of tries) {
    const r = await rawHttp(u, {
      method: "POST",
      headers: { "content-type": "application/json;charset=UTF-8", "accept": "application/json, text/plain, */*", "user-agent": ALI_UA },
      body: Buffer.from(JSON.stringify({ grant_type: "refresh_token", refresh_token: cr.rt }), "utf-8"),
      timeout: 20000
    });
    let j = null;
    try { j = JSON.parse((r.buf || Buffer.alloc(0)).toString("utf-8")); } catch (e) { j = null; }
    if (r.status === 200 && j && j.access_token) {
      const nc = Object.assign({}, cr, {
        at: String(j.access_token), rt: String(j.refresh_token || cr.rt),
        drive: String(j.default_drive_id || cr.drive),
        exp: Number(j.expires_in) > 0 ? Math.floor(Date.now() / 1000) + Number(j.expires_in) : 0
      });
      cloudSaveCfg({ kind: "pan", channel: "aliyun", token: nc.at, cred: nc, tokenAt: Date.now(), tokenExp: nc.exp });
      _aliRefreshAt = Date.now(); _aliRefreshCred = nc;
      return { ok: true, cred: nc };
    }
  }
  /* 兜底：同 partition 开个隐藏窗口加载官方页，页面自己会续，然后重读 localStorage.token */
  const ch = cloudChannel("aliyun");
  const got = await cloudRenewWindow(ch);
  const w = got && got.w;
  try {
    if (w && !w.isDestroyed()) {
      const raw = await aliReadTokenJson(w);
      const nc = aliCredFromToken(raw, { sig: cr.sig, dev: cr.dev, canary: cr.canary });
      if (nc) {
        cloudSaveCfg({ kind: "pan", channel: "aliyun", token: nc.at, cred: nc, tokenAt: Date.now(), tokenExp: nc.exp });
        _aliRefreshAt = Date.now(); _aliRefreshCred = nc;
        return { ok: true, cred: nc };
      }
    }
  } catch (e) { } finally { if (w && !w.isDestroyed()) { try { w.destroy(); } catch (e) { } } }
  return { ok: false, err: "refresh-failed" };
}

async function aliReadTokenJson(w) {
  if (!w || w.isDestroyed()) return "";
  try {
    return await w.webContents.executeJavaScript(
      '(()=>{try{return localStorage.getItem("token")||""}catch(e){return ""}})()', true);
  } catch (e) { return ""; }
}

/* 带 401 自愈的调用：令牌废了就换一次再重试，只重试一次 */
async function aliCall(c, method, apiPath, body, opt) {
  let r = await aliReq(c, method, apiPath, body, opt);
  if (r.ok || !r.auth) return r;
  const nf = await aliRefresh(c);
  if (!nf.ok) return r;
  const c2 = Object.assign({}, c, { token: nf.cred.at, cred: nf.cred });
  return await aliReq(c2, method, apiPath, body, opt);
}

async function aliList(c, parentId) {
  const drive = ((c && c.cred) || {}).drive || "";
  if (!drive) return { ok: false, auth: true, err: "no-drive-id", items: [] };
  const items = [];
  let marker = "";
  for (let page = 0; page < 40; page++) {
    const r = await aliCall(c, "POST", "/adrive/v2/file/list", {
      drive_id: drive, parent_file_id: String(parentId || "root"), limit: 100,
      marker: marker, order_by: "name", order_direction: "ASC", fields: "*"
    }, { timeout: 25000 });
    if (!r.ok) return { ok: false, auth: !!r.auth, err: r.message || ("list " + r.code), items: [] };
    const d = r.data || {};
    const arr = Array.isArray(d.items) ? d.items : [];
    for (const f of arr) items.push(f);
    marker = String(d.next_marker || "");
    if (!arr.length || !marker) break;
  }
  for (const f of items) ALI.cache.set(aliKey(parentId, f.name), f);
  return { ok: true, items };
}

async function aliChild(c, parentId, name) {
  const k = aliKey(parentId, name);
  if (ALI.cache.has(k)) return ALI.cache.get(k);
  const l = await aliList(c, parentId);
  if (!l.ok) return { __err: l };
  const hit = l.items.find((f) => String(f.name).toLowerCase() === String(name).toLowerCase());
  ALI.cache.set(k, hit || null);
  return hit || null;
}

/* rel 路径 → 目录对象。mk=true 时逐级建（与 panWalk 同语义） */
async function aliWalk(c, rel, opt) {
  const o = opt || {};
  const segs = String(rel || "").split("/").filter(Boolean);
  let pid = "root", cur = null, parentId = "root", parentName = "";
  if (!segs.length) return { ok: true, file: null, parentId: "root", parentName: "" };
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const isLast = (i === segs.length - 1);
    let f = await aliChild(c, pid, s);
    if (f && f.__err) return { ok: false, auth: !!f.__err.auth, err: f.__err.err };
    if (!f) {
      if (!o.mk) return { ok: true, file: null, missing: true, parentId: pid, name: s };
      const mk = await aliMkdirOne(c, pid, s);
      if (!mk.ok) return { ok: false, auth: !!mk.auth, err: mk.err || "mkdir-failed" };
      f = mk.file;
    }
    /* 最后一段允许是文件 —— 读文件/get/delete 都是"按完整路径找人"。
       之前的写法要求每一级都必须是目录，导致按文件路径读 manifest.json 直接报
       not-folder，清单永远读不到 ⇒ 每次同步都当首次、全量重传。 */
    if (String(f.type) !== "folder") {
      if (isLast && !o.mk) return { ok: true, file: f, parentId: pid, name: s };
      return { ok: false, err: "not-folder" };
    }
    parentId = pid; parentName = cur ? cur.name : "";
    pid = String(f.file_id);
    cur = f;
  }
  return { ok: true, file: cur, parentId: parentId, name: cur ? cur.name : "" };
}

async function aliMkdirOne(c, parentId, name) {
  const drive = ((c && c.cred) || {}).drive || "";
  const r = await aliCall(c, "POST", "/adrive/v2/file/createWithFolders", {
    check_name_mode: "refuse", drive_id: drive, name: name,
    parent_file_id: String(parentId || "root"), type: "folder"
  }, { timeout: 25000 });
  if (r.ok && r.data && r.data.file_id) {
    const f = { file_id: String(r.data.file_id), name: name, type: "folder" };
    ALI.cache.set(aliKey(parentId, name), f);
    return { ok: true, file: f };
  }
  /* 已存在：服务端会回 409 / FileAlreadyExists —— 列一次父目录把它找出来，算成功 */
  const l = await aliList(c, parentId);
  if (l.ok) {
    const hit = l.items.find((f) => String(f.name).toLowerCase() === String(name).toLowerCase());
    if (hit) return { ok: true, file: hit };
  }
  return { ok: false, auth: !!r.auth, err: r.message || ("mkdir " + r.code) };
}

const ALI_PART = 10 * 1024 * 1024;
async function aliPutFile(c, parentId, name, buf) {
  const drive = ((c && c.cred) || {}).drive || "";
  const size = buf.length;
  const n = Math.max(1, Math.ceil(size / ALI_PART));
  const sha1 = crypto.createHash("sha1").update(buf).digest("hex");
  /* 阿里云盘没有"原地覆盖"：check_name_mode 只认 ignore / auto_rename / refuse /
     check_name_and_hash（实测报错信息给的）。要更新同名文件只能先把它丢进回收站再建，
     所以这里先查一次同名文件，有就先删 —— 这也是那些第三方实现的做法。 */
  const old = await aliChild(c, parentId, name);
  if (old && old.__err) return { ok: false, auth: !!old.__err.auth, err: old.__err.err || "walk-failed" };
  if (old && old.file_id && String(old.type) !== "folder") {
    const t = await aliTrash(c, old);
    if (!t.ok) return { ok: false, auth: !!t.auth, err: "replace-trash:" + (t.err || "") };
    ALI.cache.delete(aliKey(parentId, name));
  }
  const parts = [];
  for (let i = 1; i <= n; i++) parts.push({ part_number: i });
  const cr = await aliCall(c, "POST", "/adrive/v2/file/create", {
    drive_id: drive, parent_file_id: String(parentId || "root"), name: name,
    type: "file", size: size, content_hash: sha1, content_hash_name: "sha1",
    check_name_mode: "refuse", part_info_list: parts
  }, { timeout: 30000 });
  if (!cr.ok) return { ok: false, auth: !!cr.auth, err: cr.message || ("create " + cr.code) };
  const d = cr.data || {};
  /* 秒传：服务端直接说 exist，不用传任何字节 */
  if (d.exist || d.rapid_upload) { panTrace({ t: Date.now(), ali: "rapid", size }); return { ok: true }; }
  const fileId = String(d.file_id || "");
  const uploadId = String(d.upload_id || "");
  const urls = Array.isArray(d.part_info_list) ? d.part_info_list : [];
  if (!fileId || !uploadId || !urls.length) return { ok: false, err: "create-no-part-url" };
  for (let i = 0; i < urls.length; i++) {
    const url = String((urls[i] && urls[i].upload_url) || "");
    if (!url) return { ok: false, err: "no-upload-url:" + (i + 1) };
    const from = i * ALI_PART, to = Math.min(size, from + ALI_PART);
    const seg = buf.slice(from, to);
    /* 预签名 URL 把 Content-Type 一起签进去了：多带一个没参与签名的头会 403（SignatureDoesNotMatch）。
       所以只给正文，content-length 由底层按实际字节数补。 */
    const u = await rawHttp(url, { method: "PUT", body: seg, timeout: 120000, maxRedir: 3 });
    if (u.status !== 200 && u.status !== 201 && u.status !== 204) {
      let body = "";
      try { body = (u.buf || Buffer.alloc(0)).toString("utf-8").replace(/\s+/g, " ").slice(0, 160); } catch (e) { }
      return { ok: false, err: "part " + (i + 1) + " -> " + u.status + (body ? (" " + body) : "") };
    }
  }
  const fin = await aliCall(c, "POST", "/adrive/v2/file/complete", { drive_id: drive, file_id: fileId, upload_id: uploadId }, { timeout: 30000 });
  if (!fin.ok) return { ok: false, auth: !!fin.auth, err: fin.message || ("complete " + fin.code) };
  ALI.cache.set(aliKey(parentId, name), { file_id: fileId, name: name, type: "file", size: size });
  panTrace({ t: Date.now(), ali: "put", size, parts: urls.length });
  return { ok: true, file_id: fileId };
}

async function aliDownload(c, file) {
  const drive = ((c && c.cred) || {}).drive || "";
  const r = await aliCall(c, "POST", "/adrive/v2/file/get_download_url", {
    drive_id: drive, file_id: String(file.file_id), expire_sec: 14400
  }, { timeout: 25000 });
  if (!r.ok) return { ok: false, auth: !!r.auth, err: r.message || ("dl " + r.code) };
  const url = String((r.data && r.data.url) || "");
  if (!url) return { ok: false, err: "no-download-url" };
  /* 预签名 URL 声明了 x-oss-additional-headers=referer（实测），不带 Referer 就 400
     AuthorizationArgumentError。带上它返回 200；多带 UA 无害，但没必要的头就别加。 */
  const g = await rawHttp(url, { method: "GET", headers: { "referer": "https://www.aliyundrive.com/" }, timeout: 120000, maxRedir: 5 });
  if (!g.ok) {
    let body = "";
    try { body = (g.buf || Buffer.alloc(0)).toString("utf-8").replace(/\s+/g, " ").slice(0, 160); } catch (e) { }
    return { ok: false, err: (g.err || ("HTTP " + g.status)) + (body ? (" " + body) : "") };
  }
  return { ok: true, buf: g.buf };
}

async function aliMove(c, file, dstParentId, newName) {
  const drive = ((c && c.cred) || {}).drive || "";
  const inner = { drive_id: drive, file_id: String(file.file_id), to_parent_file_id: String(dstParentId || "root") };
  if (newName && newName !== file.name) inner.new_name = newName;
  /* resource 是 **batch 外层** 的字段（实测报 "Field resource is required"），
     放进 requests[].body 里没用。 */
  const r = await aliCall(c, "POST", "/adrive/v2/batch", {
    resource: "file",
    requests: [{ body: inner, headers: { "Content-Type": "application/json" }, id: "1", method: "POST", url: "/file/move" }]
  }, { timeout: 30000 });
  if (!r.ok) return { ok: false, auth: !!r.auth, err: r.message || ("move " + r.code) };
  return { ok: true };
}

async function aliTrash(c, file) {
  const drive = ((c && c.cred) || {}).drive || "";
  const r = await aliCall(c, "POST", "/adrive/v2/recyclebin/trash", { drive_id: drive, file_id: String(file.file_id) }, { timeout: 25000 });
  if (!r.ok) return { ok: false, auth: !!r.auth, err: r.message || ("trash " + r.code) };
  return { ok: true };
}

/* 身份探测：先用"列根目录"确认令牌真能用（这是备份一定会走到的接口），
   再顺手取容量。容量拿不到不影响判定 —— 它只是给人看的信息。 */
async function aliProbe(c) {
  const cr = (c && c.cred) || {};
  const drive = cr.drive || "";
  const out = { ok: false, account: cr.name || "", avatar: cr.avatar || "", sizeUsed: 0, sizeTotal: 0 };
  /* 必须走 aliCall：关机超过 2 小时后 access_token 一定过期，用裸 aliReq 会直接 401
     ⇒ 同步在"验身份"这一步就被掐断，看起来像"断连了"。这里让它自己换一次令牌。 */
  const l = await aliCall(c, "POST", "/adrive/v2/file/list", {
    drive_id: drive, parent_file_id: "root", limit: 1, marker: "",
    order_by: "name", order_direction: "ASC", fields: "*"
  }, { timeout: 20000 });
  if (!l.ok) { out.err = l.message || l.code || "probe-failed"; out.auth = !!l.auth; return out; }
  out.ok = true;
  const cap = await aliCall(c, "POST", "/adrive/v1/user/getUserCapacityInfo", {}, { timeout: 15000 }).catch(() => null);
  if (cap && cap.ok && cap.data) {
    const d = cap.data;
    out.sizeUsed = Number(d.used_size) || Number(d.drive_used_size) || 0;
    out.sizeTotal = Number(d.total_size) || Number(d.drive_total_size) || 0;
  }
  return out;
}

/* ══ 夸克网盘（复用网页会话）══════════════════════════════════════════════
   口径来自 1.4.122 真机取证（登录 → 列表 → 建目录 → 上传 → 下载 → 删除全跑过）：
     · 凭据 = Cookie，必需且够用的只有两枚：__puus（明文）+ __pus（HttpOnly）。
       实测「全量 cookie / 关键三项 / 仅这两枚」三组对照都是 200 ⇒ 不需要签名头、
       不需要设备指纹，换台机器重新登录一次就能用 —— 这是当初要的"通用"。
     · 接口域 drive-pc.quark.cn/1/clouddrive，固定查询串 pr=ucpro&fr=pc&uc_param_str=
       （少这个查询串不影响 200，但服务端会按"未知客户端"处理，别省）。
     · 上传是 OSS 分片协议，五步（少一步都不落地）：
         pre    → task_id / upload_id / obj_key / bucket / auth_info / callback
         auth   → 把 OSS V1 待签名串(auth_meta)交给服务端签名，换 auth_key
         PUT    → https://{bucket}.pds.quark.cn:443/{obj_key}?partNumber=N&uploadId={upload_id}
         POST   → 同址 ?uploadId= ，带 x-oss-callback(base64) + CompleteMultipartUpload XML
         finish → {obj_key, task_id} 才登记成文件
     · **收尾接口叫 finish，不叫 complete** —— 写成 complete 直接 404（Spring 的
       "No message available"），这是排查里最绕的一步。
     · 每块只用一个 part（partNumber=1）：传 20MB 实测 6.69MB/s。多 part 会要求
       X-Oss-Hash-Ctx（报 NoHashContext: Has No Hash Context in Parallel Multipart file），
       我们的分块是 10MB，单 part 完全够用，不去碰那套 hash 上下文。
     · 删除：action_type 2 = 进回收站，4 = 彻底删。移动：/file/move + action_type 1，
       改名走 /file/rename。 */
const QUARK = { cache: new Map(), base: "https://drive-pc.quark.cn/1/clouddrive" };
const QK_QS = "pr=ucpro&fr=pc&uc_param_str=";
const QK_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
/* 这个串会进 OSS 签名（auth_meta 里的一行），必须与 PUT 请求头逐字一致，
   否则 auth_key 校验不过。网页端用的是 aliyun-sdk-js 的固定格式，照抄。 */
const QK_SDK_UA = "aliyun-sdk-js/1.0.0 Electron 45.2.1 (Chromium 156.0.8078.75) on Windows 10 64-bit";
const qkKey = (pid, name) => String(pid || "0") + "|" + String(name).toLowerCase();
function quarkCacheClear() { QUARK.cache.clear(); }

/* ── 1.4.125：让 cookie "活"起来，而不是登录那一刻的死快照 ────────────────────
   旧实现只做两件事：登录时读一次 Cookie 存盘、之后每个请求都拼这串常量。
   夸克是靠响应头 Set-Cookie 轮换 __puus 来续期的，而我们的请求走 rawHttp、
   完全绕开 Chromium 的 cookie jar —— 于是"续期机会"每发一次请求就浪费一次，
   快照永远停在登录那天，到点必掉登录。
   现在：① 收下每一枚 Set-Cookie 进内存 jar；② 有变化就写回 partition 的 session
   （页面侧也同步看得见）；③ 同步收尾把 jar 落盘成新的 cred.cookie。 */
const QK_JAR = new Map();
/* 上次与夸克发生"真实交互"的时间。用 var 而不是 let：quarkProbe 会在本声明之前
   被词法引用到，let 会命中 TDZ，var 不会。 */
var _qkLastAt = 0;
function qkJarLoad(ck) {
  QK_JAR.clear();
  String(ck || "").split(";").forEach((seg) => {
    const s = seg.trim(); if (!s) return;
    const i = s.indexOf("="); if (i <= 0) return;
    QK_JAR.set(s.slice(0, i).trim(), s.slice(i + 1).trim());
  });
}
function qkJarToString() {
  const out = [];
  QK_JAR.forEach((v, k) => { if (k && v != null) out.push(k + "=" + v); });
  return out.join("; ");
}
/* 解析 Set-Cookie（可能是数组）。返回是否真的变了 —— 变了才值得写盘。 */
function qkJarMerge(setCookie) {
  if (!setCookie) return false;
  const arr = Array.isArray(setCookie) ? setCookie : [setCookie];
  let changed = false;
  for (const line of arr) {
    const head = String(line || "").split(";")[0];
    const i = head.indexOf("=");
    if (i <= 0) continue;
    const k = head.slice(0, i).trim();
    const v = head.slice(i + 1).trim();
    if (!k) continue;
    /* 服务端用空值 + Max-Age=0 表示"删掉这枚"，先移除再判断 */
    if (!v || /max-age\s*=\s*0/i.test(String(line))) {
      if (QK_JAR.has(k)) { QK_JAR.delete(k); changed = true; }
      continue;
    }
    if (QK_JAR.get(k) !== v) { QK_JAR.set(k, v); changed = true; }
  }
  return changed;
}
/* conf 里那份 cookie 是 jar 的"种子"。种子换了（换账号 / 从别处导入）就重建 jar，
   否则沿用 jar 里被 Set-Cookie 更新过的活值。 */
let QK_JAR_SEED = "\u0000";
function quarkCookie(c) {
  const raw = String((c && c.cred && c.cred.cookie) || "").trim();
  if (raw !== QK_JAR_SEED) { qkJarLoad(raw); QK_JAR_SEED = raw; }
  return QK_JAR.size ? qkJarToString() : raw;
}
/* 把 jar 落盘成新的 cred.cookie。返回是否写了。 */
function quarkCookieFlush() {
  if (!QK_JAR.size) return false;
  const ck = qkJarToString();
  const cur = cloudCfg();
  if (!cur) return false;
  if (String((cur.cred && cur.cred.cookie) || "") === ck) return false;
  cloudSaveCfg({ token: ck, cred: Object.assign({}, cur.cred || {}, { cookie: ck }) });
  QK_JAR_SEED = ck;   /* 同步种子：否则下次请求会因"种子≠活值"把刚续上的值回退掉 */
  return true;
}

/* 1.4.125：补齐"网页端一定会带"的那几枚头。
   以前只有 4 个（accept/content-type/cookie/ua），缺 Origin/Referer/Sec-Fetch-*，
   服务端拿到的就是一条"不像浏览器"的请求。这些不影响功能，但少一层可被识别的异常特征。 */
function qkHeaders(ck) {
  return {
    "accept": "application/json, text/plain, */*",
    "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
    "content-type": "application/json",
    "origin": "https://pan.quark.cn",
    "referer": "https://pan.quark.cn/",
    "cookie": ck,
    "user-agent": QK_UA,
    "sec-ch-ua": '"Chromium";v="128", "Not;A=Brand";v="24", "Google Chrome";v="128"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"Windows"',
    "sec-fetch-dest": "empty",
    "sec-fetch-mode": "cors",
    "sec-fetch-site": "same-site"
  };
}

async function quarkReq(c, apiPath, method, body, opt) {
  const ck = quarkCookie(c);
  if (!ck) return { ok: false, auth: true, err: "no-cookie" };
  const o = opt || {};
  const sep = apiPath.indexOf("?") >= 0 ? "&" : "?";
  const headers = Object.assign(qkHeaders(ck), o.headers || {});
  const r = await rawHttp(QUARK.base + apiPath + sep + QK_QS, {
    method: method || "GET", headers,
    body: body == null ? null : Buffer.from(JSON.stringify(body), "utf-8"),
    timeout: o.timeout || 30000, maxRedir: 2
  });
  /* 每一条响应都可能带着新的 __puus —— 收下来，别扔 */
  try { qkJarMerge(r && r.headers && r.headers["set-cookie"]); } catch (e) { }
  let j = null;
  try { j = JSON.parse((r.buf || Buffer.alloc(0)).toString("utf-8")); } catch (e) { j = null; }
  const msg = String((j && (j.message || j.msg)) || r.err || "");
  /* 夸克的成功判据是 code===0（HTTP 200 但 code 非 0 也是失败，例如 32003 容量不足） */
  const okCode = !!(j && Number(j.code) === 0);
  if (!r.ok || !okCode) {
    /* 1.4.125：失效码补全。以前只认 401 与"登录/token"字样，
       而夸克实测的会话失效是这几个业务码 —— 认不出来就只会报"同步失败"，
       用户不知道是登录掉了，还以为网盘坏了。 */
    const code = Number((j && j.code) || 0);
    const EXPIRE = [31001, 31002, 31003, 31023, 31024];
    const auth = r.status === 401 || EXPIRE.indexOf(code) >= 0 ||
      /登录|token|not.?login|unauthor|expire|失效/i.test(msg + " ");
    return { ok: false, code: j && j.code, message: msg, auth, status: r.status, data: j };
  }
  return { ok: true, data: (j && j.data) || null, status: r.status };
}

async function quarkList(c, pdirFid) {
  const items = [];
  for (let page = 1; page <= 40; page++) {
    const q = "/file/sort?pdir_fid=" + encodeURIComponent(String(pdirFid || "0")) +
      "&_page=" + page + "&_size=100&_fetch_banner=0&_fetch_share=0&_fetch_total=0" +
      "&_sort=file_type:asc,updated_at:desc";
    const r = await quarkReq(c, q, "GET", null, { timeout: 25000 });
    if (!r.ok) return { ok: false, auth: !!r.auth, err: r.message || ("list " + r.code), items: [] };
    const arr = Array.isArray(r.data && r.data.list) ? r.data.list : [];
    for (const f of arr) items.push(f);
    if (arr.length < 100) break;
  }
  for (const f of items) QUARK.cache.set(qkKey(pdirFid, f.file_name), f);
  return { ok: true, items };
}

async function quarkChild(c, pdirFid, name) {
  const k = qkKey(pdirFid, name);
  if (QUARK.cache.has(k)) return QUARK.cache.get(k);
  const l = await quarkList(c, pdirFid);
  if (!l.ok) return { __err: l };
  const hit = l.items.find((f) => String(f.file_name).toLowerCase() === String(name).toLowerCase());
  QUARK.cache.set(k, hit || null);
  return hit || null;
}

/* rel 路径 → 目录对象。mk=true 时逐级建。最后一段允许是文件（读 manifest 走这条路）。 */
async function quarkWalk(c, rel, opt) {
  const o = opt || {};
  const segs = String(rel || "").split("/").filter(Boolean);
  let pid = "0", cur = null, parentId = "0";
  if (!segs.length) return { ok: true, file: null, parentId: "0", name: "" };
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i], isLast = (i === segs.length - 1);
    let f = await quarkChild(c, pid, s);
    if (f && f.__err) return { ok: false, auth: !!f.__err.auth, err: f.__err.err };
    if (!f) {
      /* missing 必须带 ok:false —— 调用方（cloudList / cloudGet）是用 `if (!w.ok)` 判的。
         写成 ok:true 会让"目录不存在"被当成"根目录"，表现为：备份目录没建、却报 ready。 */
      if (!o.mk) return { ok: false, file: null, missing: true, parentId: pid, name: s };
      const mk = await quarkMkdirOne(c, pid, s);
      if (!mk.ok) return { ok: false, auth: !!mk.auth, err: mk.err || "mkdir-failed" };
      f = mk.file;
    }
    if (!f.dir) {
      if (isLast && !o.mk) return { ok: true, file: f, parentId: pid, name: s };
      return { ok: false, err: "not-folder" };
    }
    parentId = pid; pid = String(f.fid); cur = f;
  }
  return { ok: true, file: cur, parentId: parentId, name: cur ? cur.file_name : "" };
}

async function quarkMkdirOne(c, pdirFid, name) {
  const r = await quarkReq(c, "/file", "POST", {
    pdir_fid: String(pdirFid || "0"), file_name: name, dir_path: "", dir_init_lock: false
  }, { timeout: 25000 });
  if (r.ok && r.data && r.data.fid) {
    const f = { fid: String(r.data.fid), file_name: name, dir: true, size: 0, pdir_fid: String(pdirFid || "0") };
    QUARK.cache.set(qkKey(pdirFid, name), f);
    return { ok: true, file: f };
  }
  /* 同名已存在：列一次父目录找出来算成功（夸克对重名返回非 0 code） */
  const l = await quarkList(c, pdirFid);
  if (l.ok) {
    const hit = l.items.find((f) => String(f.file_name).toLowerCase() === String(name).toLowerCase() && f.dir);
    if (hit) return { ok: true, file: hit };
  }
  return { ok: false, auth: !!r.auth, err: r.message || ("mkdir " + r.code) };
}

/* 上传：一次 pre + 一次 auth + 一次 PUT + 一次 complete + 一次 finish。
   partNumber 恒为 1（见文件头注释：多 part 要 hash ctx，我们用不上）。 */
const QK_PART = 10 * 1024 * 1024;

async function quarkUploadSign(c, d, method, ct, query, extra) {
  const date = new Date().toUTCString();
  const hdrs = Object.assign({}, extra, { "x-oss-date": date, "x-oss-user-agent": QK_SDK_UA });
  const lines = [method, "", ct, date];
  for (const k of Object.keys(hdrs).sort()) lines.push(k.toLowerCase() + ":" + hdrs[k]);
  lines.push("/" + d.bucket + "/" + d.obj_key + (query ? "?" + query : ""));
  const a = await quarkReq(c, "/file/upload/auth", "POST", {
    task_id: d.task_id, auth_info: d.auth_info, auth_meta: lines.join("\n")
  }, { timeout: 25000 });
  return { key: (a.ok && a.data && a.data.auth_key) || "", hdrs, err: a.message || ("auth " + a.code) };
}

async function quarkPutFile(c, parentFid, name, buf) {
  const size = buf.length;
  const md5 = crypto.createHash("md5").update(buf).digest("hex");
  const sha1 = crypto.createHash("sha1").update(buf).digest("hex");
  const ext = (String(name).split(".").pop() || "").toLowerCase();
  /* 同名文件先丢回收站 —— 夸克不允许原地覆盖，重名会直接失败 */
  const old = await quarkChild(c, parentFid, name);
  if (old && old.__err) return { ok: false, auth: !!old.__err.auth, err: old.__err.err || "walk-failed" };
  if (old && old.fid && !old.dir) {
    const t = await quarkTrash(c, old);
    if (!t.ok) return { ok: false, auth: !!t.auth, err: "replace-trash:" + (t.err || "") };
    QUARK.cache.delete(qkKey(parentFid, name));
  }
  const pre = await quarkReq(c, "/file/upload/pre", "POST", {
    ccp_hash_update: true, parallel_upload: false,
    pdir_fid: String(parentFid || "0"), dir_name: "", size: size, file_name: name,
    format_type: ext || "bin", md5: md5, sha1: sha1,
    l_created_at: Date.now(), l_updated_at: Date.now()
  }, { timeout: 30000 });
  if (!pre.ok) return { ok: false, auth: !!pre.auth, err: pre.message || ("pre " + pre.code) };
  const d = pre.data || {};
  /* 秒传：服务端已经有这个哈希，finish 一下就直接登记 */
  if (d.finish) {
    const fin0 = await quarkReq(c, "/file/upload/finish", "POST", { obj_key: d.obj_key, task_id: d.task_id }, { timeout: 25000 });
    if (fin0.ok) {
      QUARK.cache.set(qkKey(parentFid, name), { fid: String((fin0.data && fin0.data.fid) || ""), file_name: name, dir: false, size: size, pdir_fid: String(parentFid) });
      panTrace({ t: Date.now(), quark: "rapid", size });
      return { ok: true };
    }
    return { ok: false, err: fin0.message || ("finish " + fin0.code) };
  }
  if (!d.task_id || !d.upload_id || !d.obj_key || !d.bucket) return { ok: false, err: "pre-no-fields" };
  const ct = "application/octet-stream";
  const nPart = Math.max(1, Math.ceil(size / QK_PART));
  const etags = [];
  for (let i = 0; i < nPart; i++) {
    const from = i * QK_PART, to = Math.min(size, from + QK_PART);
    const seg = buf.slice(from, to);
    const qq = "partNumber=" + (i + 1) + "&uploadId=" + d.upload_id;
    const sg = await quarkUploadSign(c, d, "PUT", ct, qq, {});
    if (!sg.key) return { ok: false, auth: true, err: sg.err || "sign-failed" };
    const up = await rawHttp("https://" + d.bucket + ".pds.quark.cn:443/" + d.obj_key + "?" + qq, {
      method: "PUT",
      headers: Object.assign({ "authorization": sg.key, "content-type": ct, "user-agent": QK_UA }, sg.hdrs),
      body: seg, timeout: 180000, maxRedir: 1
    });
    const etag = up.headers && (up.headers.etag || up.headers.ETag);
    if (!up.ok || !etag) {
      let body = "";
      try { body = (up.buf || Buffer.alloc(0)).toString("utf-8").replace(/\s+/g, " ").slice(0, 160); } catch (e) { }
      return { ok: false, err: "part " + (i + 1) + " -> " + up.status + (body ? (" " + body) : "") };
    }
    etags.push({ n: i + 1, etag: String(etag) });
  }
  const cb = d.callback || {};
  const cbB64 = Buffer.from(JSON.stringify({
    callbackUrl: cb.callbackUrl || "", callbackBody: cb.callbackBody || "",
    callbackBodyType: "application/x-www-form-urlencoded"
  }), "utf-8").toString("base64");
  const xml = '<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>' +
    etags.map((p) => "<Part><PartNumber>" + p.n + "</PartNumber><ETag>" + p.etag + "</ETag></Part>").join("") +
    "</CompleteMultipartUpload>";
  const sg2 = await quarkUploadSign(c, d, "POST", "application/xml", "uploadId=" + d.upload_id, { "x-oss-callback": cbB64 });
  if (!sg2.key) return { ok: false, auth: true, err: sg2.err || "sign-complete-failed" };
  const cmp = await rawHttp("https://" + d.bucket + ".pds.quark.cn:443/" + d.obj_key + "?uploadId=" + d.upload_id, {
    method: "POST",
    headers: Object.assign({ "authorization": sg2.key, "content-type": "application/xml", "user-agent": QK_UA }, sg2.hdrs),
    body: Buffer.from(xml, "utf-8"), timeout: 60000, maxRedir: 1
  });
  if (!cmp.ok) {
    let body = "";
    try { body = (cmp.buf || Buffer.alloc(0)).toString("utf-8").replace(/\s+/g, " ").slice(0, 200); } catch (e) { }
    return { ok: false, err: "complete -> " + cmp.status + (body ? (" " + body) : "") };
  }
  const fin = await quarkReq(c, "/file/upload/finish", "POST", { obj_key: d.obj_key, task_id: d.task_id }, { timeout: 30000 });
  if (!fin.ok) return { ok: false, auth: !!fin.auth, err: fin.message || ("finish " + fin.code) };
  const fid = String((fin.data && fin.data.fid) || "");
  QUARK.cache.set(qkKey(parentFid, name), { fid: fid, file_name: name, dir: false, size: size, pdir_fid: String(parentFid) });
  panTrace({ t: Date.now(), quark: "put", size, parts: etags.length });
  return { ok: true, fid: fid };
}

async function quarkDownload(c, file) {
  const r = await quarkReq(c, "/file/download", "POST", { fids: [String(file.fid)] }, { timeout: 25000 });
  if (!r.ok) return { ok: false, auth: !!r.auth, err: r.message || ("dl " + r.code) };
  const url = String(((Array.isArray(r.data) ? r.data[0] : r.data) || {}).download_url || "");
  if (!url) return { ok: false, err: "no-download-url" };
  /* 下载链接是 CDN 直链，但仍要带 Cookie（不带会 403），Referer 一并带上 */
  const g = await rawHttp(url, {
    method: "GET",
    headers: { "cookie": quarkCookie(c), "referer": "https://pan.quark.cn/", "user-agent": QK_UA },
    timeout: 180000, maxRedir: 5
  });
  if (!g.ok) {
    let body = "";
    try { body = (g.buf || Buffer.alloc(0)).toString("utf-8").replace(/\s+/g, " ").slice(0, 160); } catch (e) { }
    return { ok: false, err: (g.err || ("HTTP " + g.status)) + (body ? (" " + body) : "") };
  }
  return { ok: true, buf: g.buf };
}

async function quarkMove(c, file, dstParentFid, newName) {
  const r = await quarkReq(c, "/file/move", "POST", {
    action_type: 1, to_pdir_fid: String(dstParentFid || "0"),
    filelist: [String(file.fid)], exclude_fids: []
  }, { timeout: 30000 });
  if (!r.ok) return { ok: false, auth: !!r.auth, err: r.message || ("move " + r.code) };
  if (newName && newName !== file.file_name) {
    const rn = await quarkReq(c, "/file/rename", "POST", { fid: String(file.fid), file_name: newName }, { timeout: 25000 });
    if (!rn.ok) return { ok: false, auth: !!rn.auth, err: rn.message || ("rename " + rn.code) };
  }
  return { ok: true };
}

async function quarkTrash(c, file) {
  const r = await quarkReq(c, "/file/delete", "POST", {
    action_type: 2, filelist: [String(file.fid)], exclude_fids: []
  }, { timeout: 25000 });
  if (!r.ok) return { ok: false, auth: !!r.auth, err: r.message || ("trash " + r.code) };
  return { ok: true };
}

/* 身份探测：列一次根目录（备份一定会走到的接口），再顺手取容量给人看。
   夸克没有"续期"概念（cookie 由网页端维护），所以这里不需要 aliCall 那种自愈包装。 */
async function quarkProbe(c) {
  const out = { ok: false, account: (c && c.account) || "", avatar: "", sizeUsed: 0, sizeTotal: 0 };
  const l = await quarkList(c, "0");
  if (!l.ok) { out.err = l.err || "probe-failed"; out.auth = !!l.auth; return out; }
  out.ok = true;
  const m = await quarkReq(c, "/member?fetch_subscribe=true&_ch=home", "GET", null, { timeout: 15000 }).catch(() => null);
  if (m && m.ok && m.data) {
    out.sizeUsed = Number(m.data.use_capacity) || 0;
    out.sizeTotal = Number(m.data.total_capacity) || 0;
  }
  /* 探活顺带把 Set-Cookie 续上的值落盘 —— 这就是"心跳保活"的最小实现 */
  try { quarkCookieFlush(); } catch (e) { }
  _qkLastAt = Date.now();
  return out;
}

/* ── 1.4.125：夸克会话保活 ────────────────────────────────────────────────
   用户不是天天点"立即备份"的。cookie 长时间不被续期，服务端就会把会话判闲。
   这里每小时看一次：距上次夸克活动超过 8 小时，就在后台发一次极轻的探活
   （列表 + 会员信息，几 KB），顺手把续期的 cookie 落盘。
   成本几乎为零，但能把"偶尔用一下结果要重新扫码"这件事消掉。
   可在云端面板关掉（conf.keepAlive === false）。 */
const QK_KEEP_MS = 8 * 3600 * 1000;
let _qkKeepT = null;
function qkKeepWanted() {
  const c = cloudCfg();
  if (!c) return null;
  if (String(c.channel || "") !== "quark" || c.kind !== "pan") return null;
  if (c.keepAlive === false) return null;
  if (!quarkCookie(c)) return null;
  return c;
}
function qkKeepTick() {
  const c = qkKeepWanted();
  if (!c) return;
  if (Date.now() - _qkLastAt < QK_KEEP_MS) return;
  _qkLastAt = Date.now();   /* 先占位：探活失败也别每分钟重试 */
  quarkProbe(c).catch(() => { });
}
function qkKeepStart() {
  if (_qkKeepT) return;
  if (!_qkLastAt) _qkLastAt = Date.now();
  _qkKeepT = setInterval(qkKeepTick, 60 * 60 * 1000);
  if (_qkKeepT.unref) _qkKeepT.unref();   /* 别拿这个定时器留住进程 */
}

/* 从 partition 的 session 里读夸克的登录 Cookie。
   __pus 是 HttpOnly —— 页面脚本（document.cookie）读不到它，只能走 session API。
   这也是夸克不能走 localStorage 那条路的原因。少任何一枚都算没登录。

   1.4.125：两处修正。
   ① 原来用 `get({url:"https://pan.quark.cn/"})` —— 只返回 domain 精确匹配 pan.quark.cn、
      且 path 匹配 / 的那几枚。夸克有一部分 cookie 挂在 .quark.cn 父域或子路径上，
      按 URL 查会静默漏掉，表现出来就是"昨天还能同步，今天要重新登录"。
      改成全量取 + 按 quark.cn 后缀过滤（注意排除 evilquark.cn 这种）。
   ② jar 里被 Set-Cookie 续过的活值优先，session 里的旧值不覆盖它。 */
async function quarkReadCookie(ses) {
  if (!ses) return "";
  let list = [];
  try { list = await ses.cookies.get({}); } catch (e) { list = []; }
  /* path="/" 的排后面 ⇒ 同名时它赢（我们发请求走的是根路径） */
  const isRoot = (c) => (String(c.path || "/") === "/" ? 1 : 0);
  (list || []).slice().sort((a, b) => isRoot(a) - isRoot(b));
  const map = new Map();
  for (const c of (list || [])) {
    const d = String(c.domain || "").replace(/^\./, "").toLowerCase();
    if (d !== "quark.cn" && !d.endsWith(".quark.cn")) continue;
    if (!c.name) continue;
    map.set(c.name, c.value);
  }
  QK_JAR.forEach((v, k) => map.set(k, v));
  if (!map.get("__puus") || !map.get("__pus")) return "";
  const want = ["__puus", "__pus", "__kps", "__kp", "__ktd", "tfstk", "__uid", "isg"];
  const ck = want.filter((n) => map.get(n)).map((n) => n + "=" + map.get(n)).join("; ");
  if (ck) { qkJarLoad(ck); QK_JAR_SEED = ck; }   /* 以读到的这一份为新种子 */
  return ck;
}

/* 在页面里挂 fetch/XHR 探针：把"网页端自己发的请求"原样记下来（URL、方法、头、body）。
   只有 pan-debug.flag 存在时才注入；用来确认真实接口地址与鉴权字段，不再靠猜。 */
async function cloudInstallCapture() {
  if (!panDbgFlag() || !cloudLoginWin || cloudLoginWin.isDestroyed()) return;
  try {
    await cloudLoginWin.webContents.executeJavaScript(`(() => {
      if (window.__capOn) return 1;
      window.__capOn = 1; window.__cap = [];
      const push = (o) => { try { window.__cap.push(o); if (window.__cap.length > 400) window.__cap.shift(); } catch (e) {} };
      const trim = (v) => String(v == null ? "" : v).slice(0, 60);
      const hdr = (h) => { const o = {}; try {
        if (!h) return o;
        if (typeof h.forEach === "function") h.forEach((v, k) => { o[k] = trim(v); });
        else if (Array.isArray(h)) h.forEach((p) => { if (p && p.length === 2) o[p[0]] = trim(p[1]); });
        else Object.keys(h).forEach((k) => { o[k] = trim(h[k]); });
      } catch (e) {} return o; };
      const of = window.fetch;
      window.fetch = function (input, init) {
        try {
          const u = typeof input === "string" ? input : (input && input.url) || "";
          push({ k: "fetch", m: (init && init.method) || (input && input.method) || "GET", u: String(u).slice(0, 300),
                 h: hdr((init && init.headers) || (input && input.headers)),
                 b: init && typeof init.body === "string" ? init.body.slice(0, 800) : null });
        } catch (e) {}
        return of.apply(this, arguments);
      };
      const X = XMLHttpRequest.prototype, oo = X.open, os = X.setRequestHeader, od = X.send, meta = new WeakMap();
      X.open = function (m, u) { meta.set(this, { m: m, u: u, h: {} }); return oo.apply(this, arguments); };
      X.setRequestHeader = function (k, v) { const x = meta.get(this); if (x) x.h[k] = trim(v); return os.apply(this, arguments); };
      X.send = function (body) {
        const x = meta.get(this) || {};
        try { push({ k: "xhr", m: x.m, u: String(x.u || "").slice(0, 300), h: x.h, b: typeof body === "string" ? body.slice(0, 800) : null }); } catch (e) {}
        return od.apply(this, arguments);
      };
      return 1;
    })()`, true);
  } catch (e) { }
}
async function cloudDumpCapture() {
  if (!panDbgFlag() || !cloudLoginWin || cloudLoginWin.isDestroyed()) return;
  try {
    const arr = await cloudLoginWin.webContents.executeJavaScript(`(() => { const a = window.__cap || []; window.__cap = []; return a; })()`, true);
    if (Array.isArray(arr) && arr.length) {
      fs.appendFileSync(path.join(app.getPath("userData"), "pan-capture.jsonl"), arr.map((o) => JSON.stringify(o)).join("\n") + "\n", "utf-8");
    }
  } catch (e) { }
}
const PAN_HOST_RE = /(^|\.)(123pan\.(com|cn)|123278\.com)$/i;

/* 令牌有效期：123 的令牌是 JWT，payload.exp 就是到期秒数。
   解不出来（不是 JWT / 格式变了）返回 0 —— 此时不主动续期，但仍会在 401 时强制续一次。 */
function jwtExp(tok) {
  try {
    const parts = String(tok || "").split(".");
    if (parts.length < 2) return 0;
    const s = Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf-8");
    const o = JSON.parse(s);
    const e = Number(o && (o.exp || o.expire || o.expireTime));
    /* 有的站把秒写成毫秒 */
    if (e > 1e12) return Math.floor(e / 1000);
    return e > 0 ? Math.floor(e) : 0;
  } catch (e) { return 0; }
}

/* "快要过期了吗"：剩不到 36 小时就认为是。留这么长是因为续期要开一次隐藏窗口，
   宁可提前一点，也不要落在"用户点了备份才失败"上。 */
function cloudTokenStale(c) {
  /* 只管 123：别家的凭据形态不同（阿里是 cred 里的 expires_in），各有各的续期逻辑。
     混在一起会让 123 的续期逻辑拿别家的页面去写 123 的令牌。 */
  if (!c || c.kind !== "pan" || String(c.channel || "pan") !== "pan" || !c.token) return false;
  const exp = Number(c.tokenExp) || jwtExp(c.token);
  if (!exp) return false;
  return exp - Math.floor(Date.now() / 1000) < 36 * 3600;
}

/* ── 自动续期 ────────────────────────────────────────────────────────────
   原理：网页端自己会续（登录态在 HttpOnly 的 sso-token cookie 里，页面加载时用它换新的
   authorToken 写回 localStorage）。所以"续期"不需要知道任何私有接口 ——
   把官方页面在隐藏窗口里加载一次，页面自己续好，我们把新令牌读出来即可。
   这是"同原理"的第三次复用：登录抓令牌、续期抓令牌，都是同一件事。

   注意：隐藏窗口必须 backgroundThrottling:false —— 否则窗口不可见时渲染进程被降频，
   页面里的续期定时器可能几十秒才跑一次，读到的还是旧令牌。 */
let cloudRenewing = null;
function cloudRenewWindow(ch) {
  return new Promise((resolve) => {
    let w = null;
    try {
      w = new BrowserWindow({
        width: 1100, height: 780, show: false, skipTaskbar: true,
        title: "正在续期云端授权",
        parent: win && !win.isDestroyed() ? win : undefined,
        modal: false, autoHideMenuBar: true, backgroundColor: "#ffffff",
        webPreferences: {
          partition: ch.partition,
          contextIsolation: true, nodeIntegration: false, sandbox: true,
          backgroundThrottling: false,
          userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
        }
      });
    } catch (e) { return resolve(null); }
    let settled = false;
    const fin = (v) => { if (!settled) { settled = true; resolve(v); } };
    const kill = () => { if (w && !w.isDestroyed()) { try { w.destroy(); } catch (e) { } } w = null; };
    /* 页面加载完 + 1.6s：SPA 的首屏请求要发出去、令牌要写回 localStorage */
    w.webContents.on("did-finish-load", () => setTimeout(() => fin({ w }), 1600));
    w.webContents.on("did-fail-load", () => { setTimeout(() => fin({ w }), 800); });
    setTimeout(() => fin({ w }), 20000);   /* 兜底：网络很慢也不能挂死 */
    try { w.loadURL(ch.loginUrl); } catch (e) { setTimeout(() => fin({ w }), 300); }
  });
}

async function cloudReadTokenFrom(w, ch) {
  if (!w || w.isDestroyed()) return "";
  for (const k of (ch.tokenKeys || [])) {
    try {
      const v = await w.webContents.executeJavaScript(
        `(()=>{try{return localStorage.getItem(${JSON.stringify(k)})||""}catch(e){return ""}})()`, true);
      if (v && String(v).length > 20) return String(v);
    } catch (e) { }
  }
  return "";
}

/* force=true：用户点了"立即续期"，或者接口回了 401（说明令牌真废了，值得试一次）。 */
async function cloudAutoRenew(force) {
  const c = cloudCfg();
  if (!c || c.kind !== "pan" || !c.token) return { ok: false, err: "not-connected" };
  if (String(c.channel || "pan") !== "pan") return { ok: false, err: "not-123-channel" };
  if (!force && !cloudTokenStale(c)) return { ok: true, skipped: true, tokenExp: c.tokenExp || 0 };
  if (cloudRenewing) return cloudRenewing;
  const ch = cloudChannel(c.channel);
  cloudRenewing = (async () => {
    let w = null, own = false;
    try {
      /* 用户正好开着登录窗口：直接读它，别再开一个（两个窗口抢同一个 partition 没意义） */
      if (cloudLoginWin && !cloudLoginWin.isDestroyed()) {
        w = cloudLoginWin;
      } else {
        const got = await cloudRenewWindow(ch);
        w = got && got.w; own = true;
      }
      const tok = await cloudReadTokenFrom(w, ch);
      if (own && w && !w.isDestroyed()) { try { w.destroy(); } catch (e) { } }
      if (!tok) return { ok: false, err: "no-token", force: !!force };
      if (tok === c.token) {
        /* 令牌没变：要么还没到期（正常），要么 HttpOnly 登录态也过期了（强制续期时才会走到） */
        return { ok: true, renewed: false, tokenExp: Number(c.tokenExp) || jwtExp(tok), force: !!force };
      }
      const exp = jwtExp(tok);
      panCacheClear();
      cloudSaveCfg({ kind: "pan", channel: ch.id, token: tok, tokenAt: Date.now(), tokenExp: exp });
      cloudTokSeen = tok;
      panTrace({ t: Date.now(), renew: "ok", exp });
      /* 换到新令牌后顺手确认一下账号名（失败不影响续期本身） */
      const p = await panProbe(cloudCfg()).catch(() => null);
      if (p && p.ok) cloudSaveCfg({ account: p.account || c.account || "", avatar: p.avatar || c.avatar || "" });
      return { ok: true, renewed: true, tokenExp: exp, account: (p && p.account) || c.account || "" };
    } catch (e) {
      return { ok: false, err: String((e && e.message) || e) };
    } finally {
      cloudRenewing = null;
    }
  })();
  return cloudRenewing;
}

function cloudCaptureToken(tok, src, channelId) {
  tok = String(tok || "").trim();
  /* 只有 123 走"抓到就用"这条路：它的 localStorage 里直接是一个 JWT 字符串。
     阿里云盘存的是 JSON、夸克存的是 cookie，都由各自的显式绑定流程处理，
     绝不能在这里被当成 123 的令牌存进去（那会把 123 的配置整个覆盖坏）。 */
  const chId = channelId || cloudLoginCh || "pan";
  if (chId !== "pan") return false;
  if (!tok || tok === cloudTokSeen) return false;
  const cur = cloudCfg();
  /* 被动捕获（请求头钩子，不带 channelId）只在"当前用的就是 123"时才允许写。
     123 的分区会在后台自己发请求（会话恢复、心跳、广告配置），钩子抓到 JWT 就整块
     覆写配置 —— 会把别的渠道的 creds 和 syncedIds 一起抹掉，症状是"莫名其妙变回 123"。
     只有显式传了 channelId（用户在登录窗口里主动登录）才允许切换渠道。 */
  if (!channelId && cur && (cur.kind !== "pan" || String(cur.channel || "pan") !== "pan")) return false;
  if (cur && cur.token === tok) return false;
  cloudTokSeen = tok;
  cloudSaveCfg({ kind: "pan", channel: "pan", token: tok, tokenAt: Date.now(), tokenExp: jwtExp(tok) });
  panTrace({ t: Date.now(), token: "saved", src: String(src || "") });
  panCacheClear();
  /* 抓到就立刻验一下并刷新账号名/头像；验失败也不吵，等用户点"测试"再说 */
  panProbe(cloudCfg()).then((p) => {
    if (p && p.ok) {
      cloudSaveCfg({ account: p.account || "", avatar: p.avatar || "" });
    }
    try { if (win && !win.isDestroyed()) win.webContents.send("cloud-token", p || { ok: false }); } catch (e) { }
  }).catch(() => { });
  return true;
}

function cloudHookSession(ses, ch) {
  const hostRe = (ch && ch.hostRe) || PAN_HOST_RE;
  const key = (ch && ch.partition) || (ses && ses.storagePath) || "default";
  if (!ses || cloudHookedSes.has(key)) return;
  cloudHookedSes.add(key);
  try {
    /* 必须监听全部域名：真实接口在 api.123278.com / yun.123pan.cn 上（1.4.119 的过滤器写死
       123pan.com，导致监听器一次都没触发）。这里只"看"，不改任何请求头。 */
    ses.webRequest.onBeforeSendHeaders({ urls: ["<all_urls>"] }, (det, cb) => {
      try {
        const u = new URL(det.url);
        if (hostRe.test(u.hostname)) {
          const h = det.requestHeaders || {};
          const a = h.authorization || h.Authorization;
          /* 顺手记下"设备级"头（x-signature / x-device-id / x-canary）。
             它们由网页端自己算/自己带，我们只抄一份存在内存里，绑定凭据时一并落盘；
             **绝不写死进代码** —— 那是某台机器某次设备会话的值，换台机器就没有意义。 */
          cloudHdrSeen[(ch && ch.id) || "pan"] = {
            sig: String(h["x-signature"] || h["X-Signature"] || ""),
            dev: String(h["x-device-id"] || h["X-Device-Id"] || ""),
            canary: String(h["x-canary"] || h["X-Canary"] || "")
          };
          if (a && /^bearer\s+/i.test(String(a))) cloudCaptureToken(String(a).replace(/^bearer\s+/i, ""), "header");
          panTrace({
            t: Date.now(), m: det.method, u: det.url,
            auth: a ? String(a).slice(0, 16) + "…" : null,
            ck: h.Cookie ? String(h.Cookie).split(";").map((s) => s.split("=")[0].trim()) : null,
            hd: Object.keys(h).filter((k) => /^x-|^app-|^plat|^login|^content-type$/i.test(k))
          });
        }
      } catch (e) { }
      cb({ requestHeaders: det.requestHeaders });
    });
    ses.webRequest.onCompleted({ urls: ["<all_urls>"] }, (det) => {
      try { if (hostRe.test(new URL(det.url).hostname)) panTrace({ t: Date.now(), done: det.statusCode, u: det.url }); } catch (e) { }
    });
  } catch (e) { }
}

/* 从页面直接读令牌：不依赖任何接口域名。登录完成后页面会把令牌写进 localStorage，
   键名按渠道表里的 tokenKeys 挨个试（123 用过 authorToken / accessToken 两个名字）。 */
async function cloudReadPageToken(ch) {
  return cloudReadTokenFrom(cloudLoginWin, ch || cloudChannel(cloudLoginCh));
}
/* 非 123 渠道的自动绑定。它们的凭据不是"一个字符串"：
   阿里云盘是 localStorage["token"] 里的一坨 JSON（access + refresh + drive_id），
   所以单独一条路，解析成 cred 再落盘。抓到就立刻验一次并通知界面。 */
async function cloudCaptureChannelToken(ch) {
  if (!ch || ch.id === "pan") return false;
  if (ch.id === "quark") {
    if (!cloudLoginWin || cloudLoginWin.isDestroyed()) return false;
    const ck = await quarkReadCookie(cloudLoginWin.webContents.session);
    if (!ck) return false;
    const cur0 = cloudCfg();
    if (cur0 && cur0.cred && cur0.cred.cookie === ck) return false;
    cloudSaveCfg({ kind: "pan", channel: "quark", token: ck, cred: { cookie: ck }, tokenAt: Date.now(), tokenExp: 0 });
    quarkCacheClear();
    panTrace({ t: Date.now(), quark: "bound", len: ck.length });
    const p = await quarkProbe(cloudCfg()).catch(() => null);
    if (p && p.ok) cloudSaveCfg({ account: p.account || "", avatar: p.avatar || "" });
    try { if (win && !win.isDestroyed()) win.webContents.send("cloud-token", { ok: !!(p && p.ok), channel: "quark" }); } catch (e) { }
    return true;
  }
  if (ch.id !== "aliyun") return false;
  if (!cloudLoginWin || cloudLoginWin.isDestroyed()) return false;
  const raw = await aliReadTokenJson(cloudLoginWin);
  if (!raw) return false;
  const cred = aliCredFromToken(raw, cloudHdrSeen.aliyun || {});
  if (!cred) return false;
  const cur = cloudCfg();
  if (cur && cur.cred && cur.cred.at === cred.at) return false;
  cloudSaveCfg({ kind: "pan", channel: "aliyun", token: cred.at, cred, tokenAt: Date.now(), tokenExp: cred.exp, account: cred.name, avatar: cred.avatar });
  aliCacheClear();
  panTrace({ t: Date.now(), ali: "bound", exp: cred.exp });
  const p = await aliProbe(cloudCfg()).catch(() => null);
  if (p && p.ok) cloudSaveCfg({ account: p.account || cred.name, avatar: p.avatar || cred.avatar });
  try { if (win && !win.isDestroyed()) win.webContents.send("cloud-token", { ok: !!(p && p.ok), channel: "aliyun", account: (p && p.account) || cred.name }); } catch (e) { }
  return true;
}

function cloudWatchPageToken(ch) {
  if (cloudTokPollT) { clearInterval(cloudTokPollT); cloudTokPollT = null; }
  const tick = () => {
    cloudReadPageToken(ch).then((t) => { if (t) cloudCaptureToken(t, "localStorage", ch && ch.id); }).catch(() => { });
    cloudCaptureChannelToken(ch).catch(() => { });
    cloudInstallCapture().catch(() => { });
    cloudDumpCapture().catch(() => { });
  };
  tick();
  cloudTokPollT = setInterval(tick, 1500);
  setTimeout(() => { if (cloudTokPollT) { clearInterval(cloudTokPollT); cloudTokPollT = null; } }, 10 * 60 * 1000);
}

/* 打开登录窗口。channelId 缺省 pan（123）。
   ready:false 的渠道默认直接拒绝 —— 它的文件接口还没取证过，放出去只会"登录成功但备份失败"。
   例外：pan-debug.flag 存在（联调模式）时允许打开，唯一目的是让用户先登进去，
   我们才能从其 partition 里拿到"凭据到底存在哪"，取证完再把 ready 改成 true。
   同一个窗口复用：用户点两次不会开出两个窗口抢同一个 partition。 */
let cloudLoginCh = "pan";
function cloudOpenLogin(channelId) {
  const ch = cloudChannel(channelId || (cloudCfg() && cloudCfg().channel) || "pan");
  if (!ch.ready && !panDbgFlag()) return { ok: false, err: "channel-not-ready", channel: ch.id, name: ch.name };
  if (cloudLoginWin && !cloudLoginWin.isDestroyed()) {
    try { cloudLoginWin.show(); cloudLoginWin.focus(); } catch (e) { }
    if (cloudLoginCh !== ch.id) {
      /* 换了渠道：同一个窗口不能同时挂两个 partition，关掉重开 */
      try { cloudLoginWin.close(); } catch (e) { }
      cloudLoginWin = null;
    } else {
      return { ok: true, reused: true, channel: ch.id };
    }
  }
  cloudLoginCh = ch.id;
  cloudLoginWin = new BrowserWindow({
    width: 1180, height: 820, minWidth: 900, minHeight: 640,
    title: "登录 " + ch.name + "（登录成功后会自动接上，这个窗口可以关掉）",
    parent: win && !win.isDestroyed() ? win : undefined,
    modal: false, autoHideMenuBar: true, backgroundColor: "#ffffff",
    webPreferences: {
      partition: ch.partition,
      contextIsolation: true, nodeIntegration: false, sandbox: true,
      /* 去掉 Electron 标识：部分登录页会对非浏览器 UA 走"不支持"分支 */
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
    }
  });
  cloudLoginWin.on("closed", () => {
    cloudLoginWin = null;
    if (cloudTokPollT) { clearInterval(cloudTokPollT); cloudTokPollT = null; }
  });
  cloudLoginWin.webContents.on("did-finish-load", () => {
    /* 每次页面加载完都读一次：登录成功后 SPA 不会重新加载，所以还有下面的轮询兜底 */
    cloudReadPageToken(ch).then((t) => { if (t) cloudCaptureToken(t, "localStorage"); }).catch(() => { });
  });
  cloudHookSession(cloudLoginWin.webContents.session, ch);
  cloudWatchPageToken(ch);
  /* 直接开网盘本体：已登录会进文件列表，没登录会自己跳登录页。
     开到 www.123pan.com 那是个产品介绍页，用户还得自己点"登录"，白折腾。 */
  cloudLoginWin.loadURL(ch.loginUrl);
  return { ok: true, channel: ch.id };
}

function cloudCloseLogin() {
  if (cloudTokPollT) { clearInterval(cloudTokPollT); cloudTokPollT = null; }
  if (cloudLoginWin && !cloudLoginWin.isDestroyed()) { try { cloudLoginWin.close(); } catch (e) { } }
  cloudLoginWin = null;
  return { ok: true };
}

/* 从登录窗口的页面里抓头像与昵称。
   只读 DOM（不调接口），抓不到就返回空 —— UI 退化成字母头像，不影响功能。 */
async function cloudGrabProfile() {
  if (!cloudLoginWin || cloudLoginWin.isDestroyed()) return { ok: false };
  try {
    const wc = cloudLoginWin.webContents;
    const info = await wc.executeJavaScript(`(() => {
      const out = { avatar: "", name: "", logged: false };
      try {
        const imgs = Array.from(document.querySelectorAll("img"));
        const hit = imgs.find((im) => /avatar|headimg|portrait|user/i.test(im.src || "") || /avatar|head/i.test(im.className || ""));
        if (hit && hit.src) out.avatar = hit.src;
        if (!out.avatar) {
          const el = document.querySelector('[class*="avatar" i],[class*="Avatar"]');
          if (el) {
            const bg = getComputedStyle(el).backgroundImage || "";
            const m = /url\\(["']?(.*?)["']?\\)/.exec(bg);
            if (m) out.avatar = m[1];
            const im = el.querySelector("img");
            if (!out.avatar && im && im.src) out.avatar = im.src;
          }
        }
        const nm = document.querySelector('[class*="nickname" i],[class*="userName" i],[class*="username" i]');
        if (nm) out.name = (nm.textContent || "").trim().slice(0, 40);
        /* 登录与否：页面里存在"退出登录/我的文件"这类元素即视为已登录 */
        const txt = document.body ? document.body.innerText : "";
        out.logged = /退出登录|我的文件|传输列表|回收站/.test(txt) && !/扫码登录|密码登录|验证码登录/.test(txt.slice(0, 400));
        out.url = location.href;
      } catch (e) { }
      return out;
    })()`, true);
    /* 头像地址可能带防盗链：在主进程取成 dataURL 再交给页面 */
    let avatar = String(info && info.avatar || "");
    if (avatar && /^https?:/i.test(avatar)) {
      const got = await cloudFetchAsDataUrl(avatar);
      if (got) avatar = got;
    }
    return { ok: true, avatar, name: String(info && info.name || ""), logged: !!(info && info.logged), url: String(info && info.url || "") };
  } catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
}

/* 取远端图片转 dataURL（头像/缩略图都用它，避免渲染进程被 403） */
function cloudFetchAsDataUrl(url) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { return resolve(""); }
    const mod = u.protocol === "https:" ? https : httpMod;
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let req;
    try {
      req = mod.get({
        protocol: u.protocol, hostname: u.hostname, port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + (u.search || ""),
        headers: { "User-Agent": "Mozilla/5.0", "Referer": u.origin + "/" }
      }, (res) => {
        if (res.statusCode !== 200) { res.resume(); return finish(""); }
        const chunks = []; let total = 0;
        res.on("data", (c) => { total += c.length; if (total > 4 * 1024 * 1024) { try { req.destroy(); } catch (e) { } return finish(""); } chunks.push(c); });
        res.on("end", () => {
          const mime = String(res.headers["content-type"] || "image/png").split(";")[0];
          finish("data:" + mime + ";base64," + Buffer.concat(chunks).toString("base64"));
        });
      });
      req.setTimeout(10000, () => { try { req.destroy(); } catch (e) { } finish(""); });
      req.on("error", () => finish(""));
    } catch (e) { finish(""); }
  });
}

/* ── IPC ──────────────────────────────────────────────────────────────── */
/* 两种后端的"已连接"判据不同：WebDAV 要 url+账号+密码，123 只要一把令牌。
   所有 IPC 入口都走这一个函数，别再各写一遍（写漏一处就会出现
   "面板显示已连接，但点备份说没连接"）。 */
function cloudConnectedOk(c) {
  if (!c) return false;
  if (c.kind === "pan") return !!c.token;
  return !!(c.url && c.user && c.pass);
}

/* "登录已失效"标记：只有在"自动续期也救不回来"时才亮。
   渲染端拿它在头像右下角打一个红色感叹号 —— 不点开面板也知道该重新授权了。
   刻意不持久化：重启后重新探测一次，能救回来就不该一直红着。 */
let cloudAuthBad = false;
function cloudMarkAuth(bad) {
  bad = !!bad;
  if (cloudAuthBad === bad) return;
  cloudAuthBad = bad;
  try { panTrace({ t: Date.now(), authBad: bad }); } catch (e) { }
  try { if (win && !win.isDestroyed()) win.webContents.send("cloud-token", { ok: !bad, authBad: bad }); } catch (e) { }
}
function cloudPublicState() {
  const c = cloudCfg();
  /* dev：联调开关（pan-debug.flag）。渲染端据此把"未就绪渠道"的按钮放成可点，
     好让用户先登进去、我们才能从其 partition 里取证凭据位置。用户机器上没有这个 flag。 */
  const dev = panDbgFlag();
  if (!c) return { ok: true, connected: false, kind: "dav", channel: "dav", channels: cloudChannelList(), dev, authBad: false };
  const isPan = c.kind === "pan";
  const exp = isPan ? (Number(c.tokenExp) || jwtExp(c.token)) : 0;
  return {
    ok: true,
    kind: isPan ? "pan" : "dav",
    channel: c.channel || (isPan ? "pan" : "dav"),
    connected: isPan ? !!c.token : !!(c.url && c.user && c.pass),
    url: c.url, user: c.user, account: c.account, avatar: c.avatar,
    freq: c.freq || { mode: "off", hour: 3, weekday: 1 },
    lastSyncAt: c.lastSyncAt || 0, lastSync: c.lastSync || null,
    hasPass: !!c.pass, hasToken: !!c.token,
    /* 令牌到期时间（秒）；0 = 解不出来或 WebDAV 渠道 */
    tokenExp: exp,
    tokenAt: Number(c.tokenAt) || 0,
    autoRenew: isPan,
    /* 1.4.125：默认开。关掉之后 cookie 只在真正同步时才续期 */
    keepAlive: c.keepAlive !== false,
    /* 1.4.137：版本归档的两个旋钮（诊断用 —— 回归要确认它们真的被环境变量改到了） */
    verKeep: VER_KEEP, verGapMs: VER_GAP_MS,
    authBad: !!cloudAuthBad,
    channels: cloudChannelList(),
    dev
  };
}

ipcMain.handle("cloud-state", () => cloudPublicState());

/* 自检：把"算出来的东西"原样交给回归脚本，好跟外部已知答案对照。
   两处算法错了不会有任何报错，只会表现为"所有请求都鉴权失败"，所以必须单独钉住：
     · crc32  —— 已知向量 "123456789" → 3421780262
     · SigV4  —— AWS 官方 get-vanilla 用例的签名
   （只返回数字和字符串，不含任何凭据） */
ipcMain.handle("cloud-selftest", () => {
  const vec = {
    method: "GET", canonicalUri: "/", canonicalQuery: "",
    headers: { host: "example.amazonaws.com", "x-amz-date": "20150830T123600Z" },
    payloadHash: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    amzDate: "20150830T123600Z", region: "us-east-1", service: "service",
    accessKey: "AKIDEXAMPLE", secretKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY"
  };
  let sig = "";
  try { sig = sigv4Sign(vec).signature; } catch (e) { sig = "error:" + ((e && e.message) || e); }
  /* 1.4.121：令牌有效期解析。手写 base64url 解码很容易在补位/字符替换上出错，
     而这种错只会表现为"永远不续期"，不会有任何报错 —— 所以拿两个构造 JWT 钉住。
     一个是秒（JWT 标准），一个是毫秒（有的站这么写），第三个是垃圾串。 */
  const mkJwt = (exp) => "h." + Buffer.from(JSON.stringify({ exp: exp }), "utf-8")
    .toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") + ".s";
  return {
    ok: true,
    crc: String(panCrc32(Buffer.from("123456789", "utf8"))),
    sigv4: sig,
    sign: panSign("/b/api/user/info"),
    jwt: { sec: jwtExp(mkJwt(1893456000)), ms: jwtExp(mkJwt(1893456000000)), bad: jwtExp("not-a-jwt") }
  };
});

/* 测连通：401 = 凭据错；404 = 认证通过但目录还没建（也算通） */
async function cloudProbe(c) {
  if (c && c.kind === "pan" && String(c.channel || "pan") === "aliyun") {
    const p = await aliProbe(c);
    if (!p.ok) return { ok: false, err: p.err || "auth" };
    const r = await cloudList(c, CLOUD_DIR);
    if (r.auth) return { ok: false, err: "auth" };
    return { ok: true, ready: !!r.ok, account: p.account, avatar: p.avatar, spaceUsed: p.sizeUsed, spaceTotal: p.sizeTotal };
  }
  if (c && c.kind === "pan" && String(c.channel || "pan") === "quark") {
    const p = await quarkProbe(c);
    if (!p.ok) return { ok: false, err: p.err || "auth" };
    const r = await cloudList(c, CLOUD_DIR);
    if (r.auth) return { ok: false, err: "auth" };
    return { ok: true, ready: !!r.ok, account: p.account, avatar: p.avatar, spaceUsed: p.sizeUsed, spaceTotal: p.sizeTotal };
  }
  if (c && c.kind === "pan") {
    const p = await panProbe(c);
    if (!p.ok) return { ok: false, err: p.err || "auth" };
    const r = await cloudList(c, CLOUD_DIR);
    if (r.auth) return { ok: false, err: "auth" };
    return { ok: true, ready: !!r.ok, account: p.account, avatar: p.avatar, spaceUsed: p.spaceUsed, spaceTotal: p.spaceTotal };
  }
  const r = await cloudList(c, CLOUD_DIR);
  if (r.ok) return { ok: true, ready: true };
  if (r.auth) return { ok: false, err: "auth" };
  if (r.missing) return { ok: true, ready: false };
  return { ok: false, err: r.err || ("HTTP " + r.status) };
}

ipcMain.handle("cloud-test", async (evt, cfg) => {
  const want = String((cfg && cfg.kind) || "");
  if (want === "pan") {
    const cur = cloudCfg();
    /* 带上 channel + cred：阿里云盘靠 cred 里的 drive_id 和 refresh_token，
       只给一个 token 字符串是探测不出东西的。 */
    const c = {
      kind: "pan",
      channel: String((cfg && cfg.channel) || (cur && cur.channel) || "pan"),
      token: String((cfg && cfg.token) || (cur && cur.token) || ""),
      cred: (cfg && cfg.cred) || (cur && cur.cred) || null
    };
    if (!c.token && !(c.cred && c.cred.at)) return { ok: false, err: "no-token" };
    try {
      const r = await cloudProbe(c);
      /* 用户主动点"测试连接"是最权威的一次判定：通就清红点，鉴权失败就亮红点 */
      cloudMarkAuth(!r.ok && r.err === "auth");
      return Object.assign({}, r, { authBad: !!cloudAuthBad });
    } catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
  }
  const c = {
    kind: "dav",
    url: String((cfg && cfg.url) || "").replace(/\/+$/, ""),
    user: String((cfg && cfg.user) || ""),
    pass: String((cfg && cfg.pass) || "")
  };
  if (!c.url || !c.user || !c.pass) return { ok: false, err: "incomplete" };
  try { return await cloudProbe(c); } catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
});

ipcMain.handle("cloud-save", async (evt, cfg) => {
  /* 123 后端：令牌已经在"登录时抓头"那一步落盘了，这里只做验证 + 建骨架 */
  if (String((cfg && cfg.kind) || "") === "pan") {
    let cur = cloudCfg();
    const chn = String((cfg && cfg.channel) || (cur && cur.channel) || "pan");
    /* 切换到"以前连过"的渠道：直接把它那份凭据装回来，别让用户重登一次。
       这是"都接"之后必须具备的能力 —— 否则来回切一次就要登一次。 */
    const sv = (cur && cur.creds && cur.creds[chn]) || null;
    if (cur && cur.channel !== chn && sv && chn !== "dav") {
      cloudSaveCfg({
        kind: "pan", channel: chn, token: sv.token || "", cred: sv.cred || null,
        tokenAt: Date.now(), tokenExp: Number(sv.exp) || 0,
        account: sv.account || "", avatar: sv.avatar || ""
      });
      cur = cloudCfg() || cur;
      panCacheClear(); aliCacheClear();
    }
    /* 阿里云盘：凭据是登录窗口里自动绑定的 cred（access+refresh+drive_id），
       这里只做验证 + 建目录骨架，不重新抓令牌。 */
    if (chn === "aliyun") {
      const c0 = (cur && cur.channel === "aliyun" && cur.cred && cur.cred.at) ? cur : null;
      if (!c0) return { ok: false, err: "no-token" };
      const probe = await aliProbe(c0);
      if (!probe.ok) return { ok: false, err: "auth", message: probe.err || "" };
      aliCacheClear();
      const w0 = cloudSaveCfg({
        kind: "pan", channel: "aliyun",
        account: probe.account || c0.account || "", avatar: probe.avatar || c0.avatar || ""
      });
      if (!w0.ok) return w0;
      const mk = await cloudMkdirs(cloudCfg(), CLOUD_DIR + "/boards");
      let ready = false;
      if (mk.ok) {
        await cloudMkdirs(cloudCfg(), CLOUD_DIR + "/thumbs");
        await cloudMkdirs(cloudCfg(), CLOUD_DIR + "/deleted/boards");
        ready = true;
      }
      return Object.assign({ ok: true, ready, encrypted: w0.encrypted }, cloudPublicState());
    }
    /* cred 必须一起带上：夸克的凭据是 Cookie（存在 cred.cookie 里），只给 token
       会让 quarkCookie() 读到空串，表现为"登录成功了但一验证就说没令牌"。
       优先用"当前渠道自己的"，其次用"以前连过时存下的那份"。 */
    const cred0 = (cur && String(cur.channel || "") === chn && cur.cred) || (sv && sv.cred) || null;
    const c = {
      kind: "pan", channel: chn,
      token: String((cfg && cfg.token) || (cur && cur.channel === chn && cur.token) || ""),
      cred: cred0
    };
    if (!c.token) return { ok: false, err: "no-token" };
    /* 只接受 ready 的渠道：没取证过文件接口的渠道，令牌验得过也传不上去 */
    const chObj = cloudChannel(chn);
    if (!chObj.ready) return { ok: false, err: "channel-not-ready", channel: chn };
    const probe = await cloudProbe(c);
    if (!probe.ok) return probe;
    panCacheClear();
    const w = cloudSaveCfg({
      kind: "pan", channel: chn, token: c.token,
      tokenExp: Number(cur && cur.tokenExp) || jwtExp(c.token),
      account: probe.account || (cur && cur.account) || "", avatar: probe.avatar || (cur && cur.avatar) || ""
    });
    if (!w.ok) return w;
    let ready = probe.ready;
    if (!ready) {
      const mk = await cloudMkdirs(cloudCfg(), CLOUD_DIR + "/boards");
      if (mk.ok) { await cloudMkdirs(cloudCfg(), CLOUD_DIR + "/thumbs"); await cloudMkdirs(cloudCfg(), CLOUD_DIR + "/deleted/boards"); ready = true; }
    }
    return Object.assign({ ok: true, ready, encrypted: w.encrypted }, cloudPublicState());
  }
  const c = {
    kind: "dav",
    url: String((cfg && cfg.url) || "").replace(/\/+$/, ""),
    user: String((cfg && cfg.user) || ""),
    pass: String((cfg && cfg.pass) || "")
  };
  if (!c.url || !c.user || !c.pass) return { ok: false, err: "incomplete" };
  panCacheClear();
  const probe = await cloudProbe(c);
  if (!probe.ok) return probe;
  const w = cloudSaveCfg({
    kind: "dav", token: "",
    url: c.url, user: c.user, pass: c.pass,
    account: String((cfg && cfg.account) || c.user),
    avatar: String((cfg && cfg.avatar) || "")
  });
  if (!w.ok) return w;
  /* 首次连上就把目录骨架建好（失败不阻断：可能只是没权限在根建目录） */
  let ready = probe.ready;
  if (!ready) {
    const mk = await cloudMkdirs(cloudCfg(), CLOUD_DIR + "/boards");
    if (mk.ok) { await cloudMkdirs(cloudCfg(), CLOUD_DIR + "/thumbs"); await cloudMkdirs(cloudCfg(), CLOUD_DIR + "/deleted/boards"); ready = true; }
  }
  return Object.assign({ ok: true, ready, encrypted: w.encrypted }, cloudPublicState());
});

ipcMain.handle("cloud-login", (evt, req) => cloudOpenLogin((req && req.channel) || "pan"));
/* 手动续期：用户点"立即续期"，或同步前发现快到期时自动调用 */
ipcMain.handle("cloud-renew", async (evt, req) => {
  const cur = cloudCfg();
  let r;
  if (cur && cur.kind === "pan" && String(cur.channel || "pan") === "aliyun") {
    const a = await aliRefresh(cur);
    r = a.ok ? { ok: true, renewed: true, tokenExp: (a.cred && a.cred.exp) || 0 } : { ok: false, err: a.err || "refresh-failed" };
  } else {
    r = await cloudAutoRenew(!(req && req.soft));
  }
  return Object.assign({ ok: false }, r, cloudPublicState());
});

/* 常驻续期巡检：每 3 小时看一眼，剩不到 36 小时才真的开隐藏窗口换令牌。
   平时只读一次配置，零开销；不用 toast 打扰用户 —— 续期成功是静默的。 */
app.whenReady().then(() => {
  setTimeout(() => {
    const cloudTickRenew = () => {
      try {
        const c = cloudCfg();
        if (!c || c.kind !== "pan" || !c.token) return;
        /* 阿里云盘：expires_in 只有 2 小时，靠 refresh_token 换。
           剩不到 30 分钟就提前换掉，别等备份那一刻才发现过期。 */
        if (String(c.channel || "pan") === "aliyun") {
          const exp = Number(c.tokenExp) || 0;
          const left = exp ? exp - Math.floor(Date.now() / 1000) : -1;
          /* 还有 30 分钟以上就别折腾；exp 未知（-1）也试一次，好过一直不知道状态 */
          if (exp && left > 1800) return;
          aliRefresh(c).then((r) => {
            cloudMarkAuth(!(r && r.ok));
            if (r && r.ok) { try { if (win && !win.isDestroyed()) win.webContents.send("cloud-token", { ok: true, renewed: true, channel: "aliyun" }); } catch (e) { } }
          }).catch(() => { cloudMarkAuth(true); });
          return;
        }
        if (!cloudTokenStale(c)) return;
        cloudAutoRenew(false).then((r) => {
          cloudMarkAuth(!(r && (r.ok || r.skipped)));
          if (r && r.renewed) { try { if (win && !win.isDestroyed()) win.webContents.send("cloud-token", { ok: true, renewed: true }); } catch (e) { } }
        }).catch(() => { cloudMarkAuth(true); });
      } catch (e) { }
    };
    /* 先立刻跑一次：setInterval 要等满一个周期才第一次触发，而"关机一整晚后开机"
       正是最需要马上把令牌换新的时刻 —— 否则第一次点备份还要多等一次 401 往返。 */
    cloudTickRenew();
    setInterval(cloudTickRenew, 3 * 3600 * 1000);
  }, 60 * 1000);
});
ipcMain.handle("cloud-login-close", () => cloudCloseLogin());
ipcMain.handle("cloud-profile", () => cloudGrabProfile());

/* 开发自检（仅 pan-debug.flag 存在时可用）：直接跑单个存储原语，不用碰用户的白板。
   用来在真环境里验三步上传 / 列目录 / 下载，出问题看 pan-trace.log。 */
/* 渠道取证（仅 pan-debug.flag）。用途只有一个：用户在某家网盘登录之后，
   确认"凭据到底落在哪里" —— localStorage 的哪个键、还是某个 cookie。
   绝不把令牌明文交出去：只回键名、长度、前 6 位，够判断就够，多了就是泄露。
   不要求已连接 —— 它面对的正是"还没接上"的状态。 */
async function cloudProbeChannel(channelId) {
  const ch = cloudChannel(channelId);
  const out = { ok: true, channel: ch.id, name: ch.name, ls: [], cookies: [], where: "" };
  let w = null, own = false;
  try {
    if (cloudLoginWin && !cloudLoginWin.isDestroyed() && cloudLoginCh === ch.id) {
      w = cloudLoginWin;
    } else {
      w = new BrowserWindow({
        width: 1100, height: 780, show: false, skipTaskbar: true,
        webPreferences: {
          partition: ch.partition, contextIsolation: true, nodeIntegration: false, sandbox: true,
          backgroundThrottling: false,
          userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
        }
      });
      own = true;
      await new Promise((res) => {
        let done = false;
        const fin = () => { if (!done) { done = true; res(); } };
        w.webContents.on("did-finish-load", () => setTimeout(fin, 2500));
        w.webContents.on("did-fail-load", () => setTimeout(fin, 600));
        setTimeout(fin, 15000);
        try { w.loadURL(ch.loginUrl); } catch (e) { setTimeout(fin, 300); }
      });
    }
    /* localStorage 全部键名（键多的时候只报候选：名字里带 token/auth/key/session 的）。
       JSON 形态的值额外回报"里面有哪些字段 + 每个字段多长" —— 字段名必须实测，
       按 155 的教训，猜错一次就是全部请求鉴权失败，而且不报错。 */
    const ls = await w.webContents.executeJavaScript(
      `(()=>{try{const o=[];for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);const v=localStorage.getItem(k)||"";const it={k, len:v.length, head:v.slice(0,6)};if(v.charAt(0)==="{"){try{const j=JSON.parse(v);if(j&&typeof j==="object"){it.jkeys=Object.keys(j).map(function(kk){const vv=j[kk];const t=typeof vv;return kk+":"+t+(t==="string"?("("+vv.length+")"):(t==="number"?("="+vv):""));});}}catch(e){}}o.push(it);}return o}catch(e){return [{k:"<err>",len:0,head:String(e.message||e)}]}})()`, true);
    out.ls = (ls || []).slice(0, 60);
    /* 该分区里的全部 cookie（同 partition 才有意义，跨渠道互不干扰） */
    const ses = require("electron").session.fromPartition(ch.partition);
    const ck = await ses.cookies.get({});
    out.cookies = (ck || []).map((x) => ({
      name: x.name, len: String(x.value || "").length, httpOnly: !!x.httpOnly,
      domain: x.domain, path: x.path, session: !!x.session
    })).sort((a, b) => b.len - a.len).slice(0, 40);
    /* 给一句结论，省得每次再人工判断 */
    const tokKey = out.ls.filter((x) => /token|auth|key|session|credential|passport|bduss|puus/i.test(x.k) && x.len > 20);
    out.where = tokKey.length ? ("localStorage: " + tokKey.map((x) => x.k + "(" + x.len + ")").join(", "))
      : (out.cookies.some((x) => x.len > 20) ? "cookie 候选：" + out.cookies.filter((x) => x.len > 20).map((x) => x.name).join(", ") : "未发现明显凭据");
    return out;
  } catch (e) {
    return { ok: false, err: String((e && e.message) || e) };
  } finally {
    if (own && w && !w.isDestroyed()) { try { w.destroy(); } catch (e) { } }
  }
}

/* 联调用：把当前分区里的阿里云盘凭据绑成正式配置。
   必须在"页面发过请求之后"读，否则拿不到设备级头（x-signature 等）。
   拿到什么就存什么，拿不到就留空 —— 空着能不能用，由 alitest 实测决定。 */
async function aliBindDev() {
  const ch = cloudChannel("aliyun");
  const own = !(cloudLoginWin && !cloudLoginWin.isDestroyed() && cloudLoginCh === "aliyun");
  let w = own ? null : cloudLoginWin;
  try {
    if (own) {
      w = new BrowserWindow({
        width: 1100, height: 780, show: false, skipTaskbar: true,
        webPreferences: {
          partition: ch.partition, contextIsolation: true, nodeIntegration: false, sandbox: true,
          backgroundThrottling: false, userAgent: ALI_UA
        }
      });
      cloudHookSession(w.webContents.session, ch);
      await new Promise((res) => {
        let done = false;
        const fin = () => { if (!done) { done = true; res(); } };
        w.webContents.on("did-finish-load", () => setTimeout(fin, 5000));
        w.webContents.on("did-fail-load", () => setTimeout(fin, 1200));
        setTimeout(fin, 25000);
        try { w.loadURL(ch.loginUrl); } catch (e) { setTimeout(fin, 400); }
      });
    }
    const raw = await aliReadTokenJson(w);
    const seen = cloudHdrSeen.aliyun || {};
    const cred = aliCredFromToken(raw, seen);
    if (!cred) return { ok: false, err: "no-token-in-page" };
    cloudSaveCfg({ kind: "pan", channel: "aliyun", token: cred.at, cred, tokenAt: Date.now(), tokenExp: cred.exp, account: cred.name, avatar: cred.avatar });
    aliCacheClear();
    const p = await aliProbe(cloudCfg());
    return {
      ok: true, drive: !!cred.drive, rt: !!cred.rt, exp: cred.exp,
      has: { sig: !!cred.sig, dev: !!cred.dev, canary: !!cred.canary },
      probe: { ok: p.ok, account: p.account, used: p.sizeUsed, total: p.sizeTotal, err: p.err || null }
    };
  } catch (e) {
    return { ok: false, err: String((e && e.message) || e) };
  } finally {
    if (own && w && !w.isDestroyed()) { try { w.destroy(); } catch (e) { } }
  }
}

/* A/B/C 对照：设备级头到底哪个是必需的。
   这一条决定了实现"通不通用" —— 如果不要 x-signature 就能用，代码里就永远不发它。 */
async function aliHeaderTest() {
  const c = cloudCfg();
  if (!c || !c.cred) return { ok: false, err: "not-bound" };
  const base = c.cred;
  const variants = {
    full: base,
    noSig: Object.assign({}, base, { sig: "" }),
    bare: Object.assign({}, base, { sig: "", dev: "", canary: "" })
  };
  const out = {};
  for (const k of Object.keys(variants)) {
    const cc = Object.assign({}, c, { cred: variants[k] });
    const r = await aliReq(cc, "POST", "/adrive/v2/file/list", {
      drive_id: variants[k].drive, parent_file_id: "root", limit: 5,
      marker: "", order_by: "name", order_direction: "ASC", fields: "*"
    }, { timeout: 20000 });
    out[k] = { ok: !!r.ok, status: r.status || 0, code: String(r.code || ""), msg: String(r.message || "").slice(0, 90), n: (r.ok && r.data && Array.isArray(r.data.items)) ? r.data.items.length : 0 };
  }
  return { ok: true, r: out };
}

/* 端到端自检：**故意不带任何设备级头**，验证"换台机器重新登录也能用"。
   走完整链路：建目录 → 上传 → 列/读回 → 删除，全程只用 access_token + drive_id。 */
async function aliSelfTestDev() {
  const c = cloudCfg();
  if (!c || !c.cred) return { ok: false, err: "not-bound" };
  const bare = Object.assign({}, c, { cred: Object.assign({}, c.cred, { sig: "", dev: "", canary: "" }) });
  const log = [];
  const base = "ZCL-SelfTest";
  try {
    const w1 = await aliWalk(bare, base, { mk: true });
    log.push(["mkdir", w1.ok ? "ok" : ("fail:" + (w1.err || ""))]);
    if (!w1.ok) return { ok: false, log };
    const pid = String((w1.file && w1.file.file_id) || "root");
    const body = Buffer.from("zcl-whiteboard selftest " + new Date().toISOString(), "utf-8");
    const put = await aliPutFile(bare, pid, "p1.txt", body);
    log.push(["put", put.ok ? ("ok:" + (put.file_id || "")) : ("fail:" + (put.err || ""))]);
    if (!put.ok) return { ok: false, log };
    const ls = await aliList(bare, pid);
    const hit = (ls.items || []).find((f) => f.name === "p1.txt");
    log.push(["list", ls.ok ? ("ok:n=" + (ls.items || []).length + " found=" + !!hit) : ("fail:" + (ls.err || ""))]);
    if (!hit) return { ok: false, log };
    const g = await aliDownload(bare, hit);
    log.push(["get", g.ok ? ("ok:" + (g.buf ? g.buf.length : 0) + "B match=" + (g.buf ? g.buf.equals(body) : false)) : ("fail:" + (g.err || ""))]);
    const mv = await aliMove(bare, hit, "root", "p1-moved.txt");
    log.push(["move", mv.ok ? "ok" : ("fail:" + (mv.err || ""))]);
    const t = await aliTrash(bare, hit);
    log.push(["trash", t.ok ? "ok" : ("fail:" + (t.err || ""))]);
    const td = await aliTrash(bare, { file_id: pid, name: base });
    log.push(["trash-dir", td.ok ? "ok" : ("fail:" + (td.err || ""))]);
    return { ok: g.ok && mv.ok, log };
  } catch (e) {
    return { ok: false, err: String((e && e.message) || e), log };
  }
}

/* 诊断下载：把预签名 URL 的参数名与"要求附带哪些头"读出来，再按不同头组合试。
   只回参数名与那个声明值，不回签名本身。 */
async function aliDlProbeDev() {
  const c = cloudCfg();
  if (!c || !c.cred) return { ok: false, err: "not-bound" };
  const drive = (c.cred.drive) || "";
  const ls = await aliList(c, "root");
  let f = (ls.items || []).find((x) => String(x.type) !== "folder");
  let made = false;
  if (!f) {
    /* 根目录空的（上一个自检把探针文件删了）：先放一个小文件当靶子 */
    const up = await aliPutFile(c, "root", "zcl-dl-probe.txt", Buffer.from("download probe 1234567890", "utf-8"));
    if (!up.ok) return { ok: false, err: "prep:" + (up.err || "") };
    made = true;
    const l2 = await aliList(c, "root");
    f = (l2.items || []).find((x) => x.name === "zcl-dl-probe.txt");
    if (!f) return { ok: false, err: "prep-not-found" };
  }
  const r = await aliCall(c, "POST", "/adrive/v2/file/get_download_url", { drive_id: drive, file_id: String(f.file_id), expire_sec: 14400 }, { timeout: 20000 });
  if (!r.ok) return { ok: false, err: r.message || r.code };
  const raw = String((r.data && r.data.url) || "");
  let keys = [], add = "";
  try { const u = new URL(raw); keys = [...u.searchParams.keys()]; add = String(u.searchParams.get("x-oss-additional-headers") || ""); } catch (e) { }
  const tries = [
    ["none", {}],
    ["ua", { "user-agent": ALI_UA }],
    ["ref", { referer: "https://www.aliyundrive.com/" }],
    ["ua+ref", { "user-agent": ALI_UA, referer: "https://www.aliyundrive.com/" }],
    ["ct", { "content-type": "application/octet-stream" }]
  ];
  const res = {};
  for (const [k, h] of tries) {
    const g = await rawHttp(raw, { method: "GET", headers: h, timeout: 60000, maxRedir: 3 });
    let code = "";
    try { const m = /<Code>([^<]+)<\/Code>/.exec((g.buf || Buffer.alloc(0)).toString("utf-8")); if (m) code = m[1]; } catch (e) { }
    res[k] = { status: g.status, code, len: g.ok && g.buf ? g.buf.length : 0 };
  }
  if (made) { try { await aliTrash(c, f); } catch (e) { } }
  return { ok: true, keys, add, res };
}

ipcMain.handle("cloud-dev", async (evt, op) => {
  if (!panDbgFlag()) return { ok: false, err: "no-flag" };
  const o = op || {};
  if (o.op === "probe") return await cloudProbeChannel(String(o.channel || "pan"));
  if (o.op === "alibind") return await aliBindDev();
  if (o.op === "alitest") return await aliHeaderTest();
  if (o.op === "aliself") return await aliSelfTestDev();
  if (o.op === "alidl") return await aliDlProbeDev();
  /* 手动拉/清"登录已失效"红点，用来目视检查头像角标 */
  if (o.op === "authbad") { cloudMarkAuth(!!o.on); return { ok: true, authBad: !!cloudAuthBad }; }
  /* 模拟"关机一整晚"：把磁盘上的 access_token 换成已过期的假值（refresh_token 保持真实），
     清掉进程内去重缓存，再从冷状态跑一次探测 —— 验证 401 能自愈、不需要用户重新登录。 */
  if (o.op === "aliexpire") {
    const c0 = cloudCfg();
    if (!c0 || String(c0.channel || "") !== "aliyun" || !c0.cred) return { ok: false, err: "no-aliyun" };
    const bad = Object.assign({}, c0.cred, { at: "EXPIRED_TOKEN_FOR_TEST", exp: Math.floor(Date.now() / 1000) - 7200 });
    cloudSaveCfg({ kind: "pan", channel: "aliyun", token: bad.at, cred: bad, tokenAt: Date.now() - 9000000, tokenExp: bad.exp });
    _aliRefreshAt = 0; _aliRefreshCred = null;
    aliCacheClear();
    const before = Number((cloudCfg() || {}).tokenExp) || 0;
    const p = await aliProbe(cloudCfg());
    const after = Number((cloudCfg() || {}).tokenExp) || 0;
    return {
      ok: !!p.ok, account: p.account || "", err: p.err || null, auth: !!p.auth,
      beforeExp: before, afterExp: after, renewed: after > Math.floor(Date.now() / 1000)
    };
  }
  /* 通用：按渠道无关的方式列一个云目录 / 读一个文件（诊断"到底写没写上去"） */
  if (o.op === "lsrel") {
    const c = cloudCfg();
    if (!cloudConnectedOk(c)) return { ok: false, err: "not-connected" };
    const rel = String(o.rel || CLOUD_DIR);
    const l = await cloudList(c, rel);
    const out = { ok: !!l.ok, err: l.err || null, rel, items: (l.items || []).map((x) => ({ name: x.name, isDir: !!x.isDir, size: x.size || 0 })) };
    if (o.file) {
      const g = await cloudGet(c, rel + "/" + String(o.file));
      out.file = { ok: !!g.ok, missing: !!g.missing, err: g.err || null, bytes: g.buf ? g.buf.length : 0, head: g.buf ? g.buf.slice(0, 120).toString("utf-8") : "" };
    }
    return out;
  }
  const c = cloudCfg();
  if (!cloudConnectedOk(c)) return { ok: false, err: "not-connected" };
  try {
    /* 夸克专用诊断：按给定 rel 传一个字节串（默认写进 CLOUD_DIR 下的 _qprobe.bin），
       用来单独验五步上传，不必跑整轮备份。qdel 用来收尾。 */
    if (o.op === "qput") {
      const rel = String(o.rel || (CLOUD_DIR + "/_qprobe.bin"));
      const segs = rel.split("/").filter(Boolean);
      const name = segs.pop();
      if (!name) return { ok: false, err: "bad-rel" };
      const w = await quarkWalk(c, segs.join("/"), { mk: true });
      if (!w.ok) return { ok: false, err: w.err || "mkdir-failed" };
      const pid = w.file ? w.file.fid : "0";
      const body = o.bytes ? Buffer.alloc(Number(o.bytes), 7) : Buffer.from(String(o.body == null ? "hello quark" : o.body), "utf-8");
      const r = await quarkPutFile(c, pid, name, body);
      return Object.assign({ rel, bytes: body.length }, r);
    }
    if (o.op === "qdel") {
      const rel = String(o.rel || (CLOUD_DIR + "/_qprobe.bin"));
      const d = await cloudDelete(c, rel);
      return { ok: !!d.ok, status: d.status || 0, err: d.err || null };
    }
    if (o.op === "put") {
      const r = await panPutFile(c, Number(o.parent || 0), String(o.name || "wb-probe.txt"), Buffer.from(String(o.body == null ? "hello" : o.body), "utf-8"));
      return r;
    }
    if (o.op === "ls") {
      const r = await panList(c, Number(o.parent || 0));
      return { ok: r.ok, err: r.err || null, items: (r.items || []).slice(0, 60).map((f) => ({ id: f.FileId, name: f.FileName, size: f.Size, type: f.Type })) };
    }
    if (o.op === "get") {
      const r = await panList(c, Number(o.parent || 0));
      const f = (r.items || []).find((x) => x.FileName === o.name);
      if (!f) return { ok: false, err: "not-found" };
      const g = await panDownloadFile(c, f);
      return g.ok ? { ok: true, size: g.buf.length, head: g.buf.slice(0, 40).toString("utf-8") } : g;
    }
    if (o.op === "rm") {
      const r = await panList(c, Number(o.parent || 0));
      const f = (r.items || []).find((x) => x.FileName === o.name);
      if (!f) return { ok: false, err: "not-found" };
      return await panTrashFile(c, f);
    }
    return { ok: false, err: "unknown-op" };
  } catch (e) { return { ok: false, err: String((e && e.message) || e) }; }
});

/* 读剪贴板当"应用密码"。只在登录窗口开着时允许，避免随手把别的复制内容当密码存进去 */
ipcMain.handle("cloud-clipboard-pass", () => {
  let t = "";
  try { t = String(clipboard.readText() || "").trim(); } catch (e) { return { ok: false, err: "clipboard" }; }
  if (!t) return { ok: false, err: "empty" };
  if (t.length < 6 || t.length > 128) return { ok: false, err: "shape" };
  if (/\s/.test(t)) return { ok: false, err: "shape" };
  /* 剪贴板里可能是服务器地址（用户一起复制了），那不是密码 —— 明确排除，
     否则会把 "https://webdav-xxx.../webdav" 当应用密码存进去，用户看到的是"连接失败"却不知道为什么。 */
  if (/:\/\//.test(t) || t.includes("/")) return { ok: false, err: "shape" };
  return { ok: true, pass: t };
});

ipcMain.handle("cloud-clipboard-url", () => {
  let t = "";
  try { t = String(clipboard.readText() || "").trim(); } catch (e) { return { ok: false }; }
  if (/^https?:\/\/[^\s]+\/webdav\/?$/i.test(t)) return { ok: true, url: t.replace(/\/+$/, "") };
  return { ok: false };
});

/* 1.4.125：会话保活开关（目前只有夸克走心跳，别的渠道没有"会话"这回事） */
ipcMain.handle("cloud-set-keep", (evt, on) => {
  cloudSaveCfg({ keepAlive: !!on });
  if (on) { try { qkKeepStart(); } catch (e) { } }
  return Object.assign({ ok: true }, cloudPublicState());
});

ipcMain.handle("cloud-set-freq", (evt, freq) => {
  const f = {
    mode: ["off", "quit", "6h", "daily", "weekly"].includes(freq && freq.mode) ? freq.mode : "off",
    hour: Math.max(0, Math.min(23, Number(freq && freq.hour) || 3)),
    weekday: Math.max(0, Math.min(6, Number(freq && freq.weekday) || 1))
  };
  /* 从没同步过却刚开自动备份：把计时起点记为"现在"，等下一个自然时点再传，
     而不是用户一点开就立刻推几十 MB。想马上传有「立即备份」。 */
  const cur = cloudCfg();
  const patch = { freq: f };
  if (cur && !cur.lastSyncAt) patch.lastSyncAt = Date.now();
  const r = cloudSaveCfg(patch);
  return r.ok ? Object.assign({ ok: true }, cloudPublicState()) : r;
});

ipcMain.handle("cloud-logout", async (evt, op) => {
  /* 只退出"当前这一家"：其他渠道的凭据留着，切回去不用重登一次。
     否则"都接"就等于"退一家全没了"，来回切一次丢一次。 */
  const cur0 = cloudCfg();
  const curCh = String((cur0 && cur0.channel) || "pan");
  const keep = Object.assign({}, (cur0 && cur0.creds) || {});
  const keepHist = Object.assign({}, (cur0 && cur0.hist) || {});
  if (curCh !== "dav") { delete keep[curCh]; delete keepHist[curCh]; }
  cloudForget();
  cloudCloseLogin();
  cloudTokSeen = "";
  cloudSesHooked = false;
  panCacheClear();
  aliCacheClear();
  if (Object.keys(keep).length || Object.keys(keepHist).length) {
    cloudSaveCfg({ kind: "dav", channel: "dav", creds: keep, hist: keepHist });
  }
  if (op && op.clearSession) {
    const ch = cloudChannel((op && op.channel) || cloudLoginCh);
    try { await require("electron").session.fromPartition(ch.partition || "persist:123pan").clearStorageData(); } catch (e) { }
  }
  return { ok: true, connected: false };
});

/* ── 增量同步 ────────────────────────────────────────────────────────────
   入参 { boards:[{id,name,updated,cat,catName,json,thumb}] }
   规则（用户明确要求）：
   · 只有"这台机器同步过、后来在本地删掉"的板才移进云端回收站；
     新机器从没下载过的板一律不动（否则一上台新电脑就把云端全清空）。
   · 不做全量重传：按 updated 比对，只推变化的那几块。
   · 板文件通常几 MB（含图片），所以逐块串行，别并发把带宽打满。 */
let _cloudSyncing = false;
/* 最近一次"往云端写完"的时刻。cloud-list 只在这个时间窗内对空 manifest 做退避重读 ——
   既盖住 123 的写入可见延迟，也不让"新账号云端本来就空"每次都白等。 */
let _cloudWroteAt = 0;
/* 1.4.124：板内容指纹 —— **排除板级 `updated`** 之后再算 sha1（取前 64 位十六进制）。
   为什么整串不行：`updated` 每次自动保存都会被顶成当前时间，"打开一块板看一眼、什么都没改"
   也会产生一个新时间戳；拿整串比就会把这种板判成"内容变了"，几十 MB 原样重传一遍。
   对象级没有 `updated` 字段（只有板级这一个），所以这里找到第一处并把它抹成 0 即可。 */
function contentHashOf(json) {
  let s = json;
  const i = json.indexOf('"updated":');
  if (i >= 0) {
    let j = i + 10;
    while (j < json.length && json.charCodeAt(j) >= 48 && json.charCodeAt(j) <= 57) j++;
    s = json.slice(0, i) + '"updated":0' + json.slice(j);
  }
  return crypto.createHash("sha1").update(s, "utf-8").digest("hex").slice(0, 16);
}
ipcMain.handle("cloud-sync", async (evt, payload) => {
  let c = cloudCfg();
  if (!cloudConnectedOk(c)) return { ok: false, err: "not-connected" };
  if (_cloudSyncing) return { ok: false, err: "busy" };
  _cloudSyncing = true;
  panCacheClear();   /* 每次同步开头丢缓存：云端可能被网页端/别的机器改过 */
  /* 令牌过期时，下面每个 PUT 都会各失败一次，攒出一堆 "N 块失败" 的噪声，
     用户根本看不出是"要重新登录"。所以先花一个请求验身份，失败就直接说清楚。
     1.4.121 起在验之前多做两步：
       ① 快到期的先静默续一次（"每天自动备份"能在没人管的情况下长期跑）；
       ② 真 401 了再强制续一次 —— 大部分"过期"其实网页端会话还活着，一次隐藏窗口就换回来了。 */
  if (c.kind === "pan") {
    const vend = String(c.channel || "pan");
    if (vend !== "pan") {
      /* 阿里云盘：令牌 2 小时过期，自愈在 aliCall 里做（401 → 换一次 → 重试），
         这里只先确认身份，失败就直接说清楚，别让每块板各失败一遍。 */
      const p = await cloudProbe(cloudCfg() || c);
      if (!p.ok) {
        /* 走到这里说明 aliCall 里的 401 自愈也没换回来 → 才算真的掉登录。
           网络超时/限流不算，否则断个网就亮红点。 */
        cloudMarkAuth(p.err === "auth");
        _cloudSyncing = false; return { ok: false, err: p.err || "probe-failed" };
      }
      cloudMarkAuth(false);
      c = cloudCfg() || c;
    } else {
      if (cloudTokenStale(c)) await cloudAutoRenew(false).catch(() => null);
      let p = await panProbe(cloudCfg() || c);
      if (!p.ok && p.auth) {
        const rn = await cloudAutoRenew(true).catch(() => null);
        panTrace({ t: Date.now(), syncAuth: "401", renew: rn && rn.ok ? (rn.renewed ? "renewed" : "unchanged") : "fail" });
        if (rn && rn.renewed) p = await panProbe(cloudCfg());
      }
      if (!p.ok) { cloudMarkAuth(!!p.auth); _cloudSyncing = false; return { ok: false, err: p.auth ? "auth" : (p.err || "probe-failed") }; }
      cloudMarkAuth(false);
      c = cloudCfg() || c;
    }
  }
  const t0 = Date.now();
  try {
    const _inList = Array.isArray(payload && payload.boards) ? payload.boards : [];
    /* 1.4.124：入参按 id 去重。上游任何原因塞进两块同 id 的板（历史 bug / 导入重复），
       manifest 就会出现两条同 id 条目 —— 画廊显示两张一模一样的卡，点哪张都下同一块，
       用户看到的就是"板子变两个 / 重复下载"。同 id 以最后一块为准。 */
    const _inMap = new Map();
    for (const b of _inList) if (b && b.id) _inMap.set(String(b.id), b);
    const boards = Array.from(_inMap.values());
    const report = { ok: true, up: 0, skipped: 0, same: 0, moved: 0, failed: [], bytes: 0, vers: 0, quotaSkipped: 0 };
    let deletedTouched = false;   /* 回收站索引动过（清理了副本）就要重写它，否则会残留已不存在的条目 */

    const root = CLOUD_DIR;
    await cloudMkdirs(c, root + "/boards");
    await cloudMkdirs(c, root + "/thumbs");
    await cloudMkdirs(c, root + "/deleted/boards");
    await cloudMkdirs(c, root + "/settings");

    /* 远端现有 manifest（没有 = 首次） */
    let remote = { boards: [] };
    const mf = await cloudGet(c, root + "/manifest.json");
    /* ★ 1.4.165：清单"读失败"绝不等于"没有"。
       旧写法只判 `mf.ok && mf.buf`，其余一律当空清单 —— 然后拿着空清单重写 manifest，
       把云端其它设备（另一台电脑 / 手机）写的索引整片抹掉：板文件还在 boards/ 里，
       但谁的清单都不认识它们了。安卓端 1.0.15 之前就是这么把桌面传的板弄丢的
       （用户报"Windows 上传的白板安卓读不到"）。这里只有"确实不存在"才当首次。 */
    if (mf.ok && mf.buf) {
      try { remote = JSON.parse(mf.buf.toString("utf-8")) || { boards: [] }; }
      catch (e) { _cloudSyncing = false; return { ok: false, err: "read-manifest:parse" }; }
    } else if (!mf.missing) {
      _cloudSyncing = false;
      return { ok: false, err: "read-manifest:" + (mf.err || ("HTTP " + (mf.status || 0))) };
    }
    /* 清单 ∪ 目录：目录里有、清单里没有的板（历史上被抹掉的索引）先补进 remoteMap，
       否则这次重写清单会把它们彻底丢掉。只认 boards/<id>.json 这一种命名。 */
    const remoteMap = new Map();
    for (const b of (remote.boards || [])) if (b && b.id) remoteMap.set(String(b.id), b);
    try {
      const lb = await cloudList(c, root + "/boards");
      if (lb && lb.ok) {
        for (const it of (lb.items || [])) {
          if (!it || it.isDir) continue;
          const mm = /^(.+)\.json$/i.exec(String(it.name || ""));
          if (!mm || remoteMap.has(mm[1])) continue;
          remoteMap.set(mm[1], { id: mm[1], name: "", updated: Number(it.mtime) || 0,
            bytes: Number(it.size) || 0, thumb: "", orphan: 1 });
        }
      }
    } catch (e) { }

    /* 回收站 manifest 也先读：① 后面判断"本地删了"要看它 ② 上传时若这个 id 还躺在回收站里，
       要顺手清掉那份，否则恢复过一块板之后云端会同时存在 boards/ 和 deleted/ 两份。
       放在循环之前读，避免每块板一次 GET。 */
    let deleted = { boards: [] };
    const dm = await cloudGet(c, root + "/deleted/manifest.json");
    if (dm.ok && dm.buf) { try { deleted = JSON.parse(dm.buf.toString("utf-8")) || { boards: [] }; } catch (e) { deleted = { boards: [] }; } }
    const dMap = new Map();
    for (const b of (deleted.boards || [])) if (b && b.id) dMap.set(String(b.id), b);

    /* 1.4.137：空间守卫。先问一次剩余空间，只有**能明确拿到数字**且确实装不下时
       才降级；探不到（三家网盘 / 服务器不实现 RFC 4331）就照常全量传 —— 宁可不管，
       也不能拿一个猜出来的数字拦住正常备份。 */
    let quotaInfo = null, quotaAllow = null;
    try {
      const q = await cloudQuota(c);
      if (q && q.ok) {
        quotaInfo = { avail: q.avail, used: q.used };
        /* 只统计"大概率要传"的块（updated 比远端新）。h 相同的那些要算 sha1 才知道，
           但那种块本来就不占字节，粗估足够了。 */
        const pend = [];
        for (const b of boards) {
          if (!b || !b.id) continue;
          const id = String(b.id), upd = Number(b.updated) || 0, r0 = remoteMap.get(id);
          if (r0 && Number(r0.updated) >= upd) continue;
          pend.push({ id, upd, bytes: Buffer.byteLength(String(b.json || "")) });
        }
        const need = pend.reduce((s, x) => s + x.bytes, 0);
        if (need > 0 && q.avail < need * 1.15) {
          /* 装不下：保住**最近改过的**那几块，旧的留在云端原样（不是删掉）。
             用户下次腾出空间会自然补上，manifest 也保持一致。 */
          const sorted = pend.slice().sort((a, b) => b.upd - a.upd);
          const lim = Math.max(0, Math.floor(q.avail * 0.85));
          const okIds = new Set();
          let acc = 0;
          for (const x of sorted) { if (acc + x.bytes > lim) break; okIds.add(x.id); acc += x.bytes; }
          quotaAllow = okIds;
          report.quotaSkipped = pend.length - okIds.size;
          report.quota = quotaInfo;
        }
      }
    } catch (e) { }

    const localIds = new Set();
    const newList = [];
    for (const b of boards) {
      if (!b || !b.id) continue;
      const id = String(b.id);
      localIds.add(id);
      const upd = Number(b.updated) || 0;
      const r = remoteMap.get(id);
      const meta = { id, name: String(b.name || ""), updated: upd, cat: String(b.cat || ""), catName: String(b.catName || "") };
      const json = String(b.json || "");
      const bytes = Buffer.byteLength(json);

      /* 1.4.137：云端比本地新 —— 大概率是另一台机器改过。
         旧逻辑直接跳过：如果本地这份其实也改过（只是钟慢一点 / 在这台机器上改了但
         还没传），用户的改动就**永远传不上去**，而且没有任何提示。
         新逻辑：本地内容确实不同 → 把本地这份上传成冲突副本，云端那份保持不动。
         不自动合并（那需要 CRDT），但保证"两份都在、都能打开、用户看得见"。 */
      if (r && !(payload && payload.force) && Number(r.updated) > upd) {
        const _h0 = contentHashOf(json);
        if (r.h && r.h !== _h0) {
          const cdir = root + "/conflicts";
          await cloudMkdirs(c, cdir);
          const cname = id + "__" + safeFileName(String(b.name || "未命名").slice(0, 40), "白板") + "__" + tsStamp() + ".json";
          const cp = await cloudPut(c, cdir + "/" + cname, Buffer.from(json, "utf-8"), "application/json; charset=utf-8", { verify: true });
          if (cp.ok) {
            report.conflicts = (report.conflicts || 0) + 1;
            report.conflictIds = report.conflictIds || [];
            report.conflictIds.push({ id, name: String(b.name || ""), file: cname });
          }
        }
        report.skipped++;
        newList.push(Object.assign({}, r, meta, { updated: Number(r.updated) || upd }));
        continue;
      }
      if (r && !(payload && payload.force) && Number(r.updated) >= upd) {
        report.skipped++;
        newList.push(Object.assign({}, r, meta, { updated: Number(r.updated) || upd }));
        continue;
      }
      /* 1.4.124：内容指纹（排除板级 updated 之后算 sha1 前 64 位）。
         解决的是"打开一块板看一眼、什么都没改"：自动保存把 updated 顶成当前时间，
         旧逻辑据此把几十 MB 原样重传一遍 —— 一天看几次就传几次。
         这里只在**真要上传时**才算（本来就要传几十 MB，多 ~90ms 可忽略），
         命中就只把 manifest 的 updated 追平，文件一个字节都不传。 */
      const _h = contentHashOf(json);
      if (r && !(payload && payload.force) && r.h && r.h === _h) {
        report.skipped++;
        report.same++;
        newList.push(Object.assign({}, r, meta, { updated: upd, h: _h }));
        continue;
      }
      /* 1.4.137：空间不够时跳过这块 —— 云端保留旧版本，manifest 也继续认它。
         不能从 newList 里删掉，否则画廊会以为"这块板不在云端了"。 */
      if (quotaAllow && !quotaAllow.has(id)) {
        if (r) newList.push(Object.assign({}, r, meta, { updated: Number(r.updated) || upd }));
        continue;
      }
      /* 1.4.137：覆盖前把云端旧版 MOVE 进 versions/<id>/ —— **服务端移动，零流量**。
         这是版本历史唯一负担得起的形式：几十 MB 的板再 PUT 一份做快照，一天几次就把
         网盘塞满了；MOVE 只是在服务端改目录项。
         节流：同一块板距上次归档不足 VER_GAP_MS 就不建新版本（连续手动备份不该堆几十份）。 */
      let archived = "";
      if (r && r.h && r.h !== _h) {
        const lastVer = Number(r.verAt) || 0;
        if (!lastVer || Date.now() - lastVer >= VER_GAP_MS) {
          const vdir = root + "/versions/" + id;
          await cloudMkdirs(c, vdir);
          const vname = String(Number(r.updated) || Date.now()) + ".json";
          const mv = await cloudMove(c, root + "/boards/" + id + ".json", vdir + "/" + vname);
          if (mv.ok) { archived = vdir + "/" + vname; meta.verAt = Date.now(); report.vers++; }
        }
      }
      if (!meta.verAt) meta.verAt = Number(r && r.verAt) || 0;
      const put = await cloudPut(c, root + "/boards/" + id + ".json", Buffer.from(json, "utf-8"), "application/json; charset=utf-8", { verify: true });
      if (!put.ok) {
        /* 归档已经搬走、新内容却没写上去 = 云端这块板凭空消失。原地挪回去。 */
        if (archived) { try { await cloudMove(c, archived, root + "/boards/" + id + ".json"); } catch (e) { } }
        report.failed.push({ id, err: put.err || put.status });
        if (put.auth) { report.err = "auth"; break; }
        continue;
      }
      if (archived) { try { await pruneVersions(c, id); } catch (e) { } }
      report.bytes += bytes;
      let thumbBytes = 0;
      if (b.thumb && /^data:image\//.test(String(b.thumb))) {
        const mm = /^data:(image\/[a-z+]+);base64,(.*)$/i.exec(String(b.thumb));
        if (mm) {
          const tb = Buffer.from(mm[2], "base64");
          if (tb.length > 0 && tb.length < 2 * 1024 * 1024) {
            const ext = /jpeg|jpg/i.test(mm[1]) ? "jpg" : (/png/i.test(mm[1]) ? "png" : "jpg");
            const tp = await cloudPut(c, root + "/thumbs/" + id + "." + ext, tb, mm[1]);
            if (tp.ok) { thumbBytes = tb.length; report.bytes += thumbBytes; meta.thumb = "thumbs/" + id + "." + ext; }
          }
        }
      }
      if (!meta.thumb && r && r.thumb) meta.thumb = r.thumb;
      /* 这块板在回收站里还有一份（用户从回收站恢复过 / 又新建了同 id）→ 清掉旧的，
         否则同一块板云端存在两份，下次列目录会重复。DELETE 404 无害。 */
      if (dMap.has(id)) {
        const old = dMap.get(id) || {};
        await cloudDelete(c, root + "/deleted/boards/" + id + ".json");
        if (old.thumb) await cloudDelete(c, root + "/deleted/" + old.thumb);
        dMap.delete(id);
        deletedTouched = true;
      }
      report.up++;
      newList.push(Object.assign({ id, name: meta.name, updated: upd, cat: meta.cat, catName: meta.catName, bytes, thumb: meta.thumb || "", h: _h, verAt: meta.verAt || 0, dev: devTag() }));
    }

    /* 本地删掉的板 → 云端回收站。两道判据取并集：
       ① syncedIds —— 这台机器上传过的板；
       ② payload.dels —— 渲染端显式记录的"我刚删掉的 id"。
       为什么必须有 ②：从云端**下载**到本地再删掉的那块，本机从来没上传过
       ⇒ 不在 syncedIds 里 ⇒ 旧逻辑永远不会 MOVE ⇒ 云端 manifest 一直留着它
       ⇒ 画廊永久显示"☁ 未下载"（1.4.131 用户报的问题）。 */
    const syncedIds = new Set((c.syncedIds || []).map(String));
    const reqDel = new Set((Array.isArray(payload && payload.dels) ? payload.dels : []).map(String));
    const gone = [];
    for (const [id, r] of remoteMap) {
      if (localIds.has(id)) continue;
      if (!syncedIds.has(id) && !reqDel.has(id)) continue;         /* 从没同步过、也不是刚删的 → 不动 */
      gone.push(id);
    }
    const delOk = [];
    for (const id of gone) {
      const r = remoteMap.get(id) || {};
      const mv = await cloudMove(c, root + "/boards/" + id + ".json", root + "/deleted/boards/" + id + ".json");
      /* MOVE 报 404 = 源文件本来就不在（上次搬了一半 / 云端被手工删过）。
         这不算失败：目标区没有它、boards/ 也没有它，就是"已经不在画廊里了"，
         继续留在名单里只会让渲染端每次同步都白重试一次。 */
      const gone404 = !mv.ok && (mv.missing || mv.status === 404);
      if (!mv.ok && !gone404) { report.failed.push({ id, err: "move:" + (mv.err || mv.status) }); continue; }
      if (r.thumb) { await cloudMove(c, root + "/" + r.thumb, root + "/deleted/" + r.thumb.replace(/^thumbs\//, "thumbs/")); }
      dMap.set(id, { id, name: r.name || "", updated: r.updated || 0, cat: r.cat || "", catName: r.catName || "", bytes: r.bytes || 0, thumb: r.thumb || "", deletedAt: Date.now() });
      remoteMap.delete(id);
      report.moved++;
      delOk.push(id);
    }

    /* 分类表也备份（1.4.123）：板 json 里只有 cat id + catName 冗余，分类表在 localStorage，
       不跟着走的话新机器登录后所有板都会落到"未分类"。只在"本地确实有分类"时才写，
       防止本地还没加载完就上传一个空表把云端那份抹掉。 */
    let catsUp = 0;
    if (payload && Array.isArray(payload.cats) && payload.cats.length) {
      const cats = payload.cats
        .filter((x) => x && typeof x.id === "string" && x.id && typeof x.name === "string")
        /* 1.4.189：分类颜色一起上云（老客户端不认这个字段也不受影响，多一个 key 而已） */
        .map((x) => ({ id: String(x.id).slice(0, 40), name: (String(x.name).trim() || "未命名分类").slice(0, 40),
          color: /^#[0-9a-f]{6}$/i.test(String(x.color || "")) ? String(x.color).toLowerCase() : "" }));
      const body = JSON.stringify({ app: "zcl-whiteboard", kind: "cloud-cats", version: 1, savedAt: Date.now(), count: cats.length, cats });
      const old = await cloudGet(c, root + "/settings/cats.json");
      let same = false;
      if (old.ok && old.buf) {
        try { const o = JSON.parse(old.buf.toString("utf-8")) || {}; same = JSON.stringify(o.cats || []) === JSON.stringify(cats); } catch (e) { same = false; }
      }
      if (same) catsUp = cats.length;
      else {
        const put = await cloudPut(c, root + "/settings/cats.json", Buffer.from(body, "utf-8"), "application/json; charset=utf-8");
        if (put.ok) { catsUp = cats.length; report.bytes += Buffer.byteLength(body); }
        else report.failed.push({ id: "cats", err: put.err || put.status });
      }
    }
    report.cats = catsUp;

    /* 设置/偏好也备份（1.4.137）。白名单在渲染端决定（只收主题、笔具、版式、快捷键
       这类"跨设备有意义"的项），主进程不解释内容，只负责写和比。
       **不自动应用**：多台机器各改各的主题是常态，自动拉取会造成"我在公司设的亮色
       回家被暗色顶掉"。这里只存，恢复由用户点按钮触发。 */
    let prefsUp = false;
    if (payload && payload.prefs && typeof payload.prefs === "object") {
      const body = JSON.stringify({ app: "zcl-whiteboard", kind: "cloud-prefs", version: 1, savedAt: Date.now(), dev: devTag(), data: payload.prefs });
      const old = await cloudGet(c, root + "/settings/prefs.json");
      let same = false;
      if (old.ok && old.buf) {
        try {
          const o = JSON.parse(old.buf.toString("utf-8")) || {};
          same = JSON.stringify(o.data || {}) === JSON.stringify(payload.prefs);
        } catch (e) { same = false; }
      }
      if (same) prefsUp = true;
      else {
        const put = await cloudPut(c, root + "/settings/prefs.json", Buffer.from(body, "utf-8"), "application/json; charset=utf-8", { verify: true });
        if (put.ok) { prefsUp = true; report.bytes += Buffer.byteLength(body); }
        else report.failed.push({ id: "prefs", err: put.err || put.status });
      }
    }
    report.prefs = prefsUp;
    if (report.conflicts) { try { await pruneConflicts(c); } catch (e) { } }

    const man = { app: "zcl-whiteboard", kind: "cloud-backup", version: 1, savedAt: Date.now(), count: 0, boards: [] };
    /* ⚠ 不能只写"本次上传的板"：新机器上本地可能一块都没有，那样会把云端索引写成空的 —
       文件还在，但 list() 读不到、画廊看不到，等于"云端白板全消失"（孤儿文件）。
       所以远端"本地没有、且不该移进回收站"的条目必须原样保留在索引里。 */
    const kept = Array.from(remoteMap.values()).filter((r) => r && r.id && !localIds.has(String(r.id)));
    const finalList = newList.concat(kept);
    man.boards = finalList;
    man.count = finalList.length;
    await cloudPut(c, root + "/manifest.json", Buffer.from(JSON.stringify(man), "utf-8"), "application/json; charset=utf-8");
    /* 写完立刻把路径缓存全丢：刚上传的 manifest / cats 在缓存里还是旧 id（或"不存在"），
       不丢的话紧接着的画廊刷新会读到上一版，表现为"刚备份完云端板全没了"。 */
    _cloudWroteAt = Date.now();
    panCacheClear(); aliCacheClear(); quarkCacheClear();
    if (report.moved || deletedTouched) {
      const dman = { app: "zcl-whiteboard", kind: "cloud-trash", version: 1, savedAt: Date.now(), count: dMap.size, boards: Array.from(dMap.values()) };
      await cloudPut(c, root + "/deleted/manifest.json", Buffer.from(JSON.stringify(dman), "utf-8"), "application/json; charset=utf-8");
      /* 1.4.136：写完立刻清路径缓存并打上"刚写过"的时刻。
         不清的话紧接着的 cloud-list 会拿到这个路径"不存在"的旧缓存 —— 表现就是
         "刚删的板在回收站里找不到"，要等缓存过期（几分钟）才会自己出现。
         回收站清单体积小、变更频率低，多清一次缓存的代价可以忽略。 */
      _cloudWroteAt = Date.now();
      panCacheClear(); aliCacheClear(); quarkCacheClear();
      report.trashCount = dMap.size;
    }

    /* 记住"这台机器同步过哪些板"，下次才能区分"本地删了"和"从来没下载过"。
       1.4.131：已 MOVE 进回收站的 id 不再留在 syncedIds 里 —— 那张表只该记"当前还有的板"，
       否则删一次就留一条墓碑，越攒越多，而且下次同步还会走一遍无意义的 gone 判据。 */
    const _aliveSynced = [...syncedIds].filter((id) => !delOk.includes(id));
    const nextSynced = Array.from(new Set([..._aliveSynced, ...localIds]));
    const rep = {
      up: report.up, skipped: report.skipped, same: report.same || 0, moved: report.moved, delOk,
      cats: catsUp || 0, bytes: report.bytes, failed: report.failed.slice(0, 20),
      vers: report.vers || 0, quotaSkipped: report.quotaSkipped || 0, quota: report.quota || null,
      conflicts: report.conflicts || 0, conflictIds: report.conflictIds || [], prefs: !!prefsUp,
      ms: Date.now() - t0, at: Date.now()
    };
    /* 1.4.125：一整轮同步里收下的 Set-Cookie 在这里落盘一次（每请求都写盘没必要） */
    if (String(c.channel || "") === "quark") { try { quarkCookieFlush(); } catch (e) { } }
    cloudSaveCfg({ syncedIds: nextSynced, lastSyncAt: Date.now(), lastSync: rep });
    return Object.assign({ ok: true }, rep);
  } catch (e) {
    return { ok: false, err: String((e && e.message) || e) };
  } finally {
    _cloudSyncing = false;
  }
});

/* 列云端：boards（画廊要显示的）+ deleted（云端回收站） */
ipcMain.handle("cloud-list", async () => {
  const c = cloudCfg();
  if (!cloudConnectedOk(c)) return { ok: false, err: "not-connected" };
  const root = CLOUD_DIR;
  const readMan = async (rel) => {
    const r = await cloudGet(c, rel);
    if (r.auth) return { auth: true };
    /* ★ 1.4.165：404 是"确实没有"，其它失败是"读不到" —— 不能都当空清单，
       否则画廊会把"网络抽了一下"显示成"云端一块都没有"。 */
    if (r.missing) return { boards: [], missing: true };
    if (!r.ok || !r.buf) return { boards: [], err: r.err || ("HTTP " + (r.status || 0)) };
    try { return JSON.parse(r.buf.toString("utf-8")) || { boards: [] }; } catch (e) { return { boards: [], err: "parse" }; }
  };
  let m = await readMan(root + "/manifest.json");
  if (m.auth) return { ok: false, err: "auth" };
  if (m.err) return { ok: false, err: "read-manifest:" + m.err };
  /* 刚备份完的几秒里，123 云端的新 obj 还查不到（写入-可见有延迟，缓存里也可能还留着旧 id），
     直接读会得到"云端一块都没有" —— 症状就是"点了备份，画廊里云端板/分类全没了"。
     只在这个时间窗内退避重读，平时不多花请求。 */
  if (!(m.boards || []).length && Date.now() - _cloudWroteAt < 60000) {
    for (const wait of [300, 700, 1500]) {
      await new Promise((z) => setTimeout(z, wait));
      panCacheClear(); aliCacheClear(); quarkCacheClear();
      m = await readMan(root + "/manifest.json");
      if (m.auth) return { ok: false, err: "auth" };
      if ((m.boards || []).length) break;
    }
  }
  /* 1.4.165：清单 ∪ 目录。清单被别的设备覆盖过（或旧版安卓在读取失败时写过空清单）时，
     板文件还在 boards/ 里、索引却没了 —— 画廊会永远看不到它们。这里补回来。
     名字先用 id 前缀占位，真正下载下来后用的是板内的真名。 */
  try {
    const have = new Set((m.boards || []).map((b) => String((b && b.id) || "")));
    const lb = await cloudList(c, root + "/boards");
    if (lb && lb.ok) {
      for (const it of (lb.items || [])) {
        if (!it || it.isDir) continue;
        const mm = /^(.+)\.json$/i.exec(String(it.name || ""));
        if (!mm || have.has(mm[1])) continue;
        have.add(mm[1]);
        const t = Number(it.mtime) || 0;
        const d = t ? new Date(t) : null;
        const p2 = (n) => (n < 10 ? "0" : "") + n;
        const nm = (d && !isNaN(d.getTime()))
          ? "云端备份 · " + (d.getMonth() + 1) + "-" + p2(d.getDate()) + " " + p2(d.getHours()) + ":" + p2(d.getMinutes())
          : "云端备份 " + mm[1].slice(0, 6);
        (m.boards = m.boards || []).push({
          id: mm[1], name: nm, updated: t,
          bytes: Number(it.size) || 0, thumb: "", orphan: 1
        });
      }
    }
  } catch (e) { }
  /* 1.4.136：回收站清单**不加**退避重读。用户确认"回收站本身没 bug"，
     而在这里加 300/700/1500 的重试会让"回收站确实是空的"这个常见情况
     多等 2.5 秒才出结果 —— 用慢换一个不存在的缺陷，不划算。 */
  const d = await readMan(root + "/deleted/manifest.json");
  /* 缩略图取成 dataURL（画廊要直接显示，渲染进程拿不到 WebDAV 凭据） */
  const withThumb = async (list) => {
    const out = [];
    for (const b of (list || []).slice(0, 400)) {
      const o = Object.assign({}, b);
      if (b.thumb) {
        /* 缩略图按 "路径|updated" 缓存：一块 10KB 的图，123 那边取一次要两条请求
           （download_info + 真身）。画廊每 2 分钟刷一次，不缓存等于每次白跑几十次请求。 */
        const ck = root + "/" + b.thumb + "|" + (b.updated || 0);
        if (PAN_THUMB.has(ck)) { o.thumbData = PAN_THUMB.get(ck); out.push(o); continue; }
        const t = await cloudGet(c, root + "/" + b.thumb);
        if (t.ok && t.buf && t.buf.length < 2 * 1024 * 1024) {
          const mime = /\.png$/i.test(b.thumb) ? "image/png" : "image/jpeg";
          o.thumbData = "data:" + mime + ";base64," + t.buf.toString("base64");
          PAN_THUMB.set(ck, o.thumbData);
        }
      }
      out.push(o);
    }
    return out;
  };
  /* 画廊只要元数据 + 缩略图，一次最多 400 块（真库 24 块量级，绰绰有余） */
  /* 分类表一起带回去：渲染进程据此复原 S.cats（新机器登录后分类不能丢）。
     同样受写入可见延迟影响 → 刚写完的一次读不到就再等 600ms 重读一次。 */
  let cj = await readMan(root + "/settings/cats.json");
  if ((!cj || !Array.isArray(cj.cats) || !cj.cats.length) && Date.now() - _cloudWroteAt < 60000) {
    await new Promise((z) => setTimeout(z, 600));
    panCacheClear(); aliCacheClear(); quarkCacheClear();
    cj = await readMan(root + "/settings/cats.json");
  }
  const cats = Array.isArray(cj && cj.cats)
    ? cj.cats.filter((x) => x && typeof x.id === "string" && x.id && typeof x.name === "string")
      .map((x) => ({ id: x.id, name: x.name, color: /^#[0-9a-f]{6}$/i.test(String(x.color || "")) ? String(x.color).toLowerCase() : "" }))
    : [];
  /* 1.4.137：云端设置一起带回（几 KB）。**只回传、不自动应用** ——
     是否写回本机由用户在面板上点"恢复"决定，理由见 cloud-sync 里的注释。 */
  const pj = await readMan(root + "/settings/prefs.json");
  const prefs = (pj && pj.data && typeof pj.data === "object")
    ? { savedAt: Number(pj.savedAt) || 0, dev: String(pj.dev || ""), keys: Object.keys(pj.data).length, data: pj.data }
    : null;
  return { ok: true, boards: await withThumb(m.boards), trash: await withThumb(d.boards), cats, prefs };
});

/* 按需下载一块板（点击打开时才调，绝不自动批量下载） */
ipcMain.handle("cloud-fetch", async (evt, req) => {
  const c = cloudCfg();
  if (!cloudConnectedOk(c)) return { ok: false, err: "not-connected" };
  const id = String((req && req.id) || "");
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return { ok: false, err: "bad-id" };
  const trash = !!(req && req.trash);
  /* 1.4.137：取历史版本 / 冲突副本。
     版本文件名是"被覆盖那一版的 updated"毫秒时间戳，只允许这个形状 ——
     不接受任意路径，避免渲染进程把 rel 拼成 ../../ 去读别的东西。 */
  const ver = String((req && req.ver) || "");
  const cfl = String((req && req.conflict) || "");
  let rel;
  if (ver) {
    if (!/^\d{1,16}\.json$/.test(ver)) return { ok: false, err: "bad-ver" };
    rel = CLOUD_DIR + "/versions/" + id + "/" + ver;
  } else if (cfl) {
    if (!/^[a-zA-Z0-9_-]{1,80}__[^/\\]{1,80}__\d{8}-\d{4}\.json$/.test(cfl)) return { ok: false, err: "bad-conflict" };
    rel = CLOUD_DIR + "/conflicts/" + cfl;
  } else {
    rel = CLOUD_DIR + "/" + (trash ? "deleted/boards/" : "boards/") + id + ".json";
  }
  const r = await cloudGet(c, rel);
  if (r.auth) return { ok: false, err: "auth" };
  if (r.missing) return { ok: false, err: "missing" };
  if (!r.ok) return { ok: false, err: r.err || ("HTTP " + r.status) };
  return { ok: true, id, json: r.buf.toString("utf-8"), bytes: r.buf.length, trash, ver: ver || "", conflict: cfl || "" };
});

/* 1.4.137：某块板的历史版本列表（新 → 旧）。
   目录不存在不是错误 —— 那是"这块板还没产生过版本"，画廊照常显示"暂无历史版本"。 */
ipcMain.handle("cloud-versions", async (evt, req) => {
  const c = cloudCfg();
  if (!cloudConnectedOk(c)) return { ok: false, err: "not-connected" };
  const id = String((req && req.id) || "");
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return { ok: false, err: "bad-id" };
  const l = await cloudList(c, CLOUD_DIR + "/versions/" + id);
  if (l.auth) return { ok: false, err: "auth" };
  if (!l.ok) return { ok: true, id, items: [] };
  const items = (l.items || [])
    .filter((x) => x && !x.isDir && /^\d{1,16}\.json$/.test(String(x.name || "")))
    .map((x) => ({
      name: String(x.name), size: Number(x.size) || 0, mtime: Number(x.mtime) || 0,
      ts: Number(String(x.name).replace(/\.json$/, "")) || Number(x.mtime) || 0
    }))
    .sort((a, b) => b.ts - a.ts);
  return { ok: true, id, items };
});

/* 1.4.137：把渲染端给的板内容直接写进版本目录（不进 boards/）。
   唯一用途是"回滚前自保"：本地这份可能还没同步过，回滚会把它覆盖掉，
   先存一份历史，用户后悔了还能找回来。 */
ipcMain.handle("cloud-snapshot", async (evt, req) => {
  const c = cloudCfg();
  if (!cloudConnectedOk(c)) return { ok: false, err: "not-connected" };
  const id = String((req && req.id) || "");
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return { ok: false, err: "bad-id" };
  const json = String((req && req.json) || "");
  if (!json || json.length > 200 * 1024 * 1024) return { ok: false, err: "bad-json" };
  const vdir = CLOUD_DIR + "/versions/" + id;
  await cloudMkdirs(c, vdir);
  const name = Date.now() + ".json";
  const put = await cloudPut(c, vdir + "/" + name, Buffer.from(json, "utf-8"), "application/json; charset=utf-8", { verify: true });
  if (!put.ok) return { ok: false, err: put.err || put.status };
  /* 多留一格：刚存进来的这份不能被"保留 8 份"顺带删掉 */
  try { await pruneVersions(c, id, VER_KEEP + 1); } catch (e) { }
  return { ok: true, name };
});

/* 冲突副本：多设备同时改、云端那份被保留时，本地这份被另存到这里。
   文件名 <id>__<板名>__<YYYYMMDD-HHmm>.json —— 板名放在里面，用户在网盘网页端
   也能一眼认出是哪块板。 */
ipcMain.handle("cloud-conflicts", async () => {
  const c = cloudCfg();
  if (!cloudConnectedOk(c)) return { ok: false, err: "not-connected" };
  const l = await cloudList(c, CLOUD_DIR + "/conflicts");
  if (l.auth) return { ok: false, err: "auth" };
  if (!l.ok) return { ok: true, items: [] };
  const items = (l.items || [])
    .filter((x) => x && !x.isDir && /\.json$/i.test(String(x.name || "")))
    .map((x) => {
      const nm = String(x.name);
      const m = /^([a-zA-Z0-9_-]+)__(.+)__(\d{8}-\d{4})\.json$/.exec(nm);
      return {
        name: nm, size: Number(x.size) || 0, mtime: Number(x.mtime) || 0,
        id: m ? m[1] : "", board: m ? m[2] : nm, at: m ? m[3] : ""
      };
    })
    .sort((a, b) => (Number(b.mtime) || 0) - (Number(a.mtime) || 0));
  return { ok: true, items };
});

/* 云端回收站：恢复一块板回 boards/（文件 + 缩略图 + 两边索引一起搬） */
ipcMain.handle("cloud-restore", async (evt, req) => {
  const c = cloudCfg();
  if (!cloudConnectedOk(c)) return { ok: false, err: "not-connected" };
  const id = String((req && req.id) || "");
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return { ok: false, err: "bad-id" };
  const r = await cloudMoveBetween(c, id, false);
  return r.ok ? { ok: true, id } : r;
});

/* 手动把一块云端板丢进回收站（"从云端移走"用，本质是 MOVE 不是 DELETE） */
ipcMain.handle("cloud-trash-one", async (evt, req) => {
  const c = cloudCfg();
  if (!cloudConnectedOk(c)) return { ok: false, err: "not-connected" };
  const id = String((req && req.id) || "");
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) return { ok: false, err: "bad-id" };
  const r = await cloudMoveBetween(c, id, true);
  return r.ok ? { ok: true, id } : r;
});

/* ══════════════ 1.4.89 关闭按钮 = 收进托盘（不退出软件） ══════════════
   用户在平板上写字时点 X 往往只是想"把它挪开"，而直接退出 = 误触一次就可能丢掉刚写的东西。
   现在：X → win.hide()，托盘图标常驻；托盘左键/双击恢复，右键菜单里才有"退出"。
   · 真正退出统一走 app.quit()：托盘菜单、系统关机（before-quit / session-end）都会把
     quitForReal 置 true，close 才放行 —— 否则就是"永远退不掉的僵尸进程"。
   · 托盘建不出来（图标缺失 / 系统限制）时退回原生 minimize()，至少还能从任务栏找回。
   · 回归脚本用 proc.kill() 结束进程，不经过 close，所以整套用例不受影响。 */
let tray = null, trayHintShown = false, quitForReal = false;

function trayImage() {
  try {
    const p = path.join(__dirname, "icon.png");
    if (!fs.existsSync(p)) return null;
    const img = nativeImage.createFromPath(p);
    if (!img || img.isEmpty()) return null;
    /* 32×32：Windows 托盘按 SM_CXSMICON 取（100% = 16、150% = 24），给大会自动缩，给 16 会糊 */
    return img.resize({ width: 32, height: 32, quality: "best" });
  } catch (e) { return null; }
}

function showMainWin() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  try { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } catch (e) { }
}

function hideToTray() {
  if (!win || win.isDestroyed()) return false;
  try { win.hide(); } catch (e) { return false; }
  /* 1.4.136：点 X 在用户认知里就是"我关掉软件了"，但这里只是 hide 到托盘、
     进程没退 —— before-quit 根本不会触发，"关闭软件时备份"就永远等不到。
     所以这里也发一次同样的通知：不拦、不等、不阻塞隐藏，页面自己跑去备份。
     （回执进来时 _quitBkTried 是 false，那个 handler 会直接 return，不会误退出。） */
  if (quitBackupWanted()) {
    _lastQuitBkAt = Date.now();        /* 去重：随后右键"退出"不会再跑一遍 */
    try { win.webContents.send("cloud:quit-backup"); } catch (e) { }
  }
  /* 只提示第一次：第二次点 X 用户已经知道它去哪了 */
  if (tray && !trayHintShown) {
    trayHintShown = true;
    try {
      tray.displayBalloon({
        title: "ZCL 白板还在后台运行",
        content: "关闭按钮只是把窗口收起。要重新打开：点任务栏右下角的托盘图标；要真正退出：右键它 → 退出。"
      });
    } catch (e) { }
  }
  return true;
}

/* ══════════ 真退出（1.4.89）══════════
   坑（本轮实测）：窗口一隐藏，Chromium 就把渲染进程冻住、不跑任务。
   此时直接 app.quit() → Electron 等渲染进程执行 beforeunload → 永远等不到
   ⇒ 进程活着、窗口没了、退不掉（只能进任务管理器杀）。取证见 `_audit/quitfreeze.js`。
   修法：先用 executeJavaScript 叫醒它并等 saveAll 真正写完（它返回 Promise，这里会 await），
   600ms 内没回应就 win.destroy() 强拆，无论哪条路最后都 app.quit()。
   ⚠ 强拆丢掉的只是 beforeunload 那份"崩溃恢复快照"——它在 will-quit 里本来就会被删
     （正常退出 = 内容早已由 1.5s 防抖的 saveAll 写进 IDB），所以不会丢用户内容。 */
let _quitting = false;
/* ══════════ 1.4.156：托盘退出不备份的真根因 ══════════
   旧实现的 hard() 是**先 `w.destroy()` 再 `app.quit()`**。等 before-quit 跑起来，
   getAllWindows() 已经是空数组 ⇒ 直接走 go() 退出，"关闭软件时备份"一次都没发出去。
   用户看到的正是"只能右键托盘退出，而且它并没自动备份"。
   新顺序：flush 内容 → app.quit()（让 before-quit 拿到**活着的**窗口去发备份通知）
   → 页面回执 → 自然退出。destroy() 只留作超时兜底，而且要比备份超时（9s）等得更久。 */
function quitApp() {
  if (_quitting) return;
  _quitting = true;
  quitForReal = true;                 /* 先放行 close，后面 app.quit() 才关得掉窗口 */
  const w = (win && !win.isDestroyed()) ? win : null;

  const hardQuit = () => {
    try { if (w && !w.isDestroyed()) w.destroy(); } catch (e) { }
    try { app.quit(); } catch (e) { }
  };

  if (!w) { try { app.quit(); } catch (e) { } return; }

  const wantsBk = quitBackupWanted(false);
  let done = false;
  const go = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    /* 千万不要在这里 destroy：窗口一没，before-quit 就找不到页面发通知了 */
    try { app.quit(); } catch (e) { }
    /* 兜底：走备份路径时 before-quit 有 9s 超时，这里留 13s；无备份 2.5s 足够 */
    setTimeout(hardQuit, wantsBk ? 13000 : 2500);
  };
  /* 2.5s 拿不到 saveAll 的回应（渲染进程可能被冻住）就照样往下走 */
  const timer = setTimeout(go, 2500);
  try {
    w.webContents.executeJavaScript("(window.saveAll?window.saveAll(true):0)", true)
      .then(go, go);
  } catch (e) { go(); }
}

/* ══════════ 1.4.156：托盘菜单从"两项"扩成一张能用的表 ══════════
   原来只有"打开白板 / 退出"。用户的原话是"右键跳出的菜单内容和功能太少了，
   加一些，并加个按云端同步并关闭"。
   · 上次备份时间放在菜单里（禁用项）—— 用户要不要退出前备份，取决于这一行；
   · 没配云盘时那两项**置灰**而不是隐藏：隐藏会让人以为软件不支持；
   · "云端同步并关闭"= 强制跑一次增量同步 → 成功后退出，失败**不退出**并弹气泡，
     否则用户会以为备份好了、其实板子还在本机。 */
let _trayBkQuit = false;

function lastBackupText() {
  if (!_lastQuitBkAt) return "上次备份：本次运行还没备份过";
  const d = new Date(_lastQuitBkAt);
  const p = (n) => String(n).padStart(2, "0");
  return "上次备份：" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
    " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

function trayMenu() {
  const cloudReady = cloudConfigured();
  return Menu.buildFromTemplate([
    { label: "打开 ZCL 白板", click: showMainWin },
    { type: "separator" },
    { label: lastBackupText(), enabled: false },
    { label: "立即备份到云端", enabled: cloudReady, click: () => trayCloudBackup(false) },
    { label: "云端同步并关闭", enabled: cloudReady, click: () => trayCloudBackup(true) },
    { type: "separator" },
    { label: "退出 ZCL 白板", click: () => quitApp() },
  ]);
}

function refreshTrayMenu() {
  if (!tray) return;
  try { tray.setContextMenu(trayMenu()); } catch (e) { }
}

function trayCloudBackup(andQuit) {
  const w = (win && !win.isDestroyed()) ? win : null;
  if (!w) return;
  if (!cloudConfigured()) {
    try {
      if (tray) tray.displayBalloon({
        title: "还没配置云端备份",
        content: "先在白板右上角的头像（或画廊右上角的云图标）里绑定一个网盘，再用这个菜单项。"
      });
    } catch (e) { }
    return;
  }
  _trayBkQuit = !!andQuit;
  /* 窗口可能正藏在托盘里（渲染进程被冻）。先叫醒再发，否则 send 出去的没人收。 */
  try { if (win.isMinimized()) win.restore(); } catch (e) { }
  try { w.webContents.send("cloud:tray-backup", { quit: !!andQuit }); }
  catch (e) { if (andQuit) quitApp(); }
}

ipcMain.on("cloud:tray-backup-done", (evt, res) => {
  const ok = !res || res.ok !== false;
  const wantQuit = _trayBkQuit;
  _trayBkQuit = false;
  _lastQuitBkAt = Date.now();
  refreshTrayMenu();
  if (wantQuit) {
    if (ok) { quitApp(); return; }
    /* 失败就不退：静默退出等于骗用户"备份好了" */
    try {
      if (tray) tray.displayBalloon({
        title: "云端同步失败，软件没有退出",
        content: (res && res.err) ? String(res.err).slice(0, 120) : "检查网络或重新登录网盘后再试一次。"
      });
    } catch (e) { }
    return;
  }
  try {
    if (tray) tray.displayBalloon({
      title: ok ? "已备份到云端" : "备份失败",
      content: ok ? lastBackupText() : ((res && res.err) ? String(res.err).slice(0, 120) : "检查网络或登录状态。")
    });
  } catch (e) { }
});

function ensureTray() {
  if (tray) return tray;
  if (process.platform !== "win32") return null;
  const img = trayImage();
  if (!img) return null;
  try { tray = new Tray(img); } catch (e) { tray = null; return null; }
  try {
    tray.setToolTip("ZCL 白板");
    tray.setContextMenu(trayMenu());
    tray.on("click", showMainWin);
    tray.on("double-click", showMainWin);
  } catch (e) { console.error("tray menu:", e && e.message); }
  return tray;
}

/* 回归专用钩子（只在带 --remote-debugging-port 的会话里注册）：
   "点 X 不退出"和"托盘退出真的退出"是主进程行为，渲染层没法用鼠标点标题栏去验，
   所以给 check-close 一对显式触发器。正常双击启动时这两个 handler 根本不存在。 */
const _IS_TEST = process.argv.slice(1).some(a => /^--remote-debugging-port/.test(a));
if (_IS_TEST) {
  ipcMain.handle("wb-test-close", () => {
    if (!win || win.isDestroyed()) return { err: "no-win" };
    let threw = "";
    try { win.close(); } catch (e) { threw = String(e && e.message); }
    return { quitForReal, visible: win.isVisible(), tray: !!tray, threw };
  });
  ipcMain.handle("wb-test-show", () => {
    showMainWin();
    return { visible: !!(win && !win.isDestroyed() && win.isVisible()) };
  });
  /* 只读状态：check-close 用它断言"点应用内那个红色 × 之后窗口什么都没发生"
     （红色 × 自 1.4.90 起是纯装饰，不绑任何事件） */
  ipcMain.handle("wb-test-state", () => ({
    visible: !!(win && !win.isDestroyed() && win.isVisible()),
    minimized: !!(win && !win.isDestroyed() && win.isMinimized()),
    tray: !!tray,
    quitForReal
  }));
  ipcMain.handle("wb-test-quit", () => { setTimeout(() => quitApp(), 30); return { ok: true }; });
}

function createWindow() {
  /* 自动化回归静默模式（1.4.31）：
     回归脚本一律带 --remote-debugging-port。以前窗口照常显示 → 每套用例启动都把白板
     拽到前台抢焦点，既打扰用户，也让 check-ink 这类"单帧阻塞"性能断言在别的前台负载下
     假 FAIL。现在：检测到 CDP 就让窗口"全透明 + 不激活 + 不进任务栏"，屏幕上不会冒出任何东西；
     想边跑边看窗口：加 --wb-show。（正常双击启动完全不受影响。） */
  const _argv0 = process.argv.slice(1);
  const _cdp = _argv0.some(a => /^--remote-debugging-port/.test(a));
  const _quiet = _cdp && _argv0.indexOf("--wb-show") < 0;
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    /* 1.4.126：底色跟着皮肤走。窗口在首帧前露出的就是这一块 ——
       浅色皮肤时代是 #f3f3f0，现在是夜底色，否则启动瞬间会闪一下白。 */
    backgroundColor: "#0b1322",
    autoHideMenuBar: true,
    /* 1.4.129：Windows 原生标题条不再单独占一行。
       原来它是一条白色标题栏（写着 ZCL Whiteboard + 最小化/最大化/关闭），
       压在我们自己的顶栏上方：应用名重复出现一次，暗色主题下还多出一条白带。
       改成 titleBarStyle:"hidden" + titleBarOverlay（Windows Controls Overlay）——
       内容延伸到标题栏区域，原生三个按钮浮在应用内容之上，拖动/贴边/双击最大化
       仍是系统行为。顶栏右侧的留白由页面按 navigator.windowControlsOverlay 实测写入
       （见 Whiteboard.html 的 --wco-r），其它平台保持原样。 */
    ...(process.platform === "win32" ? {
      titleBarStyle: "hidden",
      titleBarOverlay: { color: "#00000000", symbolColor: "#c8d6ea", height: 46 }
    } : {}),
    /* 1.4.111：先不显示，等首帧（启动屏）画好再 show。
       原来 show:true ⇒ 窗口先露出 backgroundColor 的纯色块，等这一大坨内联脚本
       解析完启动屏才出现，用户看到的是"灰白一片 → 突然冒出启动屏"。
       见下方 ready-to-show 分支（带 1.6s 兜底，绝不会把窗口永久藏起来）。 */
    show: false,
    icon: path.join(__dirname, "icon.png"),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      backgroundThrottling: !_quiet,
      preload: path.join(__dirname, "preload.js")
    }
  });
  if (_quiet) {
    /* 不能只 show:false —— 完全隐藏的窗口不产出 BeginFrame，rAF 一帧都不跑，
       check-ink 的"帧间隔"统计会变成 0 帧空过（假绿）。这里让窗口"可见但全透明、
       不激活、不进任务栏"：合成器照常按 vsync 出帧，用户屏幕上什么都不会冒出来。 */
    try { win.setSkipTaskbar(true); } catch (e) { }
    try { win.setFocusable(false); } catch (e) { }
    const _qshow = () => { try { win.setOpacity(0); win.showInactive(); } catch (e) { } };
    win.once("ready-to-show", _qshow);
  } else {
    /* 正常启动：首帧就绪再露面 —— 那一刻启动屏已经在画面里，用户第一眼就是它，
       不会先看到一屏纯色。1.6s 兜底：任何一次首帧异常都不许把窗口永久藏起来。 */
    let _shown = false;
    const _showOnce = () => { if (_shown) return; _shown = true; try { win.show(); } catch (e) { } };
    try { win.once("ready-to-show", _showOnce); } catch (e) { }
    setTimeout(_showOnce, 1600);
  }
  /* 首次引导的开关（1.4.30）：
     · 正式启动：按 localStorage 决定弹不弹；
     · 带 --remote-debugging-port（也就是自动化回归）：不弹 —— 全屏遮罩会拦住
       win.mouse.click 一类的真鼠标用例，30 多个用例会集体假 FAIL；
     · 带 --wb-welcome：强制弹，专供"首次引导"自己的回归用例验证首启行为。 */
  const _argv = process.argv.slice(1);
  const _forcedWelcome = _argv.indexOf("--wb-welcome") >= 0;
  const _devSession = _argv.some(a => /^--remote-debugging-port/.test(a));
  const _welcomeMode = _forcedWelcome ? "force" : (_devSession ? "off" : "auto");
  win.loadFile(path.join(__dirname, "Whiteboard.html"), { query: { welcome: _welcomeMode } });
  /* 启动参数导入：渲染进程索取初始导入数据。
     注意：这条 handle 现在在模块加载时注册一次（见文件末尾），不能再放在 createWindow 里 ——
     activate 重建窗口会重复注册，监听器只增不减。 */
  
  /* 防拖拽文件导航：SVG/图片等拖入窗口时阻止 Electron 默认"打开文件"行为，交给页面 drop 处理 */
  win.webContents.on("will-navigate", (evt, url) => {
    if (url !== win.webContents.getURL()) evt.preventDefault();
  });
  win.on("closed", () => { win = null; });
  /* ===== 1.4.89 关闭按钮 = 收进托盘 =====
     · 真退出（托盘菜单 / 系统关机 / 崩溃重建）走 quitForReal，不拦；
     · 托盘先建后藏：建不出来就退回原生最小化，绝不出现"藏了但找不回来"；
     · 回归脚本一律 proc.kill()，不经过这条路径。 */
  win.on("close", (e) => {
    if (quitForReal) return;
    if (ensureTray() && hideToTray()) { e.preventDefault(); return; }
    try { e.preventDefault(); win.minimize(); } catch (e2) { }
  });
  /* Windows 注销/关机：系统不会再给我们"确认"的机会，必须直接放行 */
  win.on("session-end", () => { quitForReal = true; });
  /* ===== 1.4.70：全屏状态回传 =====
     状态可能不是我们主动改的（Windows 的 Win+↑、任务视图、驱动快捷键都能让窗口进出全屏），
     所以以 `enter/leave-full-screen` 事件为唯一权威，反过来通知页面更新按钮，
     绝不让页面自己记账（否则按钮状态会和真实窗口状态分叉）。
     ⚠ F11 故意【不】在这里用 `before-input-event` 拦：实测窗口不可聚焦时（回归的静默
     模式）收不到该事件，而页面的 keydown 能收到。F11 统一由页面处理，避免两处都响应
     导致"按一次切两次、净效果为零"。 */
  try {
    win.on("enter-full-screen", () => { try { win.webContents.send("win-fullscreen-changed", true); } catch (e) { } });
    win.on("leave-full-screen", () => { try { win.webContents.send("win-fullscreen-changed", false); } catch (e) { } });
  } catch (e) { }
  /* 渲染进程崩溃/卡死：保留磁盘快照，下次启动提示恢复 */
  win.webContents.on("render-process-gone", (evt, details) => {
    console.error("render process gone:", details && details.reason);
  });
  /* 页面加载完成后：通知渲染进程是否有可恢复的快照 */
  win.webContents.on("did-finish-load", () => {
    try {
      if (!autosavePath) initAutosavePath();
      if (fs.existsSync(autosavePath)) {
        const d = JSON.parse(fs.readFileSync(autosavePath, "utf-8"));
        win.webContents.send("autosave-available", d);
      }
    } catch (e) { console.error("autosave read:", e.message); }
    /* 1.4.65：双击文件启动 → 页面就绪后把存档交给渲染进程。
       延一拍是因为渲染端要先 loadBoard/建 DOM；渲染端自己还有就绪重试兜底。 */
    if (_pendingBoard) {
      const p = _pendingBoard;
      setTimeout(() => { if (deliverBoardFile(p)) _pendingBoard = ""; }, 400);
    }
  });
}

/* 官方墨迹分析引擎桥（高级）：检测 InkAnalyzerHelper.exe（用户自行编译放入 app 目录），
   渲染进程 window.inkBridge 存在时，美化手写将优先调用 Windows 官方 InkAnalyzer。
   1.4.67：三处改进 ——
     ① 每次都带 `ms`（实测冷启动 ~650ms，是 .NET 单文件自解压的固定成本，不是卡死）；
     ② stdin 写入包 try/catch：helper 若提前退出，`child.stdin` 可能是 null，
        旧写法 `execFile(...).stdin?.end()` 在那种情况下会静默丢请求、然后干等 30s 超时；
     ③ `maxBuffer` 提到 16MB（一个满屏字迹的 words+shapes 可能上百 KB，默认 1MB 在极端板上会截断）。 */
const helperExe = path.join(__dirname, "InkAnalyzerHelper.exe");
const hasHelper = () => process.platform === "win32" && fs.existsSync(helperExe);

/* ══════════ 1.4.74：官方墨迹引擎的「进程池 + 结果缓存 + 指标」 ══════════
   为什么要动它（全部实测，不是估的）：
     · helper 是自包含 .NET 单文件（97MB），**每次调用新起进程** = 366~378ms；
     · 它只接受「读一次 JSON → 算 → 退出」，没有循环协议（喂两行 JSON 直接报错），
       仓库里也没有它的 .cs 源码、本机禁止编译 → **真正的常驻服务改不了**；
     · 但把进程**提前起好挂着等 stdin**，请求来了直接写，实测 366ms → 240ms
       （省掉自解压 + 宿主启动约 130ms；剩下的 240ms 是进程内 JIT 与 WinRT 激活，省不掉）。
   所以能做到的最好方案是两层：
     ① 预启动池：空闲时挂着 N 个进程，用完一个立刻补一个；空闲 90s 或退出时回收。
     ② 按 payload 的结果缓存：撤销/重做、重复美化、同一批笔画再选一次 → 0ms。
   再往上就只剩"我们自己的几何识别"（在渲染层，常见形状根本不进这里，见 fastShapeOf）。
   ⚠ 池化必须是**可失败降级**的：起不来 / 写不进 / 读到坏 JSON，一律退回原来的
     execFile 单次调用，绝不能让"优化"把功能弄坏。 */
const INK_POOL_MAX = 1;            /* 同时挂着的空闲进程上限（实测每个 ~31MB，挂 1 个够用） */
const INK_POOL_IDLE_MS = 180000;   /* 空闲这么久就回收：3 分钟没用引擎说明这会儿用不上它 */
const INK_CACHE_MAX = 48;          /* 结果缓存条数（一条就是一次完整笔画集合） */
let _inkIdle = [];                 /* 空闲池：[{ proc, born, timer, dead }] */
let _inkPoolOff = false;           /* 池连续失败 → 关掉，退回单次调用 */
let _inkPoolFails = 0;
const _inkCache = new Map();       /* payload 字符串 → 结果对象 */
const _inkStats = { calls: 0, poolHits: 0, coldStarts: 0, cacheHits: 0, fails: 0, lastMs: 0, sumMs: 0, maxMs: 0 };

function inkCacheGet(k) {
  if (!_inkCache.has(k)) return null;
  const v = _inkCache.get(k);
  _inkCache.delete(k); _inkCache.set(k, v);      /* LRU：命中置新 */
  return v;
}
function inkCachePut(k, v) {
  _inkCache.set(k, v);
  while (_inkCache.size > INK_CACHE_MAX) _inkCache.delete(_inkCache.keys().next().value);
}
function inkKillSlot(slot) {
  if (!slot) return;
  slot.dead = true;
  try { if (slot.timer) clearTimeout(slot.timer); } catch (e) { }
  try { slot.proc.kill(); } catch (e) { }
  const i = _inkIdle.indexOf(slot);
  if (i >= 0) _inkIdle.splice(i, 1);
}
function inkSpawnIdle() {
  if (_inkPoolOff || !hasHelper()) return null;
  let child;
  try {
    child = spawn(helperExe, [], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  } catch (e) { _inkPoolOff = true; return null; }
  const slot = { proc: child, born: Date.now(), timer: null, dead: false };
  child.on("error", () => { slot.dead = true; inkKillSlot(slot); });
  child.on("exit", () => { slot.dead = true; const i = _inkIdle.indexOf(slot); if (i >= 0) _inkIdle.splice(i, 1); });
  child.stdout.on("data", () => { });   /* 空闲期没有输出；挂个监听防止管道背压卡住 */
  child.stderr.on("data", () => { });
  slot.timer = setTimeout(() => inkKillSlot(slot), INK_POOL_IDLE_MS);
  if (slot.timer.unref) slot.timer.unref();
  _inkIdle.push(slot);
  return slot;
}
function inkPrewarm() {
  while (!_inkPoolOff && _inkIdle.length < INK_POOL_MAX) {
    if (!inkSpawnIdle()) break;
  }
}
/* 取【最老】的空闲槽（先进先出）。
   ⚠ 必须取最老的、而且**取完才补位**：新起的进程还在自解压，此时给它写请求
   等于把"预启动"的收益全部作废（实测 366ms 一点没省）。这个顺序错了会看起来
   "池化完全无效"，是这里最容易踩的坑。 */
function inkTakeSlot() {
  while (_inkIdle.length) {
    const slot = _inkIdle.shift();
    if (slot && !slot.dead) { try { if (slot.timer) clearTimeout(slot.timer); } catch (e) { } return slot; }
  }
  return null;
}
/* 在已起好的槽里跑一次请求；成功 resolve 结果，失败 resolve null（由调用方降级） */
function inkRunInSlot(slot, body) {
  return new Promise((resolve) => {
    let done = false, out = "";
    const fin = (v) => { if (done) return; done = true; try { clearTimeout(t); } catch (e) { } resolve(v); };
    const t = setTimeout(() => { inkKillSlot(slot); fin(null); }, 30000);
    if (t.unref) t.unref();
    slot.proc.stdout.on("data", (d) => { out += d; });
    slot.proc.on("close", () => {
      if (!out.trim()) { fin(null); return; }
      try { fin(JSON.parse(out)); } catch (e) { fin(null); }
    });
    slot.proc.on("error", () => fin(null));
    try { slot.proc.stdin.end(body); } catch (e) { fin(null); }
  });
}
/* 单次调用（池不可用时的降级路径，也是原来 1.4.67 的实现） */
function inkRunCold(body) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let child;
    try {
      child = execFile(helperExe, [], { timeout: 30000, maxBuffer: 16 << 20, windowsHide: true }, (err, stdout) => {
        const ms = Date.now() - t0;
        /* rc!=0 时 helper 仍会在 stdout 里吐 `{"error":"..."}` —— 先试着解析它，
           解析到就把原始原因带回去（"Command failed" 对定位毫无帮助）。 */
        if (err) {
          try { const o = JSON.parse(String(stdout || "")); if (o && o.error) return resolve({ ...o, ms, rc: err.code }); } catch (e) { }
          return resolve({ error: String(err.message || err), ms });
        }
        try { const o = JSON.parse(stdout); o.ms = ms; resolve(o); }
        catch (e) { resolve({ error: "bad-json:" + e.message, raw: String(stdout).slice(0, 300), ms }); }
      });
    } catch (e) { return resolve({ error: String((e && e.message) || e), ms: Date.now() - t0 }); }
    try { if (child && child.stdin) child.stdin.end(body); }
    catch (e) { /* helper 已退出：交给 timeout / error 回调 */ }
  });
}

/* 与渲染层 inkCleanStrokes 同口径的双保险：helper 对任何 null 字段都会 rc=1 崩掉，
   而 JS 的 NaN 经 JSON 序列化正是 null。渲染层已经筛过一次，这里再筛一次 ——
   这条链路上任何一处漏筛，用户看到的就是"官方引擎不可用"。 */
function inkSanitizeBody(body) {
  let o;
  try { o = JSON.parse(String(body || "")); } catch (e) { return null; }
  const out = [];
  const list = Array.isArray(o && o.strokes) ? o.strokes : [];
  for (const s of list) {
    if (!Array.isArray(s)) continue;
    const pts = [];
    for (const q of s) {
      if (!Array.isArray(q) || q.length < 2) continue;
      const x = Number(q[0]), y = Number(q[1]);
      if (!isFinite(x) || !isFinite(y)) continue;
      const t = isFinite(Number(q[2])) ? Number(q[2]) : 0;
      let pr = Number(q[3]);
      if (!isFinite(pr)) pr = 0.5;
      pts.push([x, y, t, pr < 0 ? 0 : (pr > 1 ? 1 : pr)]);
    }
    if (pts.length >= 2) out.push(pts);
  }
  return JSON.stringify({ strokes: out });
}

ipcMain.handle("ink-analyze", async (evt, json) => {
  if (!hasHelper()) return { error: "helper-not-found", ms: 0 };
  const body = inkSanitizeBody(typeof json === "string" ? json : JSON.stringify(json));
  if (!body) return { error: "bad-payload", ms: 0 };
  if (body === '{"strokes":[]}') return { status: "Empty", shapes: [], words: [], ms: 0 };
  const t0 = Date.now();
  _inkStats.calls++;

  /* ① 缓存：撤销/重做、重复美化、同一批笔画再选一次 → 直接命中 */
  const hit = inkCacheGet(body);
  if (hit) {
    _inkStats.cacheHits++;
    _inkStats.lastMs = Date.now() - t0;
    return { ...hit, ms: _inkStats.lastMs, cached: true };
  }

  /* ② 池里已起好的进程（省掉自解压 + 宿主启动） */
  const slot = inkTakeSlot();       /* 取最老的（已就绪），不要"先补位再取" */
  if (slot) {
    const r = await inkRunInSlot(slot, body);
    const ms = Date.now() - t0;
    inkPrewarm();                   /* 立刻补位，下一次请求还是热的 */
    if (r && !r.error) {
      _inkStats.poolHits++; _inkStats.lastMs = ms;
      _inkStats.sumMs += ms; _inkStats.maxMs = Math.max(_inkStats.maxMs, ms);
      r.ms = ms; inkCachePut(body, r);
      return r;
    }
    /* helper 自己报了错（例如输入里有非法值）：这是**输入问题**，重跑一次也一样，
       直接把它的原话透传回去 —— 让人能看懂到底哪错了，而不是"Command failed"。 */
    if (r && r.error) { r.ms = ms; return r; }
    /* 池里这个坏了：记一次失败，继续走降级（不要直接返回错误） */
    _inkStats.fails++; _inkPoolFails++;
    if (_inkPoolFails >= 3) _inkPoolOff = true;
  }

  /* ③ 降级：单次 execFile */
  const r2 = await inkRunCold(body);
  const ms = Date.now() - t0;
  _inkStats.coldStarts++;
  _inkStats.lastMs = ms;
  _inkStats.sumMs += ms; _inkStats.maxMs = Math.max(_inkStats.maxMs, ms);
  if (r2 && !r2.error) { inkCachePut(body, { ...r2 }); return { ...r2, ms }; }
  if (r2) r2.ms = ms;
  return r2 || { error: "ink-failed", ms };
});
/* 预热（渲染层在选中形状笔/文字笔时调）：把进程先起好挂着等 stdin。
   实测"预启动 + 请求"= 240ms，"现起 + 请求"= 366ms，省的是自解压与宿主启动。 */
ipcMain.handle("ink-warm", () => {
  try { inkPrewarm(); } catch (e) { }
  return { idle: _inkIdle.length, off: _inkPoolOff };
});
/* 诊断/回归用：清空空闲池（不动缓存）。用来在同一负载下做"冷启动 vs 池命中"的 A/B ——
   光机实测 395ms → 261ms，但应用内做对照必须两边同负载，否则数字没意义。 */
ipcMain.handle("ink-pool-clear", () => {
  _inkIdle.slice().forEach(inkKillSlot);
  return { idle: _inkIdle.length };
});
ipcMain.handle("ink-analyze-stats", () => ({
  ..._inkStats,
  idle: _inkIdle.length,
  poolOff: _inkPoolOff,
  cache: _inkCache.size,
  avgMs: _inkStats.calls ? Math.round(_inkStats.sumMs / Math.max(1, _inkStats.poolHits + _inkStats.coldStarts)) : 0
}));
ipcMain.handle("ink-analyze-reset", () => {
  _inkStats.calls = _inkStats.poolHits = _inkStats.coldStarts = _inkStats.cacheHits = _inkStats.fails = 0;
  _inkStats.sumMs = _inkStats.maxMs = _inkStats.lastMs = 0;
  _inkCache.clear();
  return { ok: true };
});
/* 退出时把挂着的进程收干净（否则残留 N 个 97MB 的 helper） */
app.on("will-quit", () => { _inkIdle.slice().forEach(inkKillSlot); });
/* ⚠ 不在启动时预热：多数会话根本不碰形状笔/文字笔，白挂 31MB 不划算。
   改成"用户选中形状笔/文字笔时预热"（渲染层 inkBridge.warm()）—— 从选工具到画完一笔
   通常有几百毫秒以上，正好覆盖进程启动；第一次调用就落在热进程上。 */

/* ══════════════════ 1.4.91 离线 OCR（Windows.Media.Ocr） ══════════════════
   渲染进程只把选区的 PNG 交给这里；这里落临时文件 → 起 ocr.ps1 → 读回 JSON。
   为什么走脚本而不是直接用某个 OCR 库：
     · 系统引擎 0 体积、真离线（整个链路没有一次网络请求），中文简体在中文 Windows
       上是预装的；
     · PaddleOCR / tesseract 都要带十几~二十几 MB 模型，且 onnx 运行时已经在绘制器
       窗口里跑着，再拉一套 det/rec 会把启动与内存都推高。
   为什么结果走文件而不是 stdout：PowerShell 的 stdout 受控制台代码页影响，
   GBK 会把中文打成乱码；-Out 写 UTF-8 无 BOM 是唯一稳的路子。
   ⚠ 脚本不能被 asar 吃掉：本应用 asar:false（打包后是 resources/app 目录），
     所以 -File 的绝对路径可直接用；一旦改成 asar:true，这里必须换成把脚本解包到 temp。 */
const OCR_PS1 = path.join(__dirname, "ocr.ps1");
const OCR_POWERSHELL = path.join(process.env.SystemRoot || "C:\\Windows",
  "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

function ocrRun(args) {
  return new Promise((resolve) => {
    execFile(OCR_POWERSHELL,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", OCR_PS1, ...args],
      { timeout: 30000, windowsHide: true, maxBuffer: 4 << 20 },
      (err) => resolve(err ? { failed: String(err.message || err), killed: !!err.killed } : { failed: "" }));
  });
}

ipcMain.handle("ocr-image", async (evt, payload) => {
  const t0 = Date.now();
  if (process.platform !== "win32") return { ok: false, error: "platform-not-supported" };
  if (!fs.existsSync(OCR_PS1)) return { ok: false, error: "ocr-script-missing" };
  if (!fs.existsSync(OCR_POWERSHELL)) return { ok: false, error: "powershell-missing" };
  const dataUrl = String((payload && payload.dataUrl) || "");
  const m = /^data:image\/(png|jpeg|jpg|bmp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
  if (!m) return { ok: false, error: "bad-image" };
  const ext = m[1].toLowerCase() === "jpg" ? "jpeg" : m[1].toLowerCase();
  const buf = Buffer.from(m[2].replace(/\s+/g, ""), "base64");
  if (!buf.length || buf.length > 40 * 1024 * 1024) return { ok: false, error: "bad-image" };
  const stamp = process.pid + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
  const imgPath = path.join(os.tmpdir(), "wb-ocr-" + stamp + "." + ext);
  const outPath = path.join(os.tmpdir(), "wb-ocr-" + stamp + ".json");
  try {
    fs.writeFileSync(imgPath, buf);
    const args = ["-Img", imgPath, "-Out", outPath];
    if (payload && payload.lang) args.push("-Lang", String(payload.lang).slice(0, 32));
    const run = await ocrRun(args);
    if (!fs.existsSync(outPath)) {
      return { ok: false, error: run.killed ? "ocr-timeout" : (run.failed ? "ocr-failed" : "ocr-no-output") };
    }
    const j = JSON.parse(fs.readFileSync(outPath, "utf8"));
    j.wallMs = Date.now() - t0;
    return j;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    try { fs.unlinkSync(imgPath); } catch (_) { }
    try { fs.unlinkSync(outPath); } catch (_) { }
  }
});

/* ══════════════════ 1.4.92 PDF 栅格化：Windows.Data.Pdf（系统 Direct2D 后端） ══════════════════
   为什么不再只用 pdf.js：pdf.js 是纯 JS 解析 + Canvas2D 合成，复杂矢量页（大量路径、
   渐变、嵌入字体）在它那里要一条条指令喂 Canvas，字体回退也只能用 @font-face 凑。
   Windows.Data.Pdf 是系统自带的 Direct2D 栅格器（Edge / 官方白板同一个），字体与重采样
   都走系统。代价是拿不到文字层（导入后是位图），所以**只在能跑通时用**，跑不通静默回退
   pdf.js —— 这条回退必须留着：这台机器上 UWP 组件不可用的情形真实存在（Server 版、
   精简版、注册表被清）。

   会话式：PDF 只从渲染进程传一次（base64 → 临时文件），后续按页要图，避免每次重传几十 MB。
   临时文件在关窗/退出/10 分钟空闲时清掉。 */
const PDF_PS1 = path.join(__dirname, "pdf.ps1");
const PDF_POWERSHELL = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const _pdfSess = new Map();          /* id → {file, pageCount, sizes, born} */
let _pdfSeq = 0;
function pdfHasEngine() {
  return process.platform === "win32" && fs.existsSync(PDF_PS1) && fs.existsSync(PDF_POWERSHELL);
}
function pdfRun(args) {
  return new Promise((resolve) => {
    execFile(PDF_POWERSHELL,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", PDF_PS1, ...args],
      { timeout: 45000, windowsHide: true, maxBuffer: 4 << 20 },
      (err) => resolve(err ? { failed: String(err.message || err), killed: !!err.killed } : { failed: "" }));
  });
}
function pdfDropOne(id) {
  const s = _pdfSess.get(id);
  if (!s) return;
  _pdfSess.delete(id);
  try { fs.unlinkSync(s.file); } catch (_) { }
}
function pdfSweep(keepId) {
  const now = Date.now();
  for (const [id, s] of _pdfSess) {
    if (id === keepId) continue;
    if (now - s.born > 10 * 60 * 1000 || _pdfSess.size > 3) pdfDropOne(id);
  }
}
ipcMain.handle("pdf-native-load", async (evt, payload) => {
  const t0 = Date.now();
  if (!pdfHasEngine()) return { ok: false, error: "no-engine" };
  const b64 = String((payload && payload.b64) || "").replace(/^data:[^,]*,/, "").replace(/\s+/g, "");
  if (!b64 || b64.length < 64) return { ok: false, error: "bad-pdf" };
  let buf;
  try { buf = Buffer.from(b64, "base64"); } catch (_) { return { ok: false, error: "bad-pdf" }; }
  if (!buf.length || buf.length > 300 * 1024 * 1024) return { ok: false, error: "bad-pdf" };
  const id = "pdf" + (++_pdfSeq) + "-" + Date.now().toString(36);
  const file = path.join(os.tmpdir(), "wb-pdf-" + id + ".pdf");
  const outPath = path.join(os.tmpdir(), "wb-pdf-" + id + ".json");
  try {
    fs.writeFileSync(file, buf);
    const run = await pdfRun(["-Pdf", file, "-Out", outPath, "-Info"]);
    if (!fs.existsSync(outPath)) {
      try { fs.unlinkSync(file); } catch (_) { }
      return { ok: false, error: run.killed ? "timeout" : (run.failed ? "engine-failed" : "no-output") };
    }
    const j = JSON.parse(fs.readFileSync(outPath, "utf8"));
    if (!j || !j.ok || !(j.pageCount > 0)) {
      try { fs.unlinkSync(file); } catch (_) { }
      return { ok: false, error: String((j && j.error) || "engine-failed") };
    }
    _pdfSess.set(id, { file, pageCount: j.pageCount, sizes: j.pages || [], born: Date.now() });
    pdfSweep(id);
    return { ok: true, id, pageCount: j.pageCount, pages: j.pages || [], engine: j.engine || "windows.data.pdf", ms: Date.now() - t0 };
  } catch (e) {
    try { fs.unlinkSync(file); } catch (_) { }
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    try { fs.unlinkSync(outPath); } catch (_) { }
  }
});
ipcMain.handle("pdf-native-render", async (evt, payload) => {
  const t0 = Date.now();
  const id = String((payload && payload.id) || "");
  const s = _pdfSess.get(id);
  if (!s) return { ok: false, error: "no-session" };
  const pages = (Array.isArray(payload && payload.pages) ? payload.pages : [])
    .map(n => parseInt(n, 10)).filter(n => n >= 1 && n <= s.pageCount);
  if (!pages.length) return { ok: false, error: "bad-pages" };
  const maxW = Math.max(120, Math.min(4000, parseInt((payload && payload.maxW), 10) || 1600));
  const dpi = Math.max(24, Math.min(400, parseInt((payload && payload.dpi), 10) || Math.min(300, Math.round(96 * maxW / 800))));
  const dir = path.join(os.tmpdir(), "wb-pdfimg-" + id + "-" + Date.now().toString(36));
  const outPath = path.join(os.tmpdir(), "wb-pdfr-" + id + ".json");
  try {
    const run = await pdfRun(["-Pdf", s.file, "-Out", outPath, "-Dir", dir,
      "-Pages", pages.join(","), "-Dpi", String(dpi), "-MaxW", String(maxW)]);
    if (!fs.existsSync(outPath)) {
      return { ok: false, error: run.killed ? "timeout" : (run.failed ? "engine-failed" : "no-output") };
    }
    const j = JSON.parse(fs.readFileSync(outPath, "utf8"));
    if (!j || !j.ok) return { ok: false, error: String((j && j.error) || "render-failed") };
    const out = [];
    for (const p of (j.pages || [])) {
      try {
        const b = fs.readFileSync(p.path);
        out.push({ no: p.no, w: p.w, h: p.h, dataUrl: "data:image/png;base64," + b.toString("base64") });
      } catch (_) { }
    }
    s.born = Date.now();
    return { ok: out.length > 0, pages: out, ms: Date.now() - t0, engine: j.engine || "windows.data.pdf" };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    try { fs.unlinkSync(outPath); } catch (_) { }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { }
  }
});
ipcMain.handle("pdf-native-close", async (evt, payload) => {
  pdfDropOne(String((payload && payload.id) || ""));
  return { ok: true };
});
ipcMain.handle("pdf-native-stat", async () => ({
  ok: pdfHasEngine(), sessions: _pdfSess.size,
  script: fs.existsSync(PDF_PS1), powershell: fs.existsSync(PDF_POWERSHELL)
}));
app.on("will-quit", () => { for (const id of [..._pdfSess.keys()]) pdfDropOne(id); });

/* 可用语言（设置页/诊断/回归用；也用来给"没装语言包"的用户一句能看懂的话） */
let _ocrLangsCache = null;
ipcMain.handle("ocr-langs", async () => {
  if (_ocrLangsCache) return _ocrLangsCache;
  if (process.platform !== "win32" || !fs.existsSync(OCR_PS1)) {
    return { ok: false, error: "unavailable", langs: [] };
  }
  const stamp = process.pid + "-" + Date.now();
  const outPath = path.join(os.tmpdir(), "wb-ocr-langs-" + stamp + ".json");
  try {
    await ocrRun(["-Out", outPath, "-Langs", "1"]);
    if (!fs.existsSync(outPath)) return { ok: false, error: "ocr-no-output", langs: [] };
    const j = JSON.parse(fs.readFileSync(outPath, "utf8"));
    j.langs = j.langs || [];
    _ocrLangsCache = j;
    return j;
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), langs: [] };
  } finally {
    try { fs.unlinkSync(outPath); } catch (_) { }
  }
});

/* 文件导出：渲染进程保存桥（修复"弹了另存为对话框但保存不出文件"——直写磁盘，不再依赖 will-download 链） */
/* PDF 导入：返回 pdf.worker.min.js 源码（renderer 用 Blob URL 建 Worker，规避 file:// Worker 限制） */
ipcMain.on("get-pdf-worker-code", e => {
  try { e.returnValue = fs.readFileSync(path.join(__dirname, "js", "pdf.worker.min.js"), "utf-8"); }
  catch (err) { e.returnValue = null; }
});
/* 超链接对象：打开外部链接（http/https 白名单） */
ipcMain.handle("open-external", (e, url) => {
  try {
    if (/^https?:\/\//i.test(String(url||""))){ require("electron").shell.openExternal(String(url)); return {ok:true}; }
    return {ok:false,err:"仅允许 http/https"};
  } catch(err){ return {ok:false,err:String(err)}; }
});

/* ── 检查更新（1.4.146）────────────────────────────────────────────────
   最新版以 GitHub Releases 为唯一权威：读 `releases/latest` 的 tag 比版本号，
   比本地新就把浏览器打到该 release 页，永远不自己下载/替换 exe。

   为什么放在主进程：
   ① 页面是 file:// 源（origin = null），自己 fetch 会被 CORS 挡；
   ② 用 Electron 的 `net`（Chromium 网络栈）而不是 Node 的 https —— 只有它认识系统代理，
      用户挂着 Clash / 公司代理时也能通；
   ③ 失败一律返回 {ok:false}，不抛异常、不弹窗，静默失败不影响任何本地功能。

   仓库地址来自 package.json 的 repository 字段（单一事实来源），
   没配就返回 not-configured，绝不硬编码猜一个地址去请求。 */
function updRepoPath() {
  try {
    const p = require("./package.json");
    const raw = typeof p.repository === "string"
      ? p.repository
      : (p.repository && (p.repository.url || "")) || p.homepage || "";
    const m = /github\.com[\/:]([^\/\s]+\/[^\/\s#?]+)/i.exec(String(raw));
    if (m) return m[1].replace(/\.git$/i, "").replace(/\/+$/, "");
  } catch (e) { }
  return "";
}
/* 只比数字段：1.4.146 vs v1.4.9 → 后者小；缺位补 0（1.4 == 1.4.0） */
function updVerCmp(a, b) {
  const parse = (s) => String(s || "0").replace(/^v/i, "").split(/[.\-+_]/)
    .map((x) => parseInt(x, 10)).filter((n) => isFinite(n));
  const pa = parse(a), pb = parse(b);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}
ipcMain.on("get-app-version", (e) => { try { e.returnValue = app.getVersion(); } catch (err) { e.returnValue = ""; } });
ipcMain.handle("update-check", async () => {
  const cur = (() => { try { return app.getVersion(); } catch (e) { return ""; } })();
  const repo = updRepoPath();
  if (!repo) return { ok: false, code: "not-configured", current: cur, err: "未配置更新地址" };
  const ac = new AbortController();
  const timer = setTimeout(() => { try { ac.abort(); } catch (e) { } }, 12000);
  try {
    const r = await require("electron").net.fetch(
      "https://api.github.com/repos/" + repo + "/releases/latest",
      {
        method: "GET",
        signal: ac.signal,
        headers: {
          "Accept": "application/vnd.github+json",
          "User-Agent": "ZCL-Whiteboard/" + cur,
          "X-GitHub-Api-Version": "2022-11-28"
        }
      }
    );
    if (!r.ok) return { ok: false, code: "http-" + r.status, current: cur, err: "HTTP " + r.status };
    const j = await r.json();
    const latest = String((j && j.tag_name) || "").replace(/^v/i, "");
    if (!latest) return { ok: false, code: "no-tag", current: cur, err: "发布信息里没有版本号" };
    return {
      ok: true,
      current: cur,
      latest: latest,
      newer: updVerCmp(latest, cur) > 0,
      name: String((j && j.name) || ("v" + latest)),
      url: String((j && j.html_url) || ("https://github.com/" + repo + "/releases/latest")),
      published: String((j && j.published_at) || "")
    };
  } catch (e) {
    const msg = String((e && e.message) || e);
    return { ok: false, code: /abort/i.test(msg) ? "timeout" : "network", current: cur, err: msg };
  } finally {
    clearTimeout(timer);
  }
});
/* 剪贴板图片（1.4.26）：选中内容渲染好的 PNG 直接写系统剪贴板。
   file:// 页面里 navigator.clipboard.write 受安全上下文/权限限制经常失败，走主进程更稳。
   注意 Electron 45 把 clipboard 换成了 W3C 风格（write/read 走 ClipboardItem、返回 Promise），
   旧的同步 clipboard.writeImage 已经不存在 —— 两条路都试，谁在就用谁。 */
async function writeClipboardImage(dataUrl) {
  try {
    const electron = require("electron");
    const clipboard = electron.clipboard;
    const nativeImage = electron.nativeImage;
    const s = String(dataUrl || "");
    if (!/^data:image\/png;base64,/i.test(s)) return { ok: false, error: "只接受 PNG 数据" };
    const img = nativeImage.createFromDataURL(s);
    if (!img || img.isEmpty()) return { ok: false, error: "图片解码为空" };
    const sz = img.getSize();
    if (clipboard && typeof clipboard.writeImage === "function") {
      clipboard.writeImage(img);                       /* 老 API（Electron < 4x） */
      return { ok: true, w: sz.width, h: sz.height, api: "writeImage", size: { width: sz.width, height: sz.height } };
    }
    if (clipboard && typeof clipboard.write === "function" && typeof electron.ClipboardItem === "function") {
      const blob = new Blob([img.toPNG()], { type: "image/png" });
      await clipboard.write([new electron.ClipboardItem({ "image/png": blob })]);
      return { ok: true, w: sz.width, h: sz.height, api: "ClipboardItem", size: { width: sz.width, height: sz.height } };
    }
    return { ok: false, error: "当前 Electron 不支持写图片剪贴板" };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}
ipcMain.handle("clipboard-write-image", (evt, dataUrl) => writeClipboardImage(dataUrl));

/* ===== 1.4.70：窗口全屏（用户要求："像游戏软件一样把任务栏挡住"，且默认不全屏）=====
   为什么不用页面的 `document.documentElement.requestFullscreen()`：
     · HTML5 全屏下 Esc 会被浏览器直接吞掉用于退出，页面收不到 keydown，无法自定义；
     · 它会锁住键盘事件归页面、并与我们自己的快捷键表（S.hotkeys）抢 F11；
     · 部分显卡驱动上 HTML5 全屏不覆盖任务栏（"独占全屏"只对真窗口生效）。
   主进程 `win.setFullScreen()` 是窗口级全屏：无边框、盖住任务栏、不换显示器模式。
   画布尺寸由 `resize` → `cvW/cvH` 自动跟上，不需要页面做任何适配。
   ⚠ 默认必须是【关】：用户明确说"让我选择是否全屏，不是默认全屏"，状态由渲染进程
     决定（localStorage `wb.fullscreen`），主进程只负责执行。 */
function wbSetFullscreen(on) {
  if (!win || win.isDestroyed()) return { ok: false, full: false };
  try {
    if (win.isFullScreen() !== !!on) win.setFullScreen(!!on);
    return { ok: true, full: win.isFullScreen() };
  } catch (e) {
    return { ok: false, full: false, error: String((e && e.message) || e) };
  }
}
ipcMain.handle("win-fullscreen-set", (evt, on) => wbSetFullscreen(on));
ipcMain.handle("win-fullscreen-toggle", () => wbSetFullscreen(!(win && !win.isDestroyed() && win.isFullScreen())));
ipcMain.handle("win-fullscreen-get", () => ({ ok: true, full: !!(win && !win.isDestroyed() && win.isFullScreen()) }));


/* 读剪贴板图片（1.4.58）：用户报「右键粘贴无法导入剪贴板里的图片」。
   页面是 file:// 协议，navigator.clipboard.read() 常常直接抛 NotAllowedError，
   所以和其他剪贴板能力一样走主进程。两条路依次试，返回 PNG dataURL：
     ① 老同步 API clipboard.readImage()（外部程序复制来的图走这条）；
     ② Electron 45 的 W3C 风格 clipboard.read() + ClipboardItem
        （**我们自己"复制为图片"写进去的就是这种**：readImage() 读不到它，
         实测写完图 readImage() 为空、readText() 还留着上一次的文字 —— 这也是
         「粘贴图片变成贴了段旧文字」的现场，所以两条必须都试，且图必须排在文字前）。 */
async function readClipboardImage(electron, clipboard) {
  try {
    if (clipboard && typeof clipboard.readImage === "function") {
      const img = clipboard.readImage();
      if (img && !img.isEmpty()) {
        const sz = img.getSize();
        return { dataUrl: img.toDataURL(), w: sz.width, h: sz.height, api: "readImage" };
      }
    }
  } catch (e) { }
  try {
    if (clipboard && typeof clipboard.read === "function") {
      const items = await clipboard.read();
      for (const it of items || []) {
        for (const t of (it.types || [])) {
          if (!/^image\//.test(t)) continue;
          const blob = await it.getType(t);
          const buf = Buffer.from(await blob.arrayBuffer());
          /* 尺寸用 nativeImage 解一下：回归脚本/用户提示都要知道真实像素（read 通道本身不带 size） */
          let sz = null;
          try { const ni = electron.nativeImage.createFromBuffer(buf); if (ni && !ni.isEmpty()) sz = ni.getSize(); } catch (e2) { }
          return { dataUrl: "data:" + t + ";base64," + buf.toString("base64"), w: sz ? sz.width : 0, h: sz ? sz.height : 0, api: "read" };
        }
      }
    }
  } catch (e) { }
  return null;
}
ipcMain.handle("clipboard-read-image", async () => {
  try {
    const electron = require("electron");
    const clipboard = electron.clipboard;
    const got = await readClipboardImage(electron, clipboard);
    if (got) return Object.assign({ ok: true }, got);
    const txt = (clipboard && typeof clipboard.readText === "function") ? clipboard.readText() : "";
    return { ok: false, dataUrl: "", text: String(txt || "") };
  } catch (e) { return { ok: false, dataUrl: "", error: String((e && e.message) || e) }; }
});

/* 读剪贴板（1.4.81）：用户报「右键粘贴好像只能贴图片了，文字贴不了」。
   1.4.58 那条通道只认位图，剪贴板里是纯文字时直接回"剪贴板里没有图片"。
   这里给一条统一的入口：**图片优先**（粘贴外部截图仍是第一诉求，行为不回退），
   没有图就取文字，富文本把 html 一起带回去让渲染进程去标签 → 保留段落换行。 */
ipcMain.handle("clipboard-read", async () => {
  try {
    const electron = require("electron");
    const clipboard = electron.clipboard;
    if (!clipboard) return { ok: false, kind: "none" };
    const got = await readClipboardImage(electron, clipboard);
    if (got) return { ok: true, kind: "image", dataUrl: got.dataUrl, w: got.w, h: got.h, api: got.api };
    let txt = "", html = "";
    try { if (typeof clipboard.readText === "function") txt = String(clipboard.readText() || ""); } catch (e) { }
    try { if (typeof clipboard.readHTML === "function") html = String(clipboard.readHTML() || ""); } catch (e) { }
    if (txt.trim()) return { ok: true, kind: "text", text: txt, html: html };
    return { ok: false, kind: "none" };
  } catch (e) { return { ok: false, kind: "none", error: String((e && e.message) || e) }; }
});

/* ===== 1.4.58：文件名兜底清洗 =====
   用户报：「默认导出的文件名称有问题，直接保存名字不合法，需要手动改名才可保存」。
   根因：默认板名是 `白板 MM/DD HH:MM`（renderer 用 toLocaleString 生成的），
   里面有 `/` 和 `:` —— 这两个字符在 Windows 文件名里非法；用户把板子改名成
   "会议: 11/12" 之类也一样。渲染进程也会清洗一遍，这里是最后一道闸门
   （IPC 可能被别处调用，不能只信调用方）。 */
function safeFileName(name, fallback) {
  let s = String(name == null ? "" : name);
  s = s.replace(/[\\\/:*?"<>|\x00-\x1f]/g, "_");    /* Windows 非法字符 + 控制字符 */
  s = s.replace(/\s+/g, " ").trim();
  s = s.replace(/[. ]+$/, "");                       /* 结尾的点/空格会被资源管理器吃掉 */
  /* 设备名要连扩展名一起判：Windows 对 CON.svg / CON.txt 一律保留（"CON"+任意扩展名都非法） */
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i.test(s)) s = "_" + s;
  /* 清洗完只剩下划线/空格（原名字全是非法字符）→ 当作空名兜底，别存成 "___" */
  if (!/[^\s_]/.test(s)) s = "";
  if (!s) s = (fallback && fallback !== "export") ? String(fallback) : "白板";
  if (s.length > 80) s = s.slice(0, 80).replace(/[. ]+$/, "");
  return s;
}

/* ===== 1.4.58：导出后「直接分享到微信」（不落本地文件）=====
   Windows 没有"把内存里的图交给别的程序的分享面板"的公开接口（UWP Share 契约要求
   应用打包成 Appx 才能用，Electron 用不了）。所以走业界通行的等价路径：
     ① PNG 直接进【系统剪贴板】—— 不写用户任何目录；
     ② 把已运行的微信窗口切到前台（找不到就从常见安装路径拉起）；
     ③ 提示"在聊天框 Ctrl+V 发送"。
   返回 { ok, clipboard, focused, launched }：focused=false 时渲染进程会如实告诉用户
   "图片已在剪贴板"，绝不假装已经发出去。 */
function psRun(script) {
  try {
    const b64 = Buffer.from(script, "utf16le").toString("base64");
    const out = require("child_process").execFileSync("powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", b64], { timeout: 12000, windowsHide: true });
    return String(out || "").trim();
  } catch (e) { return ""; }
}
/* 找微信窗口 + 切前台。实测（1.4.58 本机微信 4.x）踩过的三个坑：
     ① 不能用 `Process.MainWindowHandle` —— 微信关到托盘后它对主窗口恒返回 0，
        `AppActivate(pid)` 也全返回 False，两条路都找不到窗口；
     ② 微信 4.x 是 Qt：主窗体类名 `Qt51514QWindowIcon`，托盘图标窗口是
        `Qt51514WxTrayIconMessageWindowClass`，还有 `Qt51514QWindowToolSaveBits`
        这类弹出小窗 —— 必须只认 QWindowIcon、且按面积取最大的那个（= 主窗口），
        否则会把一个 176×199 的小浮窗当主窗口拉出来；
     ③ 关到托盘时窗口是 `vis=False`（不是最小化），只 SetForegroundWindow 不够，
        得先 ShowWindow(SW_SHOW=5) 再 SW_RESTORE=9 把它显出来。
   另外调 SetForegroundWindow 的进程不是前台进程时 Windows 会静默拒绝，
   先模拟一次 ALT 键解锁（keybd_event 按下+抬起成对，不留后遗症）。
   整段必须放在**同一次** PowerShell 调用里：Best 是子进程内的静态字段，
   分两次调用就丢了（实测分两次永远 "none"）。~700~1050ms。 */
const PS_FOCUS = [
  'Add-Type -TypeDefinition @"',
  "using System;",
  "using System.Text;",
  "using System.Runtime.InteropServices;",
  "public struct WbxRect { public int L, T, R, B; }",
  "public class WbxWx {",
  "  public delegate bool EnumProc(IntPtr h, IntPtr l);",
  '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);',
  '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
  '  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out WbxRect r);',
  '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);',
  '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);',
  '  [DllImport("user32.dll")] public static extern void keybd_event(byte k, byte s, uint f, UIntPtr e);',
  "  public static long Best = 0;",
  "  static int area = 0;",
  "  public static void Find(int[] pids) {",
  "    Best = 0; area = 0;",
  "    EnumWindows((h, l) => {",
  "      uint pid; GetWindowThreadProcessId(h, out pid);",
  "      bool own = false;",
  "      foreach (int p in pids) if ((uint)p == pid) { own = true; break; }",
  "      if (!own) return true;",
  "      var c = new StringBuilder(256); GetClassNameW(h, c, 256);",
  "      string cl = c.ToString();",
  "      if (!(cl.StartsWith(\"Qt51514\") || cl == \"WeChatMainWndForPC\")) return true;",
  "      if (cl.IndexOf(\"Tray\") >= 0 || cl.IndexOf(\"Tool\") >= 0 || cl.IndexOf(\"SaveBits\") >= 0) return true;",
  "      WbxRect r; GetWindowRect(h, out r);",
  "      int a = (r.R - r.L) * (r.B - r.T);",
  "      if (a > area) { area = a; Best = h.ToInt64(); }",
  "      return true;",
  "    }, IntPtr.Zero);",
  "  }",
  "  public static string Focus() {",
  "    if (Best == 0) return \"none\";",
  "    var h = new IntPtr(Best);",
  "    ShowWindow(h, 5);",
  "    ShowWindow(h, 9);",
  "    keybd_event(0x12, 0, 0, UIntPtr.Zero);",
  "    bool ok = SetForegroundWindow(h);",
  "    keybd_event(0x12, 0, 2, UIntPtr.Zero);",
  "    return ok ? (\"ok:\" + Best) : (\"deny:\" + Best);",
  "  }",
  "}",
  '"@',
  "$pids = @()",
  'foreach ($n in @("Weixin","WeChat","WeixinEx")) { Get-Process -Name $n -ErrorAction SilentlyContinue | ForEach-Object { $pids += [int]$_.Id } }',
  'if ($pids.Count -eq 0) { Write-Output "noproc"; exit 0 }',
  "[WbxWx]::Find($pids)",
  "[WbxWx]::Focus()"
].join("\n");
function wechatFocus() { return /^ok:/.test(psRun(PS_FOCUS)); }
/* 微信没开机时先唤起：优先走 `weixin://` 协议（注册表里指向 Weixin.exe "%1"，
   和用户双击托盘图标等效；即便没跑也能起进程），失败再退回常见安装路径。 */
function wechatLaunch() {
  const electron = require("electron");
  try {
    const pr = electron.shell.openExternal("weixin://");
    if (pr && typeof pr.catch === "function") pr.catch(() => { });
    return true;
  } catch (e) { }
  try {
    const fs2 = require("fs");
    const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean);
    const rels = ["\\Tencent\\Weixin\\Weixin.exe", "\\Tencent\\WeChat\\WeChat.exe", "\\Tencent\\Weixin\\WeChat.exe"];
    for (const r of roots) {
      for (const rel of rels) {
        const p = r + rel;
        try { if (fs2.existsSync(p)) { electron.shell.openPath(p); return true; } } catch (e) { }
      }
    }
  } catch (e) { }
  return false;
}
ipcMain.handle("wechat-share-image", async (evt, dataUrl) => {
  const res = { ok: false, clipboard: false, focused: false, launched: false, error: "" };
  try {
    const electron = require("electron");
    const clipboard = electron.clipboard;
    const nativeImage = electron.nativeImage;
    const s = String(dataUrl || "");
    if (!/^data:image\/png;base64,/i.test(s)) { res.error = "只接受 PNG 数据"; return res; }
    const img = nativeImage.createFromDataURL(s);
    if (!img || img.isEmpty()) { res.error = "图片解码为空"; return res; }
    if (clipboard && typeof clipboard.writeImage === "function") {
      clipboard.writeImage(img);
      res.clipboard = true;
    } else if (clipboard && typeof clipboard.write === "function" && typeof electron.ClipboardItem === "function") {
      const blob = new Blob([img.toPNG()], { type: "image/png" });
      await clipboard.write([new electron.ClipboardItem({ "image/png": blob })]);
      res.clipboard = true;
    }
    if (!res.clipboard) { res.error = "当前 Electron 不支持写图片剪贴板"; return res; }
    res.focused = wechatFocus();
    if (!res.focused) {
      /* 没窗口 → 唤起微信。冷启动要几秒（4.x 起进程 + 出主窗体），
         所以每 1.2s 重试一次、最多 3 次；仍失败就如实返回 false，
         让渲染进程告诉用户"图已在剪贴板，手动切到微信 Ctrl+V"。 */
      res.launched = wechatLaunch();
      for (let i = 0; i < 3 && !res.focused; i++) {
        await new Promise(r => setTimeout(r, 1200));
        res.focused = wechatFocus();
      }
    }
    res.ok = true;
    return res;
  } catch (e) { res.error = String((e && e.message) || e); return res; }
});

/* ===================== 内置计算器（CasioEmuNeo，1.4.60） =====================
   需求：白板右侧一个按钮 → 选型号（fx-991CN X / fx-991CN CW）→ 启动计算器；
   计算器会冒出好几个独立窗口，只留标题以 "fx-991" 开头的那个，其余全部隐藏；
   计算器窗口必须压在别的窗口上面。
   四个必须按顺序理解的坑（都是实测踩出来的）：
   ① CasioEmuNeu.exe 的 PE Subsystem=3（CONSOLE），不是 GUI 程序 —— 不带
      windowsHide 启动会先弹一个黑窗。spawn 传 windowsHide:true 走 CREATE_NO_WINDOW，
      连窗口都不创建；但 PowerShell 侧仍对 ConsoleWindowClass 兜底隐藏，
      因为某些 MinGW 构建会自己 AllocConsole。
   ② 安装目录在 Program Files，**不可写**：程序启动要读 config.ini（选型号），
      ImGui 还要往 cwd 写 imgui.ini。所以首次启动把整个 casio/ 复制到
      userData/casio 再从那里跑 —— 否则换型号改 config.ini 直接 EPERM，
      表现为"点了没反应"。
   ③ 窗口是**逐个创建**的：exe 出声到三窗齐备有 1~3s 延迟，枚举一次必然扑空
      （只看到 console 或者一个都没有）→ 必须轮询到"看见 fx-991 窗口"再收尾。
   ④ 轮询**必须在同一次 PowerShell 调用里**：静态字段 + Add-Type 编好的类型
      都是子进程内的，分多次调用每次都要重编 C#（~1.5s）还丢状态。
   另外：`$PID` 是 PowerShell 自动变量（当前脚本进程），绝不能拿来当目标进程号。 */
const CASIO_MODELS = { x: "fx991cnx", cw: "fx991cncw" };
const CASIO_NAMES = { x: "fx-991CN X", cw: "fx-991CN CW" };
/* ===== 1.4.82：引擎补丁 + 渲染后端 =====
   用户报的"CNCW 显示屏偶尔/换机必然出现一条横向噪点带"（1.4.80）当初只查了**未打补丁**的引擎，
   结论是"只有 D3D11 画对、software 出噪点"。1.4.82 换成同一份引擎的**已打补丁**版本后重测，
   那个结论被推翻了：软件渲染不是"画不对"，是被引擎自己的 bug 弄坏的。
   9 处补丁（`build/tools/patch-calc-engine.js`，每处都断言原字节，改完与那份验证过的二进制逐字节一致）：
     A-1/A-2  ImGui 调试窗口（1296×759，本来就要藏）创建时就带 SDL_WINDOW_HIDDEN；
     A-3      计算器窗口先隐藏再显示（本文件的 Watch 循环 10ms 内 ShowWindow，不会看不见）；
     A-4      调试窗口不再强制 ACCELERATED —— **软件渲染的前置条件**，不改这处软件模式下引擎直接退出；
     A-5      PE 子系统 CONSOLE→GUI，引擎不再自带黑框（这边一直用 CREATE_NO_WINDOW 兜着）；
     C-1..3   Screen 关闭态点阵透明度 (contrast-8)*7 → *1。CNCW 的 ROM 对比度寄存器值远高于 CNX，
              乘 7 后每个"关"点涂上约 60% 墨色 → 整块液晶压暗、数字糊进背景；
     D-1/D-2  CNCW 双层点阵混合权重 0.3/0.7 → 1.0/0.0。CW 的 ROM 只往 plane0 画（实测整屏
              plane0 亮点 3253、plane1 亮点 0），字形只拿到 30% 墨色 → 发虚。
   （两权重之和必须严格 =1.0：alpha 是 Uint8，1.0+0.7 会溢出回绕成更浅的颜色。）
   打完补丁本机实测（CW 首页菜单，同一状态整屏截图，逐像素）：
     · software 与 direct3d11 **逐像素一致**：差异 >12 的点 0 个，最大通道差 3/765；
     · 液晶背景 p90 221、墨迹 p03 33；墨迹点数 5306 → 8546（+61% = 满墨占比 61%→100%）；
     · CNX 回归：墨迹点数 4103→4107、墨迹均值 20.7→20.8（不变），只是原先那条"关点灰带"没了。
   → 默认仍用 direct3d11：引擎本身满速跑，实测 software 约 1.28 个核、direct3d11 约 0.96 个核，
     没必要为同样的画面多烧 30% CPU。而**没有可用 D3D11 的机器**（用户那台"绝对花屏"的）
     会自动回退到 software —— 这条路现在是画对的，所以换机也不会再花屏。
   换机排障时可以不改代码直接换后端：环境变量 WB_CALC_RENDER=software|direct3d11|direct3d12|direct3d。
   （opengl 不列进去：这份引擎的 GL 路径实测连窗口都建不对 —— 标题停在 SDL_app、屏幕上看不到东西。） */
const CASIO_ENV = (() => {
  const want = String(process.env.WB_CALC_RENDER || "").trim();
  const ok = /^(software|direct3d11|direct3d12|direct3d)$/i.test(want);
  return { SDL_RENDER_DRIVER: ok ? want : "direct3d11" };
})();
let calcPid = 0, calcSel = "";

/* 源目录（安装包内，只读） */
function calcSrcDir() {
  const p = path.join(__dirname, "casio");
  try { if (fs.existsSync(path.join(p, "CasioEmuNeu.exe"))) return p; } catch (e) { }
  return "";
}
/* 工作目录（userData 下，可写）：坑② 的解法 */
function calcWorkDir() {
  const src = calcSrcDir();
  if (!src) return "";
  const dst = path.join(app.getPath("userData"), "casio");
  try {
    const stamp = path.join(dst, ".ver");
    /* 指纹带上 exe 的 size+mtime：只认版本号的话，同一版本内换过资源（打补丁包）
       就不会重拷，用户会一直跑旧的。 */
    let fp = "";
    try {
      const s2 = fs.statSync(path.join(src, "CasioEmuNeu.exe"));
      fp = "|" + s2.size + "|" + Math.round(s2.mtimeMs);
    } catch (e) { }
    const want = app.getVersion() + "|" + Object.keys(CASIO_MODELS).join(",") + fp;
    let cur = "";
    try { cur = fs.readFileSync(stamp, "utf8"); } catch (e) { }
    if (cur !== want) {
      fs.cpSync(src, dst, { recursive: true, force: true });
      fs.writeFileSync(stamp, want);
    }
    return dst;
  } catch (e) {
    /* 复制失败（磁盘满 / 权限）→ 退回只读源目录：至少能启动，只是换型号会写失败 */
    return src;
  }
}
/* 只改 model= 这一行，其余（lang / scale）原样保留 */
function calcWriteModel(dir, model) {
  const p = path.join(dir, "config.ini");
  let s = "";
  try { s = fs.readFileSync(p, "utf8"); } catch (e) { }
  if (!s) s = "[lang]\r\nlang=cn\r\nfont=unifont.otf\r\n\r\n[settings]\r\nscale=0.75\r\nmodel=" + model + "\r\n";
  s = /^[ \t]*model[ \t]*=/m.test(s)
    ? s.replace(/^[ \t]*model[ \t]*=[^\r\n]*/m, "model=" + model)
    : s + (/\n$/.test(s) ? "" : "\r\n") + "model=" + model + "\r\n";
  fs.writeFileSync(p, s, "utf8");
  return true;
}
/* 异步 PowerShell（计算器要等窗口，最长 20s，绝不能阻塞主进程 ——
   psRun 那个 execFileSync 只适合 1s 内的微信聚焦）。
   extraEnv 会被这一支 PowerShell 继承，而计算器那一步是 C# 侧
   `CreateProcess(..., env=IntPtr.Zero, ...)`（继承当前进程）——于是环境变量一路传到了
   计算器进程自己身上。`SDL_RENDER_DRIVER` 就是靠这条链路生效的（见 CASIO_ENV）。 */
function psRunAsync(script, ms, extraEnv) {
  return new Promise((resolve) => {
    try {
      const b64 = Buffer.from(script, "utf16le").toString("base64");
      const opt = { timeout: ms || 30000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 };
      if (extraEnv) opt.env = Object.assign({}, process.env, extraEnv);
      execFile("powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", b64],
        opt,
        (err, stdout) => resolve(String(stdout || "").trim()));
    } catch (e) { resolve(""); }
  });
}
/* ── Win32 那一层（P/Invoke）──────────────────────────────────────────
   1.4.60 第一版是「Node spawn → 轮询到看见 fx-991 → 一次性隐藏其它」。
   实测（`_dbg-calchide.ps1`，15ms 采样）发现这条路必然留下一个看得见的窗口：
     t=181ms  控制台窗口出现
     t=231ms  fx-991CN X 出现      ← 此刻报告"有 fx-991"，收工
     t=?      CasioEmuNeo模拟器（1296×759 的 ImGui 工具窗）才被创建 ← 没人管它了
   也就是说工具窗是在 fx-991 **之后**才建出来的，任何"等 fx-991 出现就收尾"的写法
   都会漏掉它 —— 用户看到的就是"冒出另一个窗口，1 秒后被藏掉"。
   现在的做法：
     ① 由 PowerShell 自己 CreateProcess（带 CREATE_NO_WINDOW，控制台窗口根本不建），
        这样 Add-Type 编译的 ~1.5s 发生在进程启动**之前**，窗口一出现就已经有人在盯；
     ② 每 15ms 枚举一次：还没有 fx-991 → 把所有可见窗口全部隐藏（并挪到 -32000）；
        已经有 fx-991 → 只隐藏别的、把 fx-991 SHOW + TOPMOST；
     ③ fx-991 出现后**再持续盯 2.5s**，把迟到的工具窗也按死。
   实测后：非 fx-991 窗口的可见时长从"约 1s"降到 0（它们在第一次枚举前就被藏）。 */
const PS_CALC_TYPE = [
  "Add-Type -TypeDefinition @'",
  "using System;using System.Text;using System.Collections.Generic;using System.Runtime.InteropServices;using System.Diagnostics;using System.Threading;",
  "public class WbxCalc{",
  " public delegate bool EnumProc(IntPtr h, IntPtr l);",
  " [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);",
  " [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);",
  " [DllImport(\"user32.dll\",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);",
  " [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr h);",
  " [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h, int n);",
  " [DllImport(\"user32.dll\")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x,int y,int cx,int cy,uint f);",
  " [DllImport(\"user32.dll\")] public static extern int GetWindowLong(IntPtr h, int idx);",
  " [DllImport(\"user32.dll\")] public static extern int SetWindowLong(IntPtr h, int idx, int val);",
  " [DllImport(\"user32.dll\")] public static extern bool SetLayeredWindowAttributes(IntPtr h, uint key, byte alpha, uint flags);",
  " [StructLayout(LayoutKind.Sequential)] public struct RECT{ public int Left,Top,Right,Bottom; }",
  " [DllImport(\"user32.dll\")] public static extern bool GetWindowRect(IntPtr h, out RECT r);",
  " [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]",
  " public struct STARTUPINFO{ public int cb; public string lpReserved; public string lpDesktop; public string lpTitle; public int dwX,dwY,dwXSize,dwYSize,dwXCountChars,dwYCountChars,dwFillAttribute,dwFlags; public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2,hStdInput,hStdOutput,hStdError; }",
  " [StructLayout(LayoutKind.Sequential)]",
  " public struct PROCESS_INFORMATION{ public IntPtr hProcess,hThread; public int dwProcessId,dwThreadId; }",
  " [DllImport(\"kernel32.dll\", CharSet=CharSet.Unicode, SetLastError=true)]",
  " public static extern bool CreateProcess(string app, IntPtr cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);",
  " public static uint Pid; public static bool HasFx;",
  " public static List<IntPtr> Hs=new List<IntPtr>();",
  " public static List<string> Ts=new List<string>();",
  " public static List<bool> Vs=new List<bool>();",
  /* Park 之前的位置（屏幕坐标）—— Unpark 要按它搬回去。见 Unpark 注释。 */
  " public static Dictionary<IntPtr,int[]> Parked=new Dictionary<IntPtr,int[]>();",
  " public static bool Cb(IntPtr h, IntPtr l){",
  "  uint p; GetWindowThreadProcessId(h, out p);",
  "  if(p!=Pid) return true;",
  "  var t=new StringBuilder(512); GetWindowText(h,t,512);",
  "  Hs.Add(h); Ts.Add(t.ToString()); Vs.Add(IsWindowVisible(h));",
  "  return true;",
  " }",
  " public static void Collect(uint pid){",
  "  Pid=pid; Hs.Clear(); Ts.Clear(); Vs.Clear(); EnumWindows(Cb, IntPtr.Zero);",
  "  HasFx=false;",
  "  for(int i=0;i<Ts.Count;i++){ if(Ts[i].StartsWith(\"fx-991\", StringComparison.OrdinalIgnoreCase)){ HasFx=true; break; } }",
  " }",
  /* Park = 四重隐身。实测单靠 SW_HIDE 不够：这个程序（SDL2 + ImGui docking）会在自己的
     事件循环里重新 ShowWindow，于是出现"藏了又冒出"的拉锯（`_dbg-calcflicker.js` 量到
     工具窗连续可见 437ms）。所以：
       ① WS_EX_LAYERED + alpha=0 —— 就算它自己再 Show 一次，也是完全透明；
       ② SWP_HIDEWINDOW —— 常规隐藏；
       ③ 挪到 (-32000,-32000) —— 万一前两条都被程序重置，它在屏幕外。 */
  " static void Park(IntPtr h){",
  "  int ex=GetWindowLong(h,-20);",
  /* 第一次藏它时把原位置记下来：Park 会把窗口搬到 (-32000,-32000)，
     万一是"认错"（标题还没设成 fx-991 就被当成陌生窗口）后面要能原样搬回来。 */
  "  if(!Parked.ContainsKey(h)){ RECT r; if(GetWindowRect(h,out r)) Parked[h]=new int[]{r.Left,r.Top}; }",
  "  SetWindowLong(h,-20, ex | 0x00080000);",
  "  SetLayeredWindowAttributes(h, 0, 0, 2);",
  "  SetWindowPos(h, IntPtr.Zero, -32000, -32000, 0, 0, 0x0001|0x0004|0x0080);",
  " }",
  /* Unpark：把被 Park 误伤的 fx-991 窗口整回来。三件事缺一不可 ——
     ⓐ 清 WS_EX_LAYERED（Park 设的是 alpha=0，ShowWindow 撤不掉它）；
     ⓑ 搬回原位置（Park 把它挪到了 -32000，不搬回来它就"可见但在屏幕外"，
        而 IsWindowVisible 返回 true，于是 ShowFxIfHidden 里的 ShowWindow 永远不触发 ——
        用户看到的就是"计算器出来一下就没了"）。
        实测 1.4.82 打 A-3 补丁后复现：CW 那一路窗口在 1.3s 才改名叫 fx-991，
        前面这段时间标题是 SDL 默认值，被 HideStrangers 当陌生窗口 Park 掉了。
     ⓒ 返回"这次是否真的动过"，让调用方决定要不要补一次 ShowWindow。 */
  " public static bool Unpark(IntPtr h){",
  "  bool did=false;",
  "  int ex=GetWindowLong(h,-20);",
  "  if((ex & 0x00080000)!=0){",
  "   SetWindowLong(h,-20, ex & ~0x00080000);",
  "   SetLayeredWindowAttributes(h, 0, 255, 2);",
  "   did=true;",
  "  }",
  "  int[] p;",
  "  if(Parked.TryGetValue(h, out p)){",
  "   if(p[0] > -30000 && p[1] > -30000) SetWindowPos(h, IntPtr.Zero, p[0], p[1], 0, 0, 0x0001|0x0004|0x0010);",
  "   Parked.Remove(h); did=true;",
  "  }",
  "  return did;",
  " }",
  /* EnsureOnScreen：fx-991 只要坐标还在 (-32000,-32000) 这个哨兵位（被 Park 过，或者引擎在
     隐藏态下自己摆到那里），就搬回屏幕内。IsWindowVisible 对"可见但在屏幕外"的窗口返回 true，
     所以光靠 ShowWindow 救不回来 —— 实测 1.4.82 有一轮 CW 就是这种：
     watch 日志里 U:0 连打三次后就不再出现，人眼看屏幕上什么都没有。
     只在坐标是哨兵值时才动手，用户自己把计算器拖到副屏（负坐标但不小于 -30000）不动它。 */
  " public static void EnsureOnScreen(IntPtr h){",
  "  RECT r; if(!GetWindowRect(h, out r)) return;",
  "  if(r.Left > -30000 && r.Top > -30000) return;",
  "  int w=r.Right-r.Left, hh=r.Bottom-r.Top;",
  "  if(w < 280) w=284; if(hh < 400) hh=575;",
  "  SetWindowPos(h, new IntPtr(-1), 220, 80, w, hh, 0x0010|0x0040);",
  "  Note(\"E:\"+w+\"x\"+hh);",
  " }",
  /* HideStrangers：还没认出 fx-991 之前用。⚠ 标题为空的窗口一律放过 ——
     窗口刚 CreateWindow 时标题还没设，那一刻把它当"陌生窗口"藏掉，就会出现
     "计算器闪一下就没了、过一会儿又出来"（实测被误藏 102ms）。 */
  " public static int HideStrangers(){",
  "  int n=0;",
  "  for(int i=0;i<Hs.Count;i++){",
  "   if(Ts[i].Length==0) continue;",
  "   if(Ts[i].StartsWith(\"fx-991\", StringComparison.OrdinalIgnoreCase)) continue;",
  "   Park(Hs[i]); Note(\"S:\"+Ts[i]); n++;",
  "  }",
  "  return n;",
  " }",
  /* ⚠ 这里**故意不看 IsWindowVisible**。实测（watch 日志 vs 外部采样器同时比对）：
     Park 之后程序会自己再 ShowWindow 回来，而此时 `IsWindowVisible` 在两个进程里读到的
     结果可能不一致 —— Watch 认为"已经藏好了"跳过，采样器却看到它明晃晃在屏幕上（562ms）。
     对一个只有几个顶层窗口的进程，每 10ms 无脑 Park 一遍的成本可以忽略，
     换来的是"不管你怎么折腾，非 fx-991 的窗口一律按在屏幕外"。 */
  " public static int HideOthers(){",
  "  int n=0;",
  "  for(int i=0;i<Hs.Count;i++){",
  "   if(Ts[i].StartsWith(\"fx-991\", StringComparison.OrdinalIgnoreCase)) continue;",
  "   Park(Hs[i]); Note(\"O:\"+Ts[i]); n++;",
  "  }",
  "  return n;",
  " }",
  " public static string ShowFx(){",
  "  for(int i=0;i<Hs.Count;i++){",
  "   if(!Ts[i].StartsWith(\"fx-991\", StringComparison.OrdinalIgnoreCase)) continue;",
  /* 只在它真的不可见时才 SW_SHOW：每 8ms 无条件 ShowWindow 会让窗口反复重绘，
     肉眼是闪的；TOPMOST 也只在第一次需要（它是幂等的，但调用本身有窗口消息开销）。 */
  "   Unpark(Hs[i]);",
  "   EnsureOnScreen(Hs[i]);",
  "   if(!IsWindowVisible(Hs[i])) ShowWindow(Hs[i],5);",
  "   SetWindowPos(Hs[i], new IntPtr(-1), 0,0,0,0, 0x0001|0x0002);",
  "   return Ts[i];",
  "  }",
  "  return \"\";",
  " }",
  " public static int Spawn(string exe, string cwd){",
  "  STARTUPINFO si=new STARTUPINFO(); si.cb=Marshal.SizeOf(typeof(STARTUPINFO));",
  "  PROCESS_INFORMATION pi;",
  "  if(!CreateProcess(exe, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, cwd, ref si, out pi)) return -1;",
  "  return pi.dwProcessId;",
  " }",
  /* ── 监控循环放在 C# 里 ────────────────────────────────────────────
     不放在 PowerShell 里的原因（实测）：`Start-Sleep -Milliseconds 8` 加解释器开销
     实际是 **46ms/轮**（`_dbg-calchide2.ps1` 量到 iters=89 / 4089ms），而工具窗从创建
     到被藏要跨一轮 —— 用户就看到几十毫秒到半秒的白块。搬进 C# + timeBeginPeriod(1)
     之后是 ~10ms/轮。 */
  " [DllImport(\"winmm.dll\")] public static extern uint timeBeginPeriod(uint ms);",
  " [DllImport(\"winmm.dll\")] public static extern uint timeEndPeriod(uint ms);",
  " public static int LastTop; public static int CurMs;",
  /* 取证用：把"第几毫秒藏了哪个标题"记下来。回归/排障时能一眼看出是"没轮到它"还是
     "藏了又被程序 Show 回来"，比在外部猜窗口为什么还亮着有效得多。 */
  " public static StringBuilder Log = new StringBuilder();",
  " static void Note(string t){ if(Log.Length<1600){ Log.Append(CurMs).Append(':').Append(t).Append(';'); } }",
  " public static string ShowFxIfHidden(){",
  "  for(int i=0;i<Hs.Count;i++){",
  "   if(!Ts[i].StartsWith(\"fx-991\", StringComparison.OrdinalIgnoreCase)) continue;",
  "   bool up=Unpark(Hs[i]);",
  "   EnsureOnScreen(Hs[i]);",
  "   if(up || !IsWindowVisible(Hs[i])){ ShowWindow(Hs[i],5); Note(\"U:\"+(up?\"1\":\"0\")); }",
  "   return Ts[i];",
  "  }",
  "  return \"\";",
  " }",
  /* TOPMOST 不需要每轮刷：轮询期每 400ms 一次就够，否则每 10ms 跟窗口管理器打一次交道 */
  " public static void TopFx(){",
  "  for(int i=0;i<Hs.Count;i++){",
  "   if(!Ts[i].StartsWith(\"fx-991\", StringComparison.OrdinalIgnoreCase)) continue;",
  "   EnsureOnScreen(Hs[i]);",
  "   SetWindowPos(Hs[i], new IntPtr(-1), 0,0,0,0, 0x0001|0x0002);",
  "   return;",
  "  }",
  " }",
  " public static string Watch(uint pid, int stabilizeMs){",
  "  int fxMs=0, hid=0; string keep=\"\";",
  "  LastTop=-10000; Log.Length=0;",
  "  timeBeginPeriod(1);",
  "  try{",
  "   var sw=Stopwatch.StartNew();",
  "   while(sw.ElapsedMilliseconds < 20000){",
  "    Collect(pid);",
  "    int now=(int)sw.ElapsedMilliseconds; CurMs=now;",
  "    if(HasFx){",
  "     if(fxMs==0) fxMs=now;",
  "     hid += HideOthers();",
  "     string k=ShowFxIfHidden(); if(k.Length>0) keep=k;",
  "     if(now-LastTop > 400){ TopFx(); LastTop=now; }",
  "    } else {",
  "     hid += HideStrangers();",
  "    }",
  "    if(fxMs>0 && now-fxMs > stabilizeMs) break;",
  "    Thread.Sleep(10);",
  "   }",
  "  } finally { timeEndPeriod(1); }",
  /* LOG 里带中文标题（"CasioEmuNeo模拟器"），Node 按 UTF-8 收 —— psRunAsync 那边已经
     把 [Console]::OutputEncoding 设成 UTF8 了。 */
  "  return \"ok|\"+pid.ToString()+\"|\"+keep+\"|\"+hid.ToString()+\"|\"+fxMs.ToString()+\"|\"+Log.ToString();",
  " }",
  /* 一次性收敛（置顶 / 叫回用） */
  " public static string Fix(uint pid){",
  "  Collect(pid);",
  "  string keep=\"\"; int hid=0;",
  "  if(HasFx){ hid=HideOthers(); keep=ShowFxIfHidden(); TopFx(); }",
  "  else { hid=HideStrangers(); }",
  "  return \"ok|\"+keep+\"|\"+hid.ToString();",
  " }",
  "}",
  "'@"
].join("\n");
const PS_CALC_HEAD = [
  "$ErrorActionPreference='SilentlyContinue'",
  /* 窗口标题里有中文（"CasioEmuNeo模拟器"）—— 不设 UTF-8 输出编码，
     Node 按 utf8 收就是乱码（判断 fx-991 不受影响，但回报给用户的 keep 会花掉） */
  "try{[Console]::OutputEncoding=[System.Text.Encoding]::UTF8}catch{}",
  PS_CALC_TYPE
].join("\n");
const psq = s => String(s == null ? "" : s).replace(/'/g, "''");   /* PowerShell 单引号串转义 */

/* 启动：编译 → CreateProcess → C# 侧 10ms 收敛（含 fx-991 出现后的 4s 稳定期） */
function psCalcLaunchScript(exe, cwd) {
  return [
    PS_CALC_HEAD,
    "$tpid=[WbxCalc]::Spawn('" + psq(exe) + "','" + psq(cwd) + "')",
    "if($tpid -lt 0){ Write-Output 'spawnfail|0||0|0'; exit 0 }",
    "Write-Output ([WbxCalc]::Watch([uint32]$tpid, 4000))"
  ].join("\n");
}
/* 置顶/叫回：不启动，只把现有窗口收敛一次 */
function psCalcRaiseScript(pid) {
  return [
    PS_CALC_HEAD,
    "Write-Output ([WbxCalc]::Fix([uint32]" + (parseInt(pid, 10) || 0) + "))"
  ].join("\n");
}

/* 进程是按 PID 记的：计算器由 PowerShell CreateProcess 启动（为了让 Add-Type 编译
   发生在窗口创建之前），拿不到 Node 的 ChildProcess 对象，只能用 PID 管。 */
function calcAlive() {
  if (!calcPid) return false;
  try { process.kill(calcPid, 0); return true; }
  catch (e) { return !!(e && e.code === "EPERM"); }   /* EPERM = 进程在，只是不让发信号 */
}
ipcMain.handle("calc-state", () => {
  const dir = calcSrcDir();
  if (!calcAlive()) { calcPid = 0; calcSel = ""; }
  return {
    available: !!dir,
    running: calcAlive(),
    model: calcSel,
    models: Object.keys(CASIO_MODELS).map(k => ({ key: k, dir: CASIO_MODELS[k], name: CASIO_NAMES[k] })),
    workDir: dir ? "" : "missing"
  };
});
/* 并发互斥：await 期间第二个 invoke 会通过 calcAlive() 判断（旧进程还在关），
   两边各起一个 CreateProcess，后完成者覆盖 calcPid → 屏幕上两个计算器，
   先起的那个成孤儿（calc-close / will-quit 都杀不到）。复用同一个 Promise。 */
let _calcLaunching = null;
ipcMain.handle("calc-launch", async (evt, key) => {
  if (_calcLaunching) return _calcLaunching;
  _calcLaunching = _calcLaunchInner(key).finally(() => { _calcLaunching = null; });
  return _calcLaunching;
});
async function _calcLaunchInner(key) {
  const res = { ok: false, keep: "", hidden: 0, total: 0, error: "", model: "" };
  try {
    const src = calcSrcDir();
    if (!src) { res.error = "计算器组件缺失，请重新安装"; return res; }
    const model = CASIO_MODELS[key] || CASIO_MODELS.x;
    const dir = calcWorkDir();
    if (!dir) { res.error = "计算器无法启动（文件夹不可用）"; return res; }
    /* 只允许一个实例：换型号 = 先关旧的再起新的 */
    if (calcAlive()) {
      try { process.kill(calcPid); } catch (e) { }
      await new Promise(r => setTimeout(r, 500));
    }
    calcWriteModel(dir, model);
    const exe = path.join(dir, "CasioEmuNeu.exe");
    if (!fs.existsSync(exe)) { res.error = "找不到 CasioEmuNeu.exe"; return res; }
    /* 一次 PowerShell 调用里完成：编译 → CreateProcess → 高频收敛 → 输出结果。
       30s 超时是给"编译 1.5s + 起窗口 0.5s + 稳定期 2.5s + 余量"留的。
       CASIO_ENV 顺着 PowerShell → CreateProcess(env=NULL) 一路继承到计算器进程（见常量注释）。 */
    const out = await psRunAsync(psCalcLaunchScript(exe, dir), 35000, CASIO_ENV);
    const seg = String(out || "").split("|");
    if (seg[0] === "ok") {
      calcPid = parseInt(seg[1], 10) || 0;
      calcSel = calcPid ? (key || "x") : "";
      res.model = CASIO_NAMES[calcSel] || "";
      res.keep = seg[2] || "";
      res.hidden = parseInt(seg[3], 10) || 0;
      res.total = res.hidden;
      /* 取证：第几毫秒藏了哪个窗口（排障用，正常使用不看） */
      res.watch = seg[5] || "";
      res.fxMs = parseInt(seg[4], 10) || 0;
      if (res.keep) { res.ok = true; }
      else {
        /* 进程起来了但没找到 fx-991 标题 → 如实回报（这时窗口是全部隐藏的，
           用户什么也看不到，得让他知道"起了但没认出来"）。 */
        res.error = "计算器起来了，但窗口没出现（已自动隐藏，请重新打开）";
        res.ok = true;
      }
      if (!calcPid) { res.error = "计算器进程启动失败"; res.ok = false; }
    } else {
      res.error = seg[0] === "spawnfail" ? "计算器启动失败" : "等待计算器窗口超时";
      res.ok = calcAlive();
    }
    return res;
  } catch (e) { res.error = String((e && e.message) || e); return res; }
}
ipcMain.handle("calc-raise", async () => {
  if (!calcAlive()) return { ok: false, error: "计算器未运行" };
  if (process.platform !== "win32") return { ok: false, error: "仅 Windows" };
  try {
    const out = await psRunAsync(psCalcRaiseScript(calcPid), 30000);
    const seg = String(out || "").split("|");
    return { ok: seg[0] === "ok" && !!seg[1], keep: seg[1] || "" };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
ipcMain.handle("calc-close", () => {
  try { if (calcAlive()) process.kill(calcPid); } catch (e) { }
  calcPid = 0; calcSel = "";
  return { ok: true };
});

/* ══════════════════ 1.4.61 函数绘制器（独立窗口） ══════════════════
   用户要求：渲染器要**单独一个窗口**、坐标轴能缩放、渲染图大小能缩放，
   再把图截屏（剪贴板也可以）贴回画布 —— 不是嵌在白板里。
   所以这里开第二个 BrowserWindow 加载 plot.html，白板只负责"接收图片"。

   图片回传走 IPC 而不是系统剪贴板：剪贴板方案要抢焦点（写入后还得让用户去白板里
   手动粘贴），IPC 直传是"点一下就在画板上"，且不依赖剪贴板内容被别的程序覆盖。
   同时保留「复制图片」按钮写系统剪贴板，用户想贴到微信/Word 时用。 */
let plotWin = null;
function plotOpen() {
  try {
    if (plotWin && !plotWin.isDestroyed()) { plotWin.show(); plotWin.focus(); return { ok: true, reused: true }; }
    /* 1.4.63：1.4.62 的 1180×840 装不下「大书写区 + 卡西欧键盘 + 2D 公式列表」，
       侧栏加宽到 408、书写区默认 240px。高度取「工作区 − 60，最多 1000」——
       不写死 1000：1366×768 这类小屏会把窗口顶出屏幕外（标题栏拖不到）。
       侧栏本身已经分了两区（键盘钉底），所以窗口再矮也只是上区滚动，键盘不会被切。 */
    let wW = 1280, wH = 900;
    try {
      const wa = require("electron").screen.getPrimaryDisplay().workAreaSize;
      wW = Math.max(900, Math.min(1280, (wa.width || 1300) - 40));
      wH = Math.max(700, Math.min(1000, (wa.height || 960) - 60));
    } catch (e) { }
    plotWin = new BrowserWindow({
      width: wW, height: wH, minWidth: 900, minHeight: 640,
      title: "函数绘制器 — ZCL 白板",
      backgroundColor: "#f5f6f8",
      autoHideMenuBar: true,
      show: false,
      icon: path.join(__dirname, "icon.png"),
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        backgroundThrottling: !QUIET,
        preload: path.join(__dirname, "preload.js")
      }
    });
    /* 回归静默：与主窗口同一条规矩 —— 透明可见而不是 show:false，
       否则 plot.html 里的 requestAnimationFrame 不跑，曲线一张都画不出来（假 FAIL）。 */
    if (QUIET) {
      try { plotWin.setSkipTaskbar(true); } catch (e) { }
      try { plotWin.setFocusable(false); } catch (e) { }
      plotWin.once("ready-to-show", () => { try { plotWin.setOpacity(0); plotWin.showInactive(); } catch (e) { } });
    } else {
      plotWin.once("ready-to-show", () => { try { plotWin.show(); } catch (e) { } });
    }
    /* 1.4.62：走 wbapp:// 而不是 file:// —— 手写识别要 fetch 模型与 wasm、
       还要 ES module import，file:// 下这些全被 CORS 拒。 */
    plotWin.loadURL(WBAPP + "://app/plot.html");
    plotWin.on("closed", () => { plotWin = null; });
    return { ok: true };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
}
ipcMain.handle("plot-open", () => plotOpen());
/* 绘制器 → 白板。dataUrl 是 PNG；w/h 是"在绘制器里看起来多大"（CSS px），
   白板上就按这个尺寸落地，做到所见即所得。 */
ipcMain.handle("plot-insert", (evt, p) => {
  try {
    const d = p && p.dataUrl;
    if (!d || !/^data:image\//.test(d)) return { ok: false, error: "没有可插入的图片" };
    if (!win || win.isDestroyed()) return { ok: false, error: "白板窗口不在" };
    win.webContents.send("plot-image", { dataUrl: d, w: p.w || 0, h: p.h || 0 });
    return { ok: true };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
/* 绘制器「复制图片」：与白板那边「复制为图片」共用同一条写剪贴板实现
   （Electron 45 没有 clipboard.writeImage，必须走 ClipboardItem）。 */
ipcMain.handle("plot-copy-image", (evt, dataUrl) => writeClipboardImage(dataUrl));
ipcMain.handle("plot-close", () => {
  try { if (plotWin && !plotWin.isDestroyed()) plotWin.close(); } catch (e) { }
  plotWin = null;
  return { ok: true };
});

/* ===== 1.4.73：PDF 导出（矢量）=====
   为什么用 printToPDF 而不是引入 PDF 库：Electron 自带、离线、无新依赖，
   而且它会按矢量重放 SVG（页面里放的就是 buildSVG 的产物），文字/线条在 PDF 里
   仍然是矢量的，放大不糊。
   做法：把调用方给的 HTML 落到临时文件（data URL 装不下几 MB 的 SVG）→ 隐藏窗口
   loadFile → printToPDF → 写盘 → 清临时文件。
   `payload.path` 给了就直接写那儿（自动化测试用，不弹对话框）；没给就弹另存为。 */
/* ============== 1.4.77：数位板连接检测（Windows PnP，规范标识，不认品牌） ==============
   为什么不用品牌名：用户明确要求"不局限于我这块数位板，别的数位板也要可以识别"。
   任何符合 HID 规范的笔/数位板，Windows 都会给它带 `HID_DEVICE_UP:000D_U:0002`（Pen）
   或 `HID_DEVICE_UP:000D_U:0001`（Digitizer）的 HardwareID —— 这是 Usage Page 0x0D，
   与厂商无关（Wacom / Huion / XP-Pen / GAOMON / 国产小板 / Surface 笔都符合）。
   本机实测：GAOMON 的品牌名只出现在一个 ROOT\HIDCLASS 虚拟节点上，真正可用的标识是
   "符合 HID 标准的手写笔" + `HID_DEVICE_UP:000D_U:0002`，所以按品牌匹配反而会漏。

   两条排除规则（都是为了"宁可漏检，不可误判"）：
     · `U:0004` 是 Touch Screen（触摸屏）—— 笔记本/一体机的内置触摸屏也会挂 Digitizer，
       但它同时报 U:0004，必须排除；含 U:0002（Pen）时仍然算（二合一设备确实有笔）。
     · `HID_DEVICE_SYSTEM_MULTIAXIS` 单独不可信 —— Precision Touchpad（触摸板）也用它。
   检测失败（超时/被安全策略拦）时**不改状态**，由渲染层保留上一次结论：
   误判成"没有板子"会让鼠标突然能画（用户以为设置失效），比多等一次探测糟得多。 */
const PEN_PROBE_PS = [
  "$ErrorActionPreference='SilentlyContinue'",
  "try{[Console]::OutputEncoding=[Text.Encoding]::UTF8}catch(e){}",
  "$rxPen='HID_DEVICE_UP:000D_U:0002'",
  "$rxDig='HID_DEVICE_UP:000D_U:0001'",
  "$rxTouch='HID_DEVICE_UP:000D_U:0004'",
  "$list=New-Object System.Collections.ArrayList",
  "foreach($d in (Get-CimInstance Win32_PnPEntity)){",
  "  $hw=$d.HardwareID",
  "  if(-not $hw){continue}",
  "  if($hw -match $rxPen){[void]$list.Add([pscustomobject]@{name=[string]$d.Name;kind='pen'})}",
  "  elseif(($hw -match $rxDig) -and -not ($hw -match $rxTouch)){[void]$list.Add([pscustomobject]@{name=[string]$d.Name;kind='digitizer'})}",
  "}",
  "[pscustomobject]@{connected=($list.Count -gt 0);devices=$list} | ConvertTo-Json -Compress -Depth 4"
].join("\n");

let _penProbeAt = 0, _penProbeConnected = false, _penProbeDevices = [], _penProbeOk = false;
let _penProbeBusy = null;
/* 只有"人手动打开的应用"才自动探测。带 `--remote-debugging-port` 一律是自动化/回归，
   探测要起一次子进程（0.5~1s CPU），会打断对时序敏感的套件（实测 `check-dirtyfull` 的
   "撤销走局部还是走分带"首跑因此多红了几条）。回归要测探测时自己调 `penBridge.probe()`，
   那条路径不受这个开关限制。 */
const PEN_AUTO_PROBE = !process.argv.some((a) => /^--remote-debugging/.test(String(a || "")));

function penProbeRun() {
  return new Promise((resolve) => {
    if (process.platform !== "win32") return resolve({ ok: false, connected: false, devices: [], err: "platform" });
    let done = false;
    const fin = (v) => { if (done) return; done = true; try { clearTimeout(t); } catch (e) { } resolve(v); };
    const t = setTimeout(() => fin({ ok: false, connected: false, devices: [], err: "timeout" }), 9000);
    if (t.unref) t.unref();
    try {
      execFile("powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", PEN_PROBE_PS],
        { windowsHide: true, timeout: 12000, maxBuffer: 8 << 20 },
        (err, stdout) => {
          if (err) return fin({ ok: false, connected: false, devices: [], err: String(err.message || err).slice(0, 200) });
          let o = null;
          try { o = JSON.parse(String(stdout || "").trim()); }
          catch (e) { return fin({ ok: false, connected: false, devices: [], err: "bad-json" }); }
          let devs = (o && o.devices) || [];
          if (devs && !Array.isArray(devs)) devs = [devs];
          devs = devs.map((d) => ({ name: String((d && d.name) || ""), kind: String((d && d.kind) || "") }))
                     .filter((d) => d.name);
          fin({ ok: true, connected: !!(o && o.connected), devices: devs });
        });
    } catch (e) {
      fin({ ok: false, connected: false, devices: [], err: String((e && e.message) || e) });
    }
  });
}

ipcMain.handle("pen-device-probe", async () => {
  if (_penProbeBusy) return _penProbeBusy;
  _penProbeBusy = penProbeRun().then((r) => {
    const at = Date.now();
    if (r.ok) { _penProbeOk = true; _penProbeConnected = r.connected; _penProbeDevices = r.devices; }
    _penProbeAt = at;
    _penProbeBusy = null;
    return { ...r, at: at, cached: false };
  }).catch((e) => {
    _penProbeBusy = null;
    return { ok: false, connected: false, devices: [], err: String((e && e.message) || e), at: Date.now() };
  });
  return _penProbeBusy;
});
/* 只读上次结论（0ms）：渲染层启动时先取一份，避免"打开应用后头几秒看起来没生效" */
ipcMain.handle("pen-device-cached", () => ({
  ok: _penProbeOk, connected: _penProbeConnected, devices: _penProbeDevices, at: _penProbeAt,
  cached: true, auto: PEN_AUTO_PROBE
}));

ipcMain.handle("pdf-export", async (evt, payload) => {
  const p = payload || {};
  let target = p.path || null;
  if (!target) {
    const w = BrowserWindow.fromWebContents(evt.sender);
    const r = dialog.showSaveDialogSync(w, {
      title: "导出 PDF",
      defaultPath: path.join(app.getPath("downloads"), safeFileName(p.defaultName || "白板.pdf", "白板.pdf")),
      filters: [{ name: "PDF 文档", extensions: ["pdf"] }]
    });
    if (!r) return { canceled: true };
    target = r;
  }
  const tmp = path.join(os.tmpdir(), "wb-pdf-" + Date.now() + "-" + Math.random().toString(36).slice(2) + ".html");
  let win = null;
  try {
    fs.writeFileSync(tmp, String(p.html || ""), "utf8");
    win = new BrowserWindow({
      show: false,
      width: 1280, height: 900,
      webPreferences: { offscreen: false, javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false }
    });
    await win.loadFile(tmp);
    const buf = await win.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      margins: { top: 0, bottom: 0, left: 0, right: 0 }
    });
    fs.writeFileSync(target, buf);
    return { ok: true, path: target, bytes: buf.length };
  } catch (e) {
    return { error: String((e && e.message) || e) };
  } finally {
    try { if (win) win.destroy(); } catch (e) { }
    try { fs.unlinkSync(tmp); } catch (e) { }
  }
});

ipcMain.handle("save-file", (evt, payload) => {
  const w = BrowserWindow.fromWebContents(evt.sender);
  const r = dialog.showSaveDialogSync(w, {
    title: "保存文件",
    defaultPath: path.join(app.getPath("downloads"), safeFileName(payload && payload.defaultName, "export")),
    filters: [
      { name: "所有文件", extensions: ["*"] },
      { name: "SVG / PNG", extensions: ["svg", "png"] }
    ]
  });
  if (!r) return { canceled: true };
  try {
    let buf;
    if (payload && payload.base64 != null) buf = Buffer.from(payload.base64, "base64");
    else buf = Buffer.from(payload && payload.utf8 != null ? payload.utf8 : "", "utf8");
    fs.writeFileSync(r, buf);
    return { ok: true, path: r };
  } catch (e) { return { error: String((e && e.message) || e) }; }
});

/* 文件导出：拦截下载，弹"另存为"对话框（保持页面 a[download] 逻辑不变） */
app.on("web-contents-created", (e, contents) => {
  /* 所有窗口共用 defaultSession：主窗、绘制器窗、每次 pdf-export 的隐藏窗都会走到这里，
     旧代码每次都再挂一条 will-download → 监听器随使用次数线性增长，
     一旦走 a[download] 回退路径，一次下载会弹 N 个"另存为"。按 session 去重。 */
  const sess = contents.session;
  if (sess.__wbDownloadHooked) return;
  sess.__wbDownloadHooked = true;
  sess.on("will-download", (event, item) => {
    event.preventDefault();
    const suggested = safeFileName(item.getFilename(), "export");
    const r = dialog.showSaveDialogSync(win, {
      title: "保存文件",
      defaultPath: path.join(app.getPath("downloads"), suggested),
      filters: [
        { name: "所有文件", extensions: ["*"] },
        { name: "SVG / PNG", extensions: ["svg", "png"] }
      ]
    });
    if (r) {
      item.setSavePath(r);
      item.once("done", (e, state) => {
        if (state === "completed" && win) {
          dialog.showMessageBox(win, {
            type: "info", title: "导出完成",
            message: "文件已保存：\n" + r,
            buttons: ["知道了", "打开所在文件夹"]
          }).then(res => {
            if (res.response === 1) require("electron").shell.showItemInFolder(r);
          }).catch(() => {});
        }
      });
      item.resume();
    } else {
      item.cancel();
    }
  });
});

const { session, desktopCapturer } = require("electron");
/* ===== 1.4.65：文件关联 —— 双击 .zclboard 用本程序打开 =====
   关联本身由安装包（electron-builder 的 fileAssociations）或 build/register-fileassoc.ps1
   写进注册表；主进程这边只负责两件事：
     ① 从命令行里挑出存档路径，等窗口加载完再交给渲染进程；
     ② 单实例：已经开着的时候再双击一个文件，不许开第二个进程（两个进程写同一份
        IndexedDB = 互相覆盖），改成把文件转交给现有窗口。
   ⚠ 回归/调试模式（带 --remote-debugging-port）**不抢单实例锁** —— 那边会并行起多个实例，
     抢锁会让它们互相挡掉（历史回归全靠这个前提）。 */
const BOARD_EXT_RE = /\.(zclboard|whiteboard)$/i;
function boardPathFromArgv(argv) {
  for (const a of (argv || [])) {
    if (!a || a.charAt(0) === "-") continue;
    if (!BOARD_EXT_RE.test(a)) continue;
    try { if (fs.existsSync(a)) return path.resolve(a); } catch (e) { }
  }
  return "";
}
let _pendingBoard = boardPathFromArgv(process.argv);
function deliverBoardFile(p) {
  if (!p) return false;
  if (!win || win.isDestroyed()) { _pendingBoard = p; return false; }
  try {
    const buf = fs.readFileSync(p);
    win.webContents.send("wbfile-open", { name: path.basename(p), b64: buf.toString("base64") });
    try { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } catch (e) { }
    return true;
  } catch (e) { console.error("board-file:", e && e.message); return false; }
}
/* 1.4.124：单实例锁**无条件**请求。
   旧写法是"带 --remote-debugging-port 就跳过"（怕自动化测试被锁挡住），结果调试实例与
   用户实例能同时活着、一起写同一个 userData，直接造成上面那段事故。
   现在调试实例已经换到独立 userData（见文件头），锁按目录隔离，自动化照样能跑，
   而**同一个数据目录永远只有一个进程**。 */
{
  const _gotLock = app.requestSingleInstanceLock();
  if (!_gotLock) {
    app.quit();
  } else {
    app.on("second-instance", (e, argv) => {
      const p = boardPathFromArgv(argv);
      if (p && deliverBoardFile(p)) return;
      try { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } } catch (e2) { }
    });
  }
}

app.whenReady().then(() => {
  /* 开发用自检入口：WB_PAN_PROBE=1 时自动打开 123 登录窗口（会话已持久化，登过就直接进），
     配合 WB_PAN_TRACE=1 把真实请求写进 pan-trace.log。正常启动不看这个变量。 */
  if (process.env.WB_PAN_PROBE) setTimeout(() => { try { cloudOpenLogin(); } catch (e) { } }, 2500);
  /* 1.4.125：云端会话保活（目前只对夸克生效，配了才动，没配就是空转一次读配置） */
  try { qkKeepStart(); } catch (e) { }
  /* 1.4.62：绘制器专用的 wbapp:// 协议（见文件头注释）。注册失败也不能拖垮主程序。 */
  try { protocol.handle(WBAPP, wbappHandle); } catch (e) { console.error("wbapp handle:", e && e.message); }
  /* 相机拍摄插入（官方 CmdAddEntAtOzFromCamera）：允许摄像头权限
     1.4.30：音量指示需要麦克风（audioinput）。只放行本应用自己的 file:// 页面，
     别的一律拒 —— 这个 handler 是进程级的，放太宽等于给任何注入页面开麦。 */
  try{
    const isSelf = (wc) => {
      try { return /^file:\/\//i.test(wc.getURL() || ""); } catch(e){ return false; }
    };
    session.defaultSession.setPermissionRequestHandler((wc, permission, cb)=>{
      const ok = permission==="media" || permission==="camera" || permission==="audioCapture" || permission==="display-capture";
      cb(ok && isSelf(wc));
    });
    session.defaultSession.setDevicePermissionHandler(d=>{ return d.deviceType==="videoinput" || d.deviceType==="audioinput"; });
    /* ===== 系统声音（扬声器/耳机）电平捕获（1.4.30）=====
       渲染进程用 getDisplayMedia({video,audio}) 触发这里。Chromium 只能通过
       "桌面音频 loopback" 读到系统正在播放的声音 —— WASAPI loopback 抓的是
       【当前默认输出设备】，所以插拔耳机/切换扬声器后它自动跟着走，不需要额外选设备。
       这里静默给第一块屏幕 + loopback 音频，不弹系统选择框（弹了反而要用户多点一次）。
       注意：audio loopback 仅 Windows 支持，其它平台返回空，渲染端会如实提示。 */
    session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
      try{
        const srcs = await desktopCapturer.getSources({ types:["screen"], thumbnailSize:{ width:0, height:0 } });
        const v = srcs && srcs[0];
        if(!v) return callback({});
        callback({ video: v, audio: process.platform === "win32" ? "loopback" : undefined });
      }catch(e){ console.error("display-media handler:", e && e.message); try{ callback({}); }catch(e2){} }
    }, { useSystemPicker:false });
  }catch(e){console.error("permission handler:",e);}
  /* 窗口创建前修一次：IDB 目录损坏会让渲染进程永远退回 localStorage（卡顿+配额报错） */
  try{ repairIndexedDb(false); }catch(e){}
  createWindow();
  /* ══════ --wb-tray-dump=<file>：托盘菜单快照出口 ══════
     托盘菜单是主进程的原生菜单，渲染层点不到、Playwright 也看不见。
     正常双击启动时这个分支不存在；只有 build/verify/_dbg-tray-menu.js
     显式传参时才把"菜单长什么样"落成 JSON，然后直接 exit（不碰用户数据）。 */
  const _tdArg = process.argv.slice(1).find((a) => a.indexOf("--wb-tray-dump=") === 0);
  if (_tdArg) {
    const _tdFile = _tdArg.slice("--wb-tray-dump=".length);
    setTimeout(() => {
      const out = {};
      /* 测试用配置注入：只在 --wb-tray-dump 分支里、且显式给了 WB_TRAY_CFG 才生效。
         用来验"没有云盘时是灰的 / 配了云盘要亮"这两态 —— 正常启动/真实用户完全碰不到。 */
      try {
        if (process.env.WB_TRAY_CFG) {
          cloudCfgCache = Object.assign({}, cloudCfg() || {}, JSON.parse(process.env.WB_TRAY_CFG));
          out.injected = true;
        }
      } catch (e) { out.injectErr = String(e && e.message); }
      try {
        out.items = trayMenu().items.map((it) => ({
          label: it.label || "",
          enabled: it.enabled !== false,
          type: it.type || "normal",
          role: it.role || ""
        }));
      } catch (e) { out.err = String(e && e.message); }
      try { out.diag = diagCloud(); } catch (e) { out.diagErr = String(e && e.message); }
      out.cloudReady = cloudConfigured();
      out.autoWanted = quitBackupWanted(true);
      /* 自动退出备份的"真要跑"判定（非 force）：看令牌过期/频率/10 分钟间隔。
         单独暴露出来，是为了守住 tokenExp 是**秒**这个单位坑。 */
      out.autoReal = quitBackupWanted(false);
      out.lastBackupText = lastBackupText();
      out.trayCreated = !!ensureTray();
      try { require("fs").writeFileSync(_tdFile, JSON.stringify(out, null, 2)); } catch (e) { }
      app.exit(0);
    }, 1500);
  }
  app.on("activate", () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
/* 主题（1.4.127）：窗口首帧底衬。启动屏未盖住窗口的那一瞬间露出的就是它 ——
   暗色皮肤配 #0b1322、亮色皮肤配 #eef2f8，否则切到亮色主题时启动会闪一下深墨。
   只接受两个白名单值，页面传别的一律忽略（不给任意改窗口色的能力）。 */
const THEME_BG = { dark: "#0b1322", light: "#eef2f8" };
/* 1.4.129：WCO 的按钮区底色也要跟着主题变 —— 它盖在页面右上角，
   不和顶栏玻璃同色的话就会明晃晃地露出一块矩形色块。 */
/* 1.4.132：窗口控制按钮（最小化/最大化/关闭）原来自己带一块**实色底**
   （暗 #0f1725 / 亮 #fbfdff），在顶栏玻璃上就是"右上角一条纯白/纯黑的补丁"。
   WCO 的 color 支持 8 位 hex，给 #00000000 就是让原生层不画底 —— 网页内容
   （也就是顶栏玻璃）直接从按钮下面透上来。
   符号色仍按主题给：亮色玻璃上用深灰、暗色玻璃上用浅灰，保证对比度。 */
const THEME_WCO = {
  dark: { color: "#00000000", symbolColor: "#d8e4f5" },
  light: { color: "#00000000", symbolColor: "#2c3a4d" }
};
ipcMain.on("set-theme", (e, t) => {
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w || !THEME_BG[t]) return;
  try { w.setBackgroundColor(THEME_BG[t]); } catch (err) {}
  if (THEME_WCO[t] && process.platform === "win32") {
    try { w.setTitleBarOverlay(THEME_WCO[t]); } catch (err) {}
  }
});

/* 1.4.89：任何"真退出"都必须先放行 close —— 托盘菜单、app.quit()、Windows 注销/关机
   都会走到 before-quit；漏了这一步，窗口会被 close 拦下，进程永远退不掉。 */
app.on("before-quit", () => { quitForReal = true; });

/* 1.4.136：备份频率 = "关闭软件时"（freq.mode = "quit"）。
   为什么必须由主进程拦：渲染进程能挂的只有 beforeunload，而那里发异步 IPC
   抢不过进程销毁（同步落盘又和 localStorage 写抢同一条链），实测十次里能漏七八次。
   所以改成 before-quit → e.preventDefault() → 通知页面备份 → 页面回执 → 再 quit。
   三道保险：
     ① 只拦一次（_quitBkTried）—— 回执后第二次 app.quit() 直接放行，
        也保证用户"再点一次关闭"一定关得掉，不会被卡两次；
     ② 9 秒超时 —— 云端卡住时不能把软件变成"关不掉"，超时照样退出；
     ③ 没连接 / 没凭据 / 频率不是 quit 时完全不拦，普通退出零延迟。 */
let _quitBkTried = false;
/* 1.4.156：去重间隔。点 X（收进托盘）已经触发过一次备份，紧接着右键"退出"
   不该再全量跑一遍 —— 用户明确要求"中间留些间隔，不要短时间内重复备份"。
   10 分钟：正常使用里"关窗口 → 想起来要退出"通常在这个窗内；
   超过就是真的隔了很久，重来一次没有坏处（增量同步本身很轻）。 */
const QUIT_BK_GAP_MS = 10 * 60 * 1000;
let _lastQuitBkAt = 0;

/* @param force true = 用户在菜单里明确点了"备份/同步并关闭"，跳过频率与间隔判断 */
/* ══════════ 1.4.157：托盘两项不该在"已配网盘"时还是灰的 ══════════
   用户报："我配网盘了，云端也是灰的"。两个原因叠在一起：
   ① 判断门槛写的是 `!!c.url`，而 **url 只有 WebDAV 才有** —— 123 网盘 / 阿里云盘 / 夸克
      走的是登录令牌，url 天然为空 ⇒ 配好了也永远判定"没配"；
   ② 托盘菜单只在启动时 `setContextMenu` 建一次，用户后来在设置里配好（或退出登录），
      没人通知它重建 ⇒ 界面上的状态是"上次启动那一刻"的。
   所以把两件事分开：
   · cloudConfigured() —— 只看"有没有凭据"，决定菜单项亮不亮；
   · quitBackupWanted() —— 才看令牌是否过期、频率、10 分钟间隔，决定"这次要不要真跑"。 */
function cloudConfigured() {
  let c = null;
  try { c = cloudCfg(); } catch (e) { return false; }
  if (!c) return false;
  const ch = String(c.channel || (c.kind === "pan" ? "pan" : "dav"));
  /* 标准 WebDAV：地址 + （密码 或 令牌）。url 是它独有的必填项，别拿去套别的渠道 */
  if (c.kind !== "pan" && ch === "dav") return !!(c.url && (c.pass || c.token));
  /* 网页端登录类渠道：令牌，或按渠道存下的那份凭据（阿里/夸克常只有 cred，没有 token） */
  if (c.token) return true;
  const cred = (c.creds && c.creds[ch]) || c.cred || null;
  return !!(cred && typeof cred === "object" && Object.keys(cred).length > 0);
}

/* 诊断（只在 --wb-tray-dump 分支调用）：回答"配了网盘为什么还是灰"这类问题 ——
   是文件没找到、还是 DPAPI 解不开、还是字段不对。不给渲染层开这个口子。 */
function diagCloud() {
  const f = CLOUD_CONF_FILE();
  const o = {
    confFile: f,
    exists: false, bytes: 0,
    safeStorage: false,
    rawKeys: [], tokLen: 0, credsKeys: [], url: "", channel: "", kind: ""
  };
  try { o.exists = fs.existsSync(f); if (o.exists) o.bytes = fs.statSync(f).size; } catch (e) { }
  try { o.safeStorage = safeStorage.isEncryptionAvailable(); } catch (e) { }
  try {
    const raw = cloudReadRaw();
    if (raw) {
      o.rawKeys = Object.keys(raw);
      o.kind = String(raw.kind || "");
      o.channel = String(raw.channel || "");
      o.url = String(raw.url || "");
      o.tokEncLen = String(raw.tokEnc || "").length;
    }
  } catch (e) { }
  try {
    const c = cloudCfg();
    if (c) { o.tokLen = String(c.token || "").length; o.credsKeys = Object.keys(c.creds || {}); }
  } catch (e) { }
  return o;
}

function quitBackupWanted(force) {
  try {
    const c = cloudCfg();
    /* ⚠ 这里以前也写着 `!c.url` —— 那是"能不能真的连上"的判断，只对 WebDAV 成立。
       123 / 阿里 / 夸克压根没有 url，导致"关闭软件时备份"对这些渠道**一次都没跑过**。 */
    if (!c || !cloudConfigured()) return false;
    const ch = String(c.channel || (c.kind === "pan" ? "pan" : "dav"));
    const cred = (c.creds && c.creds[ch]) || c.cred || null;
    /* 「这次大概能成」= 令牌没过期 / 有密码 / 有可自动刷新的凭据（阿里 refresh_token、夸克 cookie）
       ⚠ tokenExp 存的是**秒**（jwtExp 把 ms 除成秒，见 2600 的 cloudTokenStale 也是按秒比），
       这里以前直接拿它跟 Date.now()（毫秒）比 ⇒ 恒为"已过期" ⇒ 123 网盘的退出自动备份一次都没跑过。 */
    const _expMs = (v) => { const n = Number(v) || 0; return n > 1e11 ? n : n * 1000; };
    const tokOK = !!(c.token && (!c.tokenExp || _expMs(c.tokenExp) > Date.now()));
    const usable = tokOK || !!c.pass ||
      !!(cred && typeof cred === "object" && (cred.rt || cred.refresh_token || cred.cookie));
    /* 手动触发（托盘"立即备份 / 同步并关闭"）：只要配过就让它跑，
       真的失败由渲染层回 ok:false → 气泡说明原因，比"点了没反应"清楚。 */
    if (force) return true;
    if (!usable) return false;
    if (!c.freq || c.freq.mode !== "quit") return false;
    if (Date.now() - _lastQuitBkAt < QUIT_BK_GAP_MS) return false;
    return true;
  } catch (e) { return false; }
}
app.on("before-quit", (e) => {
  if (_quitBkTried || !quitBackupWanted()) return;
  _quitBkTried = true;
  _lastQuitBkAt = Date.now();          /* 记下时间：同一次"关窗→退出"不重复备份 */
  e.preventDefault();
  const win = BrowserWindow.getAllWindows().find((w) => w && !w.isDestroyed());
  let t = 0;
  const go = () => {
    if (t) { clearTimeout(t); t = 0; }
    setTimeout(() => { try { app.quit(); } catch (err) { } }, 60);
  };
  if (!win) { go(); return; }
  t = setTimeout(go, 9000);
  try { win.webContents.send("cloud:quit-backup"); } catch (err) { go(); }
});
ipcMain.on("cloud:quit-backup-done", () => {
  if (!_quitBkTried) return;
  setTimeout(() => { try { app.quit(); } catch (e) { } }, 60);
});
/* 正常退出：渲染进程已把最新内容写入 localStorage（beforeunload 同步落盘），
   此时清理磁盘快照，避免下次启动误提示恢复 */
app.on("will-quit", () => {
  try { if (tray) { tray.destroy(); tray = null; } } catch (e) {}
  try { if (autosavePath && fs.existsSync(autosavePath)) fs.unlinkSync(autosavePath); } catch (e) {}
  /* 计算器进程不是 Node 的 ChildProcess（由 PowerShell CreateProcess 起的），
     Windows 也不会跟着父进程一起死 → 按 PID 手动收 */
  try { if (calcAlive()) process.kill(calcPid); } catch (e) {}
});


/* ══════════════════ 1.4.148 协作（局域网直连，零账号零服务器） ══════════════════
   用户要的形态：一个人开房间拿到 6 位房间号，另一个人输进去就连上。

   【为什么是 TCP 扫描，不是 UDP 广播】
   第一版用 UDP 广播播房间号，实测本机两个实例都收不到 —— Windows 防火墙默认拦
   Electron 的入站 UDP 广播（node.exe 早被授权过所以测试库里能收到，真实装完的软件收不到）。
   更要紧的是广播依赖二层，教室/会议室的 Wi-Fi 常开「客户端隔离」，广播根本过不去。
   于是改成：固定端口 47812 + 对方主动扫本网段。出站 TCP 连接不受防火墙限制，
   也不依赖广播域，一次扫描 254 个地址约 0.8 秒。UDP 广播保留作快速路径，能用就更快。

   协议（帧 = 4 字节大端长度 + UTF-8 JSON）：
     guest → host  {t:"probe", code}         扫到端口后先问"这房间是你吗"
     host  → guest {t:"hit"} / {t:"miss"}    只回一个词，不泄露任何信息
     guest → host  {t:"hello", code, name}   确认后正式握手（新建连接）
     host  → guest {t:"state", objs:[...]}   全量对齐
     之后双向 {t:"ops", add/del/upd}
   房间号只有 6 位，所以 probe 用**定长时间比较**意义不大（还没连上就先拒了），
   真正的保护是：房间只存在一次会话期间，且 host 只接受 code 完全一致的 hello。 */
const _coDgram = require("dgram");
const _coNet = require("net");

const CO = {
  FIXED_PORT: 47812,
  UDP_PORT: 47811,
  ANNOUNCE_MS: 40000,
  role: "",
  code: "",
  board: "",
  server: null,
  sockets: new Set(),
  udp: null,
  annTimer: null,
  annUntil: 0,
  win: null,
  peers: 0
};

function coEmit(payload) {
  try {
    const wc = CO.win;
    if (wc && !wc.isDestroyed()) wc.send("collab:event", payload);
  } catch (e) { }
}

function coFrame(obj) {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body]);
}

function coLanIPv4() {
  const out = [];
  try {
    const ifs = os.networkInterfaces();
    for (const k of Object.keys(ifs)) {
      for (const a of ifs[k] || []) {
        if (a && (a.family === "IPv4" || a.family === 4) && !a.internal) out.push(a.address);
      }
    }
  } catch (e) { }
  return out;
}

/* 数据通道：4 字节长度前缀 + JSON，支持一次 read 里带多条 */
function coAttach(sock, tag, initialBuf) {
  const id = tag || ("p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6));
  let buf = initialBuf && initialBuf.length ? Buffer.from(initialBuf) : Buffer.alloc(0);

  const drain = () => {
    while (buf.length >= 4) {
      const n = buf.readUInt32BE(0);
      if (n > 64 * 1024 * 1024) { try { sock.destroy(); } catch (e) { } return; }
      if (buf.length < 4 + n) return;
      const text = buf.slice(4, 4 + n).toString("utf8");
      buf = buf.slice(4 + n);
      let msg = null;
      try { msg = JSON.parse(text); } catch (e) { continue; }
      coEmit({ type: "data", id, msg });
    }
  };

  sock.setNoDelay(true);
  sock.on("data", (chunk) => { buf = Buffer.concat([buf, chunk]); drain(); });
  const bye = () => {
    if (!CO.sockets.has(sock)) return;
    CO.sockets.delete(sock);
    CO.peers = CO.sockets.size;
    coEmit({ type: "peer-close", id, peers: CO.peers });
  };
  sock.on("close", bye);
  sock.on("error", bye);

  CO.sockets.add(sock);
  CO.peers = CO.sockets.size;
  coEmit({ type: "peer-open", id, peers: CO.peers, role: CO.role });
  if (buf.length) drain();          // hello 那帧可能已经一起到了
  return id;
}

/* ---------- host：固定端口上的三态处理（probe / hello / 其它） ---------- */
function coHandleIncoming(sock) {
  sock.setNoDelay(true);
  let buf = Buffer.alloc(0);
  let decided = false;
  const kill = () => { try { sock.destroy(); } catch (e) { } };
  const t = setTimeout(() => { if (!decided) kill(); }, 6000);

  const onErr = () => { clearTimeout(t); kill(); };
  sock.on("error", onErr);

  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (buf.length < 4) return;
    const n = buf.readUInt32BE(0);
    if (n > 4 * 1024 * 1024) { clearTimeout(t); kill(); return; }
    if (buf.length < 4 + n) return;
    const text = buf.slice(4, 4 + n).toString("utf8");
    buf = buf.slice(4 + n);
    let m = null;
    try { m = JSON.parse(text); } catch (e) { }

    if (m && m.t === "probe") {
      decided = true;
      clearTimeout(t);
      try {
        sock.write(coFrame({ t: String(m.code) === CO.code ? "hit" : "miss" }));
        sock.end();
      } catch (e) { }
      return;
    }
    if (m && m.t === "hello") {
      decided = true;
      clearTimeout(t);
      if (String(m.code) !== CO.code) {
        try { sock.write(coFrame({ t: "deny" })); sock.end(); } catch (e) { }
        return;
      }
      if (CO.sockets.size >= 1) {         // 1 对 1，第三个人进不来
        try { sock.write(coFrame({ t: "busy" })); sock.end(); } catch (e) { }
        return;
      }
      sock.removeListener("data", onData);
      sock.removeListener("error", onErr);
      const peerId = coAttach(sock, "g1", buf);
      /* hello 是主进程在这里读掉的（要靠它判断房间号），但对渲染层来说它仍是
         协议的第一帧 —— 必须补发一次，否则 host 永远不知道"有人已经连上了"，
         表现就是画面能单向同步、状态却一直显示未连接。 */
      coEmit({ type: "data", id: peerId, msg: m });
      return;
    }
    clearTimeout(t);
    kill();
  };
  sock.on("data", onData);
}

function coAnnouncePkt() {
  return Buffer.from(JSON.stringify({
    wb: "zclwb", v: 1, code: CO.code, port: CO.FIXED_PORT,
    board: CO.board, host: os.hostname()
  }), "utf8");
}
function coUdpSend() {
  if (!CO.udp || CO.role !== "host") return;
  const pkt = coAnnouncePkt();
  try {
    CO.udp.setBroadcast(true);
    CO.udp.send(pkt, 0, pkt.length, CO.UDP_PORT, "255.255.255.255");
    for (const ip of coLanIPv4()) {
      const seg = ip.split(".");
      if (seg.length === 4) {
        try { CO.udp.send(pkt, 0, pkt.length, CO.UDP_PORT, seg.slice(0, 3).join(".") + ".255"); } catch (e) { }
      }
    }
  } catch (e) { }
}
function coStartAnnounce() {
  coStopAnnounce();
  CO.annUntil = Date.now() + CO.ANNOUNCE_MS;
  CO.udp = _coDgram.createSocket({ type: "udp4", reuseAddr: true });
  CO.udp.on("error", () => { });
  CO.udp.bind(() => {
    coUdpSend();
    CO.annTimer = setInterval(() => {
      if (Date.now() > CO.annUntil) { coStopAnnounce(); return; }
      coUdpSend();
    }, 900);
  });
}
function coStopAnnounce() {
  if (CO.annTimer) { clearInterval(CO.annTimer); CO.annTimer = null; }
  if (CO.udp) { try { CO.udp.close(); } catch (e) { } CO.udp = null; }
}

function coTeardown() {
  coStopAnnounce();
  for (const s of CO.sockets) { try { s.destroy(); } catch (e) { } }
  CO.sockets.clear();
  if (CO.server) { try { CO.server.close(); } catch (e) { } CO.server = null; }
  CO.role = ""; CO.code = ""; CO.board = ""; CO.peers = 0;
}

/* ---------- 扫描：本网段 254 个地址 + 本机回环 ---------- */
function coProbeOne(ip, want, ms) {
  return new Promise((resolve) => {
    let done = false;
    const sock = _coNet.connect({ host: ip, port: CO.FIXED_PORT });
    const fin = (hit) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (e) { }
      resolve(hit ? ip : null);
    };
    sock.setTimeout(ms || 260, () => fin(false));
    sock.on("error", () => fin(false));
    sock.on("connect", () => { try { sock.write(coFrame({ t: "probe", code: want })); } catch (e) { } });
    let buf = Buffer.alloc(0);
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.length < 4) return;
      const n = buf.readUInt32BE(0);
      if (buf.length < 4 + n) return;
      let m = null;
      try { m = JSON.parse(buf.slice(4, 4 + n).toString("utf8")); } catch (e) { }
      fin(!!(m && m.t === "hit"));
    });
  });
}

async function coScan(want) {
  const targets = ["127.0.0.1"];
  for (const ip of coLanIPv4()) {
    const seg = ip.split(".");
    if (seg.length !== 4) continue;
    const base = seg[0] + "." + seg[1] + "." + seg[2] + ".";
    for (let i = 1; i <= 254; i++) targets.push(base + i);
  }
  const uniq = Array.from(new Set(targets));
  const BATCH = 90;
  for (let i = 0; i < uniq.length; i += BATCH) {
    const slice = uniq.slice(i, i + BATCH);
    const hits = await Promise.all(slice.map((ip) => coProbeOne(ip, want, 260)));
    const found = hits.filter(Boolean);
    if (found.length) return found[0];
  }
  return "";
}

/* ---------- 开房 ---------- */
ipcMain.handle("collab-host", (evt, req) => {
  try {
    CO.win = evt.sender;
    coTeardown();
    CO.role = "host";
    CO.code = String((req && req.code) || (100000 + crypto.randomInt(0, 900000)));
    CO.board = (req && req.board) || "";

    return new Promise((resolve) => {
      const srv = _coNet.createServer((sock) => coHandleIncoming(sock));
      srv.once("error", (e) => {
        CO.role = "";
        const hint = e && e.code === "EADDRINUSE"
          ? "端口 47812 被占用（这台电脑上已经开了房间，或者别的程序占了这个端口）"
          : "监听失败：" + (e && e.message);
        resolve({ ok: false, err: hint });
      });
      srv.listen(CO.FIXED_PORT, "0.0.0.0", () => {
        CO.server = srv;
        coStartAnnounce();
        resolve({ ok: true, code: CO.code, port: CO.FIXED_PORT, lan: coLanIPv4() });
      });
    });
  } catch (e) {
    return { ok: false, err: String((e && e.message) || e) };
  }
});

/* ---------- 加入 ---------- */
ipcMain.handle("collab-join", (evt, req) => {
  CO.win = evt.sender;
  const want = String((req && req.code) || "").replace(/\D/g, "");
  if (want.length !== 6) return { ok: false, err: "房间号应是 6 位数字" };
  coTeardown();
  CO.role = "guest";
  CO.code = want;

  return (async () => {
    /* 两条路并行：UDP 广播（快，可能被防火墙拦）+ TCP 扫描（稳）。
       谁先给出房主地址就用谁，另一条立刻放弃。 */
    let udpSock = null;
    const udpFind = new Promise((resolve) => {
      try {
        udpSock = _coDgram.createSocket({ type: "udp4", reuseAddr: true });
        udpSock.on("error", () => resolve(""));
        udpSock.on("message", (buf) => {
          let m = null;
          try { m = JSON.parse(buf.toString("utf8")); } catch (e) { }
          if (m && m.wb === "zclwb" && String(m.code) === want) resolve("udp");
        });
        udpSock.bind(CO.UDP_PORT, () => { try { udpSock.setBroadcast(true); } catch (e) { } });
      } catch (e) { resolve(""); }
      setTimeout(() => resolve(""), 2600);
    });

    const tcpFind = coScan(want).then((ip) => ip || "");

    const winner = await Promise.race([
      udpFind.then((v) => (v ? "udp" : "")),
      tcpFind
    ]);
    let target = "";
    if (winner === "udp") {
      /* UDP 那条只告诉我们"广播能收到"，地址还得从包里取：重新等一条 */
      target = await new Promise((resolve) => {
        const to = setTimeout(() => resolve(""), 1500);
        try {
          udpSock.removeAllListeners("message");
          udpSock.on("message", (buf, rinfo) => {
            let m = null;
            try { m = JSON.parse(buf.toString("utf8")); } catch (e) { }
            if (m && m.wb === "zclwb" && String(m.code) === want) { clearTimeout(to); resolve(rinfo.address); }
          });
        } catch (e) { clearTimeout(to); resolve(""); }
      });
    } else {
      target = winner;
    }
    if (udpSock) { try { udpSock.close(); } catch (e) { } }

    if (!target) {
      CO.role = "";
      return {
        ok: false,
        err: "没找到房间 " + want + "。三个检查点：① 房间号对不对；② 两台设备是不是连的同一个 Wi-Fi；" +
          "③ 第一次用会弹「是否允许 ZCL Whiteboard 访问网络」，如果点了取消，到这里还是连不上 —— " +
          "去 Windows 防火墙的「允许应用通过防火墙」里把 ZCL Whiteboard 的专用网络勾上。"
      };
    }

    /* 正式连接：主进程只把 TCP 通道建起来，**不代发 hello** ——
       协议归渲染层，主进程插手就会发出两条 hello，host 的"只允许一人"判定
       会把第二条当成第三个人直接踢掉（第一版踩过）。 */
    return await new Promise((resolve) => {
      const sock = _coNet.connect({ host: target, port: CO.FIXED_PORT });
      let settled = false;
      const fin = (res) => {
        if (settled) return;
        settled = true;
        if (!res.ok) { try { sock.destroy(); } catch (e) { } }
        resolve(res);
      };
      sock.setNoDelay(true);
      sock.setTimeout(6000, () => fin({ ok: false, err: "连上了但对方没回应（可能已经有人先进去了）" }));
      sock.on("error", (e) => fin({ ok: false, err: "建立连接失败：" + e.message }));
      sock.on("connect", () => {
        sock.setTimeout(0);
        coAttach(sock, "h1", null);
        fin({ ok: true, address: target, port: CO.FIXED_PORT });
      });
    });
  })();
});

/* ---------- 管道 / 状态 ---------- */
ipcMain.on("collab-send", (evt, msg) => {
  const buf = coFrame(msg);
  for (const s of CO.sockets) { try { s.write(buf); } catch (e) { } }
});

ipcMain.handle("collab-state", () => ({
  ok: true, role: CO.role, code: CO.code, peers: CO.peers, lan: coLanIPv4(),
  announceLeftMs: Math.max(0, CO.annUntil - Date.now())
}));

ipcMain.handle("collab-reannounce", () => {
  if (CO.role !== "host") return { ok: false };
  coStartAnnounce();
  return { ok: true };
});

ipcMain.handle("collab-stop", () => { coTeardown(); return { ok: true }; });

app.on("will-quit", () => { try { coTeardown(); } catch (e) { } });

/* ══════════════════ 1.4.150 协作信令（Cloudflare + 公共 MQTT 双通道）══════════════════
   1.4.149 只有一条信令：公共 MQTT 三选一轮换。用户实测「那三个不稳定」——
   公共 broker 会被限流、会整段时间抽风。抽风时的现象很骗人：面板一直停在
   「正在公网寻找房主…」，看着像打洞失败，其实是 SDP 根本没送到对面。

   现在两条通道**同时开着**，谁通就用谁：
     ① Cloudflare Worker（HTTP 长轮询）：自己部署，稳定可控。地址写在
        `signal.conf.json` 的 cf 字段（或环境变量 WB_CF_SIGNAL）；没配置就不启用，
        所以默认仍是零部署可用。
     ② 公共 MQTT：三家**并发**连接（不再轮换）。轮换的代价是"上一家挂掉要等超时
        才知道换"，最快 9 秒；并发是同时在线，任一家活着就能发。

   顺带解决「对方没有公网 IPv6 怎么办」：这两条通道本来就是双向小消息管道，
   打洞失败时直接拿来**转发白板数据**（中继）。笔画 JSON 几百字节到几 KB，
   broker / Worker 都扛得住；QoS0 会丢包，所以房主在中继模式下每 10 秒推一次全量
   （全量是幂等的，重复应用不产生副作用）。延迟从直连 30ms 变成中转 100~300ms，
   但比连不上强，而且不花钱。

   加解密与房间标识都在 src/wbsignal.js；这里只做 IPC 接线。 */
const { Signal } = require("./wbsignal");

/* Cloudflare 信令地址：环境变量优先，其次是随包分发的 signal.conf.json */
function cfBase() {
  const env = process.env.WB_CF_SIGNAL;
  if (env && String(env).trim()) return String(env).trim();
  try {
    const p = path.join(__dirname, "signal.conf.json");
    if (fs.existsSync(p)) {
      const j = JSON.parse(fs.readFileSync(p, "utf8"));
      if (j && j.cf) return String(j.cf).trim();
    }
  } catch (e) { }
  return "";
}

/* Cloudflare 边缘 IP：`*.workers.dev` 在国内被 DNS 污染 + SNI RST，域名那条走不通时
   改用固定 IP + HTTP/80 + Host 头（载荷本身是密文，明文只暴露 worker 名）。
   环境变量 WB_CF_IP 优先（逗号分隔），否则读 signal.conf.json 的 cfIp。 */
function cfIps() {
  const env = process.env.WB_CF_IP;
  if (env && String(env).trim()) return String(env).split(",").map((s) => s.trim()).filter(Boolean);
  try {
    const p = path.join(__dirname, "signal.conf.json");
    if (fs.existsSync(p)) {
      const j = JSON.parse(fs.readFileSync(p, "utf8"));
      if (j && Array.isArray(j.cfIp)) return j.cfIp.map((s) => String(s).trim()).filter(Boolean);
    }
  } catch (e) { }
  return [];
}

const CR = { s: null, win: null, ice: null };

function crEmit(payload) {
  try {
    const wc = CR.win;
    if (wc && !wc.isDestroyed()) wc.send("collab:signal", payload);
  } catch (e) { }
}

function crClose() {
  if (CR.s) { try { CR.s.close(); } catch (e) { } CR.s = null; }
  CR.ice = null;
}

ipcMain.handle("collab-remote-open", async (evt, req) => {
  try {
    CR.win = evt.sender;
    crClose();
    const code = String((req && req.code) || "").replace(/\D/g, "");
    if (code.length < 6) return { ok: false, err: "房间号至少 6 位数字" };
    const role = (req && req.role) === "host" ? "host" : "guest";

    /* WB_NO_MQTT=1 只用于回归：只走 Cloudflare，证明这条分支真的能用 */
    const s = new Signal({ code: code, role: role, baseUrl: cfBase(), cfIp: cfIps(), mqtt: process.env.WB_NO_MQTT !== "1" });
    CR.s = s;
    s.on("sig", (m) => crEmit({ type: "signal", msg: m }));
    s.on("data", (m) => crEmit({ type: "relay-data", msg: m }));
    s.on("status", (st) => crEmit({ type: "provider", cf: st.cf, mqtt: st.mqtt, mqttTotal: st.mqttTotal, relay: st.relay }));

    const r = await s.open();
    /* ICE 配置要在建房之前拿到（TURN 决定"没有 IPv6 时能不能连"），所以这里一并返回。
       没有配置 Cloudflare / 没开 TURN 时只返回 STUN，不额外等待。 */
    const ice = await s.ice();
    CR.ice = ice;
    return {
      ok: r.ok, err: r.err, code: code, role: role,
      topic: r.topic, providers: r.providers, ice: ice,
      cfUrl: !!cfBase()
    };
  } catch (e) {
    return { ok: false, err: String((e && e.message) || e) };
  }
});

/* 信令（SDP）：走所有可用通道 */
ipcMain.on("collab-remote-send", (evt, msg) => {
  if (CR.s) { try { CR.s.sendSig(msg); } catch (e) { } }
});

/* 中继（白板数据）：打洞失败时的兜底，通道相同但语义分开，便于日志与限额统计 */
ipcMain.on("collab-relay-send", (evt, msg) => {
  if (CR.s) { try { CR.s.sendData(msg); } catch (e) { } }
});

ipcMain.handle("collab-remote-info", () => {
  if (!CR.s) return { ok: false, relay: false, cf: false, mqtt: 0, mqttTotal: 0, turn: false };
  const i = CR.s.info();
  return {
    ok: true, topic: i.topic, room: i.room, role: i.role, relay: i.relay,
    cf: i.cf, mqtt: i.mqtt, mqttTotal: i.mqttTotal, base: i.base,
    turn: !!(CR.ice && CR.ice.turn)
  };
});

ipcMain.handle("collab-remote-close", () => { crClose(); return { ok: true }; });

app.on("will-quit", () => { try { crClose(); } catch (e) { } });
