/* _mock-webdav.js —— 最小 WebDAV 服务器（内存文件树），只给 check-clouddav 用。
   为什么需要它：开发机没有 123 云盘账号，真实 WebDAV 无法端到端跑；
   但"协议实现对不对"必须实测，不能靠看代码。所以这里把客户端真正用到的 6 个方法
   （PROPFIND / MKCOL / PUT / GET / MOVE / DELETE）按 RFC 4918 实现一遍，
   并故意用 "D:" 前缀的命名空间（123 的返回也带前缀，逼客户端不能用固定前缀解析）。

   行为上有意贴近真实服务器：
   · PUT 到不存在的父目录 → 409（客户端的 cloudPut 必须先 MKCOL）
   · MKCOL 已存在 → 405
   · PROPFIND 目录 404 / 认证失败 401
   · MOVE 的 Destination 用绝对 URL（客户端就是发绝对 URL）

   用法：node verify/_mock-webdav.js [port]
        启动后往 stdout 打 "READY <port>"，port 传 0 时由系统分配。 */
const http = require("http");

const USER = process.env.MOCK_DAV_USER || "13800000000";
const PASS = process.env.MOCK_DAV_PASS || "app-pass-123456";
const ROOT = "/webdav";
const PORT = Number(process.argv[2] || 8765);

/* 1.4.137：两个可选行为，专门给 check-cloudhist 用 —— 真实服务器上这两种情况都真实存在，
   但在内存 mock 里需要显式开关才能复现。
   · MOCK_DAV_QUOTA=<字节>：PROPFIND 根时回 quota-used/available（RFC 4331），
     用来验证"空间不足只传最近 N 块"的降级路径。不设 = 服务器不实现配额。
   · MOCK_DAV_TRUNCATE=1：PUT 只存前一半字节却仍回 2xx —— 模拟代理/网盘侧的静默截断，
     用来验证客户端的写后校验能把它抓成失败（否则坏文件会在云端躺到下次同步）。 */
const QUOTA_AVAIL = process.env.MOCK_DAV_QUOTA == null ? -1 : Number(process.env.MOCK_DAV_QUOTA);
const TRUNCATE = process.env.MOCK_DAV_TRUNCATE === "1";

/** path -> { dir:boolean, buf:Buffer, mtime:number } */
const tree = new Map();
tree.set(ROOT, { dir: true, mtime: Date.now() });

function authOk(req) {
  const h = String(req.headers.authorization || "");
  if (!h.startsWith("Basic ")) return false;
  const raw = Buffer.from(h.slice(6), "base64").toString("utf-8");
  const i = raw.indexOf(":");
  return i > 0 && raw.slice(0, i) === USER && raw.slice(i + 1) === PASS;
}

function normPath(u) {
  let p = decodeURIComponent(String(u || "/").split("?")[0]);
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p;
}
function parentOf(p) {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}
function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function hrefOf(p, isDir) {
  const body = p.split("/").map((s) => encodeURIComponent(s)).join("/").replace(/%2F/gi, "/");
  return body + (isDir && !body.endsWith("/") ? "/" : "");
}

function usedBytes() {
  let n = 0;
  for (const [, v] of tree) if (!v.dir && v.buf) n += v.buf.length;
  return n;
}

function oneResponse(p, dir, size, mt, withQuota) {
  return "<D:response><D:href>" + hrefOf(p, dir) + "</D:href>" +
    "<D:propstat><D:prop>" +
    "<D:displayname>" + esc(p.split("/").filter(Boolean).pop() || "") + "</D:displayname>" +
    (dir ? "<D:resourcetype><D:collection/></D:resourcetype>"
      : "<D:resourcetype/><D:getcontentlength>" + size + "</D:getcontentlength>") +
    "<D:getlastmodified>" + new Date(mt).toUTCString() + "</D:getlastmodified>" +
    (withQuota && QUOTA_AVAIL >= 0
      ? "<D:quota-used-bytes>" + usedBytes() + "</D:quota-used-bytes>" +
        "<D:quota-available-bytes>" + Math.max(0, QUOTA_AVAIL) + "</D:quota-available-bytes>"
      : "") +
    "</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>";
}

function multistatus(p, withChildren, depthZero) {
  const it = tree.get(p);
  let xml = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">';
  /* 配额只挂在"深度 0 的自响应"上 —— 和真实实现一致（问目录自身才问剩余空间） */
  xml += oneResponse(p, !!(it && it.dir), it && it.buf ? it.buf.length : 0, it ? it.mtime : Date.now(), !!depthZero);
  if (withChildren) {
    const prefix = p + "/";
    for (const [k, v] of tree) {
      if (k === p || !k.startsWith(prefix)) continue;
      if (k.slice(prefix.length).includes("/")) continue;   /* Depth:1 只要直接子项 */
      xml += oneResponse(k, !!v.dir, v.buf ? v.buf.length : 0, v.mtime);
    }
  }
  return xml + "</D:multistatus>";
}

const srv = http.createServer((req, res) => {
  if (!authOk(req)) {
    res.writeHead(401, { "WWW-Authenticate": 'Basic realm="mock-webdav"' });
    return res.end("unauthorized");
  }
  const p = normPath(req.url);
  const m = String(req.method || "").toUpperCase();

  if (m === "PROPFIND") {
    if (!tree.has(p)) { res.writeHead(404); return res.end(); }
    const depth = String(req.headers.depth == null ? "1" : req.headers.depth);
    res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" });
    return res.end(multistatus(p, depth !== "0", depth === "0"));
  }

  if (m === "MKCOL") {
    if (tree.has(p)) { res.writeHead(405); return res.end(); }
    if (!tree.has(parentOf(p))) { res.writeHead(409); return res.end(); }
    tree.set(p, { dir: true, mtime: Date.now() });
    res.writeHead(201); return res.end();
  }

  if (m === "PUT") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (!tree.has(parentOf(p))) { res.writeHead(409); return res.end(); }
      const existed = tree.has(p) && !tree.get(p).dir;
      let full = Buffer.concat(chunks);
      /* 静默截断：只落一半，但仍回 2xx —— 客户端必须在写后校验里发现 */
      if (TRUNCATE && full.length > 1) full = full.slice(0, Math.floor(full.length / 2));
      tree.set(p, { dir: false, buf: full, mtime: Date.now() });
      res.writeHead(existed ? 204 : 201); res.end();
    });
    return;
  }

  if (m === "GET") {
    const it = tree.get(p);
    if (!it) { res.writeHead(404); return res.end(); }
    if (it.dir) { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end("<dir>"); }
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": it.buf.length });
    return res.end(it.buf);
  }

  if (m === "DELETE") {
    if (!tree.has(p)) { res.writeHead(404); return res.end(); }
    tree.delete(p);
    res.writeHead(204); return res.end();
  }

  if (m === "MOVE") {
    const dst = normPath(String(req.headers.destination || "").replace(/^https?:\/\/[^/]+/i, ""));
    if (!tree.has(p)) { process.stderr.write("[MOVE 404] src=" + p + " dst=" + dst + "\n"); res.writeHead(404); return res.end(); }
    if (!tree.has(parentOf(dst))) { process.stderr.write("[MOVE 409] src=" + p + " dst=" + dst + " parent=" + parentOf(dst) + "\n"); res.writeHead(409); return res.end(); }
    const it = tree.get(p);
    tree.delete(p);
    tree.set(dst, it);
    res.writeHead(201); return res.end();
  }

  res.writeHead(405); res.end();
});

srv.listen(PORT, "127.0.0.1", () => {
  const port = srv.address().port;
  process.stdout.write("READY " + port + "\n");
});
