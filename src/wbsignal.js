/* ══════════════════ wbsignal.js —— 协作信令 + 中继（主进程，1.4.150）══════════════════
   为什么要有这个文件：1.4.149 只有「公共 MQTT 三选一轮换」一条信令通道，用户实测
   那三家并不稳（公共 broker 会被限流、会整段时间抽风）。抽风时现象很骗人：
   面板一直停在「正在公网寻找房主…」，看起来像打洞失败，其实是 SDP 根本没送到。

   现在的形态是【两条信令通道同时开着，谁通就用谁】：
     ① Cloudflare Worker（HTTP 长轮询）—— 自己部署、自己的域名，稳定可控。
        没配置就不启用（`signal.conf.json` 里 cf 为空），所以默认仍然零部署可用。
     ② 公共 MQTT —— 三家**并发**连接（不是轮换），任一家活着就能通，收到的重复消息按
        序号去重。轮换的问题是要等上一家超时才知道换，最快也要 9 秒；并发是同时在线。

   还有一个副产品，也是「对方没有公网 IPv6 怎么办」的答案：
   这两条通道本来就是「双向小消息管道」，打洞失败时可以直接拿它**转发白板数据**（中继）。
   笔画 JSON 只有几百字节到几 KB，公共 broker / Worker 都能扛；实测丢包靠房主每 10 秒
   推一次全量来兜（QoS0 不保证送达，全量是幂等的，重复应用不会出错）。
   代价是延迟从「直连 ~30ms」变成「中转 100~300ms」，但**比连不上强，而且不要钱**。

   隐私：载荷一律 AES-256-GCM（密钥由房间号 scrypt 派生），Cloudflare 看到的是房间号
   的 SHA-256 切片 + 密文，MQTT broker 看到的是 topic 哈希 + 密文。都拿不到 IP 与 SDP。
   ══════════════════════════════════════════════════════════════════════════ */
const crypto = require("crypto");
const http = require("http");
const net = require("net");
const tls = require("tls");
const { EventEmitter } = require("events");
const { MqttClient, BROKERS } = require("./wbmqtt");

/* 长轮询在 1.4.169 下线：信令只走 WebSocket（+ MQTT 兜底），不再有 wait 秒数 */
const SEEN_MAX = 900;        // 去重窗口：一次握手 + 一段连续笔画足够

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

/* ────────────────────────── 最小 WebSocket 客户端（RFC 6455）──────────────────────────
   为什么不引 `ws` 包：装机版没有 node_modules（`src/package.json` 的 dependencies 是空的，
   主进程全靠内置模块）。这里只需要一条文本帧通道，130 行够了；附带一个好处 ——
   能走「IP + Host 头 + 明文 80」，跟 `_ipFetch` 同一套绕 DNS 污染的办法。

   只实现必需的部分：握手、文本/二进制帧、分片拼接、ping→pong、close。
   `state.acceptWebSocket()` 那边回的都是单帧小消息，但分片照样要拼，否则一条大 SDP 会断。 */
function wsFrame(text, opcode) {
  const payload = Buffer.from(String(text), "utf8");
  const len = payload.length;
  const mask = crypto.randomBytes(4);
  const b0 = 0x80 | ((opcode || 1) & 0x0f);      /* FIN 必须置位，否则对端一直等续帧 */
  let head;
  if (len < 126) {
    head = Buffer.from([b0, 0x80 | len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = b0; head[1] = 0x80 | 126; head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = b0; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(len), 2);
  }
  const out = Buffer.alloc(head.length + 4 + len);
  head.copy(out, 0);
  mask.copy(out, head.length);
  for (let i = 0; i < len; i++) out[head.length + 4 + i] = payload[i] ^ mask[i & 3];
  return out;
}

class WsSock extends EventEmitter {
  constructor(opt) {
    super();
    this.host = String(opt.host || "");       // Host 头 / TLS SNI
    this.path = String(opt.path || "/");
    this.ip = String(opt.ip || "");           // 明文 80 直连时用
    this.plain = !!opt.plain;
    this.port = Number(opt.port) || (this.plain ? 80 : 443);   // 只给本地测试改
    this.key = crypto.randomBytes(16).toString("base64");
    this.buf = Buffer.alloc(0);
    this.open = false;                        // 握手完成
    this.closed = false;
    this._sock = null;
    this._parts = [];                         // 分片缓冲
    this._partsOp = 0;
  }

  connect(timeoutMs) {
    const self = this;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (e) => {
        if (settled) return;
        settled = true;
        self.closed = true;
        try { self._sock && self._sock.destroy(); } catch (x) { }
        reject(e || new Error("ws_fail"));
      };
      const good = () => { if (settled) return; settled = true; resolve(true); };

      let s;
      try {
        s = self.plain
          ? net.connect({ host: self.ip, port: self.port })
          : tls.connect({ host: self.host, port: self.port,
              servername: /^\d{1,3}(\.\d{1,3}){3}$/.test(self.host) ? undefined : self.host });
      } catch (e) { return fail(e); }
      self._sock = s;

      const timer = setTimeout(() => fail(new Error("ws_timeout")), timeoutMs || 6000);
      s.on("error", (e) => { clearTimeout(timer); fail(e); });
      s.on("close", () => {
        clearTimeout(timer);
        if (self.open) { self.open = false; self.emit("close", 0); }
        else fail(new Error("ws_closed"));
      });

      const onOpen = () => {
        s.write(
          "GET " + self.path + " HTTP/1.1\r\n" +
          "Host: " + self.host + "\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "Sec-WebSocket-Key: " + self.key + "\r\n" +
          "Sec-WebSocket-Version: 13\r\n" +
          "Origin: https://" + self.host + "\r\n" +
          "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
          "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36\r\n\r\n"
        );
      };
      if (self.plain) s.once("connect", onOpen); else s.once("secureConnect", onOpen);

      let upgraded = false;
      s.on("data", (chunk) => {
        self.buf = Buffer.concat([self.buf, chunk]);
        if (!upgraded) {
          const i = self.buf.indexOf("\r\n\r\n");
          if (i < 0) {
            if (self.buf.length > 8192) fail(new Error("ws_head_too_big"));
            return;
          }
          const head = self.buf.subarray(0, i).toString("latin1");
          self.buf = self.buf.subarray(i + 4);
          if (!/^HTTP\/1\.[01] 101/.test(head)) {
            return fail(new Error("ws_http:" + (head.split("\r\n")[0] || "").slice(0, 60)));
          }
          const m = /sec-websocket-accept:\s*(\S+)/i.exec(head);
          const want = crypto.createHash("sha1")
            .update(self.key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
          if (m && m[1] !== want) return fail(new Error("ws_accept_mismatch"));
          upgraded = true;
          self.open = true;
          clearTimeout(timer);
          good();
          if (self.buf.length) self._parse();
          return;
        }
        self._parse();
      });
    });
  }

  /* 逐帧解析。服务端→客户端不掩码，客户端→服务端必须掩码（发送侧已处理）。 */
  _parse() {
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const op = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2); off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > 8n * 1024n * 1024n) { this.close(); return; }
        len = Number(big); off = 10;
      }
      let key = null;
      if (masked) {
        if (b.length < off + 4) return;
        key = b.subarray(off, off + 4); off += 4;
      }
      if (b.length < off + len) return;
      let payload = b.subarray(off, off + len);
      if (key) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= key[i & 3];
      }
      this.buf = b.subarray(off + len);

      if (op === 0x9) {                                  // ping
        try { this._sock.write(wsFrame(payload.toString("utf8"), 0x8a)); } catch (e) { }
        continue;
      }
      if (op === 0xa) continue;                          // pong
      if (op === 0x8) { this.close(); return; }          // close
      if (op === 0x1 || op === 0x2) {
        this._parts = [payload]; this._partsOp = op;
      } else if (op === 0x0) {
        this._parts.push(payload);
      } else continue;

      if (!fin) continue;
      const all = Buffer.concat(this._parts);
      this._parts = [];
      this.emit("message", all.toString("utf8"));
    }
  }

  send(text) {
    if (!this.open || !this._sock) return false;
    try { this._sock.write(wsFrame(text, 1)); return true; } catch (e) { return false; }
  }

  close() {
    this.closed = true;
    this.open = false;
    if (this._sock) {
      try { this._sock.write(wsFrame("", 0x88)); } catch (e) { }
      try { this._sock.end(); } catch (e) { }
      setTimeout(() => { try { this._sock && this._sock.destroy(); } catch (e) { } }, 200).unref?.();
      this._sock = null;
    }
  }
}

class Signal extends EventEmitter {
  constructor(opt) {
    super();
    opt = opt || {};
    this.code = String(opt.code || "");
    this.role = opt.role === "host" ? "host" : "guest";
    this.oid = String(opt.oid || crypto.randomBytes(4).toString("hex"));
    this.base = String(opt.baseUrl || "").replace(/\/+$/, "");
    this.key = crypto.scryptSync(this.code, "zclwb-signal-v3", 32);
    this.room = crypto.createHash("sha256").update("zclwb3|" + this.code).digest("hex").slice(0, 32);
    this.topic = "zclwb/3/" + crypto.createHash("sha1").update("zclwb3|" + this.code).digest("hex").slice(0, 24);
    this.seq = 0;
    this.closed = false;
    this.seen = new Set();
    this.seenArr = [];
    this.useMqtt = opt.mqtt !== false;      // 探针里关掉它就能只测 Cloudflare 那条
    this.brokers = (opt.brokers && opt.brokers.length) ? opt.brokers : BROKERS;   // 可注入（探针/自建 broker）
    this.cf = { ready: false, since: 0, fail: 0, ws: false };
    this.mqs = [];
    this.mqttUp = 0;
    this._cfAbort = null;
    this._lastStatus = "";
    /* 1.4.167：WebSocket 通道（首选）。连上就停长轮询；断了自动退回轮询、后台重连。 */
    this.ws = null;
    this.wsUp = false;
    this._wsRe = 700;
    this._wsTimer = null;
    this._wsSeeded = false;

    /* Cloudflare 的「第二形态」：域名走不通时，用固定边缘 IP + HTTP/80 + Host 头直连。
       为什么需要：`*.workers.dev` 在国内被 DNS 污染（解析到 Facebook 的 69.171.x / 31.13.x）
       且 TLS ClientHello 里带这个 SNI 会被直接 RST —— 但 CF 的边缘本身是通的，
       把 SNI 换成任意未收录的域名就能握手。所以 Host 头 + 明文 80 反而能过。
       载荷本来是 AES-256-GCM 密文，明文通道只泄露「有人在用这个 worker」。 */
    try { this.cfHost = new URL(this.base).hostname; } catch (e) { this.cfHost = ""; }
    /* 明文直连的端口跟着 baseUrl 走（线上是空 ⇒ 80；本地探针才能指到随机端口） */
    try { this.cfPort = Number(new URL(this.base).port) || 80; } catch (e) { this.cfPort = 80; }
    this.cfIps = (Array.isArray(opt.cfIp) ? opt.cfIp : []).filter((x) => /^\d{1,3}(\.\d{1,3}){3}$/.test(String(x)));
    this.cfIpMode = false;          // 走通了 IP+80 那条 WS 才置 true（/turn 也跟着走）
    this.cfIpIdx = 0;
    this._cfReq = null;
  }

  /* ────────────────────────── 加解密 ────────────────────────── */
  _seal(obj) {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const ct = Buffer.concat([c.update(JSON.stringify(obj), "utf8"), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]).toString("base64");
  }

  _open(b64) {
    const b = Buffer.from(String(b64), "base64");
    if (b.length < 12 + 16 + 2) return null;
    try {
      const d = crypto.createDecipheriv("aes-256-gcm", this.key, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8"));
    } catch (e) { return null; }        // 密钥不对 / 被改过：静默丢
  }

  _deliver(text) {
    const box = this._open(text);
    if (!box || !box.m) return;
    if (box.o === this.oid) return;     // 自己发的：broker 会回投一份，Worker 不投
    const k = box.o + "#" + box.n;
    if (k && this.seen.has(k)) return;
    if (k) {
      this.seen.add(k);
      this.seenArr.push(k);
      if (this.seenArr.length > SEEN_MAX) this.seen.delete(this.seenArr.shift());
    }
    this.emit(box.k === "d" ? "data" : "sig", box.m);
  }

  /* ────────────────────────── 发 ────────────────────────── */
  _send(obj, kind) {
    if (this.closed || !this.code) return;
    const n = ++this.seq;
    let text;
    try { text = this._seal({ o: this.oid, n: n, k: kind, m: obj }); } catch (e) { return; }
    /* 两条通道**并行**发（不是二选一）：CF 断了、超额被拒、或干脆没配 base，
       只要 MQTT 还有一条连着，消息照样到。接收端按 o#n 去重，重复投递只应用一次。
       这里不再判 `cf.ready` —— `_cfPost` 内部自己看 `wsUp`，多一道判断只会漏发。 */
    this._cfPost(text);
    for (let i = 0; i < this.mqs.length; i++) {
      const c = this.mqs[i];
      if (c.connected) { try { c.publish(this.topic, text); } catch (e) { } }
    }
  }

  sendSig(m) { this._send(m, "s"); }
  sendData(m) { this._send(m, "d"); }

  /* ── IP 直连：固定边缘 IP + 明文 80 + Host 头（绕过 DNS 污染与 SNI 阻断）── */
  _ipFetch(p, timeoutMs, method, body) {
    return new Promise((resolve, reject) => {
      const ips = this.cfIps;
      if (!ips.length || !this.cfHost) return reject(new Error("no_cf_ip"));
      const ip = ips[this.cfIpIdx % ips.length];
      const headers = { host: this.cfHost, "cache-control": "no-store" };
      if (body) {
        headers["content-type"] = "application/json";
        headers["content-length"] = Buffer.byteLength(body);
      }
      const req = http.request({ host: ip, port: 80, path: p, method: method || "GET", headers: headers }, (res) => {
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { if (buf.length < 2 * 1024 * 1024) buf += c; });
        res.on("end", () => resolve({ status: res.statusCode, text: buf }));
        res.on("error", reject);
      });
      this._cfReq = req;
      req.setTimeout(timeoutMs, () => { try { req.destroy(new Error("cf_ip_timeout")); } catch (e) { } });
      req.on("error", reject);
      if (body) req.write(body);
      req.end();
    });
  }

  /* 两种形态共用一个出口：HTTPS 域名 / IP+80，返回解析好的 JSON */
  async _cfJson(p, timeoutMs) {
    if (this.cfIpMode) {
      const r = await this._ipFetch(p, timeoutMs);
      if (r.status === 204) return null;         // /turn 没配 TURN key 时是 204（无 body）
      if (r.status !== 200) throw new Error("HTTP " + r.status);
      return JSON.parse(r.text);
    }
    const ctl = new AbortController();
    const t = setTimeout(() => { try { ctl.abort(); } catch (e) { } }, timeoutMs);
    this._cfAbort = ctl;
    try {
      const r = await fetch(this.base + p, { signal: ctl.signal, headers: { "cache-control": "no-store" } });
      if (r.status === 204) return null;
      if (!r.ok) throw new Error("HTTP " + r.status);
      return await r.json();
    } finally {
      clearTimeout(t);
      this._cfAbort = null;
    }
  }

  _cfPost(text) {
    /* 长轮询已下线，只剩 WS 一条路：通就一帧写出去，没通就丢掉。
       信令自己有重发、笔画有 10s 全量兜底，丢一帧不会让协作卡死。 */
    if (this.wsUp && this.ws && this.ws.send(JSON.stringify({ d: text }))) return;
  }

  /* ────────────────────────── WebSocket 通道（1.4.167）──────────────────────────
     两种连法，和 HTTP 那两条一一对应：
       ip  = 明文 80 + Host 头（国内 DNS 被污染时唯一能走的路）
       tls = wss 直连域名（域名正常时最省事）
     两条**并发**试，谁先拿到 101 用谁，另一条立刻关掉（DNS 污染时 tls 那步通常要
     白等一次解析，串行会白白多花 5 秒）。

     首次连接**不带 since**：让服务端只回 hello（当前 seq），否则会把上一场同房号会话
     的旧 SDP 重放一遍。重连才带 since 补漏。 */
  _wsOnce(mode) {
    if (this.closed || this.wsUp) return Promise.resolve(false);
    const path = "/r/" + this.room + "/ws" + (this._wsSeeded ? "?since=" + this.cf.since : "");
    let opt = null;
    if (mode === "ip") {
      if (!this.cfIps.length || !this.cfHost) return Promise.resolve(false);
      opt = { host: this.cfHost, ip: this.cfIps[this.cfIpIdx % this.cfIps.length], plain: true, port: this.cfPort, path: path };
    } else {
      if (!this.cfHost) return Promise.resolve(false);
      opt = { host: this.cfHost, plain: false, path: path };
    }
    const s = new WsSock(opt);
    /* 监听必须在 connect 之前挂：服务端 accept 后**立刻**发 hello，那一帧很可能和 101
       在同一批字节里，parse 会在 Promise resolve 之前就把它 emit 出去。 */
    s.on("message", (t) => this._wsOnMsg(t));
    s.on("close", () => this._wsDown());
    return s.connect(4000).then(() => {
      if (this.closed || this.wsUp) { s.close(); return false; }
      this.ws = s;
      this.wsUp = true;
      this._wsSeeded = true;
      this.cf.ws = true;
      this.cf.ready = true;
      this.cfIpMode = (mode === "ip");   // 这条连法有效 ⇒ /turn 也跟着走 IP+80
      this._wsRe = 700;
      this._status();
      return true;
    }).catch(() => { try { s.close(); } catch (e) { } return false; });
  }

  _wsOnMsg(text) {
    let j = null;
    try { j = JSON.parse(text); } catch (e) { return; }
    if (!j) return;
    if (j.hello) { this.cf.since = Math.max(this.cf.since, Number(j.seq) || 0); return; }
    if (typeof j.seq === "number") this.cf.since = Math.max(this.cf.since, j.seq);
    if (j.d) this._deliver(j.d);
  }

  _wsDown() {
    if (!this.wsUp && !this.ws) return;
    this.wsUp = false;
    this.cf.ws = false;
    this.ws = null;
    this._status();
    if (this.closed) return;
    clearTimeout(this._wsTimer);
    this._wsTimer = setTimeout(() => this._wsBoot(), this._wsRe);
    this._wsRe = Math.min(8000, Math.round(this._wsRe * 1.7));
  }

  _wsBoot() {
    if (this.closed || this.wsUp) return Promise.resolve(false);
    const modes = [];
    if (this.cfIps.length && this.cfHost) modes.push("ip");
    if (this.cfHost) modes.push("tls");
    if (!modes.length) return Promise.resolve(false);
    const self = this;
    return new Promise((resolve) => {
      let left = modes.length, done = false;
      modes.forEach((m) => {
        self._wsOnce(m).then((ok) => {
          if (ok) { if (!done) { done = true; resolve(true); } return; }
          if (--left === 0 && !done) resolve(false);
        }).catch(() => { if (--left === 0 && !done) resolve(false); });
      });
    });
  }

  /* 开场只干一件事：把 WS 连上。连上即等于「可达性探测 + 收发通道」同时就位。
     不再发那次「立刻返回」的 HTTP 探测——长轮询已下线，没有"探测完再进循环"这一步了。 */
  async _cfProbe() {
    const ok = await this._wsBoot();
    this._wsLoop();               // 后台保活，不管这次通没通
    return ok;
  }

  /* ────────────────────────── WS 保活 ──────────────────────────
     长轮询已下线（1.4.169）：这里只剩一件事——WS 断了就重连。
     `_wsDown` 已经在断线时排了一次重连，这个循环兜的是「从头到尾就没连上过」
     （`_wsDown` 没被触发，也就没人安排重试）的情况。 */
  async _wsLoop() {
    let backoff = 1500;
    while (!this.closed) {
      if (this.wsUp) { backoff = 1500; await sleep(3000); continue; }
      await sleep(backoff);
      if (this.closed || this.wsUp) continue;
      backoff = Math.min(12000, Math.round(backoff * 1.6));
      await this._wsBoot();
    }
  }

  /* ────────────────────────── 公共 MQTT（多家并发） ──────────────────────────
     **这是兜底通道，不是备选**：CF 那条超额、被墙、Worker 挂了，全靠它。
     四条一起连，谁的 TCP 通得早谁先干活；互相不干扰，接收端按 o#n 去重。 */
  _startMqtt() {
    const list = this.brokers;
    for (let i = 0; i < list.length; i++) {
      const c = new MqttClient({ broker: list[i] });
      this.mqs.push(c);
      c.on("ready", () => {
        this.mqttUp = this.mqs.filter((x) => x.connected).length;
        this._status();
      });
      c.on("down", () => {
        this.mqttUp = this.mqs.filter((x) => x.connected).length;
        this._status();
      });
      c.on("message", (topic, payload) => {
        if (topic !== this.topic) return;
        this._deliver(payload.toString("utf8"));
      });
      c.open(this.topic);
    }
  }

  _status() {
    const st = (this.cf.ws ? "ws" : this.cf.ready ? "cf" : "") + "|" + this.mqttUp;
    if (st === this._lastStatus) return;
    this._lastStatus = st;
    this.emit("status", {
      cf: this.cf.ready,
      ws: this.cf.ws,
      mqtt: this.mqttUp,
      mqttTotal: this.mqs.length,
      relay: this.cf.ready || this.mqttUp > 0
    });
  }

  /* 等到至少一条通道能发消息（8 秒上限；MQTT 三家全挂且没配 Cloudflare 时才算失败） */
  async open() {
    /* MQTT 先起、不等待：它是兜底通道，不能被 Cloudflare 那边的连接超时（最长 4s）拖着。
       CF 挂了 / 超额 / 被墙时，MQTT 已经开始连了，用户少等这几秒。 */
    if (this.useMqtt) this._startMqtt();
    if (this.base) {
      await this._cfProbe();          // 连 WS（内部已起后台保活循环）
    }
    const t0 = Date.now();
    while (!this.closed && Date.now() - t0 < 8000) {
      if (this.cf.ready || this.mqttUp > 0) break;
      await sleep(120);
    }
    const ok = this.cf.ready || this.mqttUp > 0;
    this._status();
    return {
      ok: ok,
      providers: { cf: this.cf.ready, ws: this.cf.ws, mqtt: this.mqttUp, mqttTotal: this.mqs.length, base: !!this.base },
      topic: this.topic,
      room: this.room,
      err: ok ? "" : (this.base
        ? "Cloudflare 与公共 MQTT 都没连上（检查网络是否封了 1883 / 443）"
        : "公共 MQTT 三家都没连上（这台机器到 1883 端口的出站被拦了）")
    };
  }

  /* ICE 配置：能拿到 TURN 就用 TURN（对称 NAT / 没有 IPv6 时唯一的活路），否则只给 STUN */
  async ice() {
    const stun = [
      { urls: ["stun:stun.l.google.com:19302", "stun:stun.miwifi.com:3478"] },
      { urls: "stun:stun.cloudflare.com:3478" }
    ];
    if (!this.base) return { iceServers: stun, turn: false };
    try {
      const j = await this._cfJson("/turn", 6000);
      const s = j && j.iceServers;
      if (s) {
        const arr = Array.isArray(s) ? s : [s];
        return { iceServers: arr.filter(Boolean).concat(stun), turn: true };
      }
    } catch (e) { }
    return { iceServers: stun, turn: false };
  }

  info() {
    return {
      topic: this.topic, room: this.room, role: this.role,
      cf: this.cf.ready, ws: this.cf.ws, mqtt: this.mqttUp, mqttTotal: this.mqs.length,
      relay: this.cf.ready || this.mqttUp > 0, base: this.base
    };
  }

  close() {
    this.closed = true;
    if (this._wsTimer) { try { clearTimeout(this._wsTimer); } catch (e) { } this._wsTimer = null; }
    if (this.ws) { try { this.ws.close(); } catch (e) { } this.ws = null; }
    this.wsUp = false;
    this.cf.ws = false;
    if (this._cfAbort) { try { this._cfAbort.abort(); } catch (e) { } this._cfAbort = null; }
    if (this._cfReq) { try { this._cfReq.destroy(); } catch (e) { } this._cfReq = null; }
    for (let i = 0; i < this.mqs.length; i++) { try { this.mqs[i].close(); } catch (e) { } }
    this.mqs.length = 0;
    this.mqttUp = 0;
    this.cf.ready = false;
    this.seen.clear();
    this.seenArr.length = 0;
  }
}

module.exports = { Signal, BROKERS, WsSock };
