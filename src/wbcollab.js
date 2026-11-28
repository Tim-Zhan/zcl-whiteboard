/* ══════════════════════════════════════════════════════════════════════════
   wbcollab.js —— 白板协作（1.4.150）

   形态：一个人「开房间」拿到 6 位房间号，另一个人在白板里输进去就连上。

   三条传输，按「先近后远、先快后稳」自动降级（用户不需要选，只输号）：
     ① 同一个 Wi-Fi → 主进程 TCP 直连（1.4.148 那套：UDP 广播做加速、TCP 扫网段做兜底）。
        最快、无加密协商开销、不碰公网。
     ② 不同网络 → WebRTC 打洞（DTLS 加密的点对点通道）。
        SDP 走 Cloudflare 长轮询 + 公共 MQTT 双通道（1.4.150），谁通就用谁。
     ③ 打洞打不通（对称 NAT / 没有公网 IPv6 / 封 UDP）→ **中继**：把同一批小消息
        直接经信令通道转发。延迟从 30ms 变成 100~300ms，但不会连不上。
        中继时房主每 10 秒推一次全量（QoS0 会丢包，全量是幂等的，重复应用无副作用）。

   ⚠ 一处必须小心：三条传输的「谁是房主」判定不能混。guest 先在局域网里找 2~3 秒，
     找不到才切远程；host 两条**同时**开着（等局域网来人也等公网信号）。
     混起来会造成 host 认为已经连上、guest 还在找的局面，所以 connected 只由真正建立
     了通道的那一侧置位。

   为什么能做到"零侵入"：
   白板所有对象变更都从同一个函数出去 —— `commit(fn){fn();bumpScene();pushHist();scheduleSave();}`。
   这里在加载后把它包一层，记下改动前后的差异再顺手广播；远端来的改动则直接改 S.objs
   后调 invalidateScene/bumpScene/draw，**不进历史栈**（撤销仍然只管自己做的事）。
   所以 Whiteboard.html 只多两行：一个 <script> 和一个顶栏按钮。

   硬约束（别改坏）：
   1. 只在 window.collabBridge 存在时启用（纯浏览器打开白板文件时不出现按钮）。
   2. 远端应用期间必须置 applying=true，否则会把收到的改动再广播回去（无限回环）。
   3. 远端对象不进 pushHist —— 否则撤销会退到"别人画之前"，一撤一大片。
   4. 不传图片/缩略图/任何 _ 开头的运行时字段；图片跨机器没有 idbKey，传过去是空框。
   ══════════════════════════════════════════════════════════════════════════ */
(function () {
  "use strict";

  if (!window.collabBridge) return;          // 非 Electron 环境：整块不启用

  var ST = {
    role: "",            // "" | "host" | "guest"
    code: "",
    peers: 0,
    connected: false,
    applying: false,     // 正在应用远端改动
    ready: false,        // 已 hook 上主脚本
    peerName: "",
    retry: 0,
    /* ── 跨网（1.4.149/1.4.150）── */
    rtc: null,           // RTCPeerConnection
    dc: null,            // RTCDataChannel（打开后就是数据传输通道）
    lanOn: false,        // 局域网通道是否已经建立
    seekTimer: 0,        // guest 重复喊 hello 的定时器
    lastOffer: 0,        // host 上一次发 offer 的时间（防止重复 hello 把连接反复重建）
    remoteReady: false,  // 信令通道（Cloudflare / MQTT）是否已连上
    ice: null,           // 主进程给的 ICE 配置（含 TURN 时才是完整配置）
    relayOn: false,      // 已降级到中继（P2P 打不通）
    noRtc: false,        // 回归用：关闭打洞，强制只走中继
    relayTimer: 0,       // 中继模式下定期推全量
    pcTimer: 0,          // 打洞看门狗：超时就转中继
    provLogged: "",      // 信令通道状态日志去重
    sentN: 0, recvN: 0,  // 排查用：出口/入口消息计数
    recvLog: [],
    diag: false
  };

  var UI = {};
  var root = null;

  /* ────────────────────────── 对象身份 ──────────────────────────
     协作只需要"这头是哪一条、那头是哪一条"，不能往对象里塞 _cid
     （会进存档、会撞 SNAP_SKIP 规则）。用 WeakMap 在会话内分配，
     对象被回收时映射自然消失，存档一个字节都不多。

     ⚠ 编号必须带【实例前缀】：两台机器各自从 1 开始编号时，B 画的第一笔叫 c1，
       和 A 自己的第一笔同名 —— A 收到后会当成"这一条变了"，直接覆盖掉自己的笔画
       （实测现象：A 的笔画凭空消失，笔数不变）。前缀取 4 位随机，撞车概率 1/160 万。 */
  var SID = (function () {
    var alpha = "0123456789abcdefghijklmnopqrstuvwxyz";
    var b = new Uint8Array(4), s = "", i;
    try { crypto.getRandomValues(b); } catch (e) { for (i = 0; i < 4; i++) b[i] = (Math.random() * 36) | 0; }
    for (i = 0; i < 4; i++) s += alpha[b[i] % alpha.length];
    return s + "-";
  })();
  var cidMap = new WeakMap();
  var cidSeq = 1;
  function cidOf(o) {
    if (!o || typeof o !== "object") return "";
    var v = cidMap.get(o);
    if (!v) { v = SID + (cidSeq++); cidMap.set(o, v); }
    return v;
  }

  /* ══════════════════ 指纹：排除法（1.4.152 重写）══════════════════
     旧实现是【白名单】：只列 type/x/y/rot/sx/sy/w/h/color/width/opacity/z/effect
     + 首尾点。白名单没列到的字段，改了也判成"没变"⇒ 根本不广播。

     实测踩到的坑（每一条都是"一方看得见、另一方看不见"）：
       · 橡皮局部擦除写的是 `o.eraseMask` —— 对方笔迹永远擦不掉；
       · `o.fill`（填充色）、圆角、便签底色、表格单元格 —— 改了不同步；
       · 描边 `o.stroke` / 文字字号 —— 同上。

     现在反过来：遍历对象**全部**自有字段，只跳过「不进存档、画不出来」的运行时字段
     （口径与白板自己的 SER_RUNTIME / SNAP_SKIP 一致）。以后白板加新字段，这里自动覆盖。

     大数组（points 上万点、eraseMask 三千圆盘）只签长度 + 首/尾/中点采样：
     改动一定伴随长度变化或端点位移，采样足够；漏检的中间点会搭下一次 commit 出去。 */
  var SIG_SKIP = {
    img: 1, thumb: 1, imgLoaded: 1, imgError: 1, thumbReady: 1,
    thumbDataUrl: 1, thumbData: 1, dataUrl: 1, idbKey: 1, fileKey: 1
  };

  /* 指纹算成 32 位数值哈希（不用字符串拼接）：
     字符串版每次 commit 要拼 2000 条对象的十几个字段，实测 2000 对象 +11.5ms，
     p90 17ms —— 正好吃掉一帧预算，用户感受就是"开着协作的时候拖东西发涩"。
     数值版只做 Math.imul 累加，同样的对象量降到 3~4ms，碰撞概率 2^-32 量级
     （真撞了也只是那一条延到下一次 commit 再发，不影响正确性）。 */
  var KEYH = Object.create(null);
  function hashNum(h, n) { return Math.imul(h ^ (n | 0), 16777619) | 0; }
  function keyHash(k) {
    var v = KEYH[k];
    if (v !== undefined) return v;
    var h = 2166136261, i;
    for (i = 0; i < k.length; i++) h = hashNum(h, k.charCodeAt(i));
    KEYH[k] = h;
    return h;
  }

  function sigMix(h, v, d) {
    if (v === null) return hashNum(hashNum(h, 0x9e3779b9), 1);
    var t = typeof v, i, n, step;
    if (t === "number") return isFinite(v) ? hashNum(hashNum(h, Math.round(v * 1000) | 0), 2) : hashNum(h, 0x7fffffff);
    if (t === "boolean") return hashNum(h, v ? 3 : 4);
    if (t === "string") {
      n = v.length;
      h = hashNum(hashNum(h, n), 5);
      step = n > 256 ? (n / 256) | 0 : 1;
      for (i = 0; i < n; i += step) h = hashNum(h, v.charCodeAt(i));
      return h;
    }
    if (Array.isArray(v)) {
      n = v.length;
      h = hashNum(hashNum(h, n), 6);
      if (!n || d >= 2) return h;
      if (n <= 12) { for (i = 0; i < n; i++) h = sigMix(h, v[i], d + 1); return h; }
      /* 大数组（points / eraseMask / cells）：长度 + 首/次/中/倒数第二/末 */
      h = sigMix(h, v[0], d + 1);
      h = sigMix(h, v[1], d + 1);
      h = sigMix(h, v[n >> 1], d + 1);
      h = sigMix(h, v[n - 2], d + 1);
      h = sigMix(h, v[n - 1], d + 1);
      return h;
    }
    if (t === "object") {
      if (d >= 2) return h;
      for (var k in v) {
        if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
        if (k.charCodeAt(0) === 95) continue;          // _ 开头
        h = hashNum(h, keyHash(k));
        h = sigMix(h, v[k], d + 1);
      }
      return h;
    }
    return h;
  }

  function sigOf(o) {
    if (!o) return 0;
    var h = 2166136261, k, v;
    for (k in o) {
      if (!Object.prototype.hasOwnProperty.call(o, k)) continue;
      if (k.charCodeAt(0) === 95) continue;            // _ 开头
      if (SIG_SKIP[k]) continue;
      v = o[k];
      if (typeof v === "function") continue;
      h = hashNum(h, keyHash(k));
      h = sigMix(h, v, 0);
    }
    return h;
  }

  /* ── 图片数据指纹 ──
     图片本体是几 MB 的 dataUrl，绝不能塞进普通 ops 包（中继会卡死）。
     只传一个「长度 + 2048 点采样」的短指纹，正文走独立分片通道（见下）。 */
  function imgHash(u) {
    if (!u || typeof u !== "string") return "";
    var n = u.length, h = 2166136261, step = Math.max(1, (n / 2048) | 0), i;
    for (i = 0; i < n; i += step) { h ^= u.charCodeAt(i); h = (h * 16777619) >>> 0; }
    h ^= n; h = (h * 16777619) >>> 0;
    return n.toString(36) + "~" + h.toString(36);
  }

  /* 传输形态：去掉全部运行时字段与跨机器无效的本地句柄 */
  function packObj(o) {
    var out = { __cid: cidOf(o) }, k, v;
    for (k in o) {
      if (!Object.prototype.hasOwnProperty.call(o, k)) continue;
      if (k.charAt(0) === "_") continue;
      if (SIG_SKIP[k]) continue;
      v = o[k];
      if (typeof v === "function") continue;
      out[k] = v;
    }
    if (o.type === "image" && !imgHold.has(o)) {
      var h = imgHash(o.dataUrl);
      if (h) { out.__imgH = h; out.__imgLen = o.dataUrl.length; }
    }
    return out;
  }

  /* 远端草稿笔画（正在写、还没抬笔的那条）只存在于本地预览，绝不能回传 */
  var liveRemote = new WeakSet();

  /* 收到图片对象但正文还没到：先挂一张 1×1 透明图，避免白板把"三源皆空"判成
     加载失败、给用户画一块灰底红字。用 WeakSet 而不是 o._xxx 字段 ——
     新字段要同步进 SER_RUNTIME / SNAP_SKIP，那要动 2MB 主脚本（红线 200 区）。 */
  var IMG_HOLD = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  var imgHold = new WeakSet();

  function canSync(o) {
    if (!o || typeof o !== "object") return false;
    if (o._live) return false;                       // 本地正在写的笔画：走 live 通道
    if (liveRemote.has(o)) return false;             // 远端正在写的笔画：不回传
    return true;
  }

  /* ────────────────────────── 差异计算 ────────────────────────── */
  function snapIndex() {
    var m = new Map(), i, o;
    for (i = 0; i < S.objs.length; i++) {
      o = S.objs[i];
      if (!canSync(o)) continue;
      m.set(cidOf(o), sigOf(o));
    }
    return m;
  }

  function diffFrom(idx) {
    var add = [], del = [], upd = [], seen = new Map(), i, o, c, s;
    for (i = 0; i < S.objs.length; i++) {
      o = S.objs[i];
      if (!canSync(o)) continue;
      c = cidOf(o); s = sigOf(o);
      seen.set(c, 1);
      if (!idx.has(c)) { add.push(packObj(o)); }
      else if (idx.get(c) !== s) { upd.push(packObj(o)); }
    }
    idx.forEach(function (_, c2) { if (!seen.has(c2)) del.push(c2); });
    if (!add.length && !del.length && !upd.length) return null;
    return { add: add, del: del, upd: upd };
  }

  function objByCid(c) {
    if (!c) return null;
    for (var i = 0; i < S.objs.length; i++) {
      if (cidMap.get(S.objs[i]) === c) return S.objs[i];
    }
    return null;
  }

  /* ══════════════════ 图片正文通道（1.4.152）══════════════════
     为什么单独一条通道：一张照片的 dataUrl 常有 2~8MB，直接塞进 ops 包会把
     WebRTC 的发送缓冲一瞬间灌满（后面的笔画全卡住），中继更是直接超包长。

     协议：
       ① ops/state 里只带 `__imgH`（长度+采样的短指纹）与 `__imgLen`；
       ② 收端发现本地没有这张图（或指纹不同）→ 发 `imgreq`；
       ③ 发端按通道能力切片（直连 48KB / 中继 12KB）推 `img` 分片；
       ④ 收端拼齐 → 写回 `o.dataUrl` → `ensureImg(o)` 走白板原生加载。
     同一张图（指纹相同）在会话内只传一次；两端各存一份 dataUrl，互不依赖对方的 idbKey。 */
  var imgSent = new Map();      // cid -> 指纹（这个会话已经发过哪一版）
  var imgWant = new Map();      // cid -> {h,n,parts,got,try}
  var imgByHash = new Map();    // 指纹 -> dataUrl（同图去重，一张图多处引用只传一次）
  var imgReqAt = new Map();     // cid -> 上次重发时间（imgreq 冷却）
  var imgQueue = [];
  var imgPump = 0;

  function imgChunk() {
    if (ST.dc && ST.dc.readyState === "open") return 48000;
    if (ST.lanOn) return 48000;
    return 12000;                                  // 中继：公共 broker 包长上限保守
  }

  function queueImage(cid, dataUrl, h) {
    if (!cid || !dataUrl || dataUrl.length < 64) return;
    if (imgSent.get(cid) === h) return;
    imgSent.set(cid, h);
    imgQueue.push({ cid: cid, h: h, d: dataUrl });
    pumpImage();
  }

  function pumpImage() {
    if (imgPump || !imgQueue.length) return;
    var job = imgQueue[0];
    job.i = 0;
    var CH = imgChunk();
    job.n = Math.ceil(job.d.length / CH);
    var step = function () {
      if (!ST.role || !ST.connected) { imgQueue.shift(); imgPump = 0; return; }
      if (job.i >= job.n) { imgQueue.shift(); imgPump = 0; pumpImage(); return; }
      var seg = job.d.substr(job.i * CH, CH);
      post({ t: "img", cid: job.cid, h: job.h, i: job.i, n: job.n, d: seg });
      job.i++;
      /* 直连一口气推完；中继让出时间片，否则会挤掉笔画 */
      var live = ST.dc && ST.dc.readyState === "open";
      imgPump = setTimeout(step, live ? 0 : 26);
    };
    imgPump = setTimeout(step, 0);
  }

  function sendMissingImages(list) {
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (!p || !p.__imgH) continue;
      var o = objByCid(p.__cid);
      if (!o || !o.dataUrl) continue;
      queueImage(p.__cid, o.dataUrl, p.__imgH);
    }
  }

  function adoptImage(cid, dataUrl) {
    var o = objByCid(cid);
    if (!o || !dataUrl) return;
    if (o.dataUrl === dataUrl) { imgHold.delete(o); return; }
    o.dataUrl = dataUrl;
    o.img = null;
    o.imgLoaded = false;
    delete o.imgError;
    delete o._thumbOnly;
    imgHold.delete(o);
    try { if (typeof ensureImg === "function") ensureImg(o); } catch (e) { }
    try { bumpScene(); draw(); } catch (e) { }
  }

  function onImgChunk(m) {
    if (!m || !m.cid || typeof m.i !== "number") return;
    var it = imgWant.get(m.cid);
    if (!it || it.h !== m.h || it.n !== m.n) {
      it = { h: m.h, n: m.n | 0, parts: new Array(m.n | 0), got: 0 };
      imgWant.set(m.cid, it);
    }
    if (it.parts[m.i] === undefined) {
      it.parts[m.i] = m.d || "";
      it.got++;
    }
    if (it.got < it.n) return;
    imgWant.delete(m.cid);
    var u = it.parts.join("");
    imgByHash.set(m.h, u);
    adoptImage(m.cid, u);
  }

  /* 收到一个带 __imgH 的对象：本地已有同图就直接回填，否则登记"等图"并要一次 */
  function wantImage(cid, h) {
    if (!h) return;
    var have = imgByHash.get(h);
    if (have) { adoptImage(cid, have); return; }
    var o = objByCid(cid);
    if (o && o.dataUrl && imgHash(o.dataUrl) === h) return;   // 已经有了
    var wi = imgWant.get(cid);
    if (wi && wi.h === h && wi.n > 0) return;                 // 正在收，别插队
    if (!wi || wi.h !== h) { wi = { h: h, n: -1, parts: [], got: 0, try: 0 }; imgWant.set(cid, wi); }
    if (wi.try >= 3) return;                                  // 三次还拿不到：放弃（抬笔后的全量会给新机会）
    wi.try++;
    post({ t: "imgreq", cid: cid, h: h });
  }

  /* ══════════════════ 实时笔迹（1.4.152）══════════════════
     旧行为：`canSync` 排除 `_live`，抬笔才发 —— 对方只能看到"你写完的字"。
     现在把书写中的那条单独走 `live` 通道：每 140ms 发一次**新增点**（不是全量），
     接收端在 S.objs 里放一个"草稿对象"（WeakSet 标记，绝不回传、不进历史），
     抬笔后正式的 add/upd 到了就地覆盖成完整笔迹。

     为什么草稿对象可以进 S.objs：它 type=stroke，白板的绘制/命中/存档全都按普通对象
     处理，不需要改 Whiteboard.html 一行；唯一要守住的是「不广播回去」（liveRemote）。 */
  var LIVE_MS = 140;
  var liveTimer = 0;
  var liveCid = "";
  var liveSent = 0;
  var liveNo = 0;
  var liveAt = 0;

  function liveTick() {
    if (!ST.role || !ST.connected) { liveCid = ""; liveSent = 0; return; }
    var d = null;
    try { d = S.drawing; } catch (e) { }
    if (!d || !d.points || d.points.length < 2) { liveCid = ""; liveSent = 0; return; }
    /* 中继每包都要过公共 broker：降到 ~380ms 一次，否则会把正式笔迹挤掉 */
    var now = Date.now();
    var gap = (ST.dc && ST.dc.readyState === "open") || ST.lanOn ? 0 : 240;
    if (now - liveAt < gap) return;
    var cid = cidOf(d), n = d.points.length;
    if (cid !== liveCid) { liveCid = cid; liveSent = 0; }
    if (n <= liveSent) return;
    liveAt = now;
    var from = liveSent;
    /* 一次最多带 400 点：快速划一笔时 140ms 可能积几百点，再大就超包 */
    if (n - from > 400) from = n - 400;
    var pts = [], i, q;
    for (i = from; i < n; i++) {
      q = d.points[i];
      pts.push({ x: Math.round(q.x * 10) / 10, y: Math.round(q.y * 10) / 10, p: q.p == null ? 0.5 : Math.round(q.p * 100) / 100 });
    }
    liveSent = n;
    var meta = packObj(d);
    delete meta.points;
    post({ t: "live", cid: cid, no: ++liveNo, from: from, meta: meta, pts: pts });
  }

  function startLive() {
    if (liveTimer) return;
    liveTimer = setInterval(liveTick, LIVE_MS);
  }

  function stopLive() {
    if (liveTimer) { clearInterval(liveTimer); liveTimer = 0; }
    liveCid = ""; liveSent = 0;
  }

  function applyLive(m) {
    if (!m || !m.cid || !m.meta) return;
    var o = objByCid(m.cid), k;
    ST.applying = true;
    try {
      if (!o) {
        o = revive(m.meta);
        o.points = [];
        liveRemote.add(o);
        cidMap.set(o, m.cid);
        S.objs.push(o);
      }
      for (k in m.meta) {
        if (!Object.prototype.hasOwnProperty.call(m.meta, k)) continue;
        if (k === "__cid" || k.charAt(0) === "_") continue;
        o[k] = m.meta[k];
      }
      var pts = o.points || (o.points = []);
      if (m.from === 0) pts.length = 0;
      else if (pts.length > m.from) pts.length = m.from;
      var add = m.pts || [];
      for (var i = 0; i < add.length; i++) pts.push(add[i]);
      o._inkPath = null; o._inkKey = null; o._ssegs = null; o._ssegsKey = null;
      o._emKey = null; o._emBox = null; o._emBoxKey = null;
    } catch (e) {
      log("实时笔迹失败：" + e.message);
    } finally {
      ST.applying = false;
    }
    scheduleRepaint();
  }

  /* ────────────────────────── 广播 ────────────────────────── */
  var sendQ = [], sendTimer = 0;
  /* 出口只有这里，按优先级挑一条能用的：
       ① WebRTC DataChannel（跨网直连，最快）
       ② 主进程 TCP（同一 Wi-Fi，最快且不碰公网）
       ③ 中继（信令通道转发，最慢但一定能到）
     三条都不通就丢掉 —— 笔画等下一次 commit 会补发差异，房主在中继模式还有 10 秒全量。 */
  function post(msg) {
    if (ST.dc && ST.dc.readyState === "open") {
      try { ST.dc.send(JSON.stringify(msg)); ST.sentN++; return; } catch (e) { }
    }
    if (ST.lanOn) {
      try { window.collabBridge.send(msg); ST.sentN++; return; } catch (e) { }
    }
    if (ST.relayOn && window.collabSignal && window.collabSignal.sendData) {
      try { window.collabSignal.sendData(msg); return; } catch (e) { }
    }
    if (ST.role) {
      try { window.collabBridge.send(msg); } catch (e) { }
    }
  }

  function broadcastOps(ops) {
    /* 合并窗口按通道分档：
       直连（WebRTC / 局域网）40ms —— 一个 60fps 帧多一点，对方几乎同步看到；
       中继 150ms —— 每包都要过公共 broker，太快反而丢包、也更费流量。
       旧版一律 120ms，白板书写"落笔要等 120ms 才动"的观感就是这里来的。 */
    sendQ.push(ops);
    if (sendTimer) return;
    var win = (ST.dc && ST.dc.readyState === "open") || ST.lanOn ? 40 : 150;
    sendTimer = setTimeout(function () {
      sendTimer = 0;
      var merged = { t: "ops", add: [], del: [], upd: [] }, i, q;
      for (i = 0; i < sendQ.length; i++) {
        q = sendQ[i];
        merged.add = merged.add.concat(q.add);
        merged.del = merged.del.concat(q.del);
        merged.upd = merged.upd.concat(q.upd);
      }
      sendQ.length = 0;
      /* 同一条既 add 又 upd 时只留最后一次 add；del 优先于 add（本地删了就别再加回来） */
      var addMap = new Map(), i2;
      for (i2 = 0; i2 < merged.add.length; i2++) addMap.set(merged.add[i2].__cid, merged.add[i2]);
      for (i2 = 0; i2 < merged.upd.length; i2++) {
        var u = merged.upd[i2];
        if (addMap.has(u.__cid)) addMap.set(u.__cid, u);
      }
      var delSet = new Set(merged.del);
      merged.add = [];
      addMap.forEach(function (v, k) { if (!delSet.has(k)) merged.add.push(v); });
      merged.upd = merged.upd.filter(function (v) { return !addMap.has(v.__cid) && !delSet.has(v.__cid); });
      if (!merged.add.length && !merged.del.length && !merged.upd.length) return;
      post(merged);
      sendMissingImages(merged.add);
      sendMissingImages(merged.upd);
    }, win);
  }

  /* 远端改动合并到一帧里重绘：一秒收 25 包时不做 25 次整场景重绘 */
  var repaintRaf = 0;
  function scheduleRepaint() {
    if (repaintRaf) return;
    var raf = window.requestAnimationFrame || function (f) { return setTimeout(f, 16); };
    repaintRaf = raf(function () {
      repaintRaf = 0;
      try { invalidateScene(); bumpScene(); draw(); } catch (e) { }
    });
  }

  /* ────────────────────────── 应用远端 ────────────────────────── */
  function revive(p) {
    var o = {}, k;
    for (k in p) {
      if (!Object.prototype.hasOwnProperty.call(p, k)) continue;
      if (k.indexOf("__") === 0) continue;          // __cid / __imgH / __imgLen 是信封字段
      o[k] = p[k];
    }
    return o;
  }

  function applyOps(msg) {
    if (!msg) return;
    /* ① 应用远端之前，先把【本地还没发出去的擦除差异】刷掉。
       否则下面 finally 里为了"吸收远端变化"而重置基线时，会连本地那份差异一起吞掉
       （实测：B 擦完正在切分，A 的 add 同一瞬间到达 ⇒ B 的切分结果永远发不出去）。 */
    if (emIdx && ST.role) { try { emFlush(); } catch (e) { } }
    ST.applying = true;
    try {
      var byCid = new Map(), i, o, c, k;
      for (i = 0; i < S.objs.length; i++) {
        o = S.objs[i];
        c = cidMap.get(o) || cidOf(o);
        if (c) byCid.set(c, o);
      }

      if (msg.del && msg.del.length) {
        var delSet = new Set(msg.del);
        /* 这里【不】用 canSync 过滤：远端草稿（liveRemote）、图片都要能被删掉。
           对端删的是 cid，本地按 cid 找到就删 —— 这正是「双方都能擦对方的内容」。 */
        S.objs = S.objs.filter(function (x) {
          var cx = cidMap.get(x) || cidOf(x);
          return !delSet.has(cx);
        });
        byCid.forEach(function (v, cc) { if (delSet.has(cc)) byCid.delete(cc); });
      }
      if (msg.upd && msg.upd.length) {
        for (i = 0; i < msg.upd.length; i++) {
          var u = msg.upd[i], t = byCid.get(u.__cid);
          if (!t) { continue; }
          for (k in u) {
            if (!Object.prototype.hasOwnProperty.call(u, k) || k === "__cid") continue;
            if (k.charAt(0) === "_") continue;
            t[k] = u[k];
          }
          liveRemote.delete(t);                     // 正式笔迹到了：草稿转正
          /* 形状/尺寸变了，这些缓存必须清掉，否则画出来还是旧轮廓 */
          t._inkPath = null; t._inkKey = null; t._ssegs = null; t._ssegsKey = null;
          t._emKey = null; t._emBox = null; t._emBoxKey = null;
          if (u.__imgH) wantImage(u.__cid, u.__imgH);
        }
      }
      if (msg.add && msg.add.length) {
        for (i = 0; i < msg.add.length; i++) {
          var p = msg.add[i];
          if (byCid.has(p.__cid)) {                       // 已经有了：当成更新
            var ex = byCid.get(p.__cid);
            for (var k3 in p) {
              if (k3 === "__cid" || k3.charAt(0) === "_") continue;
              ex[k3] = p[k3];
            }
            liveRemote.delete(ex);
            ex._inkPath = null; ex._inkKey = null; ex._ssegs = null; ex._ssegsKey = null;
            if (p.__imgH) wantImage(p.__cid, p.__imgH);
            continue;
          }
          var no = revive(p);
          var hh = p.__imgH;
          if (hh) {
            var cached = imgByHash.get(hh);
            if (cached) {
              no.dataUrl = cached;
              no.img = null; no.imgLoaded = false;
            } else if (!no.dataUrl) {
              no.dataUrl = IMG_HOLD;                 // 透明占位：别让白板画"加载失败"
              no.img = null; no.imgLoaded = false;
              imgHold.add(no);
            }
          }
          cidMap.set(no, p.__cid);
          S.objs.push(no);
          byCid.set(p.__cid, no);
          if (hh) wantImage(p.__cid, hh);
        }
      }
      scheduleRepaint();
    } catch (e) {
      log("应用远端改动失败：" + e.message);
    } finally {
      ST.applying = false;
      /* 擦除看门的基线要把"远端刚应用的变化"吸收掉，否则下一个 tick 会把它当成本地
         改动再广播回去（远端→本地→远端，擦除期无限回环）。 */
      if (emIdx) { try { emIdx = snapIndex(); } catch (e2) { emIdx = null; } }
    }
  }

  /* ══════════════════ 跨网：WebRTC 打洞 + 中继兜底（1.4.150）══════════════════
     只有 SDP 需要经过公网（走主进程的信令通道，密文）；真正的数据走 DTLS 点对点。
     STUN 只用来问一句"我在公网上长什么样"。

     ICE 配置由主进程决定：配了 Cloudflare TURN 就带 TURN 凭据（对称 NAT / 没有 IPv6
     时的唯一活路），没配就只有 STUN。
     ICE 收集用「等收集完成再一次性发 SDP」而不是 trickle：代码少一半，代价是
     建立连接慢 1~3 秒（等 STUN 回包）。协作不是通话，这点延迟可以接受。 */
  var RTC_STUN = {
    iceServers: [
      { urls: ["stun:stun.l.google.com:19302", "stun:stun.miwifi.com:3478"] },
      { urls: "stun:stun.cloudflare.com:3478" }
    ],
    iceCandidatePoolSize: 2
  };
  function rtcSupported() { return typeof RTCPeerConnection === "function"; }

  function rtcCfg() {
    if (ST.ice && ST.ice.iceServers && ST.ice.iceServers.length) {
      return { iceServers: ST.ice.iceServers, iceCandidatePoolSize: 2 };
    }
    return RTC_STUN;
  }

  /* ── 中继：打洞失败后的兜底 ──
     不重写一套同步协议，只是把 post() 的出口换成信令通道，消息格式完全一样。
     代价：QoS0 会丢包 ⇒ 房主每 10 秒推一次全量；中继带宽很小（一笔约 200~800 字节）。 */
  function postStateChunked() {
    var all = fullState(), batch = [], size = 0, i, s;
    for (i = 0; i < all.length; i++) {
      try { s = JSON.stringify(all[i]).length; } catch (e) { s = 0; }
      if (size + s > 24000 && batch.length) {       // 单片 ≤24KB：公共 broker 的包上限远高于此
        post({ t: "state", objs: batch });
        batch = []; size = 0;
      }
      batch.push(all[i]);
      size += s;
    }
    post({ t: "state", objs: batch, code: ST.code, name: hostName() });
    sendMissingImages(all);
  }

  function relayPulse() {
    if (ST.relayTimer) { clearInterval(ST.relayTimer); ST.relayTimer = 0; }
    if (!ST.relayOn) return;
    ST.relayTimer = setInterval(function () {
      if (!ST.relayOn || !ST.role) {
        if (ST.relayTimer) { clearInterval(ST.relayTimer); ST.relayTimer = 0; }
        return;
      }
      if (ST.role === "host") postStateChunked();     // 补上丢掉的包
      else post({ t: "hello", code: ST.code, name: hostName() });
    }, 10000);
  }

  function tryRelay(why) {
    if (ST.relayOn || !ST.role) return;
    if (!ST.remoteReady && !(ST.dc && ST.dc.readyState === "open")) {
      log("打洞没成功，而信令通道也不可用，无法转中继");
      return;
    }
    ST.relayOn = true;
    if (ST.pcTimer) { clearTimeout(ST.pcTimer); ST.pcTimer = 0; }
    log("点对点没打通（" + why + "），已转中继：笔画照常同步，只是要多转发一次");
    if (ST.role === "host") postStateChunked();
    else post({ t: "hello", code: ST.code, name: hostName() });
    relayPulse();
    paint();
  }

  function watchdog(ms) {
    if (ST.pcTimer) clearTimeout(ST.pcTimer);
    ST.pcTimer = setTimeout(function () {
      ST.pcTimer = 0;
      if (ST.dc && ST.dc.readyState === "open") return;
      if (!ST.role) return;
      tryRelay("等待超时");
    }, ms || 12000);
  }

  function sigSend(m) {
    try { window.collabSignal.send(m); } catch (e) { }
  }

  function rtcReset() {
    if (ST.seekTimer) { clearInterval(ST.seekTimer); ST.seekTimer = 0; }
    if (ST.pcTimer) { clearTimeout(ST.pcTimer); ST.pcTimer = 0; }
    if (ST.relayTimer) { clearInterval(ST.relayTimer); ST.relayTimer = 0; }
    if (ST.dc) { try { ST.dc.close(); } catch (e) { } ST.dc = null; }
    if (ST.rtc) { try { ST.rtc.close(); } catch (e) { } ST.rtc = null; }
  }

  function waitIce(pc, ms) {
    return new Promise(function (res) {
      if (pc.iceGatheringState === "complete") return res();
      var t = setTimeout(res, ms || 6000);
      pc.addEventListener("icegatheringstatechange", function h() {
        if (pc.iceGatheringState === "complete") {
          clearTimeout(t);
          pc.removeEventListener("icegatheringstatechange", h);
          res();
        }
      });
    });
  }

  function bindDc(dc) {
    ST.dc = dc;
    dc.onopen = function () {
      if (ST.dc !== dc) return;
      ST.connected = true;
      ST.remoteReady = true;
      if (ST.seekTimer) { clearInterval(ST.seekTimer); ST.seekTimer = 0; }
      if (ST.pcTimer) { clearTimeout(ST.pcTimer); ST.pcTimer = 0; }
      if (ST.relayOn) {                       // 打洞后来成功了：切回直连，别再走中继
        ST.relayOn = false;
        if (ST.relayTimer) { clearInterval(ST.relayTimer); ST.relayTimer = 0; }
        log("直连已建立，已从中继切回点对点");
      } else {
        log("跨网直连已建立（点对点加密，不经过服务器）");
      }
      paint();
      startLive();
      /* 房主先推全量；guest 发 hello 让房主知道对面也通了 */
      if (ST.role === "host") {
        var all = fullState();
        post({ t: "state", objs: all, code: ST.code, name: hostName() });
        sendMissingImages(all);
      } else post({ t: "hello", code: ST.code, name: hostName() });
    };
    dc.onmessage = function (e) {
      var m = null;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      onMsg(m);
    };
    dc.onclose = function () {
      if (ST.dc !== dc) return;
      ST.dc = null;
      ST.remoteReady = false;
      if (ST.connected && !ST.lanOn) { ST.connected = false; log("跨网连接已断开"); }
      /* 断了以后如果信令还通，直接转中继，不用用户手动重连 */
      if (ST.role && !ST.lanOn) setTimeout(function () { tryRelay("直连断开"); }, 300);
      paint();
    };
  }

  function rtcNew() {
    rtcReset();
    var pc = new RTCPeerConnection(rtcCfg());
    ST.rtc = pc;
    pc.onconnectionstatechange = function () {
      if (pc !== ST.rtc) return;
      if (pc.connectionState === "failed") {
        log("打洞失败（双方都在对称 NAT 后面，或者没有公网 IPv6）");
        tryRelay("打洞失败");
      } else if (pc.connectionState === "disconnected") {
        log("连接中断，正在尝试恢复…");
      }
    };
    return pc;
  }

  /* host：收到 "有人在找这个房间" 就生成 offer 并广播 */
  function remoteHostOffer() {
    if (ST.noRtc) return;
    if (!rtcSupported()) { log("这台设备的浏览器内核不支持跨网直连"); return; }
    if (ST.dc && ST.dc.readyState === "open") return;          // 已经有人了
    if (Date.now() - ST.lastOffer < 5000) return;              // guest 每 1.5s 喊一次，别重建
    ST.lastOffer = Date.now();
    var pc = rtcNew();
    var dc = pc.createDataChannel("wb", { ordered: true });
    bindDc(dc);
    pc.createOffer()
      .then(function (off) { return pc.setLocalDescription(off); })
      .then(function () { return waitIce(pc, 6000); })
      .then(function () {
        if (pc !== ST.rtc) return;
        sigSend({ t: "offer", sdp: pc.localDescription.sdp });
        log("已把连接信息发到公网信令，等对方回应…");
        watchdog(12000);
      })
      .catch(function (e) { log("生成连接信息失败：" + e.message); });
  }

  /* guest：拿到 offer，回一份 answer */
  function remoteGuestFromOffer(sdp) {
    if (ST.noRtc) return;
    if (!rtcSupported()) { log("这台设备的浏览器内核不支持跨网直连"); return; }
    if (ST.dc && ST.dc.readyState === "open") return;
    if (ST.seekTimer) { clearInterval(ST.seekTimer); ST.seekTimer = 0; }
    var pc = rtcNew();
    pc.ondatachannel = function (e) { bindDc(e.channel); };
    pc.setRemoteDescription({ type: "offer", sdp: sdp })
      .then(function () { return pc.createAnswer(); })
      .then(function (ans) { return pc.setLocalDescription(ans); })
      .then(function () { return waitIce(pc, 6000); })
      .then(function () {
        if (pc !== ST.rtc) return;
        sigSend({ t: "answer", sdp: pc.localDescription.sdp });
        log("已回应房主，正在打洞…");
        watchdog(12000);
      })
      .catch(function (e) { log("回应连接失败：" + e.message); });
  }

  function remoteHostFromAnswer(sdp) {
    if (!ST.rtc) return;
    ST.rtc.setRemoteDescription({ type: "answer", sdp: sdp }).catch(function (e) {
      log("接收对方回应失败：" + e.message);
    });
  }

  /* 打开信令会话（主进程负责 Cloudflare + MQTT + 加解密） */
  function remoteOpen(role, code, cb) {
    try {
      window.collabSignal.open({ code: code, role: role }).then(function (r) {
        ST.remoteReady = !!(r && r.ok);
        if (r && r.ice) ST.ice = r.ice;
        if (!ST.remoteReady) log("公网信令不可用：" + ((r && r.err) || "未知原因"));
        else if (ST.ice && ST.ice.turn) log("已拿到中继凭据（对称 NAT 也能连）");
        if (cb) cb(r);
      }).catch(function (e) {
        ST.remoteReady = false;
        log("公网信令不可用：" + e.message);
        if (cb) cb({ ok: false, err: e.message });
      });
    } catch (e) {
      log("公网信令不可用：" + e.message);
      if (cb) cb({ ok: false, err: e.message });
    }
  }

  /* guest 在公网上喊门：每 1.5 秒一次，最多 30 秒 */
  function remoteGuestSeek() {
    var tries = 0;
    if (ST.seekTimer) clearInterval(ST.seekTimer);
    var tick = function () {
      if (ST.connected || (ST.dc && ST.dc.readyState === "open")) {
        if (ST.seekTimer) { clearInterval(ST.seekTimer); ST.seekTimer = 0; }
        return;
      }
      if (++tries > 20) {
        clearInterval(ST.seekTimer);
        ST.seekTimer = 0;
        log("公网也没找到房间：核对房间号、确认对方还开着协作面板且两台都能上网");
        return;
      }
      sigSend({ t: "hello" });
    };
    ST.seekTimer = setInterval(tick, 1500);
    tick();
  }

  /* ────────────────────────── 握手 ────────────────────────── */
  function fullState() {
    var out = [], i, o;
    for (i = 0; i < S.objs.length; i++) {
      o = S.objs[i];
      if (canSync(o)) out.push(packObj(o));
    }
    return out;
  }

  function onMsg(msg) {
    if (!msg || !msg.t) return;
    ST.recvN++;
    if (ST.diag) {
      ST.recvLog.push(msg.t + " a" + ((msg.add && msg.add.length) || 0) + " d" + ((msg.del && msg.del.length) || 0) +
        " u" + ((msg.upd && msg.upd.length) || 0));
      if (ST.recvLog.length > 16) ST.recvLog.shift();
    }
    switch (msg.t) {
      case "hello":
        /* 只有 guest 会先发 hello；host 收到后回 hello + 全量 state。
           反过来的顺序（host 一看到有新连接就发 hello）会让 guest 在还没准备好的
           时候就收到消息，握手状态机容易卡在 connected=false，所以这里单向发起。 */
        if (ST.role === "host") {
          if (String(msg.code) !== ST.code) { post({ t: "deny" }); return; }
          ST.peerName = msg.name || "对方";
          ST.connected = true;
          var all = fullState();
          post({ t: "state", objs: all, code: ST.code, name: hostName() });
          sendMissingImages(all);
        } else {
          ST.peerName = msg.name || "对方";
          ST.connected = true;
        }
        paint();
        break;
      case "deny":
        log("对方拒绝了连接（房间号不一致）");
        teardown();
        break;
      case "state":
        applyOps({ add: msg.objs || [] });
        ST.connected = true;
        if (msg.name) ST.peerName = msg.name;
        /* ★ 双向合并：旧实现只有房主发全量，房主板子空、客人板子有内容时，
           客人这边的内容房主永远看不到（"一方可见、另一方不可见"）。
           这里把"我这边有、对方没有"的对象补发过去，两边的板子取并集。 */
        mergeMineTo(msg.objs || []);
        paint();
        log("已同步对方白板（" + ((msg.objs || []).length) + " 个对象）");
        break;
      case "ops":
        if (!ST.connected) ST.connected = true;
        applyOps(msg);
        break;
      case "img":
        onImgChunk(msg);
        break;
      case "imgreq":
        /* 对方说没收到：重发一次（8 秒冷却，避免 10 秒全量心跳把大图反复推） */
        (function () {
          var o = objByCid(msg.cid);
          if (!o || !o.dataUrl) return;
          var now = Date.now();
          if ((imgReqAt.get(msg.cid) || 0) > now - 8000) return;
          imgReqAt.set(msg.cid, now);
          imgSent.delete(msg.cid);
          queueImage(msg.cid, o.dataUrl, msg.h);
        })();
        break;
      case "live":
        applyLive(msg);
        break;
      default:
        break;
    }
  }

  /* 对方发来全量后，把它没有的对象补发过去（并集）。只在握手时跑一次。 */
  function mergeMineTo(theirs) {
    if (!ST.role) return;
    var have = new Set(), i, o, out = [];
    for (i = 0; i < theirs.length; i++) if (theirs[i] && theirs[i].__cid) have.add(theirs[i].__cid);
    for (i = 0; i < S.objs.length; i++) {
      o = S.objs[i];
      if (!canSync(o)) continue;
      if (have.has(cidOf(o))) continue;
      out.push(packObj(o));
    }
    if (!out.length) return;
    post({ t: "ops", add: out, del: [], upd: [] });
    sendMissingImages(out);
    log("已把我的 " + out.length + " 个对象补给对方");
  }

  function hostName() {
    try {
      var n = (S.boardName || "").trim();
      return n || "对方";
    } catch (e) { return "对方"; }
  }

  /* ══════════════ 协作期禁用撤销/重做（1.4.154）══════════════
     撤销是「整块快照回滚」：`S.objs = histEntryToObjs(history[histIdx-1])`。
     而远端对象【不进历史】是这里的既有设计前提（否则一撤一大片），撤销本身也不经过
     commit（广播只挂在 commit 与 eraseLive 上）⇒ 实测（build/verify/_dbg-collab-undo.js）：

       A 画 #A1/#A2，B 画 #B1；A 按撤销
         撤销前  A=[#A1,#A2,#B1]   B=[#A1,#A2,#B1]
         撤销后  A=[#A1]           B=[#A1,#A2,#B1]

     ① 连坐：B 的 #B1 一起被抹掉（快照里根本没有它）；
     ② 不广播：B 那边 #A2 还在；
     ③ 点对点模式没有周期性全量（只有中继房主每 10 秒推一次）⇒ 永久分叉，且
        scheduleSave 会把缺内容的版本落盘，重开也回不来。

     要做到"只撤自己的 + 广播"需要给克隆对象复用 cid、再补回远端对象、再发 del/upd，
     属于改动同步核心。用户确认先走零风险路线：**协作期直接关掉这两个按钮**，
     单人模式行为一个字节都不变。断开后自动恢复。 */
  var undoGated = false, gateHintAt = 0;

  function hintNoUndo() {
    var now = Date.now();
    if (now - gateHintAt < 1200) return;      // 快捷键连按不刷屏
    gateHintAt = now;
    try {
      if (typeof toast === "function") {
        toast("协作中不支持撤销：撤销只在本机回滚，会让两边内容不一致");
      }
    } catch (e) { }
  }

  function gateUndo() {
    if (undoGated) return true;
    if (typeof undo !== "function" || typeof redo !== "function") return false;
    var oUndo = undo, oRedo = redo;
    /* 函数级兜底：按钮、快捷键（edit.undo/redo）、命令面板、脚本调用都会经过这里。
       `undo` 是主脚本顶层的函数声明 ⇒ 赋值写在全局绑定上，已有的
       `$("#t-undo").onclick=()=>undo()` 这类闭包在调用时会解析到新函数。 */
    undo = function () {
      if (ST.connected) { hintNoUndo(); return; }
      return oUndo.apply(this, arguments);
    };
    redo = function () {
      if (ST.connected) { hintNoUndo(); return; }
      return oRedo.apply(this, arguments);
    };
    undoGated = true;
    return true;
  }

  function applyUndoGate() {
    try {
      if (ST.connected) document.body.setAttribute("data-wb-collab", "on");
      else document.body.removeAttribute("data-wb-collab");
    } catch (e) { }
  }

  /* ────────────────────────── hook commit ────────────────────────── */
  function hook() {
    if (ST.ready) return true;
    if (typeof commit !== "function" || typeof S === "undefined" || !S || !S.objs) return false;
    var orig = commit;
    commit = function (fn) {
      if (!ST.role || ST.applying) { return orig(fn); }
      var before = snapIndex();
      var r = orig(fn);
      try {
        var ops = diffFrom(before);
        if (ops) broadcastOps(ops);
      } catch (e) { log("广播失败：" + e.message); }
      return r;
    };
    ST.ready = true;
    gateUndo();               /* 协作期关掉撤销/重做（见 gateUndo 上方注释） */
    startEraseWatch();
    return true;
  }

  /* ══════════════════ 橡皮擦同步（1.4.152）══════════════════
     ★ 这是"擦除不同步"的第二个根因，比字段白名单更致命：
       白板的擦除【根本不走 commit】—— pointerup 里直接改 S.objs / o.eraseMask，
       然后 pushHist + scheduleSave。所以包了 commit 也一个字节都发不出去。

     不能去改 Whiteboard.html（那是 2MB 主脚本，红线 200 的风险区），
     改成在协作侧"看门"：擦除期间（dragMode==="eraser"）每 180ms 比一次指纹，
     有差异就把 add/del/upd 发出去；松手后再补两拍，确保最后一段也出去。

     顺带解决了实时性：对方在拖动橡皮的过程中就能看到缺口长出来，不是松手才一次性跳变。
     空闲时这个定时器只读一个全局变量，成本 ≈ 0。 */
  var EM_MS = 180;
  var emTimer = 0, emIdx = null, emAt = 0, emLast = 0, emArms = 0, emPushes = 0;
  var emLog = [];

  /* 基线必须抓在「擦除发生之前」，而且只有 eraseLive 这个位置是准的：
     · 第一个 tick 才抓 —— 缺口已经挖好，基线自带它，永远发不出去；
     · capture pointerdown —— 白板在 pointerdown 里就会擦（press-to-erase），
       实测抓到的快照有时是空板。
     eraseLive 是擦除的唯一变更入口（拖动挖洞 noCut=true / 松手切分 cutOnly=true），
     在它之前抓一次就是真基线；之后每 70ms 同步一次差异（拖动中对方能看到缺口长出来）。 */
  function emFlush() {
    if (!emIdx) return;
    try {
      var cur = snapIndex();
      var n0 = emIdx.size;
      var ops = diffFrom(emIdx);
      emIdx = cur;
      if (ST.diag) {
        emLog.push("f " + n0 + ">" + cur.size + " " + (ops ? (ops.add.length + "/" + ops.del.length + "/" + ops.upd.length) : "-"));
        if (emLog.length > 12) emLog.shift();
      }
      if (ops) { emPushes++; broadcastOps(ops); }
    } catch (e) { emIdx = null; }
  }

  function emBegin() {
    emArms++;
    if (!ST.role || !ST.connected || ST.applying) return;
    if (emIdx) return;
    try {
      /* 要擦的是"对方正在写"的半截笔迹时，先把它转正：否则它一直挂在 liveRemote 里
         （canSync 排除），切分出来的片段和对端对不上号，永远各画各的。 */
      for (var i = 0; i < S.objs.length; i++) liveRemote.delete(S.objs[i]);
      emIdx = snapIndex();
      if (ST.diag) { emLog.push("begin n=" + emIdx.size); if (emLog.length > 12) emLog.shift(); }
    } catch (e) { emIdx = null; }
  }

  /* 定时器只做两件事：擦除中每拍补发一次（拖动可能跨过多个 70ms 窗口）；
     停手 700ms 后收尾并丢掉基线。 */
  function eraseTick() {
    if (!emIdx) return;
    if (!ST.role || !ST.connected || ST.applying) { emIdx = null; return; }
    if (Date.now() - emAt > 700) {
      emFlush(); emIdx = null;
      if (ST.diag) { emLog.push("end"); if (emLog.length > 12) emLog.shift(); }
      return;
    }
    emFlush();
  }

  function startEraseWatch() {
    if (emTimer) return;
    emTimer = setInterval(eraseTick, EM_MS);
    try {
      var origEraseLive = eraseLive;
      if (typeof origEraseLive === "function") {
        eraseLive = function (path, r, noCut, only, cutOnly) {
          emBegin();
          var ret = origEraseLive.call(this, path, r, noCut, only, cutOnly);
          emAt = Date.now();
          if (emIdx && emAt - emLast >= 70) { emLast = emAt; emFlush(); }
          return ret;
        };
      }
    } catch (e) { }
  }

  /* ────────────────────────── 界面 ────────────────────────── */
  /* ── 1.4.155 外观：协作卡并入全站液态玻璃 ───────────────────────────────
     旧版用的是 1.4.126 之前的旧皮肤变量（--panel/--line/--acc，实心白 + 1px 灰边 +
     一道普通投影），跟 1.4.132 起整站玻璃化的面板摆在一起就是"贴上去的一块白纸"。
     现在改用同一套令牌，与模态 / 命令面板同一材质：
       · 面层 = --g-modal（暗色 78% 夜、亮色 82% 白）
       · 厚度 = --gl-shadow-hi（外深影 + 顶边 1px 白高光 + 底边暗缘）
       · 模糊 = --gl-blur-s（22px，浮层档；不是模态那档 40px —— 这是常开的贴身小卡，
                22px 已经能把底下的白板抹匀，成本只有 40px 的一半）
       · 描边 = --g-edge，控件底 = --g-w1，分隔 = --g-sep
     三条硬约束（都是踩过的）：
       ① 不再写 html[data-theme=dark] 覆盖块 —— 令牌已经按主题给值，两套主题共用一份规则；
       ② 文字色一律走 --g-text/--g-t1..t3，不许用 inherit：玻璃底是半透明的，
          inherit 到深色页面上会在亮色主题里变成"深底深字"；
       ③ 主按钮用 --champagne + --g-accent-on（暗色=香槟金底深字，亮色=官方蓝底白字），
          不能写死 #fff 字。 */
  var CSS = "" +
    "#collab-btn{position:relative}" +
    "#collab-btn.on::after{content:'';position:absolute;right:4px;top:4px;width:7px;height:7px;" +
    "border-radius:50%;background:#28c76f;box-shadow:0 0 0 2px var(--g-float,#fff)}" +
    "#collab-pop{position:fixed;top:calc(var(--tb-h,56px) + 4px);right:14px;width:326px;z-index:99999;" +
    "background:var(--g-modal,rgba(16,24,40,.78));color:var(--g-text,#e8eaed);" +
    "border:1px solid var(--g-edge,rgba(255,255,255,.12));border-radius:18px;" +
    "box-shadow:var(--gl-shadow-hi,0 24px 64px rgba(3,7,18,.6));" +
    "backdrop-filter:var(--gl-blur-s,saturate(160%) blur(22px));" +
    "-webkit-backdrop-filter:var(--gl-blur-s,saturate(160%) blur(22px));" +
    "padding:15px 16px 16px;" +
    "font:13.5px/1.6 -apple-system,'Segoe UI','Microsoft YaHei',system-ui,sans-serif;display:none}" +
    "#collab-pop.show{display:block}" +
    "#collab-pop h4{margin:0 0 3px;font-size:14px;font-weight:650;letter-spacing:.2px;" +
    "color:var(--g-text-hi,#f3f5f8)}" +
    "#collab-pop .cp-sub{color:var(--g-t1,rgba(150,180,215,.9));font-size:12px;margin:0 0 12px}" +
    "#collab-pop .cp-row{display:flex;gap:8px;align-items:center}" +
    "#collab-pop input.cp-in{flex:1;min-width:0;border:1px solid var(--g-ctl-line,rgba(255,255,255,.14));" +
    "border-radius:10px;padding:9px 10px;font:14px/1.2 ui-monospace,Consolas,monospace;" +
    "letter-spacing:3px;background:var(--g-w1,rgba(255,255,255,.05));color:var(--g-text,#e8eaed);" +
    "outline:none;text-align:center;transition:border-color 200ms var(--gl-ease),background 200ms var(--gl-ease)}" +
    "#collab-pop input.cp-in::placeholder{color:var(--g-t3,rgba(124,156,196,.58));letter-spacing:1px}" +
    "#collab-pop input.cp-in:focus{border-color:var(--champagne,#e4b863);" +
    "background:var(--g-w2,rgba(255,255,255,.09))}" +
    "#collab-pop button{border:1px solid var(--g-ctl-line,rgba(255,255,255,.14));" +
    "background:var(--g-w1,rgba(255,255,255,.05));color:var(--g-text,#e8eaed);" +
    "border-radius:10px;padding:8px 12px;font:13px inherit;cursor:pointer;white-space:nowrap;" +
    "transition:background 180ms var(--gl-ease),border-color 180ms var(--gl-ease)}" +
    "#collab-pop button:hover{background:var(--g-w2,rgba(255,255,255,.09));" +
    "border-color:var(--g-edge-hi,rgba(255,255,255,.26))}" +
    "#collab-pop button.pri{background:var(--champagne,#e4b863);border-color:transparent;" +
    "color:var(--g-accent-on,#171a1f);font-weight:650;" +
    "box-shadow:inset 0 1px 0 rgba(255,255,255,.30),0 6px 18px var(--g-a3,rgba(228,184,99,.18))}" +
    "#collab-pop button.pri:hover{filter:brightness(1.05);background:var(--champagne,#e4b863)}" +
    "#collab-pop button:disabled{opacity:.45;cursor:default}" +
    "#collab-pop .cp-sep{height:1px;background:var(--g-sep,rgba(255,255,255,.10));margin:13px 0}" +
    "#collab-code{font:700 30px/1.15 ui-monospace,Consolas,monospace;letter-spacing:5px;text-align:center;" +
    "padding:12px 0 10px;color:var(--champagne-ink,#e4b863);user-select:all;" +
    "text-shadow:0 0 22px var(--g-a2,rgba(228,184,99,.13))}" +
    "#collab-pop .cp-hint{color:var(--g-t2,rgba(140,170,205,.75));font-size:11.5px;line-height:1.55;margin:0}" +
    "#collab-pop .cp-state{display:flex;align-items:center;gap:7px;font-size:12.5px;margin:0 0 10px;" +
    "color:var(--g-t1,rgba(150,180,215,.9))}" +
    "#collab-pop .cp-dot{width:8px;height:8px;border-radius:50%;" +
    "background:var(--g-t3,rgba(124,156,196,.58));flex:none;" +
    "box-shadow:0 0 0 3px var(--g-w1,rgba(255,255,255,.05))}" +
    "#collab-pop .cp-state.on .cp-dot{background:#28c76f;box-shadow:0 0 0 3px rgba(40,199,111,.16)}" +
    "#collab-pop .cp-state.wait .cp-dot{background:#f0a44a;box-shadow:0 0 0 3px rgba(240,164,74,.16)}" +
    "#collab-pop .cp-state.fail .cp-dot{background:#e5484d;box-shadow:0 0 0 3px rgba(229,72,77,.16)}" +
    "#collab-log{max-height:88px;overflow:auto;margin:10px 0 0;padding:0;list-style:none;" +
    "font:11.5px/1.6 ui-monospace,Consolas,monospace;color:var(--g-t2,rgba(140,170,205,.75))}" +
    "#collab-log li{margin:0;word-break:break-all}" +
    /* ── 协作期禁用撤销/重做（1.4.154）──
       只改视觉，【不】加 pointer-events:none：按钮仍然可点，点下去会 toast 解释原因。
       "按钮死了但不知道为什么"比"明说不可用"难懂得多。 */
    "body[data-wb-collab=on] #t-undo,body[data-wb-collab=on] #tp-undo," +
    "body[data-wb-collab=on] #t-redo,body[data-wb-collab=on] #tp-redo{opacity:.35;cursor:not-allowed}";

  function injectCSS() {
    var s = document.createElement("style");
    s.id = "collab-css";
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  function log(msg) {
    if (!UI.log) return;
    var li = document.createElement("li");
    var d = new Date();
    li.textContent = ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2) + "  " + msg;
    UI.log.insertBefore(li, UI.log.firstChild);
    while (UI.log.childElementCount > 30) UI.log.removeChild(UI.log.lastChild);
  }

  function buildUI() {
    var bar = document.querySelector(".c-top");
    if (!bar || document.getElementById("collab-btn")) return;
    injectCSS();

    var btn = document.createElement("button");
    btn.className = "icon-btn tb-round";
    btn.id = "collab-btn";
    btn.title = "协作（同一 Wi-Fi 直连，不同网络自动走公网）";
    btn.innerHTML = '<svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">' +
      '<circle cx="9.2" cy="8.4" r="3.1" fill="none" stroke="currentColor" stroke-width="1.7"/>' +
      '<path d="M3.6 19c.5-3.1 2.9-5 5.6-5s5.1 1.9 5.6 5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>' +
      '<path d="M15.6 6.1a3 3 0 0 1 0 5.6M17.4 14.4c2.1.5 3.5 2.2 3.9 4.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>' +
      '</svg>';
    var anchor = document.getElementById("btn-avatar") || document.getElementById("btn-app-more");
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(btn, anchor);
    else bar.appendChild(btn);

    var pop = document.createElement("div");
    pop.id = "collab-pop";
    pop.innerHTML = '' +
      '<h4>协作</h4>' +
      '<p class="cp-sub">同一 Wi-Fi 直连；不同网络自动走公网</p>' +
      '<div class="cp-state" id="collab-state"><span class="cp-dot"></span><span id="collab-state-txt">未连接</span></div>' +
      '<div id="collab-idle">' +
      '  <div class="cp-row"><button class="pri" id="collab-open" style="flex:1">开房间</button></div>' +
      '  <div class="cp-sep"></div>' +
      '  <div class="cp-row"><input class="cp-in" id="collab-code-in" inputmode="numeric" maxlength="6" placeholder="6 位房间号"><button id="collab-join">加入</button></div>' +
      '</div>' +
      '<div id="collab-live" style="display:none">' +
      '  <div class="cp-hint" id="collab-live-tip">把号发给对方，让他在自己的白板里点「协作」输进来 —— 不在同一个 Wi-Fi 也能连</div>' +
      '  <div id="collab-code">------</div>' +
      '  <div class="cp-row"><button id="collab-copy" style="flex:1">复制房间号</button><button id="collab-drop">关闭</button></div>' +
      '</div>' +
      '<div id="collab-done" style="display:none">' +
      '  <div class="cp-hint" id="collab-done-tip"></div>' +
      '  <div class="cp-row" style="margin-top:10px"><button id="collab-drop2" style="flex:1">断开</button></div>' +
      '</div>' +
      '<ul id="collab-log"></ul>';
    document.body.appendChild(pop);

    UI.btn = btn; UI.pop = pop;
    UI.state = pop.querySelector("#collab-state");
    UI.stateTxt = pop.querySelector("#collab-state-txt");
    UI.idle = pop.querySelector("#collab-idle");
    UI.live = pop.querySelector("#collab-live");
    UI.done = pop.querySelector("#collab-done");
    UI.codeEl = pop.querySelector("#collab-code");
    UI.codeIn = pop.querySelector("#collab-code-in");
    UI.log = pop.querySelector("#collab-log");
    UI.liveTip = pop.querySelector("#collab-live-tip");
    UI.doneTip = pop.querySelector("#collab-done-tip");

    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      pop.classList.toggle("show");
      if (pop.classList.contains("show")) paint();
    });
    document.addEventListener("pointerdown", function (e) {
      if (!pop.classList.contains("show")) return;
      if (pop.contains(e.target) || btn.contains(e.target)) return;
      pop.classList.remove("show");
    });

    pop.querySelector("#collab-open").addEventListener("click", doHost);
    pop.querySelector("#collab-join").addEventListener("click", doJoin);
    UI.codeIn.addEventListener("keydown", function (e) { if (e.key === "Enter") doJoin(); });
    pop.querySelector("#collab-copy").addEventListener("click", function () {
      var self = this;
      try {
        navigator.clipboard.writeText(ST.code).then(function () {
          self.textContent = "已复制";
          setTimeout(function () { self.textContent = "复制房间号"; }, 1200);
        });
      } catch (e) { }
    });
    pop.querySelector("#collab-drop").addEventListener("click", teardown);
    pop.querySelector("#collab-drop2").addEventListener("click", teardown);
  }

  function paint() {
    applyUndoGate();          /* 连接态变了就跟着开关撤销按钮（断开自动恢复） */
    if (!UI.state) return;
    var st = "未连接", cls = "", via = "";
    if (ST.dc && ST.dc.readyState === "open") via = " · 跨网直连";
    else if (ST.lanOn && ST.connected) via = " · 局域网";
    else if (ST.relayOn) via = " · 中继";
    if (ST.connected) { st = "已连接" + (ST.peerName ? " · " + ST.peerName : "") + via; cls = "on"; }
    else if (ST.role === "host") { st = "等对方输房间号…"; cls = "wait"; }
    else if (ST.role === "guest") { st = ST.remoteReady ? "正在公网寻找房主…" : "正在找房间…"; cls = "wait"; }
    UI.state.className = "cp-state " + cls;
    UI.stateTxt.textContent = st;

    UI.idle.style.display = (ST.role || ST.connected) ? "none" : "";
    UI.live.style.display = (ST.role && !ST.connected) ? "" : "none";
    UI.done.style.display = ST.connected ? "" : "none";
    if (ST.role === "host" && ST.code) UI.codeEl.textContent = ST.code;
    if (ST.connected) {
      UI.doneTip.textContent = ST.role === "host"
        ? "对方已经连上，你画的每一笔都会同步过去。断开后各自的白板都保留。"
        : "已连上房主的白板，你画的每一笔都会同步过去。断开后各自的白板都保留。";
    }
    UI.btn.classList.toggle("on", !!ST.connected);
  }

  /* ────────────────────────── 动作 ────────────────────────── */
  function doHost() {
    var ok = hook();
    if (!ok) { log("白板还没准备好，稍等一秒再试"); return; }
    var b = UI.pop.querySelector("#collab-open");
    b.disabled = true;
    window.collabBridge.host({ board: (S.boardName || "") }).then(function (r) {
      b.disabled = false;
      if (!r || !r.ok) { log((r && r.err) || "开房失败"); return; }
      ST.role = "host"; ST.code = r.code; ST.connected = false; ST.peers = 0;
      log("房间已建立 " + r.code + "（局域网 + 公网同时等）");
      paint();
      /* 局域网和公网两条路同时等：谁先来都行，用户只输一次号 */
      remoteOpen("host", r.code, function (rr) {
        if (rr && rr.ok) log("公网信令已就绪，对方不在同一 Wi-Fi 也能连");
      });
    }).catch(function (e) { b.disabled = false; log("开房失败：" + e.message); });
  }

  function doJoin() {
    var ok = hook();
    if (!ok) { log("白板还没准备好，稍等一秒再试"); return; }
    var code = (UI.codeIn.value || "").replace(/\D/g, "");
    if (code.length !== 6) { log("房间号是 6 位数字"); UI.codeIn.focus(); return; }
    var b = UI.pop.querySelector("#collab-join");
    b.disabled = true;
    ST.role = "guest"; ST.code = code; ST.connected = false;
    paint();
    log("正在同一 Wi-Fi 里找房间 " + code + "…");
    window.collabBridge.join({ code: code }).then(function (r) {
      b.disabled = false;
      if (!r || !r.ok) {
        /* 局域网没找到不是失败，只是"不在一起" —— 自动转公网，用户不用做任何选择 */
        log("同一 Wi-Fi 里没有，改走公网…");
        remoteOpen("guest", code, function (rr) {
          if (!rr || !rr.ok) {
            ST.role = ""; paint();
            log("公网信令也连不上，无法连接（检查网络是否被封了 1883 端口）");
            return;
          }
          ST.connected = false;
          log("正在公网寻找房主…");
          remoteGuestSeek();
          paint();
        });
        return;
      }
      ST.lanOn = true;
      log("连上了 " + (r.host || "对方") + " 的白板（局域网直连），正在握手…");
      startLive();
      post({ t: "hello", code: code, name: hostName() });
      paint();
    }).catch(function (e) {
      b.disabled = false; ST.role = ""; paint(); log("加入失败：" + e.message);
    });
  }

  function teardown() {
    rtcReset();
    try { window.collabSignal.close(); } catch (e) { }
    try { window.collabBridge.stop(); } catch (e) { }
    ST.role = ""; ST.code = ""; ST.connected = false; ST.peerName = ""; ST.peers = 0;
    ST.lanOn = false; ST.remoteReady = false; ST.lastOffer = 0;
    ST.relayOn = false; ST.ice = null; ST.provLogged = "";
    sendQ.length = 0;
    liveCid = ""; liveSent = 0;          // 定时器常驻，断开时只清游标
    imgQueue.length = 0;
    if (imgPump) { clearTimeout(imgPump); imgPump = 0; }
    imgSent.clear(); imgWant.clear(); imgReqAt.clear();
    paint();
    log("已断开");
  }

  /* ────────────────────────── 主进程事件 ────────────────────────── */
  window.collabBridge.onEvent(function (ev) {
    if (!ev) return;
    if (ev.type === "peer-open") {
      ST.peers = ev.peers || 0;
      ST.lanOn = true;
      if (ST.role === "host") log("有设备接入，等待对方核对房间号…");
      else log("已连到房主，正在握手…");
    } else if (ev.type === "peer-close") {
      ST.peers = ev.peers || 0;
      ST.lanOn = false;
      if (ST.connected && !(ST.dc && ST.dc.readyState === "open")) {
        ST.connected = false;
        log("对方断开了");
      }
      paint();
    } else if (ev.type === "data") {
      onMsg(ev.msg);
    }
  });

  /* 跨网信令（主进程已解密）：SDP 搬运、协商、以及中继数据 */
  if (window.collabSignal && window.collabSignal.onSignal) {
    window.collabSignal.onSignal(function (ev) {
      if (!ev) return;
      if (ev.type === "provider") {
        /* 信令通道状态：只记变化，避免日志刷屏 */
        var key = (ev.cf ? "面板" : "") + (ev.mqtt | 0);
        if (key === ST.provLogged) return;
        ST.provLogged = key;
        if (ev.cf) log("Cloudflare 信令已就绪");
        if (ev.mqtt > 0) log("公共 MQTT 已连上 " + ev.mqtt + "/" + (ev.mqttTotal || 3) + " 家");
        if (!ev.relay) log("所有信令通道都断了，正在自动重连…");
        else ST.remoteReady = true;        // 迟到连上也算可用（打洞失败时能当中继）
        return;
      }
      if (ev.type === "relay-data") { onMsg(ev.msg); return; }   // 中继过来的白板数据
      if (ev.type !== "signal") return;
      var m = ev.msg || {};
      if (ST.role === "host") {
        /* 对方在找房间：回一份新的 offer（5 秒内重复的 hello 直接忽略，避免重建连接） */
        if (m.t === "hello" || m.t === "seek") remoteHostOffer();
        else if (m.t === "answer") remoteHostFromAnswer(m.sdp);
      } else if (ST.role === "guest") {
        if (m.t === "offer") remoteGuestFromOffer(m.sdp);
      }
    });
  }

  /* ────────────────────────── 启动 ────────────────────────── */
  function boot() {
    if (!hook()) {                       // 主脚本可能还没跑完，轮询几次
      if (ST.retry++ < 60) { setTimeout(boot, 250); return; }
      return;
    }
    buildUI();
    startLive();                         // 常驻心跳：没有连接时每拍只读一个变量
    log("协作模块就绪");
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function () { setTimeout(boot, 0); });
  } else {
    setTimeout(boot, 0);
  }

  /* 回归/排查用：只读快照，不影响正常流程 */
  window.__wbCollab = {
    state: function () {
      return {
        role: ST.role, code: ST.code, connected: ST.connected, ready: ST.ready, peers: ST.peers,
        lanOn: ST.lanOn, remoteReady: ST.remoteReady, relayOn: ST.relayOn,
        dcState: ST.dc ? ST.dc.readyState : "",
        iceState: ST.rtc ? ST.rtc.connectionState : "",
        turn: !!(ST.ice && ST.ice.turn),
        iceServers: (ST.ice && ST.ice.iceServers ? ST.ice.iceServers.length : 0),
        mode: (ST.dc && ST.dc.readyState === "open") ? "remote" : (ST.lanOn ? "lan" : (ST.relayOn ? "relay" : ""))
      };
    },
    host: doHost,
    join: function (code) { if (UI.codeIn) UI.codeIn.value = code; doJoin(); },
    /* 只走公网那条路（回归用：同机两实例跑不出"不同网段"，但能验信令 + 打洞 + 通道） */
    joinRemote: function (code) {
      hook();
      ST.role = "guest"; ST.code = code; ST.connected = false; ST.lanOn = false;
      remoteOpen("guest", code, function (rr) {
        if (!rr || !rr.ok) return;
        log("（回归）直接走公网信令");
        remoteGuestSeek();
        paint();
      });
    },
    hostRemote: function (code) {
      hook();
      ST.role = "host"; ST.code = code; ST.connected = false; ST.lanOn = false;
      remoteOpen("host", code, function (rr) {
        if (!rr || !rr.ok) return;
        log("（回归）只开公网信令");
        paint();
      });
    },
    /* 回归用：跳过打洞，直接验中继（模拟对称 NAT / 没有 IPv6） */
    forceRelay: function () { tryRelay("回归强制"); },
    setNoRtc: function (v) { ST.noRtc = !!v; },
    setDiag: function (v) { ST.diag = !!v; },
    dbgSend: function (m) { post(m); },
    objects: function () { return S.objs.length; },
    /* 回归用：走真实的擦除入口（在模块内能命中全局 dragMode 的词法绑定，
       从页面 evaluate 里赋 dragMode 不一定命中同一个绑定） */
    simErase: function (i, disks) {
      var o = S.objs[i];
      if (!o) return false;
      /* 时序模拟：按下（先记基线）→ 工具切换 → 才擦 */
      emBegin();
      try { dragMode = "eraser"; S.eraserChanged = true; } catch (e) { return false; }
      o.eraseMask = (o.eraseMask || []).concat(disks || [{ x: 0, y: 0, r: 20 }]);
      try { invalidateScene(); bumpScene(); draw(); } catch (e) { }
      return true;
    },
    endErase: function () { try { dragMode = null; S.eraserChanged = false; } catch (e) { } },
    /* 回归用：模拟"对端/本端断开"（不关页面），验撤销闸门能否自动放开 */
    simDrop: function () { try { teardown(); } catch (e) { } },
    dbg: function () {
      return {
        emTimer: !!emTimer, emBase: emIdx ? emIdx.size : -1,
        emArms: emArms, emPushes: emPushes, sentN: ST.sentN, recvN: ST.recvN, emLog: emLog.slice(), recvLog: ST.recvLog.slice(),
        live: !!liveTimer, liveSent: liveSent,
        drag: (typeof dragMode !== "undefined" ? String(dragMode) : "<undef>"),
        applying: ST.applying, connected: ST.connected, role: ST.role
      };
    },
    /* 回归用：给断言看的一眼快照（类型计数 / 擦除圆盘数 / 图片是否真的可画） */
    summary: function () {
      var t = {}, er = 0, imgOk = 0, imgN = 0, i, o;
      for (i = 0; i < S.objs.length; i++) {
        o = S.objs[i];
        if (!o) continue;
        t[o.type] = (t[o.type] || 0) + 1;
        if (o.eraseMask && o.eraseMask.length) er += o.eraseMask.length;
        if (o.type === "image") {
          imgN++;
          if (o.dataUrl && o.imgLoaded && !o.imgError) imgOk++;
        }
      }
      return { n: S.objs.length, types: t, eraseDisks: er, imgN: imgN, imgOk: imgOk,
               liveRemote: liveRemoteCount(), imgWant: imgWant.size };
    },
    /* 回归用：拿对象的可序列化副本（不含运行时字段） */
    dump: function (type) {
      var out = [], i, o;
      for (i = 0; i < S.objs.length; i++) {
        o = S.objs[i];
        if (!o) continue;
        if (type && o.type !== type) continue;
        out.push(packObj(o));
      }
      return out;
    },
    /* 回归用：某对象手上的 eraseMask 圆盘数（按对象序号） */
    masks: function () {
      var out = [], i, o;
      for (i = 0; i < S.objs.length; i++) {
        o = S.objs[i];
        if (o && o.type === "stroke") out.push((o.eraseMask || []).length);
      }
      return out;
    }
  };

  function liveRemoteCount() {
    var n = 0, i;
    for (i = 0; i < S.objs.length; i++) if (liveRemote.has(S.objs[i])) n++;
    return n;
  }
})();
