// 站内自定义事件埋点：search / nav-click / cross-product / outbound / search-miss
// 统一事件委托，不改动文档内容。各站 static/ 各放一份，经 docusaurus.config.js scripts 引入。
// search-miss：Algolia DocSearch 空结果用 MutationObserver（.DocSearch-NoResults）捕获；
// 本地搜索的空结果需 swizzle 搜索组件（见 doc-analytics-ops §3.8），不在此脚本。
(function () {
  "use strict";

  var INTERNAL_DOMAIN = "developer.d-robotics.cc";

  function track(name, data) {
    if (typeof window.umami !== "undefined" && typeof window.umami.track === "function") {
      window.umami.track(name, data);
    }
  }

  // 空结果要稳定这么久才判 miss：DocSearch 在结果返回前先渲染 NoResults，
  // 国内实测 Algolia 中位 0.93s、最慢 2.1s，原先 300ms 判一次会把「还没回来」记成「没搜到」。
  var MISS_SETTLE_MS = 2500;

  var CJK_RE = /[一-鿿]/;
  var ALNUM_RE = /^[a-zA-Z0-9]+$/;

  // 不是一次完成的查询：空词、输入法拼音中间态（shao'lu / xiang'j）、
  // 纯字母数字且短于 3 字符（s / vi）。中文两个字就是完整词（相机 / 烧录），不按长度砍。
  function isNoiseQuery(query) {
    var q = String(query || "").trim();
    if (!q) return true;
    if (/['‘’]/.test(q)) return true;
    if (!CJK_RE.test(q) && q.length < 3 && ALNUM_RE.test(q)) return true;
    return false;
  }

  // 输入法组字期间输入框里是拼音，不是用户要搜的词，不上报。
  var composing = false;
  document.addEventListener("compositionstart", function () { composing = true; }, true);
  document.addEventListener("compositionend", function () { composing = false; }, true);

  // 产品 baseUrl 前缀（跨产品跳转判断用）。新增产品线在此补一行。
  // 含暂未装埋点脚本的仓（xburn/magicbox/rdk_studio/robogo），仅作跳转目标（to）识别。
  var PRODUCTS = [
    { key: "rdk_s", path: "rdk_s_doc" },
    { key: "rdk_x", path: "rdk_x_doc" },
    { key: "doc_center", path: "rdk_doc_center" },
    { key: "model_zoo", path: "model_zoo_doc" },
    { key: "tros", path: "tros_doc" },
    { key: "xburn", path: "xburn_doc" },
    { key: "magicbox", path: "magicbox_doc" },
    { key: "rdk_studio", path: "rdk_studio_doc" },
    { key: "robogo", path: "robogo_doc" },
    { key: "accessories_audio_kit", path: "accessories_audio_kit_doc" },
    // 补全首页其余卡片对应仓（应用案例 / OE 算法工具链 / 芯片 SDK / 配件 BMI088+双目）。
    // 否则首页点这些卡片 cross-product 的 to 匹配不到 → 点击量记 0（假数据，误导首页卡片排序）。
    { key: "accessories_bmi088", path: "accessories_bmi088_doc" },
    { key: "accessories_stereo_camera", path: "accessories_stereo_camera_doc" },
    { key: "case", path: "case_doc" },
    { key: "x5_cases", path: "x5_cases_doc" },
    { key: "oe_s", path: "oe_s_doc" },
    { key: "oe_x3", path: "oe_x3_doc" },
    { key: "oe_x5", path: "oe_x5_doc" },
    { key: "oe_llm_s600", path: "oe_llm_s600_doc" },
    { key: "oe_llm_s100p", path: "oe_llm_s100p_doc" },
    // x5_sdk 两个版本路径同 key（to=x5_sdk 不分版本，首页排序到卡片级够用）
    { key: "x5_sdk", path: "x5_sdk_doc_latest" },
    { key: "x5_sdk", path: "x5_sdk_doc" },
  ];

  function productOf(pathname) {
    var pn = pathname || "";
    // 无尾斜杠的根路径（/rdk_x_doc）先补成 /rdk_x_doc/，否则前缀匹配会漏报
    if (pn !== "/" && pn.charAt(pn.length - 1) !== "/") pn += "/";
    for (var i = 0; i < PRODUCTS.length; i++) {
      var prefix = "/" + PRODUCTS[i].path + "/";
      if (pn === prefix || pn.indexOf(prefix) === 0) {
        return PRODUCTS[i];
      }
    }
    return null;
  }

  function productOfHref(href) {
    return productOf(href.replace(/^https?:\/\/[^/]+/i, "")); // 去域名只留路径
  }

  // 站外链接：绝对 URL 且域名非本站（developer.d-robotics.cc 及其子域）。
  // 相对路径 / 锚点 / 非 http(s)（mailto:/tel:/javascript:）不算；图床 <img> 非 <a>、天然不触发。
  function outboundHost(href) {
    if (!/^https?:\/\//i.test(href)) return null;
    var host;
    try { host = new URL(href).hostname; } catch (err) { return null; }
    if (!host) return null;
    if (host === INTERNAL_DOMAIN || host.endsWith("." + INTERNAL_DOMAIN)) return null;
    return host;
  }

  // 1) search：搜索框即输即搜、无 submit，debounce 后只上报稳态词。
  // - 本地搜索（docusaurus-search-local）输入框：input.navbar__search-input
  // - Algolia DocSearch 弹层输入框：.DocSearch-Input
  // 门户首页搜索框是 role="searchbox"（跨站意图），同样报 search、带 scope:"portal"。
  function bindSearch(inputSelector, scope) {
    var timer = null;
    document.addEventListener("input", function (e) {
      var el = e.target;
      if (!el || !el.matches || !el.matches(inputSelector)) return;
      clearTimeout(timer);
      timer = setTimeout(function () {
        // 停顿时仍在组字（拼音没上屏）不上报；上屏后 compositionend 会触发新的 input
        if (composing) return;
        var q = (el.value || "").trim();
        if (isNoiseQuery(q)) return;
        var data = { query: q };
        if (scope) data.scope = scope;
        track("search", data);
      }, 800);
    }, true);
  }
  bindSearch("input.navbar__search-input", null);
  bindSearch(".DocSearch-Input", null);
  bindSearch('input[role="searchbox"]', "portal");

  // 2) 点击委托：cross-product 优先，其次 outbound，再 nav-click
  document.addEventListener("click", function (e) {
    var a = e.target && e.target.closest ? e.target.closest("a") : null;
    if (!a) return;
    var href = a.getAttribute("href") || "";

    var cur = productOf(location.pathname);
    var tgt = productOfHref(href);
    if (cur && tgt && cur.key !== tgt.key) {
      track("cross-product", { from: cur.key, to: tgt.key, url: href });
      return;
    }

    var host = outboundHost(href);
    if (host) {
      track("outbound", { url: href, domain: host });
    }

    if (a.closest(".navbar")) {
      track("nav-click", { url: href, label: (a.textContent || "").trim().slice(0, 50) });
    }
  });

  // 3) search-miss：Algolia DocSearch 空结果。弹层出现 .DocSearch-NoResults 时按当前 query 上报，同词去重。
  function bindDocSearchMiss() {
    if (typeof MutationObserver === "undefined") return;
    var lastMissQuery = null;
    var pendingQuery = "";
    var pendingAt = 0;
    var timer = null;
    function currentQuery() {
      var input = document.querySelector(".DocSearch-Input");
      return input ? (input.value || "").trim() : "";
    }
    function flush() {
      if (!document.querySelector(".DocSearch-NoResults")) {
        lastMissQuery = null; // 空结果屏消失（有结果或关闭弹层），允许下次同词再报
        pendingQuery = "";
        return;
      }
      var q = currentQuery();
      if (!q || isNoiseQuery(q)) { pendingQuery = ""; return; }
      if (pendingQuery !== q) {
        // 第一次看到「这个词 + 空结果」，先等结果回来再判定
        pendingQuery = q;
        pendingAt = Date.now();
        clearTimeout(timer);
        timer = setTimeout(flush, MISS_SETTLE_MS + 50);
        return;
      }
      if (Date.now() - pendingAt < MISS_SETTLE_MS) {
        clearTimeout(timer);
        timer = setTimeout(flush, MISS_SETTLE_MS - (Date.now() - pendingAt) + 50);
        return;
      }
      if (q === lastMissQuery) return;
      lastMissQuery = q;
      track("search-miss", { query: q });
    }
    var observer = new MutationObserver(function () {
      clearTimeout(timer);
      timer = setTimeout(flush, 150);
    });
    // documentElement 在 <head> 阶段即已存在；document.body 在 async 脚本早跑时可能为 null，observe(null) 会抛错导致 observer 永不建立。
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
  bindDocSearchMiss();
})();
