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
    diag: false,
    /* ── 1.4.161：用户名 / 视角跟随 ──────────────────────────────
       `me.from` 是本次会话的身份（不是 nick）：1 对多时"跟随谁"必须按身份而不是
       按名字判断 —— 两个"张三"是不同的人，名字只用来显示（见 uniqNameOf）。 */
    me: { from: "", name: "", t0: 0 },
    roster: new Map(),   // from -> {from, name, t0}：房间里所有人的底名（未去重）
    follow: "",          // 我正在跟随谁（from）；"" = 不跟随
    followers: new Set(),// 谁在跟随我（from）
    zoomHold: null,      // 手动锁定的倍率；null = 跟随对方缩放
    appliedZoom: 1,      // 我自己最后一次写进 S.zoom 的值（用来区分"远端改的"和"用户改的"）
    viewTgt: null,       // 对端最新视口 {cx,cy,z}（世界坐标的视口中心）
    zoomMoving: false,   // 正在逐帧追对方的倍率（追平后落一次精确帧）
    zoomInited: false,   // 连上后是否已经把"当前倍率"记为基线
    zoomDragAt: 0        // 滑块拖动中：这段时间不要回写滑块（否则和手指抢）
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

  /* ══════════════ cid 墓碑（1.0.7）══════════════════
     用户报的「电脑上擦干净了、手机端偶尔留一条线，而且那条线能选中」——不是渲染问题，
     是真的有一个对象活在对端。复现链路：

       ① B（手机）正在写第 N 笔，A（电脑）用橡皮擦这条半截笔迹；
       ② A 的擦除是**切分**：原笔迹被 del 掉，剩下两段是【新对象、新 cid】→ A 正常广播
          {del: 旧cid, add: [片段A, 片段B]}；
       ③ B 收到 del 把本地那条删掉，但 B 的 `S.drawing` 还握着同一个对象引用；
       ④ B 抬笔 → commit → diffFrom 发现"这个对象不在索引里" → 当成新对象 add 回去，
          而且用的是**旧 cid**、**整条完整 points**；
       ⑤ A 收到 add 旧 cid：本地已经没有它，于是复活成一整条 —— 被擦掉的那段也回来了。

     同理，B 的 liveTick 也会在抬笔前继续用旧 cid 推点，A 的 applyLive 会在
     objByCid 找不到时"新建草稿"把笔画复原（applyLive 里 else 分支）。

     修法：del 到达时把 cid 记进墓碑，本会话内**永不复活**——
       · 收到 add/upd/live 命中墓碑 → 直接丢弃（A 侧不会被自己的 add 打回来）；
       · 本端 diffFrom / mergeMineTo / 全量 state 也跳过墓碑 cid（B 侧不会把它再推出去）。
     编号带实例前缀，一个 cid 不会在别处合法复用，所以"永久"是安全的。
     条数上限 4000，超出按插入顺序丢最老的（一次会话里被擦的对象不会有这么多）。 */
  var deadCids = new Map();
  var DEAD_MAX = 4000;
  function killCid(c) {
    if (!c) return;
    deadCids.set(c, 1);
    if (deadCids.size > DEAD_MAX) {
      var it = deadCids.keys(), n = 0;
      while (n < 800) { var r = it.next(); if (r.done) break; deadCids.delete(r.value); n++; }
    }
  }
  function isDead(c) { return !!(c && deadCids.has(c)); }

  /* cid → 已经发出去的 eraseMask 长度（增量通道的游标）。 */
  var maskSent = new Map();

  /* 回归观测量（只读计数，不进存档、不参与逻辑）：
       · liveRecvN  —— 收到的实时笔迹包数（用来量对方看到的帧率）
       · maskRecvN  —— 收到的遮罩增量条数
       · lastOpsBytes / lastOpsHadMask —— 最后一包 ops 的体积、里面有没有整条 eraseMask
                                           （证明"遮罩不再塞进 ops"） */
  var liveRecvN = 0, maskRecvN = 0, lastOpsBytes = 0, lastOpsHadMask = false;

  /* 收到图片对象但正文还没到：先挂一张 1×1 透明图，避免白板把"三源皆空"判成
     加载失败、给用户画一块灰底红字。用 WeakSet 而不是 o._xxx 字段 ——
     新字段要同步进 SER_RUNTIME / SNAP_SKIP，那要动 2MB 主脚本（红线 200 区）。 */
  var IMG_HOLD = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  var imgHold = new WeakSet();

  function canSync(o) {
    if (!o || typeof o !== "object") return false;
    if (o._live) return false;                       // 本地正在写的笔画：走 live 通道
    if (liveRemote.has(o)) return false;             // 远端正在写的笔画：不回传
    /* 已被对端擦掉的 cid：绝不再推出去（否则抬笔那一下会把擦掉的笔画整体复活） */
    if (isDead(cidOf(o))) return false;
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
  /* ★ 1.0.7 帧率：旧版用 `setInterval(liveTick, 140ms)` —— 定时器本身就是 7fps 的天花板，
     于是"对方看到你的笔画一格一格跳"。直连通道（WebRTC / 局域网）实际完全带得动 60fps，
     低帧率纯粹是发送节奏被写死了。现在改成 rAF 驱动（跟显示器同频）+ 通道分档：
       · 直连：每帧发新增点（gap=0）→ 对方 60fps 跟着笔尖走；
       · 中继：仍然 240ms 一次（公共 broker 每包都要转发，快了会丢包、还挤掉正式笔迹）。
     帧率只跟"显示器刷新"和通道能力有关，不再被定时器压住。 */
  var LIVE_MS = 16;                 /* 没有 rAF 时的兜底间隔（≈60fps） */
  var liveTimer = 0;                /* 1=正在跑（rAF 模式），其它值=setInterval 句柄 */
  var liveRaf = 0;
  var liveCid = "";
  var liveSent = 0;
  var liveNo = 0;
  var liveAt = 0;

  function liveTick() {
    if (!ST.role || !ST.connected) { liveCid = ""; liveSent = 0; return; }
    var d = null;
    try { d = S.drawing; } catch (e) { }
    if (!d || !d.points || d.points.length < 2) { liveCid = ""; liveSent = 0; return; }
    /* ★ 1.4.161（用户要求：协作里所有帧率至少 60fps 起步）：直连与中继都【每帧发】。
       旧值中继 80ms（≈12fps）是怕公共 broker 被打爆，但每帧只带"上一帧之后新增的点"
       （通常 1~3 个，包体 ~100 字节），60 包的带宽不到 6KB/s —— 跳格比带宽更伤观感。
       真要限速只改这一处：gap=16 即 60fps 上限，gap=33 即 30fps。 */
    var now = Date.now();
    var gap = 0;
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
    var raf = window.requestAnimationFrame;
    if (!raf) {
      liveTimer = setInterval(function () {
        try { liveTick(); } catch (e) { }
        try { viewTick(); } catch (e) { }     // 视角跟随（1.4.161）：未连接时只读两个变量
      }, LIVE_MS);
      return;
    }
    liveTimer = 1;
    var loop = function () {
      if (!liveTimer) return;
      try { liveTick(); } catch (e) { }
      try { viewTick(); } catch (e) { }
      liveRaf = raf(loop);
    };
    liveRaf = raf(loop);
  }

  function stopLive() {
    if (liveRaf) { try { (window.cancelAnimationFrame || function () { })(liveRaf); } catch (e) { } liveRaf = 0; }
    if (liveTimer) {
      if (liveTimer !== 1) clearInterval(liveTimer);
      liveTimer = 0;
    }
    liveCid = ""; liveSent = 0;
  }

  function applyLive(m) {
    if (!m || !m.cid || !m.meta) return;
    /* 这条已经被擦掉了：对端只是还没抬笔，继续推点而已。丢掉，别复活。 */
    if (isDead(m.cid)) return;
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
      /* ★ 1.0.7 性能：把远端草稿按"正在写的笔"来画。
         以前每收到一包就把 _inkPath/_ssegs 全清掉，于是 drawStroke 每帧都要把【整条】
         笔迹的贝塞尔轮廓重算一遍 —— 一条 3000 点的长笔在对方那里 60fps 收包，
         等于每秒重建 60 次全量路径，安卓端直接掉帧。
         打上 _live 后走白板自己的增量路径（前缀冻结 + 只重算尾部），与本地写字同一条快路径。
         收尾时（正式 upd/add 到达）会 delete _live，缓存照旧重建一次。 */
      if (!o._live) { o._live = true; }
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
    /* 1.4.161：合批窗口 = 一帧（直连 0 ⇒ 下一个宏任务就发；中继 16ms）。
       旧值 40/150ms 让对象拖动在对方那里是 25fps / 6fps，跟不上 60fps 的笔迹。 */
    var win = (ST.dc && ST.dc.readyState === "open") || ST.lanOn ? 0 : 16;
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
      /* ★ 1.0.7 擦除遮罩走增量：`eraseMask` 一条笔几千个圆盘，整条塞进 upd 单包能到
         100~200KB。中继（公共 broker）会直接丢掉这种包 —— 对方永远收不到那段擦除，
         就是用户报的「电脑擦干净、手机留一条线」；WebRTC 侧也会把发送缓冲灌满、后面的
         笔画全卡住（表现为"擦的时候对方不动了"）。
         现在 upd 只带几何，遮罩按"上次发到第几个"补尾部增量：一包从 100KB 降到 1~2KB。
         收端 applyOps 先按 `from` 截断再追加，语义与全量一致。 */
      var masks = [], mi, mo;
      for (mi = 0; mi < merged.add.length; mi++) {
        mo = merged.add[mi].eraseMask;
        if (mo && mo.length) maskSent.set(merged.add[mi].__cid, mo.length);
      }
      lastOpsHadMask = false;
      for (mi = 0; mi < merged.upd.length; mi++) {
        var uu = merged.upd[mi], um = uu.eraseMask;
        if (!um || !um.length) continue;
        var mf = maskSent.get(uu.__cid) || 0;
        if (um.length > mf) {
          masks.push({ cid: uu.__cid, from: mf, disks: um.slice(mf) });
          maskSent.set(uu.__cid, um.length);
        }
        delete uu.eraseMask;
      }
      for (mi = 0; mi < merged.del.length; mi++) {
        /* ★ 发端也要记墓碑：擦除是切分，旧 cid 已被我删掉；对端抬笔时可能拿旧 cid
           把整条笔迹 add 回来，我这边如果没有墓碑就照收 —— 正是"擦掉了又长出来"。
           （del 的接收方在 applyOps 里记同一份，两端对称。） */
        killCid(merged.del[mi]);
        maskSent.delete(merged.del[mi]);
      }
      if (masks.length) merged.masks = masks;
      if (!merged.add.length && !merged.del.length && !merged.upd.length) return;
      /* 实际发出去的包里还有没有整条 eraseMask？（add 新对象时允许有一次全量） */
      try {
        var wire = JSON.stringify(merged);
        lastOpsBytes = wire.length;
        lastOpsHadMask = wire.indexOf('"eraseMask"') >= 0;
      } catch (e2) { lastOpsBytes = 0; lastOpsHadMask = false; }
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
        /* 墓碑：对端擦掉的 cid 在本会话内不许复活（详见 deadCids 注释） */
        delSet.forEach(function (c) { killCid(c); });
        if (liveCid && delSet.has(liveCid)) { liveCid = ""; liveSent = 0; }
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
          var u = msg.upd[i];
          if (isDead(u.__cid)) continue;
          var t = byCid.get(u.__cid);
          if (!t) { continue; }
          for (k in u) {
            if (!Object.prototype.hasOwnProperty.call(u, k) || k === "__cid") continue;
            if (k.charAt(0) === "_") continue;
            t[k] = u[k];
          }
          liveRemote.delete(t);                     // 正式笔迹到了：草稿转正
          /* 草稿转正：撤掉增量绘制标记，让白板重建一次完整路径缓存（与本地抬笔同口径） */
          try { delete t._live; delete t._liveP; } catch (e2) { }
          /* 形状/尺寸变了，这些缓存必须清掉，否则画出来还是旧轮廓 */
          t._inkPath = null; t._inkKey = null; t._ssegs = null; t._ssegsKey = null;
          t._emKey = null; t._emBox = null; t._emBoxKey = null;
          if (u.__imgH) wantImage(u.__cid, u.__imgH);
        }
      }
      if (msg.add && msg.add.length) {
        for (i = 0; i < msg.add.length; i++) {
          var p = msg.add[i];
          if (isDead(p.__cid)) continue;                  // 已擦掉的：不复活（见 deadCids）
          if (byCid.has(p.__cid)) {                       // 已经有了：当成更新
            var ex = byCid.get(p.__cid);
            for (var k3 in p) {
              if (k3 === "__cid" || k3.charAt(0) === "_") continue;
              ex[k3] = p[k3];
            }
            liveRemote.delete(ex);
            try { delete ex._live; delete ex._liveP; } catch (e2) { }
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
      /* 遮罩增量（见 broadcastOps 里的注释）：add/upd 之后再追加，保证对象一定已经在了。
         先按 from 截断再拼尾部 —— 与发端"从第 N 个开始"的游标语义严格对齐。 */
      if (msg.masks && msg.masks.length) {
        maskRecvN += msg.masks.length;
        for (i = 0; i < msg.masks.length; i++) {
          var mk = msg.masks[i], tob = byCid.get(mk.cid);
          if (!tob || isDead(mk.cid)) continue;
          var cur = tob.eraseMask || (tob.eraseMask = []);
          if (cur.length > mk.from) cur.length = mk.from;
          var tail = mk.disks || [];
          for (var ti = 0; ti < tail.length; ti++) cur.push(tail[ti]);
          tob._emKey = null; tob._emBox = null; tob._emBoxKey = null;
          tob._inkPath = null; tob._inkKey = null;
          tob._ssegs = null; tob._ssegsKey = null;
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
    post(stamp({ t: "state", objs: batch, code: ST.code }));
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
      else post(stamp({ t: "hello", code: ST.code }));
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
    else post(stamp({ t: "hello", code: ST.code }));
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
        post(stamp({ t: "state", objs: all, code: ST.code }));
        sendMissingImages(all);
      } else post(stamp({ t: "hello", code: ST.code }));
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
          rosterPut(msg.from, msg.name, msg.t0);
          ST.peerName = uniqNameOf(msg.from);
          ST.connected = true;
          var all = fullState();
          post(stamp({ t: "state", objs: all, code: ST.code }));
          sendMissingImages(all);
        } else {
          rosterPut(msg.from, msg.name, msg.t0);
          ST.peerName = uniqNameOf(msg.from);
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
        rosterPut(msg.from, msg.name, msg.t0);
        if (msg.from) ST.peerName = uniqNameOf(msg.from);
        /* ★ 双向合并：旧实现只有房主发全量，房主板子空、客人板子有内容时，
           客人这边的内容房主永远看不到（"一方可见、另一方不可见"）。
           这里把"我这边有、对方没有"的对象补发过去，两边的板子取并集。 */
        mergeMineTo(msg.objs || []);
        paint();
        log("已同步对方白板（" + ((msg.objs || []).length) + " 个对象）");
        break;
      case "viewq":
        /* 谁在跟我的视角：只认发给我的（to 为空 = 兼容旧版/单播通道，照收） */
        if (msg.to && msg.to !== ST.me.from) break;
        rosterPut(msg.from, msg.name, msg.t0);
        if (msg.on) {
          ST.followers.add(msg.from);
          sendView(true);            // 立刻给一帧，别让对方先干等 60ms
          log(uniqNameOf(msg.from) + " 开始跟随你的视角");
        } else {
          ST.followers.delete(msg.from);
          log(uniqNameOf(msg.from) + " 取消跟随");
        }
        paint();
        break;
      case "view":
        if (!ST.follow || msg.from !== ST.follow) break;
        rosterPut(msg.from, msg.name, msg.t0);
        ST.viewTgt = {
          cx: +msg.cx || 0, cy: +msg.cy || 0,
          z: Math.max(0.1, Math.min(5, +msg.z || 1))
        };
        if (Math.abs(ST.viewTgt.z - zSeen) > 1e-3) { zSeen = ST.viewTgt.z; zSeenAt = Date.now(); }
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
        liveRecvN++;
        applyLive(msg);
        break;
      case "ecur":
        applyEcur(msg);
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

  /* ══════════════════ 用户名 / 唯一显示名（1.4.161）══════════════════
     为什么不再用 `S.boardName` 当名字：那是【板子的名字】，两端默认都是同一张板，
     于是房间里两个人永远同名 —— 1 对多时根本没法选"跟谁"。

     名字落 localStorage（`wb.collab.name`）：下次开面板自动填回输入框，
     只要用户不改就一直沿用（用户要求"记住用户名"）。空名字不许进房间：
     别人看到的是"对方"，没法区分。

     重名处理（用户明确要求）：同名按【进房时间】排队，第一个用原名，
     后面依次追加 (1)(2)…。排序键是 (t0, from)，两端拿到的是同一份数据
     ⇒ 计算结果完全一致，不会出现"我这里是张三、他那边是张三(1)"。
     `from` 是本次会话的随机身份，两个人真的同名时也能各跟各的。 */
  var NAME_KEY = "wb.collab.name";

  function normName(s) {
    return String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, 12);
  }

  function loadName() {
    var n = "";
    try { n = localStorage.getItem(NAME_KEY) || ""; } catch (e) { }
    ST.me.name = normName(n);
    if (UI.nameIn) UI.nameIn.value = ST.me.name;
  }

  /* 校验并记住用户名。返回 false = 还没填，调用方必须停下等用户填。 */
  function requireName() {
    var n = normName(UI.nameIn && UI.nameIn.value);
    if (!n) {
      try {
        if (UI.nameIn) {
          UI.nameIn.focus();
          UI.nameIn.classList.add("bad");
          setTimeout(function () { if (UI.nameIn) UI.nameIn.classList.remove("bad"); }, 1200);
        }
        if (typeof toast === "function") toast("先填个用户名：对方会用这个名字看到你");
      } catch (e) { }
      log("请先填写用户名");
      return false;
    }
    if (n !== ST.me.name) log("用户名：" + n);
    ST.me.name = n;
    try { localStorage.setItem(NAME_KEY, n); } catch (e) { }
    return true;
  }

  function rosterPut(from, name, t0) {
    if (!from) return;
    var e = ST.roster.get(from);
    if (!e) ST.roster.set(from, { from: from, name: normName(name) || "对方", t0: +t0 || Date.now() });
    else {
      if (name) e.name = normName(name) || e.name;
      if (t0) e.t0 = +t0;
    }
  }

  /* 房间里的"我 + 所有人"（used 只读，别就地排序调用方的数组） */
  function allPeople() {
    var out = [{ from: ST.me.from, name: ST.me.name || "我", t0: ST.me.t0 || 0, self: true }];
    ST.roster.forEach(function (p) {
      if (p.from !== ST.me.from) out.push({ from: p.from, name: p.name, t0: p.t0 || 0 });
    });
    return out;
  }

  function uniqNameOf(from) {
    var all = allPeople(), me = null, i;
    for (i = 0; i < all.length; i++) if (all[i].from === from) { me = all[i]; break; }
    if (!me) return "对方";
    var same = [];
    for (i = 0; i < all.length; i++) if (all[i].name === me.name) same.push(all[i]);
    same.sort(function (a, b) {
      if (a.t0 !== b.t0) return a.t0 - b.t0;
      return a.from < b.from ? -1 : a.from > b.from ? 1 : 0;
    });
    for (i = 0; i < same.length; i++) if (same[i].from === from) return i === 0 ? me.name : me.name + "(" + i + ")";
    return me.name;
  }

  /* ══════════════════ 视角同步（1.4.161）══════════════════
     传的是【视口中心的世界坐标 + 倍率】，不是 pan：
     两端窗口尺寸不同，pan 是"左上角到世界原点的屏幕距离"，同一份 pan 在另一块屏上
     指向的位置完全不同（这是所有"跟随"功能错位的经典原因）。中心点与窗口无关。

     节奏：直连 60ms（≈16Hz）/ 中继 120ms（≈8Hz），没动只发 1.2 秒一次心跳。
     包体 ~80 字节，比一笔实时笔迹还小，绝不跟笔画抢带宽。

     跟随时"什么时候真的改画布"由这边决定：
       · 平移：每帧写 S.pan + reqDraw（与用户自己拖画布同一条路径，最便宜）；
       · 缩放：等对方停手 180ms 才落定一次（连续缩放每 60ms 重建一次分带会掉帧，
         最终还是 `_zoomPending` + `zoomSettleNow()` 那条"一帧就清晰"的路）；
       · 我方正在写字/擦除/拖对象时先不套用（否则笔尖下的纸会跑），抬笔后自动追上。 */
  var viewAt = 0, viewHard = 0, viewSig = "", zSeen = 0, zSeenAt = 0;

  function viewCenter() {
    var z = S.zoom || 1;
    return { cx: (cvW / 2 - S.pan.x) / z, cy: (cvH / 2 - S.pan.y) / z, z: z };
  }

  function sendView(force) {
    if (!ST.role || !ST.connected || !ST.followers.size) return;
    var now = Date.now();
    var fast = (ST.dc && ST.dc.readyState === "open") || ST.lanOn;
    if (!force && now - viewAt < (fast ? 0 : 16)) return;
    var v = viewCenter();
    var sig = Math.round(v.cx) + "," + Math.round(v.cy) + "," + v.z.toFixed(3);
    /* 没动不发：但 1.2 秒补一次心跳 —— 中途丢一包导致对端停在旧位置，靠这个回来 */
    if (!force && sig === viewSig && now - viewHard < 1200) return;
    viewAt = now; viewHard = now; viewSig = sig;
    post(stamp({
      t: "view",
      cx: Math.round(v.cx * 10) / 10, cy: Math.round(v.cy * 10) / 10,
      z: Math.round(v.z * 1000) / 1000,
      w: Math.round(cvW), h: Math.round(cvH)
    }));
  }

  /* 把视图钉到「世界点 (cx,cy) 在屏幕正中、倍率 z」。
     贴图过渡 = `_zoomPending`：draw() 的合成阶段会拿旧缓存位图按新倍率贴出来
     （成本与对象数无关、只跟视口面积走）。60fps 连续缩放必须走这条 ——
     直接 `S.zoom=z; draw()` 会落进 draw() 的 "倍率对不上缓存 ⇒ _forceFull" 分支，
     真实板一次 100~300ms，等于每帧冻一下。 */
  function setViewRaw(z, cx, cy) {
    S.zoom = z;
    ST.appliedZoom = z;
    S.pan.x = cvW / 2 - cx * z;
    S.pan.y = cvH / 2 - cy * z;
    try { updateZoomLabel(); } catch (e) { }
    try { if (S.sel && S.sel.length) updateSelBox(); } catch (e) { }
    try { _zoomPending = true; } catch (e) { }
    draw();
  }

  /* 追平之后落一次精确帧（分带/整帧），之后就是 1:1 贴缓存，和缩放按钮收尾同一条路 */
  function settleView() {
    try {
      _zoomPending = true;
      zoomSettleNow();
    } catch (e) {
      try { _forceFull = true; } catch (e2) { }
      try { draw(); } catch (e2) { }
    }
  }

  function applyZoomAtCenter(z) {
    z = Math.max(0.1, Math.min(5, +z || 1));
    if (Math.abs(z - (S.zoom || 1)) < 1e-4) return;
    var cx = cvW / 2, cy = cvH / 2, k = z / (S.zoom || 1);
    S.pan.x = cx - (cx - S.pan.x) * k;
    S.pan.y = cy - (cy - S.pan.y) * k;
    S.zoom = z;
    ST.appliedZoom = z;
    try { updateZoomLabel(); } catch (e) { }
    try { if (S.sel && S.sel.length) updateSelBox(); } catch (e) { }
    /* 与 cnFocusWorld 同一条"一帧就清晰"的路：先置 _zoomPending 让合成阶段按新倍率
       贴旧位图，再由 zoomSettleNow 起分带/整帧。 */
    settleView();
  }

  function applyFollow() {
    if (!ST.follow || !ST.viewTgt) return;
    var dm = "";
    try { dm = String(dragMode || ""); } catch (e) { }
    /* 正在写字/擦除/拖对象：先别动画布。目标一直在更新，抬笔后自然追上。 */
    if (S.drawing || (dm && dm !== "pan")) return;
    var t = ST.viewTgt, now = Date.now(), moved = false;
    var zWant = ST.zoomHold != null ? ST.zoomHold : t.z;
    var zCur = S.zoom || 1;
    if (Math.abs(zWant - zCur) > 1e-4) {
      /* 每帧追 22%：60fps 下约 130ms 到位，对方慢慢滚轮时几乎 1:1 跟手。
         比"等对方停手 180ms 再跳一次"顺得多，而且同样只在落定时重建一次分带。 */
      var zn = zCur + (zWant - zCur) * 0.22;
      if (Math.abs(zWant - zn) < 0.003) zn = zWant;
      setViewRaw(zn, t.cx, t.cy);
      ST.zoomMoving = true;
      return;
    }
    if (ST.zoomMoving && now - zSeenAt >= 150) { ST.zoomMoving = false; settleView(); }
    var px = Math.round(cvW / 2 - t.cx * zCur), py = Math.round(cvH / 2 - t.cy * zCur);
    if (Math.abs(px - S.pan.x) > 0.5 || Math.abs(py - S.pan.y) > 0.5) {
      S.pan.x = px; S.pan.y = py; moved = true;
    }
    if (moved) {
      try { if (S.sel && S.sel.length) updateSelBox(); } catch (e) { }
      reqDraw();
    }
  }

  /* 自己动了手：拖动 = 退出跟随；改倍率 = 锁定本地倍率（仍跟着"看哪儿"）。
     ⚠ 倍率这条【不看 follow】：用户在点「跟随」之前用滚轮/滑块调过倍率，也算
     "手动选择了本地倍数"，之后跟随就不该动他的倍率（需求原话）。
     判据是"我最后一次写进 S.zoom 的值"和当前值不一致 —— 远端应用会同步更新
     appliedZoom，所以只有用户自己改才会命中。 */
  function watchLocal() {
    var dm = "";
    try { dm = String(dragMode || ""); } catch (e) { }
    if (ST.follow && dm === "pan") { stopFollow("已退出跟随（你拖动了画布）"); return; }
    if (ST.zoomHold == null && Math.abs((S.zoom || 1) - ST.appliedZoom) > 1e-3) {
      ST.zoomHold = S.zoom;
      syncZoomUI(true);
      if (ST.follow) log("本地倍率 " + Math.round(S.zoom * 100) + "%：缩放不再跟随对方");
    }
  }

  function viewTick() {
    if (!ST.role) return;
    syncZoomUI(false);
    if (!ST.connected) return;
    /* 刚连上时把"当前倍率"当成用户的选择基线：否则连上那一刻就会被判成
       "用户改过倍率"，默认的跟随缩放直接失效（进房前刚好缩放过就会踩到）。 */
    if (!ST.zoomInited) { ST.zoomInited = true; ST.appliedZoom = S.zoom || 1; }
    watchLocal();
    if (ST.follow) applyFollow();
    sendView(false);
  }

  function startFollow(from) {
    if (!from || from === ST.me.from) return;
    if (ST.follow === from) { stopFollow(""); return; }
    if (ST.follow) post(stamp({ t: "viewq", on: 0, to: ST.follow }));
    ST.follow = from;
    ST.viewTgt = null;
    zSeen = 0; zSeenAt = Date.now(); ST.zoomMoving = false;
    ST.appliedZoom = S.zoom || 1;
    post(stamp({ t: "viewq", on: 1, to: from }));
    log("正在跟随 " + uniqNameOf(from) + " 的视角（拖动画布即退出）");
    renderPeople();
    paint();
  }

  function stopFollow(why) {
    if (!ST.follow) return;
    var to = ST.follow;
    ST.follow = ""; ST.viewTgt = null; zSeenAt = 0; ST.zoomMoving = false;
    try { post(stamp({ t: "viewq", on: 0, to: to })); } catch (e) { }
    if (why) {
      try { if (typeof toast === "function") toast(why); } catch (e) { }
      log(why);
    }
    renderPeople();
    paint();
  }

  function stamp(m) {
    m.from = ST.me.from;
    m.name = ST.me.name || "对方";
    m.t0 = ST.me.t0 || 0;
    return m;
  }

  /* 回归专用：老探针直接调 __wbCollab.host()/join()，没填名字会被 requireName 挡下。
     这里补一个默认名，老脚本一行都不用改。真实用户路径（点按钮）永远走 requireName。 */
  function ensureName4Test(n) {
    if (ST.me.name) return true;
    if (UI.nameIn) UI.nameIn.value = n;
    return requireName();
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

  /* ══════════════════ 橡皮圈的实时同步（1.0.7）══════════════════
     本地擦除时有一个"随速度变大"的圆圈（#eraser-cursor，1.4.79 的官方速度感应橡皮），
     但对端只看到墨迹被吃掉、完全不知道人在哪、圈有多大。

     传【世界坐标 + 世界半径】而不是屏幕坐标：两端 zoom/pan 各不同，传屏幕坐标会在
     对方那里整体错位（这也是"协作时看到的光标位置不对"的经典来源）。
     接收端按自己的相机还原，圈的大小与它屏幕上被擦掉的区域严格一致。

     节奏 ≤30Hz（33ms），只走轻量 post —— 光标是"看一眼"的信息，丢一两帧无所谓，
     绝不跟笔画抢带宽。停手 900ms 自己消失。 */
  var ecAt = 0, ecLive = false;
  function ecSend(force) {
    if (!ST.role || !ST.connected) return;
    var now = Date.now();
    if (!force && now - ecAt < 16) return;   /* 1.4.161：30Hz → 60Hz（与笔迹同拍） */
    ecAt = now;
    try {
      var r = holder.getBoundingClientRect();
      var z = S.zoom || 1;
      var rr = (S.eraserWidth || S.eraserR || 16) / z;
      var wx = (S.eraserCurX - r.left - S.pan.x) / z;
      var wy = (S.eraserCurY - r.top - S.pan.y) / z;
      if (!isFinite(wx) || !isFinite(wy) || !isFinite(rr)) return;
      ecLive = true;
      post({
        t: "ecur",
        x: Math.round(wx * 10) / 10,
        y: Math.round(wy * 10) / 10,
        r: Math.round(rr * 10) / 10,
        on: 1
      });
    } catch (e) { }
  }
  function ecEnd() {
    if (!ecLive) return;
    ecLive = false;
    try { post({ t: "ecur", on: 0 }); } catch (e) { }
    ecHide();
  }

  var ecEl = null, ecT = 0;
  function ecEnsure() {
    if (ecEl) return ecEl;
    var el = document.createElement("div");
    el.id = "wb-peer-eraser";
    /* 视觉与本地 #eraser-cursor 同族，但用蓝色虚线 —— 一眼能分清"这是我擦"还是"对方擦" */
    el.style.cssText = "position:fixed;left:0;top:0;border-radius:50%;pointer-events:none;z-index:79;" +
      "display:none;border:2px dashed rgba(20,110,220,.92);background:rgba(20,110,220,.10);" +
      "box-shadow:0 0 0 1px rgba(255,255,255,.72),0 2px 8px rgba(2,6,16,.18);will-change:transform;";
    document.body.appendChild(el);
    ecEl = el;
    return el;
  }
  function ecHide() {
    if (ecEl) ecEl.style.display = "none";
    if (ecT) { clearTimeout(ecT); ecT = 0; }
  }
  function applyEcur(m) {
    if (!m) return;
    if (!m.on) { ecHide(); return; }
    try {
      var el = ecEnsure();
      var r = holder.getBoundingClientRect();
      var z = S.zoom || 1;
      var x = r.left + S.pan.x + m.x * z;
      var y = r.top + S.pan.y + m.y * z;
      var d = Math.max(4, (m.r || 8) * z * 2);
      if (el._d !== d) { el._d = d; el.style.width = d + "px"; el.style.height = d + "px"; }
      el.style.transform = "translate(" + x + "px," + y + "px) translate(-50%,-50%)";
      el.style.display = "block";
      if (ecT) clearTimeout(ecT);
      ecT = setTimeout(ecHide, 900);
    } catch (e) { }
  }

  /* ══════════════════ 橡皮擦同步（1.4.152）═══════════════════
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
      try { ecEnd(); } catch (e) { }          /* 停手：把对方的圈收掉 */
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
          /* 1.4.161：70ms（≈14fps）→ 16ms。缺口在对方那里是"每帧长出来"而不是跳变。 */
          if (emIdx && emAt - emLast >= 16) { emLast = emAt; emFlush(); }
          /* 对方也要看到这个圈（含随速度变化的半径） */
          try { ecSend(); } catch (e) { }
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
    /* ── 1.4.161：用户名 / 视角跟随 ──
       名字框要复用具名规则（`.cp-in` 是给 6 位房间号写的：等宽 + 3px 字距 + 居中），
       所以单独覆盖回来。 */
    "#collab-pop input.cp-name{letter-spacing:0;text-align:left;font-family:inherit;" +
    "font-size:13.5px;padding:8px 10px}" +
    "#collab-pop input.cp-name.bad{border-color:#e5484d;box-shadow:0 0 0 3px rgba(229,72,77,.18)}" +
    "#collab-pop .cp-sect{font-size:11px;letter-spacing:.8px;color:var(--g-t3,rgba(124,156,196,.58));" +
    "margin:0 0 6px}" +
    "#collab-pop .cp-people{display:flex;flex-direction:column;gap:5px;margin:0 0 9px}" +
    "#collab-pop .cp-prow{display:flex;align-items:center;gap:8px;padding:4px 6px 4px 9px;" +
    "border:1px solid var(--g-ctl-line,rgba(255,255,255,.14));border-radius:10px;" +
    "background:var(--g-w1,rgba(255,255,255,.05))}" +
    "#collab-pop .cp-prow.on{border-color:var(--champagne,#e4b863);" +
    "background:var(--g-a1,rgba(228,184,99,.10))}" +
    "#collab-pop .cp-pname{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;" +
    "white-space:nowrap;font-size:13px;color:var(--g-text,#e8eaed)}" +
    "#collab-pop .cp-pbtn{padding:4px 9px;font-size:12px;border-radius:8px;flex:none}" +
    "#collab-pop .cp-zoom-row{gap:7px;margin:0 0 8px}" +
    "#collab-pop .cp-lbl{font-size:12px;color:var(--g-t2,rgba(140,170,205,.75));flex:none}" +
    "#collab-pop .cp-val{font:12px/1 ui-monospace,Consolas,monospace;min-width:40px;" +
    "text-align:right;flex:none;color:var(--g-text-hi,#f3f5f8)}" +
    "#collab-pop input[type=range]{flex:1;min-width:0;-webkit-appearance:none;appearance:none;" +
    "height:18px;background:transparent;padding:0;border:none}" +
    "#collab-pop input[type=range]::-webkit-slider-runnable-track{height:4px;border-radius:2px;" +
    "background:var(--g-ctl-line,rgba(255,255,255,.14))}" +
    "#collab-pop input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;width:14px;" +
    "height:14px;margin-top:-5px;border-radius:50%;border:none;" +
    "background:var(--champagne,#e4b863);box-shadow:0 1px 3px rgba(0,0,0,.35)}" +
    "#collab-pop .cp-chk{display:flex;align-items:center;gap:7px;font-size:12.5px;" +
    "color:var(--g-t1,rgba(150,180,215,.9));margin:0 0 6px;cursor:pointer}" +
    "#collab-pop .cp-chk input{accent-color:var(--champagne,#e4b863);width:15px;height:15px;margin:0}" +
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
      '  <div class="cp-row"><input class="cp-in cp-name" id="collab-name" maxlength="12" ' +
      'autocomplete="nickname" placeholder="你的用户名（必填，会记住）"></div>' +
      '  <div class="cp-row" style="margin-top:8px"><button class="pri" id="collab-open" style="flex:1">开房间</button></div>' +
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
      '  <div class="cp-sep"></div>' +
      '  <div class="cp-sect">视角</div>' +
      '  <div id="collab-people" class="cp-people"></div>' +
      '  <div class="cp-row cp-zoom-row">' +
      '    <span class="cp-lbl">缩放</span>' +
      '    <input type="range" id="collab-zoom" min="10" max="500" step="5" value="100">' +
      '    <span class="cp-val" id="collab-zoom-txt">100%</span>' +
      '    <button id="collab-zoom-auto" title="恢复跟随对方缩放">自动</button>' +
      '  </div>' +
      '  <label class="cp-chk"><input type="checkbox" id="collab-follow-zoom" checked><span>跟随对方缩放</span></label>' +
      '  <div class="cp-hint" id="collab-follow-tip"></div>' +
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
    UI.nameIn = pop.querySelector("#collab-name");
    UI.people = pop.querySelector("#collab-people");
    UI.zoom = pop.querySelector("#collab-zoom");
    UI.zoomTxt = pop.querySelector("#collab-zoom-txt");
    UI.zoomAuto = pop.querySelector("#collab-zoom-auto");
    UI.followZoom = pop.querySelector("#collab-follow-zoom");
    UI.followTip = pop.querySelector("#collab-follow-tip");

    loadName();                       /* 上次用过的名字自动填回（用户要求） */
    UI.nameIn.addEventListener("change", function () {
      /* 改了名就记住；但真正进房间前还要过 requireName() 一道 */
      var n = normName(this.value);
      this.value = n;
      if (n) { try { localStorage.setItem(NAME_KEY, n); } catch (e) { } }
    });
    UI.nameIn.addEventListener("keydown", function (e) { if (e.key === "Enter") doHost(); });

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

    /* ── 视角：本地倍率 / 跟随对方缩放（1.4.161）──
       滑块只改"我自己"的倍率：以屏幕正中心为锚（setZoom/applyZoomAtCenter 的默认锚点），
       所以放大时看到的是"正中央那块放大"，而不是往左上角跑。
       一动手就锁存倍率 ⇒ 勾选框自动取消（需求：手动选了本地倍数就不跟对方缩放），
       但"看哪儿"仍然跟着 —— 点「自动」把锁存清掉就恢复全跟随。 */
    var zoomApplyT = 0;
    UI.zoom.addEventListener("input", function () {
      var z = Math.max(0.1, Math.min(5, (+this.value) / 100));
      ST.zoomHold = z;
      ST.zoomDragAt = Date.now();
      UI.followZoom.checked = false;
      UI.zoomTxt.textContent = Math.round(z * 100) + "%";
      if (zoomApplyT) clearTimeout(zoomApplyT);
      /* 110ms 落值：真实板上一档一档地重建分带会掉帧，拖动时只跟手写数字 */
      zoomApplyT = setTimeout(function () {
        zoomApplyT = 0;
        ST.zoomDragAt = Date.now();
        applyZoomAtCenter(ST.zoomHold);
      }, 110);
    });
    UI.zoomAuto.addEventListener("click", function () {
      ST.zoomHold = null;
      zSeenAt = 0;
      syncZoomUI(true);
      log("缩放已改回跟随对方");
    });
    UI.followZoom.addEventListener("change", function () {
      if (this.checked) {
        ST.zoomHold = null;
        zSeenAt = 0;
        log("缩放跟随对方");
      } else {
        ST.zoomHold = S.zoom || 1;
        log("缩放由自己控制：" + Math.round((S.zoom || 1) * 100) + "%");
      }
      syncZoomUI(true);
    });
  }

  /* 名单：一个按钮一行。1 对多时按"进房时间"排，跟谁点谁。
     重名不合并 —— 两个张三就是两个人，显示成 张三 / 张三(1)（见 uniqNameOf）。 */
  function renderPeople() {
    var box = UI.people;
    if (!box) return;
    while (box.firstChild) box.removeChild(box.firstChild);
    var list = [];
    ST.roster.forEach(function (p) { if (p.from !== ST.me.from) list.push(p); });
    list.sort(function (a, b) {
      if ((a.t0 || 0) !== (b.t0 || 0)) return (a.t0 || 0) - (b.t0 || 0);
      return a.from < b.from ? -1 : a.from > b.from ? 1 : 0;
    });
    if (!list.length) {
      var d = document.createElement("div");
      d.className = "cp-hint";
      d.textContent = "对方连上后，这里会出现「跟随」按钮";
      box.appendChild(d);
      return;
    }
    list.forEach(function (p) {
      var on = ST.follow === p.from;
      var row = document.createElement("div");
      row.className = "cp-prow" + (on ? " on" : "");
      var nm = document.createElement("span");
      nm.className = "cp-pname";
      nm.textContent = uniqNameOf(p.from);
      var b = document.createElement("button");
      b.className = "cp-pbtn" + (on ? " pri" : "");
      b.textContent = on ? "取消跟随" : "跟随";
      b.setAttribute("data-follow", p.from);
      b.addEventListener("click", function () { startFollow(p.from); });
      row.appendChild(nm);
      row.appendChild(b);
      box.appendChild(row);
    });
  }

  function syncZoomUI(force) {
    if (!UI.zoom || !UI.pop || !UI.pop.classList.contains("show")) return;
    if (!UI.done || UI.done.style.display === "none") return;
    var now = Date.now();
    if (!force && ST.zoomDragAt && now - ST.zoomDragAt < 700) return;
    var z = ST.zoomHold != null ? ST.zoomHold : (S.zoom || 1);
    var pct = Math.round(z * 100), txt = pct + "%";
    if (UI.zoomTxt.textContent !== txt) UI.zoomTxt.textContent = txt;
    if (document.activeElement !== UI.zoom && UI.zoom.value !== String(pct)) UI.zoom.value = String(pct);
    var want = ST.zoomHold == null;
    if (UI.followZoom.checked !== want) UI.followZoom.checked = want;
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
    /* 视角区只在连接后有意义（paint 会被名单/跟随状态变化频繁调用，这里都走 DOM 复用） */
    renderPeople();
    syncZoomUI(false);
    if (UI.followTip) {
      var mine = uniqNameOf(ST.me.from);
      var who = [];
      ST.followers.forEach(function (f) { who.push(uniqNameOf(f)); });
      var txt = "我：" + mine;
      if (who.length) txt += " · " + who.join("、") + " 正在跟随你的视角";
      if (UI.followTip.textContent !== txt) UI.followTip.textContent = txt;
    }
  }

  /* ────────────────────────── 动作 ────────────────────────── */
  function doHost() {
    if (!requireName()) return;               /* 没填名字不许进房间（用户要求） */
    var ok = hook();
    if (!ok) { log("白板还没准备好，稍等一秒再试"); return; }
    var b = UI.pop.querySelector("#collab-open");
    b.disabled = true;
    ST.me.t0 = Date.now();                    /* 重名排号用：谁先开房谁用原名 */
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
    if (!requireName()) return;
    var ok = hook();
    if (!ok) { log("白板还没准备好，稍等一秒再试"); return; }
    var code = (UI.codeIn.value || "").replace(/\D/g, "");
    if (code.length !== 6) { log("房间号是 6 位数字"); UI.codeIn.focus(); return; }
    var b = UI.pop.querySelector("#collab-join");
    b.disabled = true;
    ST.role = "guest"; ST.code = code; ST.connected = false;
    ST.me.t0 = Date.now();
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
      post(stamp({ t: "hello", code: code }));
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
    try { ecEnd(); } catch (e) { }        /* 对方的橡皮圈不许留在屏幕上 */
    deadCids.clear(); maskSent.clear();   /* 新会话重新建立身份表 */
    /* 视角跟随/名单一起清：断线后"还在跟随某某"是错觉，下次进房重新选 */
    ST.follow = ""; ST.followers.clear(); ST.roster.clear();
    ST.viewTgt = null; ST.zoomHold = null; zSeenAt = 0; viewSig = ""; ST.zoomInited = false;
    ST.peerName = ""; ST.me.t0 = 0;
    renderPeople();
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
      /* 人走了就别再"跟随"了（否则本地视角冻在最后一帧，用户以为白板卡了） */
      if (!ST.peers && !(ST.dc && ST.dc.readyState === "open")) {
        var wasFollowing = !!ST.follow;
        ST.follow = ""; ST.viewTgt = null; ST.followers.clear(); ST.roster.clear();
        if (wasFollowing) { try { if (typeof toast === "function") toast("对方已断开，已退出跟随"); } catch (e) { } }
        renderPeople();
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
    if (!ST.me.from) ST.me.from = SID + "u";   /* 本次会话的身份（1 对多时按它区分人） */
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
    /* 回归脚本用的是这两个入口：名字没填就补一个（不补的话 20 多个老探针全被
       requireName 挡在门外）。真正"空名字必须被挡下"由 hostRaw 验（见新探针）。 */
    host: function () { ensureName4Test("测试A"); return doHost(); },
    join: function (code) { ensureName4Test("测试B"); if (UI.codeIn) UI.codeIn.value = code; doJoin(); },
    hostRaw: doHost,
    joinRaw: function (code) { if (UI.codeIn) UI.codeIn.value = code; doJoin(); },
    /* 只走公网那条路（回归用：同机两实例跑不出"不同网段"，但能验信令 + 打洞 + 通道） */
    joinRemote: function (code) {
      ensureName4Test("测试B");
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
      ensureName4Test("测试A");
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
    /* ── 1.4.161 用户名 / 视角跟随（回归用）─────────────────────────
       setName 走的是真输入框，所以"空名字不许进房"这条能被真实地验到：
       不调 setName 直接 host() 会被 requireName() 挡下（返回 false）。 */
    setName: function (n) { if (UI.nameIn) UI.nameIn.value = n == null ? "" : String(n); return requireName(); },
    name: function () { return ST.me.name; },
    me: function () { return { from: ST.me.from, name: uniqNameOf(ST.me.from), base: ST.me.name, t0: ST.me.t0 }; },
    roster: function () {
      var out = [];
      ST.roster.forEach(function (p) {
        out.push({ from: p.from, name: uniqNameOf(p.from), base: p.name, t0: p.t0 });
      });
      return out;
    },
    follow: function (from) { startFollow(from); return ST.follow; },
    unfollow: function () { stopFollow(""); },
    followState: function () {
      var f = [];
      ST.followers.forEach(function (x) { f.push({ from: x, name: uniqNameOf(x) }); });
      return {
        follow: ST.follow, target: ST.follow ? uniqNameOf(ST.follow) : "",
        followers: f, zoomHold: ST.zoomHold,
        tgt: ST.viewTgt ? { cx: ST.viewTgt.cx, cy: ST.viewTgt.cy, z: ST.viewTgt.z } : null
      };
    },
    view: function () {
      var v = viewCenter();
      return { cx: v.cx, cy: v.cy, z: v.z, w: cvW, h: cvH, pan: { x: S.pan.x, y: S.pan.y } };
    },
    setZoomHold: function (z) {
      ST.zoomHold = Math.max(0.1, Math.min(5, +z || 1));
      applyZoomAtCenter(ST.zoomHold);
      syncZoomUI(true);
      return ST.zoomHold;
    },
    autoZoom: function () {
      ST.zoomHold = null; zSeenAt = 0;
      if (UI.followZoom) UI.followZoom.checked = true;
      syncZoomUI(true);
    },
    /* 面板上的"跟随"按钮（回归用：走真实 DOM 点击，验按钮真的接了线） */
    clickFollow: function (from) {
      if (!UI.people) return false;
      var b = UI.people.querySelector('button[data-follow="' + from + '"]');
      if (!b) return false;
      b.click();
      return true;
    },
    /* 回归用：改"我的进房时间"（真机上由 host/join 写），验重名排号的先后 */
    setT0: function (v) { ST.me.t0 = +v || 0; renderPeople(); paint(); return ST.me.t0; },
    /* 回归用：直接灌一份名单，验"1 对多 + 重名排号"。
       真机上三台设备进同一个房间还得改传输层（局域网现在是 1 对 1），
       但排号规则只跟 (名字, t0, from) 有关，灌名单就能验全。 */
    setRoster: function (arr) {
      ST.roster.clear();
      (arr || []).forEach(function (p) { rosterPut(p.from, p.name, p.t0); });
      renderPeople(); paint();
      return window.__wbCollab.roster().map(function (x) { return x.name; });
    },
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
    /* 1.0.7 判据探针（只读；给 _dbg-collab-live2.js 用）：
       帧率 = liveRecv 计数；遮罩增量 = opsInfo().hadMask + maskRecv/maskLen；
       墓碑 = dead()/deadCount()；对方橡皮圈 = ecur()。 */
    t: {
      pack: function (i) { var o = S.objs[i]; return o ? packObj(o) : null; },
      cid: function (i) { var o = S.objs[i]; return o ? cidOf(o) : ""; },
      dead: function (c) { return isDead(c); },
      deadCount: function () { return deadCids.size; },
      maskLen: function (c) { var o = objByCid(c); return (o && o.eraseMask) ? o.eraseMask.length : -1; },
      liveRecv: function () { return liveRecvN; },
      maskRecv: function () { return maskRecvN; },
      opsInfo: function () { return { bytes: lastOpsBytes, hadMask: lastOpsHadMask }; },
      ecur: function () {
        var el = document.getElementById("wb-peer-eraser");
        return el ? { on: el.style.display === "block", d: el._d || 0 } : null;
      },
      ecSend: function (x, y, r) {
        try { S.eraserCurX = x; S.eraserCurY = y; if (r) S.eraserWidth = r; ecSend(true); } catch (e) { }
      },
      liveOn: function () { return { timer: liveTimer, raf: !!liveRaf }; },
      maskSentLen: function (c) { return maskSent.get(c) || 0; }
    },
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
