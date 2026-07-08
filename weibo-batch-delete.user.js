// ==UserScript==
// @name         微博批量删除助手（自用）
// @namespace    local/weibo-cleaner
// @version      1.0.0
// @description  在 weibo.cn 上批量删除自己发布的微博，支持：全部删除 / 按时间段 / 按关键词或类型 / 手动勾选
// @author       flyflyfish
// @match        https://weibo.cn/*
// @match        https://weibo.cn
// @grant        none
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';

  /* ============================================================
   * 配置区（按需调整）
   * ============================================================ */
  const CONFIG = {
    // 单条删除之间的延迟范围（毫秒），随机抖动避免规律性请求
    // 保守档：每条 0.8-1.5s
    minDelay: 800,
    maxDelay: 1500,
    // 每删除 batchChunkSize 条后插入一次长休息，休息时长随机 [longRestMinMs, longRestMaxMs]
    batchChunkSize: 50,
    longRestMinMs: 30000,
    longRestMaxMs: 60000,
    // 触发风控（403/401）后等待的时长（毫秒），到时自动重试
    // 实测频控为 10 分钟内最多删除 90 条；触发后等满 10 分钟滑动窗口即恢复，留 1-2 分钟余量取 12 分钟
    retryAfterRiskControlMs: 12 * 60 * 1000,
    // 单次任务最多处理多少条，避免一次性把账号弄异常；0 表示不限
    hardLimit: 0,
    // 翻页时最大页数兜底
    maxPages: 500
  };

  /* ============================================================
   * 全局状态
   * ============================================================ */
  const state = {
    running: false,        // 是否在执行批量任务
    stopRequested: false,  // 是否请求停止
    mode: null,            // 'all' | 'time' | 'filter' | 'manual'
    filter: {
      startTime: null,     // ISO 字符串，仅删除 >= startTime 的微博（含）
      endTime: null,       // ISO 字符串，仅删除 <= endTime 的微博（含）
      keywords: [],        // 正文包含任一关键词则命中
      onlyRetweet: false,  // 仅删除转发
      onlyOriginal: false, // 仅删除原创
      onlyWithPic: false   // 仅删除带图微博
    },
    deletedCount: 0,
    failedCount: 0,
    consecutiveFails: 0,
    skippedCount: 0,
    scannedCount: 0,
    currentPage: 1,
    retryAt: null          // 风控触发后自动重试的时间戳；非空表示正在等待恢复
  };

  /* ============================================================
   * 工具函数
   * ============================================================ */

  // 简易 sleep，配合 stopRequested 可以快速中断
  function sleep(ms) {
    return new Promise((resolve) => {
      const tick = 50;
      let waited = 0;
      const t = setInterval(() => {
        if (state.stopRequested || waited >= ms) {
          clearInterval(t);
          resolve();
          return;
        }
        waited += tick;
      }, tick);
    });
  }

  function randDelay() {
    const lo = CONFIG.minDelay;
    const hi = CONFIG.maxDelay;
    return lo + Math.floor(Math.random() * (hi - lo));
  }

  // 长休时间随机化，避免规律性
  function randLongRest() {
    const lo = CONFIG.longRestMinMs;
    const hi = CONFIG.longRestMaxMs;
    return lo + Math.floor(Math.random() * (hi - lo));
  }

  function logMsg(msg, level = 'info') {
    const ta = document.getElementById('wbd-log');
    if (!ta) {
      console.log('[微博删除]', msg);
      return;
    }
    const time = new Date().toLocaleTimeString();
    const prefix = level === 'error' ? '[错误]' : level === 'warn' ? '[警告]' : '[信息]';
    ta.value = `${time} ${prefix} ${msg}\n` + ta.value;
    if (ta.value.length > 20000) ta.value = ta.value.slice(0, 20000);
  }

  function updateStats() {
    const set = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = String(val);
    };
    set('wbd-stat-deleted', state.deletedCount);
    set('wbd-stat-failed', state.failedCount);
    set('wbd-stat-skipped', state.skippedCount);
    set('wbd-stat-scanned', state.scannedCount);
    set('wbd-stat-page', state.currentPage);
  }

  /* ============================================================
   * DOM 解析：从当前页面提取微博列表
   * weibo.cn 的微博卡片大致是 <div class="c" id="M_BC_{mid}"> ... </div>
   * ============================================================ */

  function parseMblogNode(node) {
    // 微博 id：节点 id 形如 M_L1D7thT33（weibo.cn 实际格式）
    const idAttr = node.getAttribute('id') || '';
    let mid = null;
    const m = idAttr.match(/^M_(.+)$/);
    if (m) mid = m[1];

    // 整段文本（用于关键词匹配）
    const text = node.innerText || node.textContent || '';

    // 时间：weibo.cn 在 <span class="ct"> 里，形如 "2021-11-15 19:58:54 来自..."
    let timeStr = '';
    const ct = node.querySelector('span.ct');
    if (ct) timeStr = ct.textContent.trim();

    // 是否转发：weibo.cn 上转发微博正文里有 "转发了" 或 "转发理由"
    const isRetweet = /原文转发|转发了|转发理由/.test(text);

    // 是否带图：weibo.cn 配图 <img src="...sinaimg.cn/...">
    // 排除头像（width/height <= 50）和表情图（width:1em 内联样式）
    const imgs = Array.from(node.querySelectorAll('img'));
    const hasPic = imgs.some((img) => {
      const src = img.getAttribute('src') || '';
      const w = parseInt(img.getAttribute('width') || '0', 10);
      const h = parseInt(img.getAttribute('height') || '0', 10);
      const style = img.getAttribute('style') || '';
      const isEmoji = /width:\s*1em/i.test(style);
      const isAvatar = (w > 0 && w <= 50) || (h > 0 && h <= 50);
      return /sinaimg|sina\.cn/.test(src) && !isAvatar && !isEmoji;
    });

    // 删除链接：直接从 DOM 里捞，避免硬编码 URL 格式
    // weibo.cn 的删除链接文本就是 "删除"
    let delUrl = null;
    const links = Array.from(node.querySelectorAll('a'));
    for (const a of links) {
      const txt = (a.textContent || '').trim();
      if (txt === '删除') {
        delUrl = a.getAttribute('href');
        break;
      }
    }
    // 没有删除链接的 div.c 不是微博（可能是分页等其他元素）
    if (!delUrl) return null;

    if (delUrl.startsWith('/')) {
      delUrl = 'https://weibo.cn' + delUrl;
    }

    // mid 兜底：从 delUrl 提取（形如 ?id=L1D7thT33）
    if (!mid) {
      const urlM = delUrl.match(/[?&]id=([^&]+)/);
      if (urlM) mid = decodeURIComponent(urlM[1]);
    }

    return {
      node,
      mid,
      text,
      timeStr,
      time: parseTime(timeStr),
      isRetweet,
      hasPic,
      delUrl
    };
  }

  // 把 weibo.cn 的时间字符串解析成时间戳（毫秒）
  // 形如："今天 12:34"、"昨天 12:34"、"7月6日 12:34"、"2024-7-6 12:34"
  function parseTime(s) {
    if (!s) return null;
    const now = new Date();
    const year = now.getFullYear();

    let m;
    // 今天/昨天
    if (/今天/.test(s)) {
      m = s.match(/(\d{1,2}):(\d{2})/);
      if (m) {
        return new Date(year, now.getMonth(), now.getDate(), +m[1], +m[2]).getTime();
      }
    }
    if (/昨天/.test(s)) {
      m = s.match(/(\d{1,2}):(\d{2})/);
      if (m) {
        const d = new Date(year, now.getMonth(), now.getDate(), +m[1], +m[2]);
        return d.getTime() - 24 * 3600 * 1000;
      }
    }
    // MM月DD日 HH:MM（无年份，按当前年份算）
    m = s.match(/(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})/);
    if (m) {
      const dt = new Date(year, +m[1] - 1, +m[2], +m[3], +m[4]);
      // 如果算出来的日期比现在还晚一个月以上，认为是去年的
      if (dt.getTime() > now.getTime() + 24 * 3600 * 1000) {
        dt.setFullYear(year - 1);
      }
      return dt.getTime();
    }
    // YYYY-MM-DD HH:MM
    m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})\s*(\d{1,2}):(\d{2})/);
    if (m) {
      return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
    }
    // 兜底
    const ts = Date.parse(s);
    return isNaN(ts) ? null : ts;
  }

  // 从当前页面提取所有微博节点
  function collectMblogsOnPage() {
    // weibo.cn 微博卡片在 <div class="c"> 里，但页面里也有非微博的 div.c（如分页容器）
    // parseMblogNode 通过是否含"删除"链接来过滤
    const nodes = document.querySelectorAll('div.c');
    const list = [];
    nodes.forEach((n) => {
      const parsed = parseMblogNode(n);
      if (parsed) list.push(parsed);
    });
    return list;
  }

  /* ============================================================
   * 过滤判断：根据当前 mode 和 filter 决定是否删除
   * ============================================================ */

  function shouldDelete(mblog) {
    if (state.mode === 'all') return true;
    if (state.mode === 'manual') {
      // 手动模式由"勾选"决定，runBatch 里直接读 checkbox 状态
      return true;
    }
    const f = state.filter;
    // 时间窗口
    if (f.startTime && mblog.time && mblog.time < f.startTime) return false;
    if (f.endTime && mblog.time && mblog.time > f.endTime) return false;
    // 关键词（任一命中即删除；为空表示不限制）
    if (f.keywords.length > 0) {
      const hit = f.keywords.some((kw) => kw && mblog.text.indexOf(kw) !== -1);
      if (!hit) return false;
    }
    // 类型
    if (f.onlyRetweet && !mblog.isRetweet) return false;
    if (f.onlyOriginal && mblog.isRetweet) return false;
    if (f.onlyWithPic && !mblog.hasPic) return false;
    return true;
  }

  /* ============================================================
   * 删除单条微博
   * weibo.cn 删除是两次 GET：
   *   1) GET 页面上的"删除"链接 → 服务端返回确认页 HTML
   *   2) 从确认页里解析出"确定删除"链接（带新 token），再 GET 一次 → 真删
   * 确认页可见文本："确定要删除该微博吗? 设为私密 仅自己可见 确定删除 取消"
   * 真删链接形如：/mblog/del?type=del&id=...&act=delc&rl=1&st=新token
   * ============================================================ */

  function looksLikeError(text) {
    return /出错|失败|频繁|异常|验证码|账号未登录|登录失效|权限不足|未登录|拒绝访问|403/.test(text);
  }

  // st 是 weibo.cn 的页面级 CSRF token，有时效。列表页一次性抓到的 st 放几十秒会过期，
  // 过期后 GET 删除链接会返回"操作失败"页（而不是确认页）。这里从当前 profile 页
  // 实时抓一个新鲜 st，用来重建删除 URL 重试。
  // 返回 st 字符串；失败返回 null。
  async function fetchFreshSt() {
    try {
      const resp = await fetch(location.href, { method: 'GET', credentials: 'include' });
      if (resp.status !== 200) return null;
      const html = await resp.text();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      // 页面上所有操作链接（删除/收藏/置顶等）共享同一个 st，随便找一个带 st= 的链接即可
      const links = Array.from(doc.querySelectorAll('a'));
      for (const a of links) {
        const href = a.getAttribute('href') || '';
        const m = href.match(/[?&]st=([0-9a-zA-Z]+)/);
        if (m) return m[1];
      }
      return null;
    } catch (e) {
      return null;
    }
  }

  // 把 URL 里的 st=xxx 替换成新的 st；若原本没有 st 参数则追加
  function replaceSt(url, newSt) {
    if (/[?&]st=/.test(url)) {
      return url.replace(/([?&]st=)[^&]*/, `$1${newSt}`);
    }
    return url + (url.indexOf('?') === -1 ? '?' : '&') + 'st=' + newSt;
  }

  // 判断步骤2响应是否是"删除成功页"。
  // 实测：删除成功后 weibo.cn 302 跳回 profile 列表页，特征：
  //   - resp.url（重定向后最终地址）匹配 /{uid}/profile
  //   - 页面是完整微博列表：含多条微博卡片（多个"删除"链接）
  // 失败页（如"操作失败"）是独立提示页：不跳转、无微博列表、只有一句提示。
  // 用"跳回列表页"这个结构特征判定，比对整页做错误关键词子串匹配可靠得多
  // （列表页里其他微博正文可能含"异常/失败"等词造成误报）。
  function isDeleteSuccessPage(resp, html) {
    // 主判据：重定向后的最终 URL 跳回了 profile 页
    const finalUrl = resp.url || '';
    if (/\/\d+\/profile/.test(finalUrl)) return true;
    // 兜底判据：页面里含 2 个以上"删除"链接 → 说明是完整微博列表页（成功后跳回的样子）
    // 失败提示页不会有微博列表
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const delLinks = Array.from(doc.querySelectorAll('a')).filter(
        (a) => (a.textContent || '').trim() === '删除'
      );
      if (delLinks.length >= 2) return true;
    } catch (e) {
      // 解析失败不影响主判据
    }
    return false;
  }

  // 单次删除尝试（两步 GET）。返回：
  //   { ok: true }                          删除成功
  //   { ok: false, fatal: true, reason }    403/401 风控，调用者应停止
  //   { ok: false, staleSt: true, reason }  疑似 st 过期，调用者可刷新 st 重试
  //   { ok: false, reason }                 其他失败
  async function attemptDelete(delUrl) {
    // 第一步：请求"删除"链接，拿确认页 HTML
    const resp1 = await fetch(delUrl, { method: 'GET', credentials: 'include' });
    // 403 / 401 = 风控触发，立即停止（不等 5 次失败）
    if (resp1.status === 403 || resp1.status === 401) {
      return { ok: false, reason: `步骤1 HTTP ${resp1.status}（风控）`, fatal: true };
    }
    if (resp1.status !== 200) {
      return { ok: false, reason: `步骤1 HTTP ${resp1.status}` };
    }
    const html1 = await resp1.text();
    // 步骤1返回错误页：最常见就是 st 过期导致的"操作失败"，标记 staleSt 让调用者刷新 st 重试
    if (looksLikeError(html1)) {
      return { ok: false, reason: '步骤1: ' + html1.slice(0, 80), staleSt: true };
    }

    // 第二步：从确认页里解析"确定删除"链接
    const doc = new DOMParser().parseFromString(html1, 'text/html');
    const confirmLink = Array.from(doc.querySelectorAll('a')).find((a) => {
      const t = (a.textContent || '').trim();
      // 文本精确匹配优先，正则兜底
      if (t === '确定删除' || t === '确认删除') return true;
      // 同时排除"取消"和"设为私密"
      if (/取消|私密/.test(t)) return false;
      return /确定.*删|确认.*删/.test(t);
    });
    // 没有确认链接，也可能是 st 过期（服务端没返回正常确认页），标记 staleSt 重试
    if (!confirmLink) {
      return { ok: false, reason: '确认页未找到"确定删除"链接', staleSt: true };
    }

    let realUrl = confirmLink.getAttribute('href') || '';
    if (!realUrl) {
      return { ok: false, reason: '确认页"确定删除"链接无 href' };
    }
    if (realUrl.startsWith('/')) {
      realUrl = 'https://weibo.cn' + realUrl;
    }

    // 第三步：GET 真删 URL（确认页里的 st 是新鲜的，正常不会过期）
    const resp2 = await fetch(realUrl, { method: 'GET', credentials: 'include' });
    if (resp2.status === 403 || resp2.status === 401) {
      return { ok: false, reason: `步骤2 HTTP ${resp2.status}（风控）`, fatal: true };
    }
    if (resp2.status !== 200) {
      return { ok: false, reason: `步骤2 HTTP ${resp2.status}` };
    }
    const html2 = await resp2.text();
    // 成功判定：删除成功后 weibo.cn 会 302 跳回 profile 列表页（fetch 默认跟随重定向，
    // resp2.url 是重定向后的最终地址，形如 /{uid}/profile?rand=xxx）。
    // 不能再用 looksLikeError 对整页做子串匹配——列表页里其他微博正文可能含"异常/失败"
    // 等词造成误报（实测："每一个人都会有一段异常艰难的时光"就会误命中"异常"）。
    if (isDeleteSuccessPage(resp2, html2)) {
      return { ok: true };
    }
    // 没跳回列表页：可能是真失败页（"操作失败"），或结构变化。返回失败但不标 fatal。
    return { ok: false, reason: '步骤2未跳回列表页: ' + html2.slice(0, 80) };
  }

  async function deleteOne(mblog) {
    try {
      let result = await attemptDelete(mblog.delUrl);
      // st 过期：实时抓一个新鲜 st，替换后重试一次
      if (result.staleSt && !state.stopRequested) {
        logMsg('检测到 st 可能过期，刷新后重试', 'warn');
        const freshSt = await fetchFreshSt();
        if (freshSt) {
          const retryUrl = replaceSt(mblog.delUrl, freshSt);
          result = await attemptDelete(retryUrl);
        } else {
          logMsg('刷新 st 失败（无法从当前页取到 st）', 'warn');
        }
      }
      return result;
    } catch (e) {
      return { ok: false, reason: String(e) };
    }
  }

  /* ============================================================
   * 翻页：在 weibo.cn 上跳到指定页
   * ============================================================ */

  function getCurrentPageNum() {
    const m = location.search.match(/[?&]page=(\d+)/);
    return m ? +m[1] : 1;
  }

  function getCurrentUid() {
    // 优先用 URL 里的 uid（真实格式：/{uid}/profile）
    let m = location.pathname.match(/^\/(\d+)\/profile/);
    if (m) return m[1];
    // 兜底：页面里"我的主页"链接（href 形如 /123/profile 或 /profile/123 都兼容）
    const link = document.querySelector('a[href*="/profile"]');
    if (link) {
      const href = link.getAttribute('href') || '';
      m = href.match(/\/(\d+)\/profile/) || href.match(/\/profile\/(\d+)/);
      if (m) return m[1];
    }
    return null;
  }

  async function gotoPage(uid, pageNum) {
    const url = `https://weibo.cn/${uid}/profile?page=${pageNum}`;
    state.currentPage = pageNum;
    updateStats();
    // 跳转前立即保存 currentPage，避免跳转后 tryResume 读到旧值
    saveStateToStorage();
    location.href = url;
    // 跳转后页面会刷新，下面的代码不会继续执行；任务通过持久化在内存里继续
  }

  /* ============================================================
   * 主循环：处理当前页 → 翻下一页
   * 因为 weibo.cn 每次删除/翻页都会整页刷新，所以批量逻辑是：
   *   - 每页只处理 1~2 条，删除后用 history.replaceState + 局部刷新
   *   - 或者：每删一条就 reload 当前页，删除后剩余的微博会刷新
   * ============================================================ */

  // 时间模式专用：微博在 profile 页按发帖时间降序排列（新→旧）。
  // 若本页"最新"的一条微博都已早于 startTime（时间范围下限），
  // 那么后续页只会更旧，不可能再有落在范围内的微博，任务可提前结束，
  // 避免无意义地一直往后翻页。
  // 只在设了 startTime 时生效：只设 endTime（上限）时越翻越旧仍符合条件，不能提前停。
  function isPastTimeRange(mblogs) {
    if (state.mode !== 'time') return false;
    const start = state.filter.startTime;
    if (!start) return false;
    // 取本页所有可解析时间里的最大值（即最新的一条）
    let maxTime = null;
    for (const m of mblogs) {
      if (m.time && (maxTime === null || m.time > maxTime)) maxTime = m.time;
    }
    // 全页都没有可解析的时间 → 无法判断，保守起见继续翻页
    if (maxTime === null) return false;
    return maxTime < start;
  }

  // 处理当前页：批量删除匹配的微博。返回状态码：
  //   'deleted' : 有删除发生，调用者应 reload 让列表更新
  //   'empty'   : 当前页没有需要删除的，调用者应翻页
  //   'done'    : 时间模式下已翻过范围，后续页更旧不可能命中，任务应结束
  //   'paused'  : 触发风控，已设置 retryAt，调用者应等待自动重试
  //   'stopped' : 任务被停止
  async function processCurrentPage() {
    if (state.stopRequested) return 'stopped';

    const mblogs = collectMblogsOnPage();
    if (mblogs.length === 0) {
      logMsg('当前页没有任何微博，已翻到末页，任务结束', 'warn');
      return 'done';
    }

    // 时间模式：本页最新的微博都已早于 startTime，后续页只会更旧，提前结束
    if (isPastTimeRange(mblogs)) {
      logMsg('已翻过时间范围下限，后续微博均更旧，任务结束', 'warn');
      return 'done';
    }

    // 收集本页所有需要删除的
    const targets = [];
    for (const m of mblogs) {
      state.scannedCount++;
      if (shouldDelete(m)) targets.push(m);
      else state.skippedCount++;
    }
    updateStats();

    if (targets.length === 0) {
      logMsg(`第 ${state.currentPage} 页没有需要删除的微博`);
      return 'empty';
    }

    logMsg(`第 ${state.currentPage} 页：本页 ${mblogs.length} 条，命中 ${targets.length} 条`);

    const deletedBefore = state.deletedCount;
    for (const target of targets) {
      if (state.stopRequested) break;

      logMsg(`删除 mid=${target.mid}（时间：${target.timeStr || '未知'}）`);
      const result = await deleteOne(target);
      if (result.ok) {
        state.deletedCount++;
        state.consecutiveFails = 0;
      } else {
        state.failedCount++;
        state.consecutiveFails++;
        logMsg(`删除失败：${result.reason}`, 'warn');
        // 风控（403/401）：设置 retryAt，等 CONFIG.retryAfterRiskControlMs 后自动重试
        if (result.fatal) {
          state.retryAt = Date.now() + CONFIG.retryAfterRiskControlMs;
          logMsg(`触发风控（${result.reason}），暂停 ${Math.round(CONFIG.retryAfterRiskControlMs / 60000)} 分钟后自动重试`, 'error');
          saveStateToStorage();
          break;
        }
        if (state.consecutiveFails >= 5) {
          logMsg('连续失败 5 次，自动停止任务，请检查账号状态', 'error');
          state.stopRequested = true;
          break;
        }
      }
      updateStats();

      if (CONFIG.hardLimit > 0 && state.deletedCount >= CONFIG.hardLimit) {
        logMsg(`已达到单次任务上限 ${CONFIG.hardLimit}，停止`, 'warn');
        state.stopRequested = true;
        break;
      }

      if (state.deletedCount % CONFIG.batchChunkSize === 0) {
        const rest = randLongRest();
        logMsg(`已删 ${state.deletedCount} 条，随机休息 ${Math.round(rest / 1000)}s`);
        await sleep(rest);
      } else {
        await sleep(randDelay());
      }
    }

    if (state.retryAt) return 'paused';
    if (state.stopRequested) return 'stopped';
    return state.deletedCount > deletedBefore ? 'deleted' : 'empty';
  }

  /* ============================================================
   * 任务持久化：因为每删一条都会刷新页面，状态需要存到 localStorage
   * ============================================================ */

  const STORAGE_KEY = 'wbd_state_v1';

  function saveStateToStorage() {
    const minimal = {
      running: state.running,
      stopRequested: state.stopRequested,
      mode: state.mode,
      filter: state.filter,
      deletedCount: state.deletedCount,
      failedCount: state.failedCount,
      consecutiveFails: state.consecutiveFails,
      skippedCount: state.skippedCount,
      scannedCount: state.scannedCount,
      currentPage: state.currentPage,
      retryAt: state.retryAt,
      savedAt: Date.now()
    };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(minimal));
    } catch (e) {
      console.warn('保存状态失败', e);
    }
  }

  function loadStateFromStorage() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch (e) {
      return null;
    }
  }

  function clearStoredState() {
    localStorage.removeItem(STORAGE_KEY);
  }

  /* ============================================================
   * 自动恢复：脚本启动时，如果上次任务还在跑，继续执行
   * ============================================================ */

  function tryResume() {
    const saved = loadStateFromStorage();
    if (!saved || !saved.running) return;

    // 24 小时前的任务直接作废
    if (Date.now() - (saved.savedAt || 0) > 24 * 3600 * 1000) {
      clearStoredState();
      return;
    }

    if (saved.stopRequested) {
      clearStoredState();
      return;
    }

    logMsg(`检测到上次未完成任务（已删 ${saved.deletedCount} 条），继续执行`, 'warn');
    Object.assign(state, saved);
    // 以 URL 为单一真相源重读当前页，避免 storage 里的 currentPage 与实际不同步
    // （否则 next = currentPage + 1 会算错，导致"翻页"跳到同一页）
    state.currentPage = getCurrentPageNum();
    updateStats();
    setPanelRunningState(state.running);

    // 风控等待中：进入倒计时，时间到了再 runResumeLoop
    if (state.retryAt && state.retryAt > Date.now()) {
      waitAndResume(state.retryAt);
      return;
    }
    // retryAt 已过期（比如关浏览器超过 20 分钟才回来）：清掉标记，正常继续
    if (state.retryAt) {
      state.retryAt = null;
      saveStateToStorage();
    }

    // 异步继续
    setTimeout(() => {
      runResumeLoop().catch((e) => logMsg('恢复失败：' + e, 'error'));
    }, 1500);
  }

  // 风控等待：倒计时显示，到时自动重启 runResumeLoop
  // 用 setInterval 每秒更新面板；浏览器对后台标签页的 timer 会被节流到 1 分钟一次，
  // 但只要标签页不关，到点一定会触发
  function waitAndResume(targetTime) {
    const countdownEl = document.getElementById('wbd-retry-countdown');
    const tick = () => {
      const now = Date.now();
      if (state.stopRequested) {
        state.retryAt = null;
        if (countdownEl) countdownEl.textContent = '';
        finishTask();
        return;
      }
      if (now >= targetTime) {
        // 时间到，清标记继续
        if (countdownEl) countdownEl.textContent = '';
        state.retryAt = null;
        saveStateToStorage();
        logMsg('风控等待结束，恢复任务', 'warn');
        runResumeLoop().catch((e) => logMsg('恢复失败：' + e, 'error'));
        return;
      }
      const remainSec = Math.ceil((targetTime - now) / 1000);
      const min = Math.floor(remainSec / 60);
      const sec = remainSec % 60;
      if (countdownEl) {
        countdownEl.textContent = `风控恢复倒计时：${min}分${String(sec).padStart(2, '0')}秒`;
        countdownEl.style.color = '#d9534f';
      }
    };
    tick();
    const timer = setInterval(tick, 1000);
    // 把 timer 挂到 state 上，方便停止任务时清除
    state._retryTimer = timer;
  }

  // 恢复时的主循环（首次启动也复用）
  async function runResumeLoop() {
    const result = await processCurrentPage();

    if (result === 'stopped') {
      finishTask();
      return;
    }
    if (result === 'paused') {
      // 风控触发，进入倒计时等待
      waitAndResume(state.retryAt);
      return;
    }
    if (result === 'done') {
      // 时间模式已翻过范围下限，后续页更旧不可能命中，直接结束
      finishTask();
      return;
    }
    if (result === 'deleted') {
      // 当前页有删除，reload 让微博列表更新（后面页的微博会补上来）
      saveStateToStorage();
      logMsg(`第 ${state.currentPage} 页批处理完成（累计已删 ${state.deletedCount}），刷新页面继续`);
      location.reload();
      return;
    }

    // result === 'empty'：当前页没要删的，翻下一页
    if (state.stopRequested) {
      finishTask();
      return;
    }
    const uid = getCurrentUid();
    if (!uid) {
      logMsg('无法识别当前用户 uid，任务终止', 'error');
      finishTask();
      return;
    }
    const next = state.currentPage + 1;
    if (next > CONFIG.maxPages) {
      logMsg(`已达最大页数 ${CONFIG.maxPages}，停止`);
      finishTask();
      return;
    }
    saveStateToStorage();
    logMsg(`翻到第 ${next} 页`);
    gotoPage(uid, next);
  }

  /* ============================================================
   * 首次启动任务
   * ============================================================ */

  function startTask(mode, filter) {
    if (state.running) {
      logMsg('已有任务在跑', 'warn');
      return;
    }

    // 手动模式单独处理：不走持久化恢复，不自动循环
    if (mode === 'manual') {
      state.mode = 'manual';
      ensureCheckboxesInjected();
      logMsg('手动模式：在每条微博前勾选，然后点"删除已勾选"');
      return;
    }

    state.running = true;
    state.stopRequested = false;
    state.mode = mode;
    state.filter = Object.assign({}, filter);
    state.deletedCount = 0;
    state.failedCount = 0;
    state.skippedCount = 0;
    state.scannedCount = 0;
    state.currentPage = getCurrentPageNum();
    updateStats();
    saveStateToStorage();

    logMsg(`任务开始：模式=${mode}`);
    setPanelRunningState(true);
    // 自动模式：交给 runResumeLoop 统一调度（它内部会调 processCurrentPage）
    setTimeout(() => {
      runResumeLoop().catch((e) => logMsg('任务异常：' + e, 'error'));
    }, 500);
  }

  function clearRetryTimer() {
    if (state._retryTimer) {
      clearInterval(state._retryTimer);
      state._retryTimer = null;
    }
    const countdownEl = document.getElementById('wbd-retry-countdown');
    if (countdownEl) countdownEl.textContent = '';
  }

  function finishTask() {
    clearRetryTimer();
    state.running = false;
    state.stopRequested = false;
    state.retryAt = null;
    clearStoredState();
    setPanelRunningState(false);
    logMsg(`任务结束：删除 ${state.deletedCount} 条，失败 ${state.failedCount} 条，跳过 ${state.skippedCount} 条`);
  }

  function stopTask() {
    state.stopRequested = true;
    clearRetryTimer();
    state.retryAt = null;
    saveStateToStorage();
    logMsg('收到停止请求，将在当前请求完成后退出');
    setPanelRunningState(false);
  }

  /* ============================================================
   * 手动勾选模式：给每条微博插入一个复选框
   * ============================================================ */

  function ensureCheckboxesInjected() {
    const mblogs = collectMblogsOnPage();
    mblogs.forEach((m) => {
      const cb = m.node.querySelector('.wbd-cb');
      if (cb) return;
      const label = document.createElement('label');
      label.className = 'wbd-cb';
      label.style.cssText = 'display:block;padding:4px;background:#fff3cd;font-size:12px;';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.dataset.mid = m.mid || '';
      label.appendChild(input);
      label.appendChild(document.createTextNode(' 删除此条'));
      m.node.insertBefore(label, m.node.firstChild);
    });
  }

  // 手动模式下批量删除已勾选项
  async function deleteCheckedManual() {
    const mblogs = collectMblogsOnPage();
    const targets = mblogs.filter((m) => {
      const cb = m.node.querySelector('.wbd-cb input');
      return cb && cb.checked;
    });
    if (targets.length === 0) {
      logMsg('没有勾选任何微博');
      return;
    }
    logMsg(`开始删除已勾选 ${targets.length} 条`);
    state.running = true;
    state.mode = 'manual';
    setPanelRunningState(true);
    for (const t of targets) {
      if (state.stopRequested) break;
      logMsg(`删除 mid=${t.mid}`);
      const r = await deleteOne(t);
      if (r.ok) state.deletedCount++;
      else {
        state.failedCount++;
        logMsg(`删除失败：${r.reason}`, 'warn');
      }
      updateStats();
      await sleep(randDelay());
    }
    state.running = false;
    setPanelRunningState(false);
    logMsg('手动删除完成，刷新页面查看结果');
    saveStateToStorage();
    setTimeout(() => location.reload(), 1500);
  }

  /* ============================================================
   * UI：控制面板
   * ============================================================ */

  function buildPanel() {
    if (document.getElementById('wbd-panel')) return;

    const wrap = document.createElement('div');
    wrap.id = 'wbd-panel';
    wrap.style.cssText = [
      'position:fixed',
      'right:12px',
      'top:12px',
      'width:320px',
      'max-height:90vh',
      'overflow:auto',
      'background:#fff',
      'border:1px solid #ff8200',
      'border-radius:6px',
      'box-shadow:0 2px 12px rgba(0,0,0,.15)',
      'z-index:99999',
      'font-size:12px',
      'color:#333',
      'padding:10px',
      'font-family:sans-serif'
    ].join(';');

    wrap.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
        <strong style="color:#ff8200;">微博批量删除助手</strong>
        <button id="wbd-toggle" style="cursor:pointer;border:none;background:none;font-size:14px;">收起</button>
      </div>

      <div id="wbd-body">
        <div style="margin-bottom:6px;color:#666;">⚠️ 仅删除当前登录账号自己的微博，操作不可恢复</div>

        <div style="margin:6px 0;">
          <label style="display:block;font-weight:bold;margin-bottom:4px;">模式：</label>
          <select id="wbd-mode" style="width:100%;padding:3px;">
            <option value="all">全部删除</option>
            <option value="time">按时间段</option>
            <option value="filter">按关键词/类型</option>
            <option value="manual">手动勾选</option>
          </select>
        </div>

        <div id="wbd-section-time" style="display:none;margin:6px 0;padding:6px;background:#fafafa;border-radius:4px;">
          <div style="font-weight:bold;margin-bottom:4px;">时间范围：</div>
          <div style="display:flex;gap:4px;align-items:center;margin-bottom:4px;">
            <span style="width:32px;">起</span>
            <input type="datetime-local" id="wbd-start" style="flex:1;padding:2px;">
          </div>
          <div style="display:flex;gap:4px;align-items:center;">
            <span style="width:32px;">止</span>
            <input type="datetime-local" id="wbd-end" style="flex:1;padding:2px;">
          </div>
          <div style="color:#999;margin-top:4px;">留空表示不限制；时间用于匹配微博发布时间</div>
        </div>

        <div id="wbd-section-filter" style="display:none;margin:6px 0;padding:6px;background:#fafafa;border-radius:4px;">
          <div style="font-weight:bold;margin-bottom:4px;">关键词（逗号分隔，任一命中即删）：</div>
          <input type="text" id="wbd-keywords" placeholder="例如：广告,打卡,日常" style="width:100%;padding:3px;box-sizing:border-box;margin-bottom:6px;">
          <div style="font-weight:bold;margin-bottom:4px;">类型：</div>
          <label><input type="checkbox" id="wbd-only-retweet"> 仅删除转发</label><br>
          <label><input type="checkbox" id="wbd-only-original"> 仅删除原创</label><br>
          <label><input type="checkbox" id="wbd-only-pic"> 仅删除带图</label>
        </div>

        <div style="margin:8px 0;display:flex;gap:6px;">
          <button id="wbd-start-btn" style="flex:1;padding:6px;background:#ff8200;color:#fff;border:none;border-radius:3px;cursor:pointer;">开始</button>
          <button id="wbd-stop-btn" style="flex:1;padding:6px;background:#eee;color:#333;border:none;border-radius:3px;cursor:pointer;" disabled>停止</button>
        </div>

        <div id="wbd-manual-tools" style="display:none;margin:6px 0;">
          <button id="wbd-check-all" style="padding:4px;">全选当前页</button>
          <button id="wbd-delete-checked" style="padding:4px;background:#ff8200;color:#fff;border:none;border-radius:3px;">删除已勾选</button>
        </div>

        <div style="margin:8px 0 4px;font-weight:bold;">统计：</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;font-size:11px;">
          <div>已扫描：<span id="wbd-stat-scanned">0</span></div>
          <div>已删除：<span id="wbd-stat-deleted" style="color:#ff8200;font-weight:bold;">0</span></div>
          <div>已跳过：<span id="wbd-stat-skipped">0</span></div>
          <div>失败：<span id="wbd-stat-failed">0</span></div>
          <div>当前页：<span id="wbd-stat-page">1</span></div>
        </div>

        <div id="wbd-retry-countdown" style="margin:6px 0;font-size:12px;font-weight:bold;"></div>

        <div style="margin:8px 0 4px;font-weight:bold;">日志：</div>
        <textarea id="wbd-log" readonly style="width:100%;height:140px;font-size:10px;box-sizing:border-box;"></textarea>
      </div>
    `;
    document.body.appendChild(wrap);

    // 事件
    const modeSel = document.getElementById('wbd-mode');
    const secTime = document.getElementById('wbd-section-time');
    const secFilter = document.getElementById('wbd-section-filter');
    const manualTools = document.getElementById('wbd-manual-tools');
    modeSel.addEventListener('change', () => {
      const v = modeSel.value;
      secTime.style.display = v === 'time' || v === 'all' ? (v === 'all' ? 'none' : 'block') : 'none';
      secFilter.style.display = v === 'filter' ? 'block' : 'none';
      manualTools.style.display = v === 'manual' ? 'block' : 'none';
      if (v === 'manual') {
        ensureCheckboxesInjected();
      }
    });

    document.getElementById('wbd-start-btn').addEventListener('click', onStartClick);
    document.getElementById('wbd-stop-btn').addEventListener('click', stopTask);
    document.getElementById('wbd-check-all').addEventListener('click', () => {
      document.querySelectorAll('.wbd-cb input').forEach((cb) => { cb.checked = true; });
    });
    document.getElementById('wbd-delete-checked').addEventListener('click', deleteCheckedManual);

    const toggle = document.getElementById('wbd-toggle');
    toggle.addEventListener('click', () => {
      const body = document.getElementById('wbd-body');
      if (body.style.display === 'none') {
        body.style.display = '';
        toggle.textContent = '收起';
      } else {
        body.style.display = 'none';
        toggle.textContent = '展开';
      }
    });

    updateStats();
    // reload 后根据 state 恢复按钮状态
    setPanelRunningState(state.running);
  }

  function setPanelRunningState(running) {
    const startBtn = document.getElementById('wbd-start-btn');
    const stopBtn = document.getElementById('wbd-stop-btn');
    if (!startBtn || !stopBtn) return;
    startBtn.disabled = running;
    stopBtn.disabled = !running;
  }

  function onStartClick() {
    const mode = document.getElementById('wbd-mode').value;
    const filter = {
      startTime: null,
      endTime: null,
      keywords: [],
      onlyRetweet: false,
      onlyOriginal: false,
      onlyWithPic: false
    };

    if (mode === 'time') {
      const s = document.getElementById('wbd-start').value;
      const e = document.getElementById('wbd-end').value;
      if (s) filter.startTime = new Date(s).getTime();
      if (e) filter.endTime = new Date(e).getTime();
      if (!s && !e) {
        alert('请至少填一个时间');
        return;
      }
    }
    if (mode === 'filter') {
      const kw = document.getElementById('wbd-keywords').value.trim();
      if (kw) {
        filter.keywords = kw.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      }
      filter.onlyRetweet = document.getElementById('wbd-only-retweet').checked;
      filter.onlyOriginal = document.getElementById('wbd-only-original').checked;
      filter.onlyWithPic = document.getElementById('wbd-only-pic').checked;
    }

    const tip = {
      all: '确认删除全部微博？此操作不可撤销！',
      time: '确认删除指定时间段内的微博？此操作不可撤销！',
      filter: '确认删除符合条件（关键词/类型）的微博？此操作不可撤销！',
      manual: '进入手动模式，请在每条微博前勾选后再点"删除已勾选"。'
    }[mode];
    if (!confirm(tip)) return;
    startTask(mode, filter);
  }

  /* ============================================================
   * 启动
   * ============================================================ */

  function isMyProfilePage() {
    // 真实地址格式：/{uid}/profile（例如 /7187852114/profile）
    // /my 不可用，访问会跳回首页
    return /^\/\d+\/profile(\/|$|\?)/.test(location.pathname);
  }

  function init() {
    if (!isMyProfilePage()) return;
    buildPanel();
    tryResume();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
