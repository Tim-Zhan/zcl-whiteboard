/* 123 云盘「网页端接口」mock（1.4.119）
   目的：没有真实账号也能把整条链路跑穿 —— 建目录 / 上传 / 下载 / 移动 / 回收站 / 增量。
   故意复刻真实服务端的几个坏脾气：
     · 接口成功与否看 body.code === 0，HTTP 200 不代表成功；
     · 同一目录重名目录再建会报错（不是幂等）；
     · 下载不是直接给字节，而是给一条跳转地址；
     · 每个请求必须带 auth-key 查询串，形状不对直接拒。
   并且**用另一套 CRC 实现（zlib.crc32）重算签名**，跟主进程手写的那套互为对照：
   两边算出来不一样，说明查表/时区那块写错了，这里会先炸。
   用法：node verify/_mock-123.js [presigned|s3]   → 启动后打印 READY <port>
*/
const http = require("http");
const zlib = require("zlib");
const { URL } = require("url");

let MODE = process.argv[2] === "s3" ? "s3" : "presigned";
const BUCKET = "mockbucket";
const TOKEN = "test-token";
const MAP = "adefghlmyijnopkqrstubcvwsz";

/* 独立实现：用来交叉验证主进程的 auth-key */
function expectSignKey(shiftMin) {
  const d = new Date(Date.now() + 8 * 3600 * 1000 - (shiftMin || 0) * 60000);
  const p2 = (n) => String(n).padStart(2, "0");
  const raw = String(d.getUTCFullYear()) + p2(d.getUTCMonth() + 1) + p2(d.getUTCDate()) + p2(d.getUTCHours()) + p2(d.getUTCMinutes());
  let s = "";
  for (const ch of raw) s += MAP[Number(ch)];
  const crc = (v) => String(zlib.crc32(Buffer.from(v, "utf8")));
  return { timeSign: crc(s), raw, mapped: s };
}

/* 树：id -> node。0 = 根 */
let seq = 100;
const nodes = new Map();
nodes.set(0, { id: 0, parentId: -1, name: "", type: 1, size: 0, at: Date.now() });
const trashed = [];

function children(pid) {
  return [...nodes.values()].filter((n) => n.parentId === pid).sort((a, b) => b.id - a.id);
}
function findChild(pid, name) {
  return [...nodes.values()].find((n) => n.parentId === pid && String(n.name).toLowerCase() === String(name).toLowerCase());
}
function mk(type, parentId, name, size) {
  const id = ++seq;
  nodes.set(id, { id, parentId, name, type, size: size || 0, etag: String(id), s3: "s3" + id, at: Date.now(), data: null, done: false });
  return nodes.get(id);
}
function toFile(n) {
  return {
    FileName: n.name, Size: n.size, UpdateAt: new Date(n.at).toISOString(),
    FileId: n.id, Type: n.type, Etag: n.etag || "", S3KeyFlag: n.s3 || "",
    DownloadUrl: ""
  };
}

const pending = new Map();   /* uploadId -> node */

function send(res, obj, code) {
  const body = Buffer.from(JSON.stringify(obj), "utf-8");
  res.writeHead(code || 200, { "content-type": "application/json;charset=utf-8", "content-length": body.length });
  res.end(body);
}
function ok(res, data) { send(res, { code: 0, message: "ok", data: data === undefined ? null : data }); }
function bad(res, code, msg) { send(res, { code: code || 1, message: msg || "err", data: null }); }

function readBody(req) {
  return new Promise((r) => {
    const ch = [];
    req.on("data", (c) => ch.push(c));
    req.on("end", () => r(Buffer.concat(ch)));
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const p = u.pathname;
  const base = "http://127.0.0.1:" + server.address().port;

  /* 预签名 PUT / 下载跳转 / 字节 */
  if (p.startsWith("/presigned/")) {
    const id = Number(p.split("/")[2]);
    const n = nodes.get(id);
    if (!n) { res.writeHead(404); return res.end(); }
    n.data = await readBody(req);
    n.size = n.data.length;
    n.done = true;
    res.writeHead(200, { "content-length": 0 });
    return res.end();
  }
  if (p === "/dl") {
    const id = Number(u.searchParams.get("file"));
    res.writeHead(302, { location: base + "/f/" + id });
    return res.end();
  }
  if (p.startsWith("/f/")) {
    const n = nodes.get(Number(p.split("/")[2]));
    if (!n || !n.data) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": n.data.length });
    return res.end(n.data);
  }
  /* mock 的 S3：只校验签名头形状，能过就存（path-style：/<bucket>/<key>） */
  if (p.startsWith("/" + BUCKET + "/")) {
    const rest = p.slice(1).split("/");       /* bucket/key... */
    const key = rest.slice(1).join("/");
    const a = String(req.headers.authorization || "");
    if (!/^AWS4-HMAC-SHA256 Credential=[^/]+\/\d{8}\/123pan\/s3\/aws4_request, SignedHeaders=[a-z0-9;-]+, Signature=[0-9a-f]{64}$/.test(a)) {
      res.writeHead(403, { "content-type": "text/plain" });
      return res.end("bad-signature: " + a);
    }
    if (!req.headers["x-amz-security-token"] || !req.headers["x-amz-content-sha256"]) {
      res.writeHead(403); return res.end("missing-amz-headers");
    }
    const buf = await readBody(req);
    const id = Number(String(key).replace(/^k\//, ""));
    const n = nodes.get(id);
    if (n) { n.data = buf; n.size = buf.length; n.done = true; }
    res.writeHead(200, { "content-length": 0 });
    return res.end();
  }

  /* 测试专用：注入文件 / 导出状态（不走鉴权，故意做成一眼就能看穿的路由） */
  if (p === "/__dump") {
    return ok(res, {
      mode: MODE,
      files: [...nodes.values()].filter((n) => n.id !== 0).map((n) => ({ id: n.id, parentId: n.parentId, name: n.name, type: n.type, size: n.size, done: n.done, text: n.data ? n.data.toString("utf-8").slice(0, 120) : null })),
      trashed
    });
  }
  if (p === "/__mode") {
    MODE = u.searchParams.get("m") === "s3" ? "s3" : "presigned";
    return ok(res, { mode: MODE });
  }
  if (p === "/__seed") {
    const b = await readBody(req).then((x) => { try { return JSON.parse(x.toString("utf-8") || "{}"); } catch (e) { return {}; } });
    let cur = Number(b.parentFileId || 0);
    for (const seg of String(b.path || "").split("/").filter(Boolean)) {
      cur = (findChild(cur, seg) || mk(1, cur, seg, 0)).id;
    }
    if (b.name) {
      const n = mk(Number(b.type) || 0, cur, b.name, 0);
      if (b.text != null) { n.data = Buffer.from(String(b.text), "utf-8"); n.size = n.data.length; n.done = true; }
      return ok(res, { id: n.id });
    }
    return ok(res, { id: cur });
  }

  /* 以下都是 123 接口 */
  const auth = String(req.headers.authorization || "");
  if (auth !== "Bearer " + TOKEN) return bad(res, 401, "token invalid");
  if (String(req.headers.platform || "") !== "web") return bad(res, 1001, "platform required");
  /* auth-key：键必须是"时间签名"那个数，值必须是 ts-rnd-sig 三段数字。
     允许跨分钟：当前这一分钟和上一分钟都认，避免调试时刚好压线失败。 */
  let signOk = false;
  for (const [k, v] of u.searchParams.entries()) {
    if (/^\d+$/.test(k) && /^\d+-\d+-\d+$/.test(v)) {
      if (k === expectSignKey(0).timeSign || k === expectSignKey(1).timeSign) signOk = true;
    }
  }
  if (!signOk) return bad(res, 1002, "auth-key missing (expect " + expectSignKey(0).timeSign + " got " + [...u.searchParams.keys()].join(",") + ")");

  const body = () => readBody(req).then((b) => { try { return JSON.parse(b.toString("utf-8") || "{}"); } catch (e) { return {}; } });

  if (p === "/b/api/user/info") {
    return ok(res, { Nickname: "测试账号", Passport: "13800000000", SpaceUsed: 0, SpacePermanent: 2048, SpaceTemp: 0, HeadImage: "" });
  }

  if (p === "/b/api/file/list/new") {
    const pid = Number(u.searchParams.get("parentFileId") || 0);
    const dir = nodes.get(pid);
    if (!dir) return bad(res, 5066, "dir not found");
    return ok(res, { Next: "-1", Total: children(pid).length, InfoList: children(pid).map(toFile) });
  }

  if (p === "/b/api/file/upload_request") {
    const b = await body();
    const pid = Number(b.parentFileId || 0);
    const name = String(b.fileName || "");
    const type = Number(b.type);
    if (!nodes.get(pid)) return bad(res, 5066, "parent not found");
    if (!name) return bad(res, 1, "name required");
    if (type === 1) {
      if (findChild(pid, name)) return bad(res, 5001, "folder exists");
      const n = mk(1, pid, name, 0);
      return ok(res, { FileId: n.id, Reuse: false });
    }
    /* 覆盖语义：同名的先删掉（真实服务端是 duplicate:2） */
    const old = findChild(pid, name);
    if (old) nodes.delete(old.id);
    const n = mk(0, pid, name, Number(b.size) || 0);
    n.etag = String(b.etag || n.id);
    const up = "up" + n.id;
    pending.set(up, n);
    const data = { Reuse: false, FileId: n.id, Bucket: BUCKET, Key: "k/" + n.id, StorageNode: "node", UploadId: up };
    if (MODE === "s3") {
      data.EndPoint = base;
      data.AccessKeyId = "AKIDTEST";
      data.SecretAccessKey = "SECRETTEST";
      data.SessionToken = "SESSIONTEST";
    }
    return ok(res, data);
  }

  if (p === "/b/api/file/s3_upload_object/auth") {
    const b = await body();
    const n = pending.get(String(b.uploadId || ""));
    if (!n) return bad(res, 1, "no upload session");
    return ok(res, { PreSignedUrls: { "1": base + "/presigned/" + n.id } });
  }

  if (p === "/b/api/file/upload_complete/v2") {
    const b = await body();
    const n = nodes.get(Number(b.fileId));
    if (!n) return bad(res, 5066, "file not found");
    if (!n.done) return bad(res, 1, "bytes not uploaded");
    return ok(res, null);
  }

  if (p === "/b/api/file/upload_complete") {
    const b = await body();
    const n = nodes.get(Number(b.fileId));
    if (!n) return bad(res, 5066, "file not found");
    if (!n.done) return bad(res, 1, "bytes not uploaded");
    return ok(res, null);
  }

  if (p === "/b/api/file/download_info") {
    const b = await body();
    const n = nodes.get(Number(b.fileId));
    if (!n || n.type === 1) return bad(res, 5066, "file not found");
    return ok(res, { DownloadUrl: base + "/dl?file=" + n.id });
  }

  if (p === "/b/api/file/mod_pid") {
    const b = await body();
    const pid = Number(b.parentFileId || 0);
    if (!nodes.get(pid)) return bad(res, 5066, "dst not found");
    const lst = Array.isArray(b.fileIdList) ? b.fileIdList : [];
    for (const it of lst) {
      const n = nodes.get(Number(it && it.FileId));
      if (!n) return bad(res, 5066, "src not found");
      if (findChild(pid, n.name) && findChild(pid, n.name).id !== n.id) return bad(res, 1, "dst name exists");
      n.parentId = pid;
      n.at = Date.now();
    }
    return ok(res, null);
  }

  if (p === "/b/api/file/trash") {
    const b = await body();
    const lst = Array.isArray(b.fileTrashInfoList) ? b.fileTrashInfoList : [];
    for (const it of lst) {
      const n = nodes.get(Number(it && it.FileId));
      if (!n) return bad(res, 5066, "file not found");
      trashed.push(n.name);
      const kill = [n.id];
      for (const c of children(n.id)) kill.push(c.id);
      for (const id of kill) nodes.delete(id);
    }
    return ok(res, null);
  }

  bad(res, 404, "no route " + p);
});

server.listen(0, "127.0.0.1", () => {
  console.log("READY " + server.address().port + " mode=" + MODE);
});
