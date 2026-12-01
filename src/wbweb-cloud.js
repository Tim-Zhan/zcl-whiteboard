/* ══════════════ 网页版云盘同步（123 云盘 / 任意 WebDAV）══════════════
   桌面版的云盘走主进程（`clBridge()` → main.js → Node 的 http），浏览器没有那一层。
   这里用 fetch 直连 WebDAV，但**必须过一层转发**：PROPFIND/PUT 的预检几乎没有任何
   WebDAV 服务端放行，浏览器一律 CORS 拦死。转发由本项目自己的 Cloudflare Worker 提供
   （`/dav?u=<编码后的绝对地址>`，见 collab/cf/worker.js 的 davProxy）。

   与桌面版兼容的东西只有一件，也是唯一必须兼容的：**备份载荷格式**
       { app:"zcl-whiteboard", v:1, savedAt, boards:[{id,name,updated,json}] }
   `json` 是 `JSON.stringify(board, serReplacer)` —— 跟 backupNow() 一模一样，
   所以在网页版传上去的文件，桌面版恢复得了；反之亦然。

   面板是网页版自己的（不碰桌面那两个 modal）：顶栏加一个云图标，点开是浮层。
   ⚠ 凭据只存在 localStorage（本机），经自己的 worker 转发，不落第三方。 */
(function () {
  "use strict";
  var html = document.documentElement;
  if (!html.classList.contains("wb-web")) return;

  var KEY = "wbcloud.v1";
  /* 目录名与桌面版的 CLOUD_DIR 一致 —— 这是「三端互通」的全部秘密：
     两端指向同一个云端文件夹，才会看到同一批白板。
     老用户 localStorage 里存的是 /ZCLWhiteboard（网页版旧目录），保留不动，
     restore 里对「没有 manifest」的情况有旧格式回退。 */
  var cfg = { url: "", user: "", pass: "", dir: "ZCL-Whiteboard-Backup", proxy: "", proxyKey: "" };
  try { var saved = JSON.parse(localStorage.getItem(KEY) || "{}"); for (var k in saved) if (k in cfg) cfg[k] = saved[k]; } catch (e) { }
  function saveCfg() { try { localStorage.setItem(KEY, JSON.stringify(cfg)); } catch (e) { } }

  function toastMsg(m) { try { if (typeof toast === "function") return toast(m); } catch (e) { } console.log("[cloud] " + m); }

  /* 进度输出：upload/restore 是模块级函数，但状态行在面板里（面板可能还没建）。
     用「谁建面板谁接管」的写法：没面板时静默吞掉，桌面端/探针调用也不会报错。 */
  var msgSink = null;
  function setMsg(m) { if (msgSink) { try { msgSink(m); } catch (e) { } } }

  /* ── WebDAV 调用 ───────────────────────────────────────────────── */
  /* ── 请求构造：直连 or 经 worker 转发 ───────────────────────────
     经转发时**必须是「POST + 查询串」**：Cloudflare 边缘会把 OPTIONS 预检自己答掉
     （实测返回 allow-methods: GET,POST,OPTIONS），PROPFIND/PUT 的预检永远过不去。
     POST + text/plain 是简单请求，不触发预检 ⇒ 真实方法放 m=、凭据放 a=、depth 放 d=。 */
  function b64(s) { return btoa(unescape(encodeURIComponent(s))); }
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

  /* ══════ 1.4.173：改成与桌面版**同构**的云端目录 ══════
     之前网页版存的是单个 `wb-YYYYMMDD-HHmm.json` 全量包，桌面版根本不认 ——
     「三端互通」是假的（用户直接反馈「和桌面版安卓版完全不一样」）。
     桌面版的真实结构（见 main.js 的 CLOUD_DIR 注释）：
       <webdav 根>/ZCL-Whiteboard-Backup/
         manifest.json        索引：boards:[{id,name,updated,bytes,...}]
         boards/<id>.json     每块板一个文件（内容 = JSON.stringify(board, serReplacer)）
         thumbs/<id>.jpg      缩略图（网页版不生成，桌面版下次备份会补）
     照抄这套之后：网页版推上去的板，桌面版刷新画廊就能看见；反之亦然。
     `manifest.json` 里的条目字段与桌面版对齐（id/name/updated/bytes），
     多出来的字段（cat/thumb/dev）网页版原样保留、不覆盖 —— 那是桌面端写的，删了就丢信息。 */
  var ROOT_DEFAULT = "ZCL-Whiteboard-Backup";

  function rootDir() { return String(cfg.dir || ROOT_DEFAULT).replace(/^\/+|\/+$/g, "") || ROOT_DEFAULT; }

  function mkd(path) {
    /* MKCOL 的返回值不能统一判 2xx：已存在时 RFC 4918 规定 405，部分服务端给 301/204。
       只要不是 401/403/5xx 都算「目录可用」，真正的失败会在后面的 PUT 上暴露。 */
    return dav("MKCOL", path).then(function (r) { return r.status; })
      .catch(function () { return 0; });
  }

  function getJson(path) {
    return dav("GET", path).then(function (r) {
      if (r.status === 404) return null;
      if (r.status === 401 || r.status === 403) throw new Error("账号或应用密码不对（HTTP " + r.status + "）");
      if (r.status >= 400) throw new Error("读取 " + path + " 失败 HTTP " + r.status);
      return r.text().then(function (t) {
        try { return JSON.parse(t); } catch (e) { return null; }
      });
    });
  }

  /* 列目录：PROPFIND depth:1，只取以 .json 结尾的 href（不引第三方解析器） */
  function listFiles() {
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
     为什么串行而不是 Promise.all：123 的 WebDAV 对并发 PUT 会回 429，
     而且串行才能给出「3/12」这种进度 —— 大板子上传到一半没反馈，用户会以为卡死。 */
  function upload() {
    if (!cfg.url) return Promise.reject(new Error("先填服务器地址（点上面的「用 123 云盘」可以一键填）"));
    var payload;
    try { payload = buildPayload(); } catch (e) { return Promise.reject(e); }
    var root = rootDir();
    if (!payload.boards.length) return Promise.reject(new Error("本机还没有白板（先画一笔再上传）"));
    setMsg("准备目录…");
    return mkd(root)
      .then(function () { return mkd(root + "/boards"); })
      .then(function () { return getJson(root + "/manifest.json"); })
      .then(function (remote) {
        var remoteMap = {};
        if (remote && remote.boards) remote.boards.forEach(function (b) { if (b && b.id) remoteMap[String(b.id)] = b; });
        var list = [], errs = [];
        function step(i) {
          if (i >= payload.boards.length) return Promise.resolve();
          var rec = payload.boards[i];
          setMsg("上传 " + (i + 1) + "/" + payload.boards.length + "：" + (rec.name || rec.id));
          return dav("PUT", root + "/boards/" + encodeURIComponent(rec.id) + ".json", rec.json,
            { "content-type": "application/json" })
            .then(function (r) {
              if (r.status >= 400) { errs.push((rec.name || rec.id) + " HTTP " + r.status); return; }
              var old = remoteMap[String(rec.id)] || {};
              /* 先铺远端旧条目，再用本地字段覆盖 —— 桌面端写的 cat/thumb/dev 不会因为
                 网页版这次上传而被抹掉（否则桌面上分类和缩略图会突然变空） */
              list.push(Object.assign({}, old, { id: rec.id, name: rec.name, updated: rec.updated, bytes: rec.json.length }));
            })
            .catch(function (e) { errs.push((rec.name || rec.id) + " " + (e && e.message || e)); })
            .then(function () { return step(i + 1); });
        }
        return step(0).then(function () {
          var localIds = {};
          list.forEach(function (b) { localIds[String(b.id)] = 1; });
          /* 远端有、本机没有的条目必须原样保留：新机器上一块板都没有时，
             若把索引写成空数组，云端文件就成孤儿 —— 画廊里表现为「白板全消失」。 */
          Object.keys(remoteMap).forEach(function (k) { if (!localIds[k]) list.push(remoteMap[k]); });
          var man = { app: "zcl-whiteboard", kind: "cloud-backup", version: 1,
            savedAt: Date.now(), count: list.length, boards: list };
          setMsg("写索引…");
          return dav("PUT", root + "/manifest.json", JSON.stringify(man), { "content-type": "application/json" })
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

  /* 恢复：读 manifest → 逐块下 boards/<id>.json。
     ⚠ 必须先判「manifest 在不在」：1.4.172 及之前网页版存的是单文件全量包，
       老用户的云端没有 manifest，直接 404 会让人以为「云端的东西没了」。
       所以 404 时回退到「找最新的 wb-*.json」那条老路，两种格式都能恢复。 */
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
        return dav("GET", root + "/boards/" + encodeURIComponent(b.id) + ".json")
          .then(function (r) {
            if (r.status >= 400) { fails.push(b.name || b.id); return; }
            return r.text().then(function (t) {
              try {
                var o = JSON.parse(t);
                if (o && o.id) got.push({ id: o.id, updated: o.updated || b.updated || 0, json: t });
              } catch (e) { fails.push(b.name || b.id); }
            });
          })
          .catch(function () { fails.push(b.name || b.id); })
          .then(function () { return step(i + 1); });
      }
      return step(0).then(function () {
        var r = merge({ boards: got });
        if (typeof persistBoardsIdb === "function") persistBoardsIdb();
        if (typeof renderBoards === "function") renderBoards(false);
        return { added: r.added, updated: r.updated, fails: fails, total: boards.length };
      });
    });
  }

  function restoreFile(root, name) {
    return dav("GET", root + "/" + name)
      .then(function (r) { if (r.status >= 400) throw new Error("下载失败 HTTP " + r.status); return r.json(); })
      .then(function (payload) {
        if (!payload || !payload.boards) throw new Error("不是白板备份文件");
        var r = merge(payload);
        if (typeof persistBoardsIdb === "function") persistBoardsIdb();
        if (typeof renderBoards === "function") renderBoards(false);
        return r;
      });
  }

  /* 老格式回退：目录里找 wb-*.json，按文件名（含时间戳）取最新那份 */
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
      if (typeof persistBoardsIdb === "function") persistBoardsIdb();
      if (typeof renderBoards === "function") renderBoards(false);
      return r;
    });
  }

  /* ── 面板 ─────────────────────────────────────────────────────── */
  var PANEL_CSS = [
    "#wbcloud-p{position:fixed;right:16px;top:64px;z-index:90;width:306px;max-width:calc(100vw - 24px);",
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
    "#wbcloud-p .msg{min-height:16px;margin-top:8px;font-size:11.5px;opacity:.8;word-break:break-all}",
    "#wbcloud-p .x{cursor:pointer;opacity:.6;padding:0 4px}"
  ].join("");

  function el(tag, css, txt) { var e = document.createElement(tag); if (css) e.style.cssText = css; if (txt != null) e.textContent = txt; return e; }

  function buildPanel() {
    var st = document.createElement("style"); st.textContent = PANEL_CSS; document.head.appendChild(st);

    var p = el("div", null); p.id = "wbcloud-p";
    var h = el("h3", null, "云盘同步（网页版）");
    var x = el("span", "x", "✕"); x.title = "关闭"; h.appendChild(x); p.appendChild(h);

    var msg = el("div", "msg", "");
    msgSink = function (m) { msg.textContent = m; };

    p.appendChild(el("div", "msg", "与桌面版 / 安卓版共用同一个云端目录，三端看到同一批白板"));

    /* 一键填 123：这两格是全流程里唯一「不知道该填什么」的地方，所以给个按钮。
       123 的 WebDAV 是官方开放协议（工具中心 → 第三方挂载 → WebDAV 授权管理），
       生成一次应用密码就能长期用，跟桌面版那个登录窗口拿的是同一份凭据。 */
    var r0 = el("div", "row");
    var b123 = el("button", null, "用 123 云盘");
    b123.onclick = function () {
      cfg.url = "https://webdav.123pan.com/webdav";
      cfg.dir = ROOT_DEFAULT;
      var u = $("#wbcloud-url"), d = $("#wbcloud-dir");
      if (u) u.value = cfg.url;
      if (d) d.value = cfg.dir;
      saveCfg();
      setMsg("地址已填好。账号填手机号；密码要用「应用密码」—— 123 网页版左下角 工具中心 → 第三方挂载 → WebDAV 授权管理 → 添加应用（选读写）→ 生成");
    };
    r0.appendChild(b123); p.appendChild(r0);

    [["url", "WebDAV 服务器", "https://webdav.123pan.com/webdav"], ["user", "账号（123 用手机号）", ""],
     ["pass", "应用密码（不是登录密码）", ""],
     ["dir", "云端目录（与桌面版同名才能互通）", "ZCL-Whiteboard-Backup"],
     ["proxy", "转发地址（留空=直连）", "https://…workers.dev/dav"],
       ["proxyKey", "转发口令（worker 设了 DAV_KEY 才填）", ""]].forEach(function (f) {
      p.appendChild(el("label", null, f[1]));
      var i = el("input"); i.id = "wbcloud-" + f[0]; i.value = cfg[f[0]] || ""; i.placeholder = f[2];
      if (f[0] === "pass") i.type = "password";
      i.addEventListener("change", function () { cfg[f[0]] = i.value.trim(); saveCfg(); });
      p.appendChild(i);
    });

    var r1 = el("div", "row");
    var bSave = el("button", null, "保存账号"); bSave.onclick = function () {
      cfg.url = $("#wbcloud-url").value.trim(); cfg.user = $("#wbcloud-user").value.trim();
      cfg.pass = $("#wbcloud-pass").value.trim(); cfg.dir = $("#wbcloud-dir").value.trim() || ROOT_DEFAULT;
      cfg.proxy = $("#wbcloud-proxy").value.trim(); cfg.proxyKey = $("#wbcloud-proxyKey").value.trim(); saveCfg(); setMsg("已记住（只存本机）");
    };
    var bUp = el("button", null, "上传到云盘"); bUp.onclick = function () {
      setMsg("上传中…");
      upload().then(function (r) {
        setMsg("已上传 " + r.up + " 块，云端共 " + r.total + " 块" +
          (r.errs && r.errs.length ? "；失败 " + r.errs.length + " 块：" + r.errs[0] : "（桌面版刷新画廊即可看到）"));
      })
        .catch(function (e) { setMsg("失败：" + e.message); });
    };
    r1.appendChild(bSave); r1.appendChild(bUp); p.appendChild(r1);

    var r2 = el("div", "row");
    /* 「看云端备份」= 读 manifest 列出云端每一块板（不是列文件名）：
       桌面版推上来的板也能在这里看见并单独拉下来 —— 这才是互通的样子。
       单块恢复而不是整包覆盖，是为了避免「只想找回昨天那块，结果把今天的也覆盖了」。 */
    var bList = el("button", null, "看云端备份"); bList.onclick = function () {
      setMsg("读取云端…");
      getJson(rootDir() + "/manifest.json").then(function (man) {
        var box = $("#wbcloud-list"); if (box) box.innerHTML = "";
        var bs = (man && man.boards) || [];
        if (!bs.length) return setMsg("云端还没有备份（第一次用请点「上传到云盘」）");
        setMsg("云端共 " + bs.length + " 块");
        bs.slice(0, 40).forEach(function (b) {
          var row = el("div", "row", "");
          var t = b.updated ? new Date(b.updated).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "";
          var bb = el("button", null, (b.name || b.id) + (t ? "  ·  " + t : ""));
          bb.style.flex = "1 1 100%"; bb.style.textAlign = "left";
          bb.onclick = function () {
            setMsg("恢复「" + (b.name || b.id) + "」…");
            dav("GET", rootDir() + "/boards/" + encodeURIComponent(b.id) + ".json")
              .then(function (r) { if (r.status >= 400) throw new Error("HTTP " + r.status); return r.text(); })
              .then(function (t2) {
                var r = merge({ boards: [{ id: b.id, updated: b.updated || 0, json: t2 }] });
                if (typeof persistBoardsIdb === "function") persistBoardsIdb();
                if (typeof renderBoards === "function") renderBoards(false);
                setMsg("已恢复「" + (b.name || b.id) + "」" +
                  (r.updated ? "（覆盖了本机较旧的一份）" : r.added ? "（新增）" : "（本机已是新版，未覆盖）"));
              })
              .catch(function (e) { setMsg("恢复失败：" + e.message); });
          };
          row.appendChild(bb); if (box) box.appendChild(row);
        });
      }).catch(function (e) { setMsg("失败：" + e.message); });
    };
    var bLocal = el("button", null, "导出到本机"); bLocal.onclick = function () {
      try { downloadLocal(); setMsg("已导出（同样的 .json，桌面版也能导入）"); } catch (e) { setMsg("导出失败：" + e.message); }
    };
    r2.appendChild(bList); r2.appendChild(bLocal); p.appendChild(r2);

    var listBox = el("div"); listBox.id = "wbcloud-list"; p.appendChild(listBox);

    var r3 = el("div", "row");
    var bImp = el("button", null, "从本机导入");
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
    /* 点外面关掉 */
    document.addEventListener("pointerdown", function (e) {
      var p = document.querySelector("#wbcloud-p");
      if (!p || !p.classList.contains("show")) return;
      if (p.contains(e.target) || e.target.closest("#wb-cloud-btn")) return;
      p.classList.remove("show");
    }, true);
  }

  /* 画廊右上角的云图标原来绑的是桌面版 clOpenPanel（网页版里会 toast"需要桌面版"）。
     这里在捕获阶段先把它拦下来，改成打开网页版自己的面板 —— 否则图标能点、点了没用。 */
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
    cfg: function () { return { url: cfg.url, user: cfg.user, dir: cfg.dir, proxy: cfg.proxy }; },
    build: buildPayload, upload: upload, list: listFiles, restore: restore,
    /* set() 给探针用：直接改配置，免得点一堆输入框 */
    set: function (o) { for (var k in o) if (k in cfg) cfg[k] = o[k]; saveCfg(); },
    download: downloadLocal, importFile: importLocal, openPanel: function () { (document.querySelector("#wbcloud-p") || buildPanel()).classList.add("show"); }
  };
})();
