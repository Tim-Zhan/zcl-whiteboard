/* ══════════════════ wbmqtt.js —— 极简 MQTT 3.1.1 客户端（只为协作信令）══════════════════
   为什么要自己写：协作只需要「往一个 topic 发几十字节 JSON」和「订阅一个 topic」，
   为此引入 mqtt.js（含 ws 依赖、十几万行、还要处理浏览器/Node 双端）不值得，
   而且白板主窗口是 file://，任何 CDN 都拉不到。这里只实现用得上的四件事：
     CONNECT / SUBSCRIBE / PUBLISH(QoS0) / PINGREQ
   QoS0 就够：信令是「重复发也无害」的（guest 每 1.2s 重发 hello，host 收到新版 offer
   会覆盖旧的），丢一条不影响最终连上。

   为什么是裸 TCP 1883 而不是 WebSocket 8084：
   主进程本来就有 net 模块，裸 TCP 少一层帧封装；实测 broker.emqx.io / broker.hivemq.com /
   test.mosquitto.org 的 1883 在用户的网络环境下全部 CONNACK rc=0（见 _dbg-remote-feasible.js）。

   ⚠ 连接是「多 broker 轮换」的：公共 broker 会抽风，一个连不上就换下一个，
     连上后掉线自动重连并重新订阅（订阅关系不会自动恢复，必须自己重订）。 */
const net = require("net");
const crypto = require("crypto");
const { EventEmitter } = require("events");

/* 公共 broker 列表（全部免注册）。1.4.150 起改为**四家并发**：
   不再轮换，任一家活着就能发消息，收到的重复消息按序号去重。
   实测（12 秒窗口，2026-11）：hivemq / mosquitto / emqx / mqtt.cool 都能稳定在线，
   eclipseprojects 与 public.mqtthq 连上就被踢，所以没列进来。 */
const BROKERS = [
  { host: "broker.hivemq.com", port: 1883 },
  { host: "test.mosquitto.org", port: 1883 },
  { host: "broker.emqx.io", port: 1883 },
  { host: "broker.mqtt.cool", port: 1883 },
];

const KEEPALIVE = 45;            // 秒；公共 broker 常设 60，留余量

function encLen(n) {
  const out = [];
  do {
    let d = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) d |= 0x80;
    out.push(d);
  } while (n > 0);
  return Buffer.from(out);
}
function mStr(s) {
  const b = Buffer.from(s, "utf8");
  const l = Buffer.alloc(2);
  l.writeUInt16BE(b.length, 0);
  return Buffer.concat([l, b]);
}
function mkPkt(type, flags, body) {
  return Buffer.concat([Buffer.from([(type << 4) | flags]), encLen(body.length), body]);
}

class MqttClient extends EventEmitter {
  /* opts.broker = {host,port} 时固定用这一家，掉线只重连这一家（1.4.150：多家并发要用） */
  constructor(opts) {
    super();
    this.sock = null;
    this.connected = false;
    this.buf = Buffer.alloc(0);
    this.topic = "";
    this.brokerIdx = 0;
    this.pid = 1;
    this.timer = null;
    this.closed = false;
    this.fixed = (opts && opts.broker) || null;
    this.backoff = 900;
    this.clientId = "zclwb" + crypto.randomBytes(5).toString("hex");
    this.queue = [];             // 未连上时的待发消息（信令可以丢，但先攒着更省事）
  }

  /* 订阅一个 topic 并准备接收；连上后自动重订 */
  open(topic) {
    this.topic = topic;
    this.closed = false;
    this._connect();
    return this;
  }

  _connect() {
    if (this.closed) return;
    const b = this.fixed || BROKERS[this.brokerIdx % BROKERS.length];
    let sock;
    try {
      sock = net.connect({ host: b.host, port: b.port });
    } catch (e) {
      this._rotate();
      return;
    }
    this.sock = sock;
    const fail = () => {
      if (this.sock !== sock) return;
      try { sock.destroy(); } catch (e) { }
      this.sock = null;
      this.connected = false;
      this._rotate();
    };
    sock.on("error", fail);
    sock.on("close", fail);
    sock.setTimeout(9000, fail);
    sock.on("connect", () => {
      sock.setTimeout(0);
      const vh = Buffer.concat([
        mStr("MQTT"), Buffer.from([4, 0x02]),
        (() => { const k = Buffer.alloc(2); k.writeUInt16BE(KEEPALIVE, 0); return k; })(),
      ]);
      sock.write(mkPkt(1, 0, Buffer.concat([vh, mStr(this.clientId)])));
    });
    sock.on("data", (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this._drain();
    });
  }

  _rotate() {
    if (this.closed) return;
    this.connected = false;
    this.emit("down");
    if (this.fixed) {
      /* 固定 broker：只重连这一家，指数退避（0.9s→6s）。多家并发时靠"别人还活着"兜底 */
      this.backoff = Math.min(6000, Math.round(this.backoff * 1.7));
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => this._connect(), this.backoff);
      return;
    }
    this.brokerIdx++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this._connect(), 900);
  }

  _drain() {
    while (this.buf.length >= 2) {
      let mul = 1, len = 0, i = 1, byte;
      do {
        if (i >= this.buf.length) return;
        byte = this.buf[i++];
        len += (byte & 0x7f) * mul;
        mul *= 128;
        if (mul > 128 * 128 * 128) { this.buf = Buffer.alloc(0); return; }
      } while (byte & 0x80);
      if (this.buf.length < i + len) return;
      const head = this.buf[0];
      const body = this.buf.slice(i, i + len);
      this.buf = this.buf.slice(i + len);
      this._handle(head, body);
    }
  }

  _handle(head, body) {
    const type = head >> 4;
    if (type === 2) {                       // CONNACK
      if (body[1] !== 0) { this._rotate(); return; }
      this.connected = true;
      this.backoff = 900;
      this._subscribe();
      this._startPing();
      for (const m of this.queue.splice(0)) this._pub(m.topic, m.payload);
      this.emit("ready");
      return;
    }
    if (type === 3) {                       // PUBLISH（只有 QoS0，所以没有 ack）
      let p = 0;
      const tl = body.readUInt16BE(p); p += 2;
      const topic = body.slice(p, p + tl).toString("utf8"); p += tl;
      const qos = (head >> 1) & 3;
      if (qos > 0) p += 2;
      const payload = body.slice(p);
      this.emit("message", topic, payload);
      return;
    }
    if (type === 13) return;                // PINGRESP
  }

  _subscribe() {
    const id = Buffer.alloc(2);
    id.writeUInt16BE(this.pid++ & 0xffff, 0);
    const body = Buffer.concat([id, mStr(this.topic), Buffer.from([0x00])]);
    try { this.sock.write(mkPkt(8, 0x02, body)); } catch (e) { }
  }

  _startPing() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (!this.connected) return;
      try { this.sock.write(mkPkt(12, 0, Buffer.alloc(0))); } catch (e) { }
    }, (KEEPALIVE - 15) * 1000);
  }

  _pub(topic, text) {
    if (!this.connected || !this.sock) return false;
    const body = Buffer.concat([mStr(topic), Buffer.from(text, "utf8")]);
    try { this.sock.write(mkPkt(3, 0, body)); return true; } catch (e) { return false; }
  }

  publish(topic, text) {
    if (!this._pub(topic, text)) {
      this.queue.push({ topic, payload: text });
      if (this.queue.length > 8) this.queue.shift();
    }
  }

  close() {
    this.closed = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
    if (this.sock) { try { this.sock.destroy(); } catch (e) { } this.sock = null; }
    this.connected = false;
  }
}

module.exports = { MqttClient, BROKERS };
