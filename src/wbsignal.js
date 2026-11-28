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
const { EventEmitter } = require("events");
const { MqttClient, BROKERS } = require("./wbmqtt");

const CF_WAIT = 25;          // 长轮询挂起秒数（Worker 侧上限 28，留余量）
const SEEN_MAX = 900;        // 去重窗口：一次握手 + 一段连续笔画足够

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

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
    this.cf = { ready: false, since: 0, fail: 0 };
    this.mqs = [];
    this.mqttUp = 0;
    this._cfAbort = null;
    this._lastStatus = "";

    /* Cloudflare 的「第二形态」：域名走不通时，用固定边缘 IP + HTTP/80 + Host 头直连。
       为什么需要：`*.workers.dev` 在国内被 DNS 污染（解析到 Facebook 的 69.171.x / 31.13.x）
       且 TLS ClientHello 里带这个 SNI 会被直接 RST —— 但 CF 的边缘本身是通的，
       把 SNI 换成任意未收录的域名就能握手。所以 Host 头 + 明文 80 反而能过。
       载荷本来是 AES-256-GCM 密文，明文通道只泄露「有人在用这个 worker」。 */
    try { this.cfHost = new URL(this.base).hostname; } catch (e) { this.cfHost = ""; }
    this.cfIps = (Array.isArray(opt.cfIp) ? opt.cfIp : []).filter((x) => /^\d{1,3}(\.\d{1,3}){3}$/.test(String(x)));
    this.cfIpMode = false;          // 只有 HTTPS 域名探测失败才置 true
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
    if (this.cf.ready) {
      /* 长轮询是「发完就走」，不 await：信令丢了会重发，笔画丢了靠 10s 全量兜 */
      this._cfPost(text);
    }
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
    const p = "/r/" + this.room + "/send";
    const body = JSON.stringify({ d: text });
    try {
      if (this.cfIpMode) { this._ipFetch(p, 6000, "POST", body).catch(() => { }); return; }
      fetch(this.base + p, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: body
      }).catch(() => { });
    } catch (e) { }
  }

  /* 开场先做一次「立刻返回」的请求，确认 Cloudflare 那条真的通。
     不能等第一次长轮询回来才认 —— 房间里没消息时长轮询会挂满 25 秒，
     期间 open() 早就超时了，于是出现「消息其实能送到、但状态显示信令不可用」的假失败。
     IP 优先：DNS 被污染时 HTTPS 那步要白等一次解析超时（5s），而 IP+80 一个 RTT 就有结论。
     IP 全挂（比如 CF 换了边缘地址）再回退 HTTPS。 */
  async _cfProbe() {
    const p = "/r/" + this.room + "/recv?since=0&wait=0";

    for (let i = 0; i < this.cfIps.length; i++) {
      try {
        const r = await this._ipFetch(p, 5000);
        if (r.status !== 200) continue;
        const j = JSON.parse(r.text);
        this.cfIpMode = true;
        this.cfIpIdx = i;
        this.cf.since = (j && j.max) || 0;
        this.cf.ready = true;
        this._status();
        return true;
      } catch (e) { }
      if (this.closed) return false;
    }

    try {
      const j = await this._cfJson(p, 5000);
      this.cf.since = (j && j.max) || 0;      // 从当前末尾开始，不重放上一场会话的旧消息
      this.cf.ready = true;
      this._status();
      return true;
    } catch (e) { }
    return false;
  }

  /* ────────────────────────── Cloudflare 长轮询 ────────────────────────── */
  async _cfLoop() {
    let backoff = 600;
    let hardFail = 0;
    while (!this.closed) {
      try {
        const p = "/r/" + this.room + "/recv?since=" + this.cf.since + "&wait=" + CF_WAIT;
        const j = await this._cfJson(p, (CF_WAIT + 8) * 1000);
        if (this.closed) return;
        hardFail = 0;
        if (!this.cf.ready) { this.cf.ready = true; backoff = 600; this._status(); }
        if (j && j.reset) this.cf.since = j.max || 0;
        else if (j && j.msgs) {
          for (let i = 0; i < j.msgs.length; i++) {
            const it = j.msgs[i];
            if (it && typeof it.seq === "number") this.cf.since = Math.max(this.cf.since, it.seq);
            if (it && it.d) this._deliver(it.d);
          }
        }
      } catch (e) {
        if (this.closed) return;
        if (this.cf.ready) { this.cf.ready = false; this._status(); }
        /* IP 模式下连续三次失败就换下一个边缘 IP（单个 anycast IP 也会抽风） */
        if (this.cfIpMode && ++hardFail >= 3) { hardFail = 0; this.cfIpIdx++; }
        await sleep(backoff);
        backoff = Math.min(8000, Math.round(backoff * 1.6));
      }
    }
  }

  /* ────────────────────────── 公共 MQTT（三家并发） ────────────────────────── */
  _startMqtt() {
    for (let i = 0; i < BROKERS.length; i++) {
      const c = new MqttClient({ broker: BROKERS[i] });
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
    const st = (this.cf.ready ? "cf" : "") + "|" + this.mqttUp;
    if (st === this._lastStatus) return;
    this._lastStatus = st;
    this.emit("status", {
      cf: this.cf.ready,
      mqtt: this.mqttUp,
      mqttTotal: this.mqs.length,
      relay: this.cf.ready || this.mqttUp > 0
    });
  }

  /* 等到至少一条通道能发消息（8 秒上限；MQTT 三家全挂且没配 Cloudflare 时才算失败） */
  async open() {
    if (this.base) {
      await this._cfProbe();          // 先确认地址可达（一个 RTT），再进长轮询
      this._cfLoop();
    }
    if (this.useMqtt) this._startMqtt();
    const t0 = Date.now();
    while (!this.closed && Date.now() - t0 < 8000) {
      if (this.cf.ready || this.mqttUp > 0) break;
      await sleep(120);
    }
    const ok = this.cf.ready || this.mqttUp > 0;
    this._status();
    return {
      ok: ok,
      providers: { cf: this.cf.ready, mqtt: this.mqttUp, mqttTotal: this.mqs.length, base: !!this.base },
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
      cf: this.cf.ready, mqtt: this.mqttUp, mqttTotal: this.mqs.length,
      relay: this.cf.ready || this.mqttUp > 0, base: this.base
    };
  }

  close() {
    this.closed = true;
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

module.exports = { Signal, BROKERS };
