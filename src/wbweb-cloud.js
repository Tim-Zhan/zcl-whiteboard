/* ══════════════ 网页版云盘同步（123 云盘账号 / 任意 WebDAV）══════════════
   桌面版走主进程（clBridge → main.js → Node 的 http），浏览器没有那一层。
   网页版因此有两条通道，与桌面版**同原理**：

   ① 123 云盘（默认，跟桌面版/安卓版一样用**账号登录**，不需要 WebDAV）
      桌面版是在独立窗口里登录、从 localStorage 抓 authorToken，然后调
      `yun.123pan.com/b/api/...`（每个请求带 auth-key 签名串）。浏览器开不了那个窗口，
      但 123 的网页接口本身是 CORS 开放的（实测 `access-control-allow-origin: *`，
      预检也放行 authorization / platform / app-version），于是：
        · 登录：POST <login>/api/user/sign_in   —— 浏览器直连，密码不出浏览器
        · 业务：<yun>/b/api/...                 —— 浏览器直连，auth-key 在本地算
        · 上传/下载：浏览器做不了（PUT 到 S3、CDN 不回 CORS）⇒ 走自己的 worker
                     `/pan/up` `/pan/dl`（见 collab/cf/worker.js）
      令牌只存本机 localStorage，与桌面版一样「登录一次，长期有效」；过期了重新登录。

   ② WebDAV（坚果云 / 群晖 / Nextcloud，也兼容 123 的 WebDAV）
      浏览器连 WebDAV 必须过一层转发（PROPFIND/PUT 的预检几乎没人放行），
      转发由 worker `/dav?u=` 提供。填地址 + 账号 + 应用密码。

   两条通道共用同一套**云端目录结构与载荷格式**（这是「三端互通」的全部秘密）：
       <根>/ZCL-Whiteboard-Backup/
         manifest.json        索引 boards:[{id,name,updated,bytes,...}]
         boards/<id>.json     每块板一个文件（= JSON.stringify(board, serReplacer)）
   桌面版推上去的板，网页版能看见；反之亦然。 */
(function () {
  "use strict";
  var html = document.documentElement;
  if (!html.classList.contains("wb-web")) return;

  var KEY = "wbcloud.v1";
  var ROOT_DEFAULT = "ZCL-Whiteboard-Backup";
  /* 自己的信令 worker，同时提供 /dav /pan 转发。留空则只走「直连」分支。 */
  var WORKER_DEFAULT = "https://zclwb-signal.zclwb-70d3f367948f13.workers.dev";

  var cfg = {
    channel: "pan",                 /* pan | dav */
    dir: ROOT_DEFAULT,
    /* 123 账号通道 */
    token: "", nick: "", spaceUsed: 0, spaceTotal: 0,
    /* WebDAV 通道 */
    url: "", user: "", pass: "", proxy: "", proxyKey: "",
    /* 覆盖点（私有部署/探针用，正常用户留空） */
    panBase: "", panLogin: "", panWorker: ""
  };
  try {
    var saved = JSON.parse(localStorage.getItem(KEY) || "{}");
    for (var k in saved) if (k in cfg) cfg[k] = saved[k];
    /* 老配置没有 channel：填过 WebDAV 地址的当 dav，否则默认 123 账号。
       ⚠ 填的是 123 的 WebDAV 地址（webdav.123pan.com）也归到 123 账号通道 ——
         那条路要单独申请应用密码，用户就是因为走不通才提的；默认给他能直接用的。 */
    if (!saved.channel) cfg.channel = (saved.url && !/123pan\.com/i.test(saved.url)) ? "dav" : "pan";
  } catch (e) { }
  function saveCfg() { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch (e) { } }

  function toastMsg(m) { try { if (typeof toast === "function") return toast(m); } catch (e) { } console.log("[cloud] " + m); }

  /* 进度输出：upload/restore 是模块级函数，状态行在面板里（面板可能还没建）。 */
  var msgSink = null;
  function setMsg(m) { if (msgSink) { try { msgSink(m); } catch (e) { } } }
  function fmtSize(n) {
    n = Number(n) || 0;
    if (n >= 1073741824) return (n / 1073741824).toFixed(1) + " GB";
    if (n >= 1048576) return (n / 1048576).toFixed(0) + " MB";
    if (n >= 1024) return (n / 1024).toFixed(0) + " KB";
    return n + " B";
  }

  /* ── 编解码 / 哈希 ───────────────────────────────────────────── */
  function b64(s) { return btoa(unescape(encodeURIComponent(s))); }
  function hex(a) { var s = "", i; for (i = 0; i < a.length; i++) s += (a[i] < 16 ? "0" : "") + a[i].toString(16); return s; }

  /* MD5（RFC1321）—— 只为一件事：123 上传要求 etag = 文件 MD5。
     Workers 没有 MD5，浏览器 WebCrypto 也没有，所以自带一份（约 1.5KB）。 */
  function md5hex(bytes) {
    var S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
      5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
      4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
      6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
    var K = [], i;
    for (i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296);
    var n = bytes.length, bit = n * 8;
    var len = (((n + 8) >> 6) + 1) * 64;
    var m = new Uint8Array(len);
    m.set(bytes); m[n] = 0x80;
    for (var q = 0; q < 8; q++) m[len - 8 + q] = Math.floor(bit / Math.pow(256, q)) & 255;
    var a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    for (var off = 0; off < len; off += 64) {
      var M = [];
      for (var j = 0; j < 16; j++) M[j] = m[off + j * 4] | (m[off + j * 4 + 1] << 8) | (m[off + j * 4 + 2] << 16) | (m[off + j * 4 + 3] << 24);
      var A = a0, B = b0, C = c0, D = d0;
      for (var k = 0; k < 64; k++) {
        var f, g;
        if (k < 16) { f = (B & C) | (~B & D); g = k; }
        else if (k < 32) { f = (D & B) | (~D & C); g = (5 * k + 1) % 16; }
        else if (k < 48) { f = B ^ C ^ D; g = (3 * k + 5) % 16; }
        else { f = C ^ (B | ~D); g = (7 * k) % 16; }
        var t = (A + f + K[k] + M[g]) >>> 0;
        var r = ((t << S[k]) | (t >>> (32 - S[k]))) >>> 0;
        A = D; D = C; C = B; B = (B + r) >>> 0;
      }
      a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }
    var out = new Uint8Array(16);
    [a0, b0, c0, d0].forEach(function (v, idx) {
      for (var b = 0; b < 4; b++) out[idx * 4 + b] = (v >>> (8 * b)) & 255;
    });
    return hex(out);
  }

  /* ══════════════════ ① 123 云盘（账号登录）══════════════════════ */
  var PAN_MAP = "adefghlmyijnopkqrstubcvwsz";
  var PAN_CRC = null;
  function panCrc(bytes) {
    if (!PAN_CRC) {
      PAN_CRC = new Int32Array(256);
      for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); PAN_CRC[n] = c; }
    }
    var v = -1;
    for (var i = 0; i < bytes.length; i++) v = (v >>> 8) ^ PAN_CRC[(v ^ bytes[i]) & 0xFF];
    return (v ^ -1) >>> 0;
  }
  var TE = new TextEncoder();
  /* auth-key：`<timeSign>=<ts>-<rnd>-<dataSign>`。timeSign 的原料是「东八区现在」
     格式化成 yyyyMMddHHmm 再逐位按 PAN_MAP 换字母 —— 服务端会自己算一遍比对，
     少一位、错一个字母就是全盘 401。 */
  function panSign(pathname) {
    var d = new Date(Date.now() + 8 * 3600 * 1000);
    function p2(n) { return String(n).padStart(2, "0"); }
    var raw = String(d.getUTCFullYear()) + p2(d.getUTCMonth() + 1) + p2(d.getUTCDate()) + p2(d.getUTCHours()) + p2(d.getUTCMinutes());
    var mapped = "";
    for (var i = 0; i < raw.length; i++) { var x = raw.charCodeAt(i) - 48; if (x >= 0 && x < PAN_MAP.length) mapped += PAN_MAP[x]; }
    var timeSign = String(panCrc(TE.encode(mapped)));
    var ts = String(Math.floor(Date.now() / 1000));
    var rnd = String(Math.round(1e7 * Math.random()));
    var dataSign = String(panCrc(TE.encode([ts, rnd, pathname, "web", "3", timeSign].join("|"))));
    return timeSign + "=" + ts + "-" + rnd + "-" + dataSign;
  }
  function panBase() { return (cfg.panBase || "https://yun.123pan.com").replace(/\/+$/, ""); }
  function panLoginBase() { return (cfg.panLogin || "https://login.123pan.com").replace(/\/+$/, ""); }
  function panWorker() { return (cfg.panWorker || WORKER_DEFAULT || "").replace(/\/+$/, ""); }

  /* 123 的风控话术会变着花样出现：
       「当前账号存在安全风险，请使用短信验证码或者微信进行登录」
       「当前账号存在境外登录风险…」「登录环境异常」
     它跟「密码输错」是两件事：密码错要人重打，风控要人去做一次验证。
     混在一起说，用户只会反复重输密码。 */
  function riskOf(msg) {
    return /安全风险|境外登录|登录风险|异常登录|风险|短信验证|验证码|微信.{0,4}登录|风控|security risk|verify/i.test(String(msg || ""));
  }
  function panShape(j, status) {
    var code = Number(j && j.code);
    var msg = String((j && j.message) || "");
    /* 拿到的不是 JSON：多半被阿里云 WAF 的 JS 挑战挡住（HTTP 200 + 一段 HTML），
       这时报「网络错误」会把人引向错误的排查方向。 */
    if (!j) {
      return { ok: false, code: 0, risk: true, blocked: true,
        message: status ? "HTTP " + status + "，返回的不是 JSON（可能被 123 的安全校验拦下）" : "网络错误",
        data: null, status: status || 0, auth: false };
    }
    return { ok: code === 0, code: code, message: msg, risk: riskOf(msg),
      data: j.data || null, status: status || 0, auth: code === 401 };
  }
  /* 直连失败（CORS 被收 / 代理拦 / 断网）才走 worker 兜底 —— 正常路径不绕路。 */
  function panViaWorker(method, path, query, body) {
    var w = panWorker();
    if (!w) return Promise.reject(new Error("直连 123 失败，且没有转发地址"));
    return fetch(w + "/pan/api", {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({ t: cfg.token, m: method, p: path, q: query || {}, b: body == null ? null : body })
    }).then(function (r) {
      return r.json();
    }).then(function (j) {
      if (!j || j.error) throw new Error("转发失败：" + ((j && j.error) || "?"));
      if (!j.ok && j.code === "no-token") throw new Error("未登录 123 云盘");
      return j;
    });
  }
  function panJson(method, path, query, body) {
    if (!cfg.token) return Promise.resolve({ ok: false, code: 401, message: "未登录 123 云盘", data: null, auth: true });
    var qs = [];
    Object.keys(query || {}).forEach(function (k) { qs.push(encodeURIComponent(k) + "=" + encodeURIComponent(String(query[k]))); });
    qs.push(panSign(path));
    var hdrs = {
      "authorization": "Bearer " + cfg.token,
      "platform": "web",
      "app-version": "3",
      "accept": "application/json, text/plain, */*"
    };
    var payload = null;
    if (body != null) { hdrs["content-type"] = "application/json;charset=UTF-8"; payload = JSON.stringify(body); }
    return fetch(panBase() + path + "?" + qs.join("&"), { method: method, headers: hdrs, body: payload })
      .then(function (r) { return r.text().then(function (t) { var j = null; try { j = JSON.parse(t); } catch (e) { } return panShape(j, r.status); }); })
      .catch(function () { return panViaWorker(method, path, query, body); });
  }

  /* 123 的字段是 PascalCase（InfoList / FileId / FileName …），历史版本也用过小写。
     两种都认，服务端哪天改回来也不炸。 */
  function pk(o, K) {
    if (!o) return undefined;
    if (o[K] !== undefined) return o[K];
    var l = K.charAt(0).toLowerCase() + K.slice(1);
    return o[l];
  }
  function normItem(f) {
    return {
      id: pk(f, "FileId"), name: String(pk(f, "FileName") || ""),
      isDir: Number(pk(f, "Type")) === 1, size: Number(pk(f, "Size")) || 0,
      etag: String(pk(f, "Etag") || ""), raw: f
    };
  }
  var PAN_CACHE = {};   /* "pid|name" → item | null（null = 确认不存在） */
  function panCacheKey(pid, name) { return String(pid) + "|" + String(name || "").toLowerCase(); }
  function panCacheClear() { PAN_CACHE = {}; }

  function panList(pid) {
    var items = [], page = 1;
    function step() {
      return panJson("GET", "/b/api/file/list/new", {
        driveId: 0, limit: 100, next: 0, orderBy: "file_id", orderDirection: "desc",
        parentFileId: String(Number(pid) || 0), trashed: "false", SearchData: "",
        Page: String(page), OnlyLookAbnormalFile: 0, event: "homeListFile",
        operateType: 4, inDirectSpace: "false"
      }, null).then(function (r) {
        if (!r.ok) throw new Error("读取文件夹失败：" + (r.message || ("code " + r.code)));
        var d = r.data || {}, arr = pk(d, "InfoList") || [];
        arr.forEach(function (f) { var it = normItem(f); items.push(it); PAN_CACHE[panCacheKey(pid, it.name)] = it; });
        var nx = pk(d, "Next");
        if (!arr.length || String(nx) === "-1" || page >= 40) return items;
        page++; return step();
      });
    }
    return step();
  }
  function panChild(pid, name) {
    var k = panCacheKey(pid, name);
    if (Object.prototype.hasOwnProperty.call(PAN_CACHE, k)) return Promise.resolve(PAN_CACHE[k]);
    return panList(pid).then(function () {
      return Object.prototype.hasOwnProperty.call(PAN_CACHE, k) ? PAN_CACHE[k] : null;
    });
  }
  function panMkdir(pid, name) {
    return panJson("POST", "/b/api/file/upload_request", null, {
      driveId: 0, etag: "", fileName: name, parentFileId: Number(pid) || 0, size: 0, type: 1
    }).then(function (r) {
      var d = r.data || {};
      if (r.ok && pk(d, "FileId")) {
        var it = { id: pk(d, "FileId"), name: name, isDir: true, size: 0, etag: "", raw: d };
        PAN_CACHE[panCacheKey(pid, name)] = it;
        return it;
      }
      /* 已存在时接口会报错（不同账号报的码不一样）⇒ 退回「再查一次」 */
      delete PAN_CACHE[panCacheKey(pid, name)];
      return panChild(pid, name).then(function (f) {
        if (f) return f;
        throw new Error("创建文件夹失败：" + (r.message || ("code " + r.code)));
      });
    });
  }
  /* 沿路径走；mk=true 顺手把缺的目录建出来。返回 {ok, item=末级, pid=末级所在父目录}。
     ⚠ item 必须带出去：上层要靠它判「文件存不存在」和取 fileId（曾经漏了这一步，
       结果单段路径永远返回 null ⇒ 云端明明有文件，列表和恢复都说"没有"）。 */
  function panWalk(path, mk) {
    var segs = String(path || "").split("/").filter(Boolean);
    var pid = 0, last = null;
    function step(i) {
      if (i >= segs.length) return Promise.resolve({ ok: true, item: last, pid: pid });
      var name = segs[i];
      return panChild(pid, name).then(function (f) {
        if (f) {
          last = f;
          if (f.isDir) pid = f.id;
          return step(i + 1);
        }
        if (!mk) return { ok: false, missing: true, pid: pid, name: name };
        return panMkdir(pid, name).then(function (m) { last = m; pid = m.id; return step(i + 1); });
      });
    }
    return step(0);
  }
  /* 下载一块：download_info → DownloadUrl → 经 worker 取字节（CDN 不回 CORS，
     只能由 worker 带 referer 去拿；worker 还会解开 redirect_url 那种壳）。 */
  function panDownload(url) {
    var w = panWorker();
    if (!w) return Promise.reject(new Error("下载需要转发地址（worker）"));
    return fetch(w + "/pan/dl?u=" + encodeURIComponent(url))
      .then(function (r) {
        if (r.status === 404) return { status: 404, text: "" };
        if (!r.ok) throw new Error("下载失败 HTTP " + r.status);
        return r.text().then(function (t) { return { status: 200, text: t }; });
      });
  }
  function panGetText(path) {
    return panWalk(path, false).then(function (w) {
      if (!w.item) return { status: 404, text: "" };
      var it = w.item;
      return panJson("POST", "/b/api/file/download_info", null, {
        driveId: 0, etag: it.etag || "", fileId: it.id, fileName: it.name,
        s3keyFlag: String(pk(it.raw, "S3KeyFlag") || ""), size: it.size || 0, type: 0
      }).then(function (r) {
        if (!r.ok) throw new Error("取下载地址失败：" + (r.message || ("code " + r.code)));
        var url = String(pk(r.data, "DownloadUrl") || "");
        if (!url) throw new Error("没有下载地址");
        return panDownload(url);
      });
    });
  }
  function panPutText(path, text) {
    var parts = String(path).split("/").filter(Boolean);
    var name = parts.pop();
    var parent = parts.join("/");
    var bytes = TE.encode(text);
    var etag = md5hex(bytes);
    var w = panWorker();
    if (!w) return Promise.reject(new Error("上传需要转发地址（worker）"));
    return panWalk(parent, true).then(function (r) {
      if (!r.ok) throw new Error("创建文件夹失败：" + (r.name || ""));
      return fetch(w + "/pan/up?t=" + encodeURIComponent(cfg.token) + "&pid=" + encodeURIComponent(r.pid) +
        "&n=" + encodeURIComponent(name) + "&e=" + etag, {
        method: "POST",
        headers: { "content-type": "text/plain;charset=UTF-8" },
        body: bytes
      });
    }).then(function (r) {
      return r.json().then(function (j) {
        if (!j || !j.ok) {
          var e2 = String((j && (j.err || j.error)) || ("上传失败 HTTP " + r.status));
          /* 123 的令牌会过期：把「token invalid / 401」翻成用户能执行的动作，
             别让人对着英文错误码猜。风控那条要先判 —— 它的文案里也有「登录」二字，
             顺序反了就会被误报成「令牌过期」，用户重登一百次也没用。 */
          throw new Error(riskOf(e2) ? "账号被 123 风控拦下：先在云盘面板点「去 123 官网验证」，回来再试"
            : /token|401|未登录|登录/i.test(e2) ? "登录已过期，请重新登录（云盘里的文件不受影响）" : e2);
        }
        delete PAN_CACHE[panCacheKey(0, name)];
        panCacheClear();
        return { status: 200 };
      });
    });
  }
  function panProbe() {
    return panJson("GET", "/b/api/user/info", null, null).then(function (r) {
      if (!r.ok) return { ok: false, err: r.message || ("code " + r.code), auth: r.auth, risk: r.risk };
      var d = r.data || {};
      cfg.nick = String(pk(d, "Nickname") || pk(d, "Passport") || pk(d, "Mail") || "");
      cfg.spaceUsed = Number(pk(d, "SpaceUsed")) || 0;
      cfg.spaceTotal = (Number(pk(d, "SpacePermanent")) || 0) + (Number(pk(d, "SpaceTemp")) || 0);
      saveCfg();
      return { ok: true, nick: cfg.nick, used: cfg.spaceUsed, total: cfg.spaceTotal };
    });
  }
  function panSignIn(account, password) {
    var isMail = /@/.test(account);
    var body = isMail
      ? { mail: account, password: password, type: 2 }
      : { passport: account, password: password, remember: true };
    /* 登录接口跟业务接口不是同一个域（login.123pan.com），但它同样回 ACAO:*，
       所以密码只在这一个请求里出现，不经过我们的 worker。 */
    return fetch(panLoginBase() + "/api/user/sign_in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.text().then(function (t) {
        try { return { j: JSON.parse(t), html: false }; } catch (e) { return { j: null, html: !!t }; }
      });
    })
      .then(function (o) {
        /* ⚠ Number(null) === 0：j 为空时不能只判 code，否则会把「一段 HTML」当成登录成功 */
        var j = o.j;
        var code = j ? Number(j.code) : -1;
        if (!j || !(code === 200 || code === 0)) {
          /* j 为空 = 回来的不是 JSON（WAF 挑战页 / 502 页面），单独给一句话 */
          var m = String((j && j.message) ||
            (o.html ? "123 返回的是一段网页而不是数据，登录请求被安全校验拦下了" : "登录失败（123 可能改版了）"));
          var e2 = new Error(m);
          e2.risk = riskOf(m) || (o.html && !j);
          e2.blocked = !j;
          throw e2;
        }
        var t = (j.data && (j.data.token || j.data.accessToken)) || "";
        if (!t) throw new Error("登录成功但没读到登录信息");
        cfg.token = String(t);
        cfg.nick = ""; cfg.spaceUsed = 0; cfg.spaceTotal = 0;
        panCacheClear(); saveCfg();
        return panProbe();
      });
  }
  function panSignOut() {
    cfg.token = ""; cfg.nick = ""; cfg.spaceUsed = 0; cfg.spaceTotal = 0;
    panCacheClear(); saveCfg();
  }

  /* ══════════════════ ② WebDAV ══════════════════════════════════ */
  /* 经 worker 转发时**必须是「POST + 查询串」**：Cloudflare 边缘会把 OPTIONS 预检自己答掉
     （实测 allow-methods 只有 GET,POST,OPTIONS），PROPFIND/PUT 的预检永远过不去。
     POST + text/plain 是简单请求，不触发预检 ⇒ 真实方法放 m=、凭据放 a=、depth 放 d=。 */
  function davUrl(path) {
    var p = String(path || "").replace(/^\/+/, "");
    return (cfg.url || "").replace(/\/+$/, "") + "/" + p.split("/").map(encodeURIComponent).join("/");
  }
  function dav(method, path, body, extra) {
    extra = extra || {};
    var full = davUrl(path);
    if (!cfg.proxy) {
      var h = {};
      if (cfg.user || cfg.pass) h.authorization = "Basic " + b64(cfg.user + ":" + cfg.pass);
      if (extra.depth) h.depth = extra.depth;
      if (extra["content-type"]) h["content-type"] = extra["content-type"];
      return fetch(full, { method: method, headers: h, body: body });
    }
    var q = ["u=" + encodeURIComponent(full), "m=" + encodeURIComponent(method),
      "a=" + encodeURIComponent(b64((cfg.user || "") + ":" + (cfg.pass || ""))),
      "d=" + encodeURIComponent(extra.depth || "0"),
      "ct=" + encodeURIComponent(extra["content-type"] || "application/octet-stream")];
    if (cfg.proxyKey) q.push("k=" + encodeURIComponent(cfg.proxyKey));
    return fetch(cfg.proxy.replace(/\/+$/, "") + "?" + q.join("&"), {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: body == null ? "" : body
    });
  }
  function davText(method, path, body, extra) {
    return dav(method, path, body, extra).then(function (r) { return r.text().then(function (t) { return { status: r.status, text: t }; }); });
  }
  function mkd(path) {
    /* MKCOL 的返回值不能统一判 2xx：已存在时 RFC 4918 规定 405，部分服务端给 301/204。 */
    return dav("MKCOL", path).then(function (r) { return r.status; }).catch(function () { return 0; });
  }

  /* ══════════════════ 两条通道的统一 IO 层 ══════════════════════
     upload / restore 只跟这三件事打交道，通道差异全在这里收口。 */
  function ioMkdir(path) {
    if (cfg.channel === "pan") {
      return panWalk(path, true).then(function (r) { if (!r.ok) throw new Error("创建文件夹失败：" + (r.name || "")); return 200; });
    }
    return mkd(path);
  }
  function ioGet(path) {
    if (cfg.channel === "pan") return panGetText(path);
    return davText("GET", path);
  }
  function ioPut(path, text, ct) {
    if (cfg.channel === "pan") return panPutText(path, text);
    return dav("PUT", path, text, { "content-type": ct || "application/json" }).then(function (r) { return { status: r.status }; });
  }
  function getJson(path) {
    return ioGet(path).then(function (r) {
      if (r.status === 404) return null;
      if (r.status === 401 || r.status === 403) throw new Error("没有权限（HTTP " + r.status + "），请重新登录 / 检查应用密码");
      if (r.status >= 400) throw new Error("读取 " + path + " 失败 HTTP " + r.status);
      try { return JSON.parse(r.text); } catch (e) { return null; }
    });
  }

  function rootDir() { return String(cfg.dir || ROOT_DEFAULT).replace(/^\/+|\/+$/g, "") || ROOT_DEFAULT; }

  /* 列目录：WebDAV 用 PROPFIND；123 直接列根目录的 .json（只给「老格式回退」用） */
  function listFiles() {
    if (cfg.channel === "pan") {
      return panWalk(rootDir(), false).then(function (w) {
        if (!w.item) return [];
        return panList(w.item.id).then(function (arr) {
          return arr.filter(function (f) { return !f.isDir && /\.json$/i.test(f.name); })
            .map(function (f) { return { name: f.name, id: f.id }; });
        });
      });
    }
    return davText("PROPFIND", rootDir() + "/", null, { depth: "1", "content-type": "application/xml" })
      .then(function (r) {
        if (r.status === 404) return [];
        if (r.status >= 400) throw new Error("列举失败 HTTP " + r.status);
        var out = [], re = /<[^>]*href[^>]*>([^<]+)<\/[^>]*href>/gi, m;
        while ((m = re.exec(r.text))) {
          var href = decodeURIComponent(m[1]);
          var name = href.replace(/\/+$/, "").split("/").pop();
          if (/\.json$/i.test(name)) out.push({ name: name, href: href });
        }
        return out;
      });
  }

  /* ── 载荷：与桌面的 backupNow() 完全同构 ───────────────────────── */
  function buildPayload() {
    if (typeof S === "undefined" || !S.boards) throw new Error("拿不到白板列表");
    var boards = [];
    for (var i = 0; i < S.boards.length; i++) {
      var b = S.boards[i];
      if (!b || !b.id) continue;
      var json;
      try { json = JSON.stringify(b, typeof serReplacer === "function" ? serReplacer : undefined); } catch (e) { continue; }
      boards.push({ id: b.id, name: b.name || "", updated: b.updated || 0, json: json });
    }
    return { app: "zcl-whiteboard", v: 1, savedAt: Date.now(), boards: boards };
  }
  function stamp() {
    var d = new Date(), p = function (n) { return (n < 10 ? "0" : "") + n; };
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes());
  }

  /* 上传 = 逐块写 boards/<id>.json + 合并 manifest.json（桌面版同构）。
     串行不是保守，是必须：123 对并发写会限流，而且串行才能给出「3/12」——
     大板子上传到一半没反馈，用户会以为卡死。 */
  function upload() {
    if (cfg.channel === "dav" && !cfg.url) return Promise.reject(new Error("先填 WebDAV 服务器地址"));
    if (cfg.channel === "pan" && !cfg.token) return Promise.reject(new Error("先登录 123 云盘"));
    var payload;
    try { payload = buildPayload(); } catch (e) { return Promise.reject(e); }
    var root = rootDir();
    if (!payload.boards.length) return Promise.reject(new Error("这台设备上还没有白板（先画一笔再上传）"));
    setMsg("准备文件夹…");
    return ioMkdir(root)
      .then(function () { return ioMkdir(root + "/boards"); })
      .then(function () { return getJson(root + "/manifest.json"); })
      .then(function (remote) {
        var remoteMap = {};
        if (remote && remote.boards) remote.boards.forEach(function (b) { if (b && b.id) remoteMap[String(b.id)] = b; });
        var list = [], errs = [];
        function step(i) {
          if (i >= payload.boards.length) return Promise.resolve();
          var rec = payload.boards[i];
          setMsg("上传 " + (i + 1) + "/" + payload.boards.length + "：" + (rec.name || rec.id));
          return ioPut(root + "/boards/" + encodeURIComponent(rec.id) + ".json", rec.json, "application/json")
            .then(function (r) {
              if (r.status >= 400) { errs.push((rec.name || rec.id) + " HTTP " + r.status); return; }
              var old = remoteMap[String(rec.id)] || {};
              /* 先铺远端旧条目，再用本地字段覆盖 —— 桌面端写的 cat/thumb/dev 不能因为
                 网页版这次上传被抹掉（否则桌面上的分类和缩略图会突然变空）。 */
              list.push(Object.assign({}, old, { id: rec.id, name: rec.name, updated: rec.updated, bytes: rec.json.length }));
            })
            .catch(function (e) { errs.push((rec.name || rec.id) + " " + ((e && e.message) || e)); })
            .then(function () { return step(i + 1); });
        }
        return step(0).then(function () {
          var localIds = {};
          list.forEach(function (b) { localIds[String(b.id)] = 1; });
          /* 远端有、本机没有的条目必须原样保留：新机器上一块板都没有时，
             若把索引写成空数组，云端文件就成孤儿 —— 画廊里表现为「白板全消失」。 */
          Object.keys(remoteMap).forEach(function (k) { if (!localIds[k]) list.push(remoteMap[k]); });
          var man = { app: "zcl-whiteboard", kind: "cloud-backup", version: 1, savedAt: Date.now(), count: list.length, boards: list };
          setMsg("写索引…");
          return ioPut(root + "/manifest.json", JSON.stringify(man), "application/json")
            .then(function (r) {
              if (r.status >= 400) throw new Error("索引写入失败 HTTP " + r.status);
              return { ok: true, up: payload.boards.length, total: list.length, errs: errs, root: root };
            });
        });
      });
  }

  /* 合并入本地：同 id 取 updated 更新的那份；新板直接加 */
  function merge(payload) {
    var added = 0, updated = 0;
    (payload.boards || []).forEach(function (rec) {
      var b;
      try { b = JSON.parse(rec.json); } catch (e) { return; }
      if (!b || !b.id) return;
      var cur = null;
      for (var i = 0; i < S.boards.length; i++) if (String(S.boards[i].id) === String(b.id)) { cur = S.boards[i]; break; }
      if (!cur) { S.boards.push(b); added++; return; }
      if ((rec.updated || 0) > (cur.updated || 0)) {
        for (var k in b) cur[k] = b[k];
        updated++;
      }
    });
    return { added: added, updated: updated };
  }
  function afterRestore() {
    if (typeof persistBoardsIdb === "function") persistBoardsIdb();
    if (typeof renderBoards === "function") renderBoards(false);
  }

  /* 恢复：读 manifest → 逐块下 boards/<id>.json。
     ⚠ 先判 manifest 在不在：1.4.172 及之前网页版存的是单文件全量包，
       老用户云端没有 manifest，直接 404 会让人以为「云端的东西没了」。 */
  function restore(name) {
    var root = rootDir();
    if (name) return restoreFile(root, name);
    return getJson(root + "/manifest.json").then(function (man) {
      if (!man || !man.boards || !man.boards.length) return restoreLegacy(root);
      var boards = man.boards;
      var got = [], fails = [];
      function step(i) {
        if (i >= boards.length) return Promise.resolve();
        var b = boards[i];
        setMsg("下载 " + (i + 1) + "/" + boards.length + "：" + (b.name || b.id));
        return ioGet(root + "/boards/" + encodeURIComponent(b.id) + ".json")
          .then(function (r) {
            if (r.status >= 400) { fails.push(b.name || b.id); return; }
            try {
              var o = JSON.parse(r.text);
              if (o && o.id) got.push({ id: o.id, updated: o.updated || b.updated || 0, json: r.text });
            } catch (e) { fails.push(b.name || b.id); }
          })
          .catch(function () { fails.push(b.name || b.id); })
          .then(function () { return step(i + 1); });
      }
      return step(0).then(function () {
        var r = merge({ boards: got });
        afterRestore();
        return { added: r.added, updated: r.updated, fails: fails, total: boards.length };
      });
    });
  }
  function restoreFile(root, name) {
    return ioGet(root + "/" + name)
      .then(function (r) {
        if (r.status >= 400) throw new Error("下载失败 HTTP " + r.status);
        var payload = JSON.parse(r.text);
        if (!payload || !payload.boards) throw new Error("不是白板备份文件");
        var m = merge(payload);
        afterRestore();
        return m;
      });
  }
  function restoreLegacy(root) {
    return listFiles().then(function (fs) {
      var olds = fs.filter(function (f) { return /^wb-\d{8}-\d{4}\.json$/i.test(f.name); });
      if (!olds.length) throw new Error("云端还没有备份（第一次用请先点「上传到云盘」）");
      olds.sort(function (a, b) { return a.name < b.name ? 1 : -1; });
      setMsg("找到旧格式备份 " + olds[0].name + "，下载中…");
      return restoreFile(root, olds[0].name);
    });
  }

  /* ── 本机导入/导出（不走网络，file:// 也能用）─────────────────── */
  function downloadLocal() {
    var payload = buildPayload();
    var a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify(payload)], { type: "application/json" }));
    a.download = "zcl-whiteboard-" + stamp() + ".json";
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
  }
  function importLocal(file) {
    return file.text().then(function (t) {
      var payload = JSON.parse(t);
      if (!payload || !payload.boards) throw new Error("不是白板备份文件");
      var r = merge(payload);
      afterRestore();
      return r;
    });
  }

  /* ── 面板 ─────────────────────────────────────────────────────── */
  var PANEL_CSS = [
    "#wbcloud-p{position:fixed;right:16px;top:64px;z-index:90;width:318px;max-width:calc(100vw - 24px);",
    "background:var(--g-panel,#fff);border:1px solid var(--g-edge,rgba(0,0,0,.12));border-radius:14px;",
    "box-shadow:0 18px 44px rgba(0,0,0,.28);padding:12px 13px;display:none;font:13px/1.5 var(--font-sans,system-ui);",
    "color:var(--g-text,#222)}",
    "#wbcloud-p.show{display:block}",
    "#wbcloud-p h3{margin:0 0 8px;font-size:13px;font-weight:500;display:flex;justify-content:space-between;align-items:center}",
    "#wbcloud-p label{display:block;font-size:12px;opacity:.72;margin:7px 0 2px}",
    "#wbcloud-p input{width:100%;box-sizing:border-box;padding:5px 7px;border-radius:8px;font-size:12px;",
    "border:1px solid var(--g-edge,rgba(0,0,0,.18));background:rgba(127,127,127,.08);color:inherit}",
    "#wbcloud-p .row{display:flex;gap:6px;margin-top:10px;flex-wrap:wrap}",
    "#wbcloud-p button{flex:1 1 auto;padding:6px 8px;border-radius:9px;font-size:12px;cursor:pointer;",
    "border:1px solid var(--g-edge,rgba(0,0,0,.18));background:rgba(127,127,127,.10);color:inherit}",
    "#wbcloud-p button:hover{background:rgba(127,127,127,.2)}",
    "#wbcloud-p .seg{display:flex;gap:0;margin:2px 0 8px;border:1px solid var(--g-edge,rgba(0,0,0,.16));border-radius:9px;overflow:hidden}",
    "#wbcloud-p .seg button{flex:1 1 0;border:0;border-radius:0;padding:5px 6px;background:transparent}",
    "#wbcloud-p .seg button.on{background:rgba(64,120,255,.16);font-weight:500}",
    "#wbcloud-p .msg{min-height:16px;margin-top:8px;font-size:11.5px;opacity:.8;word-break:break-all}",
    "#wbcloud-p .who{font-size:12px;padding:6px 8px;border-radius:9px;background:rgba(64,120,255,.10);margin-top:6px}",
    "#wbcloud-p .x{cursor:pointer;opacity:.6;padding:0 4px}",
    "#wbcloud-p .hint{font-size:11.5px;opacity:.7;margin-top:6px;line-height:1.55}",
    /* 风控块：琥珀色，跟「失败」（红）和「提示」（灰）都区分开 —— 它不是错误，是要人去做一件事 */
    "#wbcloud-p .risk{margin-top:9px;padding:8px 10px;border:1px solid rgba(206,124,34,.5);border-radius:9px;background:rgba(206,124,34,.09)}",
    "#wbcloud-p .risk-m{font-size:11.5px;line-height:1.55;word-break:break-all;margin-bottom:5px}",
    "#wbcloud-p .risk-t{font-size:11px;opacity:.72;line-height:1.55}"
  ].join("");

  function el(tag, css, txt) { var e = document.createElement(tag); if (css) e.style.cssText = css; if (txt != null) e.textContent = txt; return e; }

  function buildPanel() {
    var st = document.createElement("style"); st.textContent = PANEL_CSS; document.head.appendChild(st);

    var p = el("div", null); p.id = "wbcloud-p";
    var h = el("h3", null, "云盘同步（网页版）");
    var x = el("span", "x", "✕"); x.title = "关闭"; h.appendChild(x); p.appendChild(h);

    var msg = el("div", "msg", "");
    msgSink = function (m) { msg.textContent = m; };

    /* 通道切换：123 账号是默认（和桌面版、安卓版同一条路），WebDAV 留给坚果云/群晖 */
    var seg = el("div", "seg");
    var bPan = el("button", null, "123 云盘（账号登录）");
    var bDav = el("button", null, "WebDAV");
    seg.appendChild(bPan); seg.appendChild(bDav); p.appendChild(seg);

    var secPan = el("div"), secDav = el("div");
    p.appendChild(secPan); p.appendChild(secDav);

    /* ── 123 ── */
    var who = el("div", "who", "");
    secPan.appendChild(who);
    var fAcc = el("input"); fAcc.id = "wbcloud-acc"; fAcc.placeholder = "手机号（或邮箱）"; fAcc.autocomplete = "username";
    var fPwd = el("input"); fPwd.id = "wbcloud-pwd"; fPwd.type = "password"; fPwd.placeholder = "123 账号密码";
    fPwd.autocomplete = "current-password";
    var lbAcc = el("label", null, "123 账号");
    var lbPwd = el("label", null, "密码（只用于这一次登录，不保存）");
    secPan.appendChild(lbAcc);
    secPan.appendChild(fAcc);
    secPan.appendChild(lbPwd);
    secPan.appendChild(fPwd);
    var rLogin = el("div", "row");
    var bLogin = el("button", null, "登录 123 云盘");
    var bOut = el("button", null, "退出登录");
    rLogin.appendChild(bLogin); rLogin.appendChild(bOut); secPan.appendChild(rLogin);
    secPan.appendChild(el("div", "hint",
      "跟桌面版、安卓版一样：登录一次就行，下次打开不用再登；密码不会被保存，也不经过我们的服务器。"));

    /* ── 被风控拦下时展开这块 ──
       123 的存在感很强的一类错误：「当前账号存在安全风险，请使用短信验证码或者微信进行登录」。
       我们发不了短信 —— 它的验证码要过阿里云滑块（yun.123pan.com 里就引了 AliyunCaptcha.js），
       captcha 票据是绑它自己域名和 sceneId 的，自己画个验证码输入框只能是假的。
       所以这里只做两件事：把服务端的原话摆出来，给出「去官网验一次」和「重试」两个出口。 */
    var riskBox = el("div"); riskBox.className = "risk";
    riskBox.style.display = "none";
    var riskMsg = el("div"); riskMsg.className = "risk-m";
    var riskTip = el("div"); riskTip.className = "risk-t";
    riskTip.textContent =
      "123 的验证码要过它自己的滑块校验，网页版替你发不了短信。去官网登录一次（短信或微信都行），" +
      "账号就不再被判成陌生设备；回来点重试。登录信息会存 30 天，通常只需做这一次。";
    var rActs = el("div"); rActs.className = "row";
    var bOfficial = el("button", null, "去 123 官网验证");
    bOfficial.onclick = function () {
      try { window.open("https://yun.123pan.com/", "_blank", "noopener"); }
      catch (e) { location.href = "https://yun.123pan.com/"; }
      setMsg("在新开的页面里登录一次（短信 / 微信都行），回来再点「登录 123 云盘」");
    };
    var bRetry = el("button", null, "我验证过了，重试");
    bRetry.onclick = function () { hideRisk(); setMsg("再点一次「登录 123 云盘」"); if (fPwd) try { fPwd.focus(); } catch (e) { } };
    rActs.appendChild(bOfficial); rActs.appendChild(bRetry);
    riskBox.appendChild(riskMsg); riskBox.appendChild(riskTip); riskBox.appendChild(rActs);
    secPan.appendChild(riskBox);

    /* ── WebDAV ── */
    var r0 = el("div", "row");
    var b123dav = el("button", null, "填 123 的 WebDAV 地址");
    b123dav.onclick = function () {
      cfg.url = "https://webdav.123pan.com/webdav";
      cfg.dir = ROOT_DEFAULT;
      var u = $("#wbcloud-url"), d = $("#wbcloud-dir");
      if (u) u.value = cfg.url;
      if (d) d.value = cfg.dir;
      saveCfg();
      setMsg("地址已填好。账号填手机号；密码要用「应用密码」—— 123 网页版左下角 工具中心 → 第三方挂载 → WebDAV 授权管理 → 添加应用（选读写）→ 生成");
    };
    r0.appendChild(b123dav); secDav.appendChild(r0);
    [["url", "WebDAV 服务器", "https://webdav.123pan.com/webdav"], ["user", "账号", ""],
     ["pass", "应用密码（不是登录密码）", ""],
     ["proxy", "转发地址（留空=直连）", "https://…workers.dev/dav"],
     ["proxyKey", "转发口令（worker 设了 DAV_KEY 才填）", ""]].forEach(function (f) {
      secDav.appendChild(el("label", null, f[1]));
      var i = el("input"); i.id = "wbcloud-" + f[0]; i.value = cfg[f[0]] || ""; i.placeholder = f[2];
      if (f[0] === "pass") i.type = "password";
      i.addEventListener("change", function () { cfg[f[0]] = i.value.trim(); saveCfg(); });
      secDav.appendChild(i);
    });

    /* ── 公用：目录 + 四个动作 ── */
    p.appendChild(el("label", null, "云端文件夹（与桌面版同名才能互通）"));
    var fDir = el("input"); fDir.id = "wbcloud-dir"; fDir.value = cfg.dir || ROOT_DEFAULT;
    fDir.addEventListener("change", function () { cfg.dir = fDir.value.trim() || ROOT_DEFAULT; saveCfg(); });
    p.appendChild(fDir);

    var r1 = el("div", "row");
    var bUp = el("button", null, "上传到云盘");
    bUp.onclick = function () {
      cfg.dir = (fDir.value || "").trim() || ROOT_DEFAULT; cfg.channel = curCh; syncCh(); saveCfg();
      setMsg("上传中…");
      upload().then(function (r) {
        setMsg("已上传 " + r.up + " 块，云端共 " + r.total + " 块" +
          (r.errs && r.errs.length ? "；失败 " + r.errs.length + " 块：" + r.errs[0] : "（桌面版刷新画廊即可看到）"));
      }).catch(function (e) { setMsg("失败：" + e.message); });
    };
    r1.appendChild(bUp); p.appendChild(r1);

    var r2 = el("div", "row");
    /* 1.4.176：**只有这个按钮会去云端读清单**，读完存本机（localStorage）。
       与桌面版同一口径：打开面板先把上次那份画出来，不再自动请求。 */
    var bList = el("button", null, "刷新云端列表");
    bList.onclick = function () {
      setMsg("读取云端…");
      getJson(rootDir() + "/manifest.json").then(function (man) {
        var bs = (man && man.boards) || [];
        saveList(bs);
        paintList(bs, Date.now());
        setMsg(bs.length ? ("已刷新，云端共 " + bs.length + " 块白板") : "云端还没有备份（第一次用请点「上传到云盘」）");
      }).catch(function (e) { setMsg("读取失败：" + e.message + "（先显示上次读取的列表）"); });
    };
    var bLocal = el("button", null, "导出到这台电脑");
    bLocal.onclick = function () {
      try { downloadLocal(); setMsg("已导出（同样的 .json，桌面版也能导入）"); } catch (e) { setMsg("导出失败：" + e.message); }
    };
    r2.appendChild(bList); r2.appendChild(bLocal); p.appendChild(r2);

    var listBox = el("div"); listBox.id = "wbcloud-list"; p.appendChild(listBox);

    /* ── 云端清单：本机缓存 + 手动刷新 ───────────────────────────────
       一次「看云端备份」在桌面端是几十条请求（清单 + 目录 + 回收站 + 每块板一张
       缩略图）；网页版虽然只读一个 manifest，但用户要的是统一口径：**不自动读**。
       key 按 渠道+账号+地址 分开，换账号不会看到上一个账号的清单。 */
    function listKey() {
      return "wb.cloud.list.v1@" + (cfg.channel || "pan") + "|" + (cfg.user || "") + "|" + (cfg.url || cfg.dir || "");
    }
    function saveList(bs) {
      try {
        localStorage.setItem(listKey(), JSON.stringify({
          at: Date.now(),
          boards: (bs || []).slice(0, 200).map(function (b) {
            return { id: b.id, name: b.name || "", updated: b.updated || 0 };
          })
        }));
      } catch (e) { }
    }
    function loadList() {
      try { return JSON.parse(localStorage.getItem(listKey()) || "null"); } catch (e) { return null; }
    }
    function paintList(bs, at) {
      var box = $("#wbcloud-list"); if (!box) return;
      box.innerHTML = "";
      var when = "";
      if (at) {
        var d = new Date(at), p = function (n) { return (n < 10 ? "0" : "") + n; };
        when = "列表更新于 " + (d.getMonth() + 1) + "月" + d.getDate() + "日 " + p(d.getHours()) + ":" + p(d.getMinutes());
      }
      /* el(tag, css, txt) 的第二个参数是**内联样式**不是 className，这里要单独设 class */
      var tip = el("div", null, (bs && bs.length ? "云端 " + bs.length + " 块白板" : "云端还没有备份") +
        (when ? " · " + when : " · 点「刷新云端列表」查看"));
      tip.className = "hint";
      box.appendChild(tip);
      (bs || []).slice(0, 40).forEach(function (b) {
        var row = el("div", "row", "");
        var t = b.updated ? new Date(b.updated).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
        var bb = el("button", null, (b.name || b.id) + (t ? "  ·  " + t : ""));
        bb.style.flex = "1 1 100%"; bb.style.textAlign = "left";
        bb.onclick = function () {
          setMsg("恢复「" + (b.name || b.id) + "」…");
          ioGet(rootDir() + "/boards/" + encodeURIComponent(b.id) + ".json")
            .then(function (r) { if (r.status >= 400) throw new Error("HTTP " + r.status); return r.text; })
            .then(function (t2) {
              var r = merge({ boards: [{ id: b.id, updated: b.updated || 0, json: t2 }] });
              afterRestore();
              setMsg("已恢复「" + (b.name || b.id) + "」" +
                (r.updated ? "（已用云端版本替换本地较旧的一份）" : r.added ? "（新增）" : "（本地已经是新版，未覆盖）"));
            })
            .catch(function (e) { setMsg("恢复失败：" + e.message); });
        };
        row.appendChild(bb); box.appendChild(row);
      });
    }
    /* 打开面板：只画本机那份，一个请求都不发 */
    (function paintCached() {
      var c = loadList();
      if (c) paintList(c.boards || [], c.at);
      else paintList([], 0);
    })();

    var r3 = el("div", "row");
    var bImp = el("button", null, "从这台电脑导入");
    var file = el("input"); file.type = "file"; file.accept = ".json,application/json"; file.style.display = "none";
    bImp.onclick = function () { file.click(); };
    file.onchange = function () {
      var f = file.files && file.files[0]; if (!f) return;
      setMsg("导入 " + f.name + " …");
      importLocal(f).then(function (r) { setMsg("已导入：新增 " + r.added + " 块，更新 " + r.updated + " 块"); })
        .catch(function (e) { setMsg("导入失败：" + e.message); });
      file.value = "";
    };
    r3.appendChild(bImp); p.appendChild(r3); p.appendChild(file);
    p.appendChild(msg);

    /* ── 交互 ── */
    var curCh = cfg.channel === "dav" ? "dav" : "pan";
    var lastRisk = "";
    function showRisk(m) {
      lastRisk = String(m || "");
      riskMsg.textContent = lastRisk || "123 要求先做一次身份验证";
      riskBox.style.display = "";
    }
    function hideRisk() { lastRisk = ""; riskBox.style.display = "none"; }
    function syncCh() {
      bPan.className = curCh === "pan" ? "on" : "";
      bDav.className = curCh === "dav" ? "on" : "";
      secPan.style.display = curCh === "pan" ? "" : "none";
      secDav.style.display = curCh === "dav" ? "" : "none";
      var signed = !!cfg.token;
      if (!fAcc.value && cfg.user) fAcc.value = cfg.user;
      who.style.display = signed ? "" : "none";
      lbAcc.style.display = signed ? "none" : "";
      lbPwd.style.display = signed ? "none" : "";
      fAcc.style.display = signed ? "none" : "";
      fPwd.style.display = signed ? "none" : "";
      bLogin.style.display = signed ? "none" : "";
      bOut.style.display = signed ? "" : "none";
      if (signed) {
        who.textContent = (cfg.nick ? "已登录：" + cfg.nick : "已登录 123 云盘") +
          (cfg.spaceTotal ? " · 已用 " + fmtSize(cfg.spaceUsed) + " / " + fmtSize(cfg.spaceTotal) : "");
      }
    }
    bPan.onclick = function () { curCh = "pan"; syncCh(); };
    bDav.onclick = function () { curCh = "dav"; syncCh(); };
    bLogin.onclick = function () {
      var acc = (fAcc.value || "").trim(), pwd = fPwd.value || "";
      if (!acc || !pwd) return setMsg("填手机号和密码");
      setMsg("登录中…");
      panSignIn(acc, pwd).then(function (r) {
        cfg.user = acc; saveCfg();
        /* 令牌拿到了，但业务接口仍被风控 → 一样算「需要验证」，不能报成功让人接着去点上传 */
        if (!r.ok && r.risk) { setMsg("123 已经认了密码，但这次请求被安全校验挡下"); showRisk(r.err); syncCh(); return; }
        hideRisk();
        setMsg(r.ok ? "登录成功" + (r.nick ? "：" + r.nick : "") : "登录成功，但读取账号信息失败：" + r.err);
        if (r.ok) fPwd.value = "";
        syncCh();
      }).catch(function (e) {
        /* 风控和密码错必须分开说：前者重打密码一百次也没用 */
        if (e && e.risk) { showRisk(e.message); setMsg("被 123 风控拦下了，需要先验证一次"); return; }
        setMsg("登录失败：" + e.message);
      });
    };
    bOut.onclick = function () { panSignOut(); hideRisk(); setMsg("已退出（云端文件不受影响）"); syncCh(); };
    syncCh();

    x.onclick = function () { p.classList.remove("show"); };
    document.body.appendChild(p);
    return p;
  }

  function topButton() {
    var more = document.querySelector("#btn-app-more");
    if (!more || document.querySelector("#wb-cloud-btn")) return;
    var btn = document.createElement("button");
    btn.className = "icon-btn tb-round"; btn.id = "wb-cloud-btn"; btn.title = "云盘同步";
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="19" height="19" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 18h9.5a3.5 3.5 0 0 0 .4-6.98A5.5 5.5 0 0 0 6.4 9.6 3.7 3.7 0 0 0 7 18Z"/></svg>';
    more.parentNode.insertBefore(btn, more);
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      var p = document.querySelector("#wbcloud-p") || buildPanel();
      p.classList.toggle("show");
    });
    document.addEventListener("pointerdown", function (e) {
      var p = document.querySelector("#wbcloud-p");
      if (!p || !p.classList.contains("show")) return;
      if (p.contains(e.target) || e.target.closest("#wb-cloud-btn")) return;
      p.classList.remove("show");
    }, true);
  }

  /* 画廊右上角的云图标原来绑的是桌面版 clOpenPanel（网页版里会 toast「需要桌面版」）。
     这里在捕获阶段先把它拦下来，改成打开网页版自己的面板。 */
  function hookGallery() {
    var g = document.querySelector("#gal-cloud-btn");
    if (!g || g.dataset.wbCloudHooked) return;
    g.dataset.wbCloudHooked = "1";
    g.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopImmediatePropagation();
      var p = document.querySelector("#wbcloud-p") || buildPanel();
      p.classList.add("show");
    }, true);
  }

  function boot() { topButton(); hookGallery(); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();

  window.__wbCloud = {
    cfg: function () { return { channel: cfg.channel, dir: cfg.dir, url: cfg.url, user: cfg.user, signed: !!cfg.token, nick: cfg.nick }; },
    build: buildPayload, upload: upload, list: listFiles, restore: restore,
    login: panSignIn, logout: panSignOut, probe: panProbe,
    /* set() 给探针用：直接改配置，免得点一堆输入框 */
    set: function (o) { for (var k in o) if (k in cfg) cfg[k] = o[k]; panCacheClear(); saveCfg(); },
    download: downloadLocal, importFile: importLocal,
    riskOf: riskOf,
    risk: function () {
      var b = document.querySelector("#wbcloud-p .risk");
      var m = document.querySelector("#wbcloud-p .risk-m");
      return { shown: !!b && b.style.display !== "none", text: m ? m.textContent : "",
        btns: Array.prototype.map.call(document.querySelectorAll("#wbcloud-p .risk button"), function (x) { return x.textContent; }) };
    },
    openPanel: function () { (document.querySelector("#wbcloud-p") || buildPanel()).classList.add("show"); }
  };
})();
