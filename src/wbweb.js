/* ══════════════ 网页版增强层（只在 html.wb-web 下运行）══════════════
   与 wbweb.css 配对，只在 build/web 里被引用；桌面/安卓安装包不含此文件。
   三件事：
     ① 量工具栏高度 → 写 CSS 变量 --wb-tb-h（窄屏时笔工具栏要抬到它上面）
     ② 指针闲置 2.6s 自动隐藏工具栏，一动就回来；写字/拖东西/开面板时绝不隐
     ③ 能力探测：网页版没有 Electron 主进程，有些入口点了只会弹「需要桌面版」，
        与其留着骗人，不如直接拿掉
   调试：window.__wbWeb.caps() 看探测结果，window.__wbWeb.hidden 看被藏掉的元素。 */
(function () {
  "use strict";
  var html = document.documentElement;
  if (!html.classList.contains("wb-web")) return;   /* 桌面端直接退出，零副作用 */

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  /* ══════ ⓪ 首屏兜底收尾（1.4.175）══════
     pages.js 在 </head> 后面插了一个 `#wb-boot`（底色 + 一行「白板正在载入…」），
     它比真 splash 早得多（真 splash 要等文档下到 286KB）。
     这里只负责在真 splash 退场时把它删掉。
     ⚠ 判定必须是「见过 splash 之后再消失」：本脚本插在 </body> 前，
       执行时 splash 一定已经在 DOM 里；如果写成 `!sp 就收`，
       某些加载顺序下会先收掉、留下一片没有提示的空白。 */
  (function bootWatch() {
    var seen = false, t0 = Date.now();
    function done() {
      html.classList.add("wb-ready");
      var b = document.getElementById("wb-boot");
      if (b && b.parentNode) b.parentNode.removeChild(b);
    }
    var timer = setInterval(function () {
      var sp = document.getElementById("splash");
      if (sp) seen = true;
      var ready = (seen && !sp) || (sp && sp.classList.contains("sp-out")) || (Date.now() - t0 > 25000);
      if (!ready) return;
      clearInterval(timer);
      setTimeout(done, 260);  /* 等 splash 的 200ms 淡出 */
    }, 120);
  })();

  /* 窄屏判据只此一处：CSS 里 ② 的媒体查询和这里必须逐字一致，
     否则 --wb-tb-h 会按「不是窄屏」量成 0，笔工具栏直接掉到屏幕外。
     1.4.173 加的第二条（手机横屏）就是为这条一致性服务的。 */
  var MQ_NARROW = window.matchMedia("(max-width: 820px), (pointer: coarse) and (orientation: landscape) and (max-height: 520px)");
  var MQ_COARSE = window.matchMedia("(pointer: coarse)");
  var MQ_STANDALONE = window.matchMedia("(display-mode: standalone)");

  /* ══════ ① 工具栏高度 → CSS 变量 ══════
     窄屏下 #toolbar 变成底部横条，高度随换行数变化（40vh 上限内），
     笔工具栏要正好贴在它上方，所以必须实测而不是写死。 */
  var tbH = 0;
  function syncTbH() {
    var tb = $("#toolbar");
    if (!tb) return;
    var narrow = MQ_NARROW.matches;
    var h = narrow ? Math.round(tb.getBoundingClientRect().height) : 0;
    if (h === tbH) return;
    tbH = h;
    html.style.setProperty("--wb-tb-h", h + "px");
  }
  function watchToolbar() {
    var tb = $("#toolbar");
    if (!tb || typeof ResizeObserver !== "function") return;
    new ResizeObserver(syncTbH).observe(tb);
    syncTbH();
  }

  /* ══════ ② 闲置自动隐藏 ══════
     「忙」的判定必须保守：写字、拖对象、开任何面板时不许隐。
     判断不了内部 dragMode，就用 pointerdown/up 近似 + 面板可见性兜底。 */
  var IDLE_MS = 2600;
  var idleTimer = null;
  var pointerDown = false;

  function panelOpen() {
    /* 任意 .show 的浮层/弹窗可见 ⇒ 别隐（用户正在里面点东西） */
    var pops = $$("#pop-ink, #settings-rail, #modal-export, #modal-cloud, #cnav-pop, #calc-pop, .modal.show");
    for (var i = 0; i < pops.length; i++) {
      var el = pops[i];
      if (el.classList.contains("show")) return true;
      var cs = getComputedStyle(el);
      if (cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity) > 0.5 &&
          el.getBoundingClientRect().width > 0 && el.id !== "pop-ink") return true;
    }
    var pen = $("#toolbar-pen");
    if (pen && pen.style.display && pen.style.display !== "none") return true;
    return false;
  }

  function wake() {
    document.body.classList.remove("tb-idle");
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(function () {
      if (pointerDown || panelOpen()) { wake(); return; }
      document.body.classList.add("tb-idle");
    }, IDLE_MS);
  }

  function markBusy(on) {
    pointerDown = !!on;
    document.body.classList.toggle("tb-busy", !!on);
    if (on) { document.body.classList.remove("tb-idle"); if (idleTimer) clearTimeout(idleTimer); }
    else wake();
  }

  /* 任何输入都算「人在」：鼠标移动、滚轮、按键、触摸、笔 */
  ["pointermove", "pointerdown", "wheel", "keydown", "touchstart"].forEach(function (t) {
    window.addEventListener(t, function () { if (!pointerDown) wake(); }, { passive: true });
  });
  window.addEventListener("pointerdown", function () { markBusy(true); }, { passive: true, capture: true });
  ["pointerup", "pointercancel"].forEach(function (t) {
    window.addEventListener(t, function () { markBusy(false); }, { passive: true, capture: true });
  });
  /* 指针停在工具栏上（想点按钮）就别隐 */
  var tb = $("#toolbar");
  if (tb) {
    tb.addEventListener("pointerenter", function () { document.body.classList.remove("tb-idle"); }, { passive: true });
    tb.addEventListener("pointerleave", function () { wake(); }, { passive: true });
  }

  /* ══════ ③ 能力探测 + 藏掉死入口 ══════
     判据一律用「调用那个桥看返回」，不猜 UA：
       clBridge()/bkBridgeOk() 是页面里的现成函数，桌面端返回桥对象、浏览器返回 null/false。 */
  var caps = {
    /* 桌面 / 安卓是 clBridge（主进程 / 原生 HTTP）；网页版是自己那套 WebDAV（wbweb-cloud.js，
       暴露 window.__wbCloud）。两个都没有才算"没有云盘能力"。 */
    cloud: function () {
      try { if (window.clBridge()) return true; } catch (e) { }
      return !!window.__wbCloud;
    },
    backup: function () { try { return !!window.bkBridgeOk(); } catch (e) { return false; } },
    pdf: function () { return !!window.pdfBridge; },
    ocr: function () { return !!(window.ocrBridge && window.ocrBridge.recognize); },
    wechat: function () { return !!(window.wechatBridge && window.wechatBridge.shareImage); },
    update: function () { return !!window.updBridge; },
    /* 计算器是 node 子进程（main.js 里 spawn，见规则 36），浏览器里根本起不来 */
    calc: function () { return false; },
    /* 函数绘制器在桌面是**第二窗口**（main.js 开 BrowserWindow 载 plot.html），
       浏览器没有第二窗口这回事 ⇒ 点开只会 toast「绘制器组件未就绪」。
       1.4.175：按钮以前一直留着，点了没反应，用户反复点只能以为卡住了。
       判据用 open() 而不是对象是否存在 —— 安卓那份 plotBridge 是 iframe 版，
       同一份 wbweb.js 只在网页版跑，这里 false 即隐藏。 */
    plot: function () { return !!(window.plotBridge && window.plotBridge.open); }
  };

  /* 每一项：能力为假时，把这些选择器 / 文本特征藏掉。
     选择器都带 id，改版时会静默失效（不会误伤），所以失效了也安全。 */
  var RULES = [
    { cap: "cloud", sels: ["#gal-cloud-btn"], label: /云端|云盘/ },
    { cap: "calc", sels: ["#calc-bar", "#calc-btn"], label: /^计算器/ },
    /* 1.4.175：函数绘制器（#plot-bar + 设置里的「函数绘制器按钮」开关）
       在浏览器里没有对应实现，一律藏掉，别留一个点了没反应的按钮 */
    { cap: "plot", sels: ["#plot-bar", "#plot-btn"], label: /函数绘制器/ },
    { cap: "update", sels: [], label: /检查更新/ },
    { cap: "ocr", sels: [], label: /离线\s*OCR|识别引擎/ }
  ];

  var hiddenLog = [];

  function hideEl(el, why) {
    if (!el || el.classList.contains("wb-hide")) return;
    el.classList.add("wb-hide");
    hiddenLog.push(why + " → " + (el.id || el.textContent.trim().slice(0, 12)));
  }

  function hideByLabel(re) {
    /* 只扫「按钮/菜单项/设置项」这类可点元素，避免把说明文字也藏掉 */
    $$("button, .sr-item, .sr-title, .icon-btn, [role=menuitem]").forEach(function (el) {
      if (el.classList.contains("wb-hide")) return;
      if (el.querySelector("button, .sr-item")) return;          /* 容器不算，避免整块消失 */
      var t = (el.textContent || "").trim();
      if (t && t.length < 24 && re.test(t)) hideEl(el, "label " + re.source);
    });
  }

  function applyCaps() {
    RULES.forEach(function (r) {
      var ok = false;
      try { ok = !!caps[r.cap](); } catch (e) { ok = false; }
      if (ok) return;
      r.sels.forEach(function (s) { $$(s).forEach(function (el) { hideEl(el, r.cap); }); });
      if (r.label) hideByLabel(r.label);
    });

    /* 导出弹窗里的 PDF / 微信分享：没有对应桥就藏掉按钮，但保留「导出 PNG」
       （网页版导出 PNG 是纯前端 canvas，能用 —— 这是它跟桌面版唯一的等价能力） */
    var exp = $("#modal-export");
    if (exp) {
      var wantPdf = caps.pdf(), wantWx = caps.wechat();
      $$("button, .seg button, [data-fmt]", exp).forEach(function (b) {
        var t = (b.textContent || "").trim();
        if (!wantPdf && /PDF/i.test(t)) hideEl(b, "export-pdf");
        if (!wantWx && /微信/.test(t)) hideEl(b, "export-wechat");
      });
    }

    /* 设置面板里「计算器按钮」「函数绘制器按钮」两行：能力没了，开关留着只会让人
       打开后满地找按钮。连同紧跟那一行说明一起藏（.row 与 .hint 是兄弟节点，
       1.4.175 之前只藏了按钮本身，设置项一直露着）。 */
    [["calc", "#set-calcbtn"], ["plot", "#set-plotbtn"]].forEach(function (pair) {
      var ok = false;
      try { ok = !!caps[pair[0]](); } catch (e) { ok = false; }
      if (ok) return;
      var inp = $(pair[1]);
      if (!inp || !inp.closest) return;
      var row = inp.closest(".row");
      if (row) hideEl(row, pair[0] + "-switch");
      var hint = row && row.nextElementSibling;
      if (hint && hint.classList && hint.classList.contains("hint")) hideEl(hint, pair[0] + "-switch-hint");
    });
  }

  /* 设置面板/导出弹窗都是点开才渲染内容 ⇒ 打开时再跑一遍 */
  function reapplySoon() { setTimeout(applyCaps, 60); }
  ["#btn-gal-settings", "#btn-app-more", "#sr-close", "#zoom-bar", "#t-add", "#t-image"]
    .forEach(function (s) { var el = $(s); if (el) el.addEventListener("click", reapplySoon, true); });
  ["#settings-rail", "#modal-export"].forEach(function (s) {
    var el = $(s);
    if (el && typeof MutationObserver === "function") {
      new MutationObserver(function () { reapplySoon(); }).observe(el, { attributes: true, attributeFilter: ["class"] });
    }
  });

  /* ══════ ④ 浮层夹紧：窄屏别飞出屏幕 ══════
     笔色面板 #pop-ink 是固定宽度的浮层，JS 按按钮位置摆它；在 414px 宽的屏上
     它会整块飞出右边界（实测截图：色盘被裁掉一半，用户根本点不到右列颜色）。
     这里不跟 CSS 打架（它是 scale + left/top 一起算的），只在显示后把矩形夹回视口。 */
  var popOff = new WeakMap();
  function clampPop(el) {
    if (!el) return;
    var cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || +cs.opacity < 0.05) return;
    var r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;                  /* 还没布局，交给下一轮 */
    /* 比视口还宽就缩放（414/360 屏上原尺寸 600px，怎么平移都放不下）：
       从当前 --ink-k 按比例缩，缩完这一轮直接返回，下一轮再重新量位置 */
    var maxW = innerWidth - 16, maxH = innerHeight - 16;
    if (r.width > maxW || r.height > maxH) {
      var k = parseFloat(getComputedStyle(el).getPropertyValue("--ink-k")) || 1;
      var f = Math.min(maxW / r.width, maxH / r.height, 1);
      if (f < 0.995) {
        el.style.setProperty("--ink-k", Math.max(0.34, k * f).toFixed(3));
        return;
      }
    }
    var m = 8, dx = 0, dy = 0;
    if (r.right > innerWidth - m) dx = innerWidth - m - r.right;
    if (r.left + dx < m) dx = m - r.left;
    if (r.bottom > innerHeight - m) dy = innerHeight - m - r.bottom;
    if (r.top + dy < m) dy = m - r.top;
    if (!dx && !dy) return;
    var cur = popOff.get(el) || { x: 0, y: 0 };
    cur.x += dx; cur.y += dy; popOff.set(el, cur);
    /* 用 translate 而不是改 left/top：原值可能是 calc()/%/auto，改成固定值会丢上下文 */
    el.style.translate = cur.x + "px " + cur.y + "px";
  }
  /* ⚠ 这个函数会被 resize / 旋转屏幕反复调用，而 MutationObserver 必须只挂一次：
     原实现每次 new 一个并 observe，转几次屏就积累十几个观察者，每个都跑四轮
     clampPop —— 表现为旋转后浮层抖一下（累进的 translate 被叠加多次）。 */
  var popWatched = typeof WeakSet === "function" ? new WeakSet() : null;
  function watchPops() {
    ["#pop-ink", "#pop-ink2", "#calc-pop", "#cnav-pop"].forEach(function (sel) {
      var el = $(sel);
      if (!el) return;
      var run = function () {
        /* 浮层是「先显示、后摆位」的：只跑一次会量到 0 尺寸或旧位置，
           所以按 0/60/180/400ms 连量四轮，每一轮只补当前差值（累进）。 */
        [0, 60, 180, 400].forEach(function (t) {
          setTimeout(function () { requestAnimationFrame(function () { clampPop(el); }); }, t);
        });
      };
      if (typeof MutationObserver === "function" && (!popWatched || !popWatched.has(el))) {
        if (popWatched) popWatched.add(el);
        new MutationObserver(function () { run(); }).observe(el, { attributes: true, attributeFilter: ["class", "style"] });
      }
      run();
    });
  }

  /* ══════ ⑤ 触摸设备 / iPad 运行层（1.4.173）══════
     CSS 靠三个类分流：wb-touch（手指/笔）、wb-ios（Safari 内核）、wb-standalone（从主屏幕启动）。
     这里负责判定与维护，外加三件 CSS 做不到的事：拦页面缩放手势、申请存储持久化、软键盘避让。

     判定原则：**能力优先于 UA**。iPadOS 13 起 Safari 默认发桌面版 UA
     （`Mozilla/5.0 (Macintosh; Intel Mac OS X …) Safari/605.1.15`），
     光认 UA 会把 iPad 当成 Mac，一行触屏样式都不生效 —— 这是最容易踩的坑。 */

  function isTouch() {
    /* 粗指针 + 有点数 ⇒ 触屏。
       ⚠ 不能只看 maxTouchPoints：Windows 触屏本（Surface）主指针是精确鼠标，
         给它套 44px 按钮只会把工具栏撑胖、把画布挤窄，属于误伤。
         所以要求 pointer:coarse 同时成立。 */
    if (MQ_COARSE.matches && navigator.maxTouchPoints > 0) return true;
    /* 老 iPad（iOS 12 及更早）的 matchMedia 不认 pointer 媒体特性，用触摸事件兜底 */
    return "ontouchstart" in window && /iPad|iPhone|iPod/.test(navigator.userAgent || "");
  }

  function isIOS() {
    var ua = navigator.userAgent || "";
    if (/iPad|iPhone|iPod/.test(ua)) return true;
    /* 桌面版 UA 的 iPad：报 Macintosh，但 Mac 笔记本/台式机的 maxTouchPoints 恒为 0。
       阈值取 >0 而不是 >1：真 iPad 报 5，而模拟器/部分浏览器只报 1 ——
       用 >1 会把「UA 是桌面版、只报 1 个触点」的 iPad 漏掉（判据里就是这么红的）。 */
    return /Macintosh/.test(ua) && navigator.maxTouchPoints > 0;
  }

  function isStandalone() {
    /* iOS 用独有属性 navigator.standalone；其它浏览器看 display-mode */
    if (window.navigator.standalone) return true;
    try { return MQ_STANDALONE.matches; } catch (e) { return false; }
  }

  function syncEnvClass() {
    html.classList.toggle("wb-touch", isTouch());
    html.classList.toggle("wb-ios", isIOS());
    html.classList.toggle("wb-standalone", isStandalone());
    html.classList.toggle("wb-narrow", MQ_NARROW.matches);
  }

  /* Safari 的双指缩放走 gesture* 事件，而且**无视 touch-action**：
     白板里双指是「平移 + 缩放画布」，页面自己也跟着缩，两者叠加的结果是
     笔迹越画越偏（坐标系被放大过）。必须在冒泡阶段就拦住。
     只拦 gesture*，不碰 touch*：画布的触摸处理在主脚本里，抢了会连双指平移一起废掉。 */
  ["gesturestart", "gesturechange", "gestureend"].forEach(function (t) {
    document.addEventListener(t, function (e) { e.preventDefault(); }, { passive: false });
  });

  /* 存储持久化：Safari 的 ITP 会把「7 天没访问」的站点脚本存储（IndexedDB/localStorage）
     整个清掉 —— 表现是「板子全没了」。加到主屏幕的 PWA 本来豁免，但用标签页打开时要自己申请。
     不弹窗、失败不打扰：这只是尽量争取，失败后行为与以前完全一样。 */
  if (navigator.storage && navigator.storage.persist) {
    try {
      navigator.storage.persisted().then(function (ok) {
        if (!ok) navigator.storage.persist().catch(function () { });
      }).catch(function () { });
    } catch (e) { }
  }

  /* 软键盘避让：iPad 横屏时键盘吃掉近一半屏幕，而整个页面是 overflow:hidden 的固定布局，
     浏览器不会替你滚动 ⇒ 输入框被压在键盘底下，看不见自己输的是什么。
     用 visualViewport 算出被遮住多少，把聚焦元素往上推（只推，不滚页面，避免和画布平移打架）。 */
  (function kbAvoid() {
    var vv = window.visualViewport;
    if (!vv) return;                     /* 不支持就完全不介入，行为同旧版 */
    var el = null;
    function restore() { if (el) { el.style.translate = ""; el = null; } }
    function fix() {
      var ae = document.activeElement;
      var editable = ae && (/^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) || ae.isContentEditable);
      /* 键盘真的弹起了才算：地址栏收缩/工具栏自动隐藏也会让 innerHeight 变化，但幅度小 */
      if (!editable || (window.innerHeight - vv.height) < 120) return restore();
      var r = ae.getBoundingClientRect();
      var visBottom = vv.height + vv.offsetTop - 12;
      if (r.bottom <= visBottom) return restore();
      var dy = Math.min(r.bottom - visBottom, 260);   /* 最多推 260px，再推会把输入框顶出屏幕顶 */
      if (el && el !== ae) el.style.translate = "";
      el = ae;
      ae.style.translate = "0 " + (-dy) + "px";
    }
    vv.addEventListener("resize", fix);
    vv.addEventListener("scroll", fix);
    document.addEventListener("focusout", restore, true);
  })();

  /* ══════ 启动 ══════ */
  function boot() {
    syncEnvClass();                    /* 类先上，CSS 才有得挂 —— 晚一步会闪一帧默认布局 */
    watchToolbar();
    watchPops();
    window.addEventListener("resize", function () { syncEnvClass(); syncTbH(); wake(); watchPops(); }, { passive: true });
    window.addEventListener("orientationchange", function () {
      /* iOS 的 orientationchange 早于新视口生效，隔一拍再量，否则量到的是旧尺寸 */
      setTimeout(function () { syncEnvClass(); syncTbH(); watchPops(); }, 260);
    }, { passive: true });
    /* 媒体查询自身变化（拖窗、外接屏、真机旋转）也要跟：resize 不一定同步触发 */
    if (MQ_NARROW.addEventListener) MQ_NARROW.addEventListener("change", function () { syncEnvClass(); syncTbH(); });
    applyCaps();
    wake();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();

  window.__wbWeb = {
    caps: function () { var o = {}; Object.keys(caps).forEach(function (k) { try { o[k] = !!caps[k](); } catch (e) { o[k] = false; } }); return o; },
    hidden: function () { return hiddenLog.slice(); },
    /* 1.4.173：iPad 适配的判定结果，判据脚本直接读这个，不重复实现一遍逻辑 */
    env: function () {
      return { touch: isTouch(), ios: isIOS(), standalone: isStandalone(), narrow: MQ_NARROW.matches,
        cls: (html.className.match(/wb-(touch|ios|standalone|narrow)/g) || []) };
    },
    reapply: applyCaps,
    idleNow: function () { document.body.classList.add("tb-idle"); },
    wake: wake
  };
})();
