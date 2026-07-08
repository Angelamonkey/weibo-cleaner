/* eslint-disable */
// 用 jsdom 模拟 weibo.cn profile 页，加载油猴脚本，做黑盒验证

const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');

const SCRIPT_PATH = path.join(__dirname, '..', 'weibo-batch-delete.user.js');
const scriptSource = fs.readFileSync(SCRIPT_PATH, 'utf8');

// 去掉 ==UserScript== 头， Tampermonkey 头对 Node 没用
const scriptBody = scriptSource.replace(/\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==/, '');

// ============================================================
// 构造一个模拟 weibo.cn profile 页的 HTML
// ============================================================
function buildMockHTML(opts = {}) {
  const uid = opts.uid || '1234567890';
  const page = opts.page || 1;
  const mblogs = opts.mblogs || [];
  const mblogHTML = mblogs.map((m) => `
    <div class="c" id="M_${m.mid}">
      <div>
        <a href="/u/${uid}"><img src="avatar.jpg" width="30" height="30"></a>
        <a href="/n/${m.author || 'me'}">我</a>
        ${m.retweet ? '<span class="cmt">原文转发</span>' : ''}
      </div>
      <div><span class="ctt">${m.text}</span></div>
      ${m.pic ? `<div><a href="/mblog/pic/${m.mid}"><img src="https://wx4.sinaimg.cn/wap180/abc.jpg" class="ib"></a></div>` : ''}
      <div>赞[${m.like || 0}] | 转发[${m.forward || 0}] | 评论[${m.comment || 0}]</div>
      <div>
        <span class="ct">${m.time} 来自微博 weibo.com</span>
        <a href="/mblog/del?id=${m.mid}&rl=1&st=token_${m.mid}">删除</a>
      </div>
    </div>
  `).join('');

  return `<!DOCTYPE html>
<html>
<head><title>我的微博</title></head>
<body>
  <div class="nav"><a href="/${uid}/profile">我的主页</a></div>
  <div id="pagelist">
    <form action="/${uid}/profile" method="get">
      <input name="page" value="${page}">
      <input name="uid" value="${uid}">
      <span><a href="/${uid}/profile?page=${page}">第${page}页</a></span>
    </form>
  </div>
  ${mblogHTML}
</body>
</html>`;
}

// ============================================================
// 构造 JSDOM 实例，运行脚本
// ============================================================
function setupDOM({ url, html, fetchImpl }) {
  // 把脚本嵌入到 HTML 末尾，让 jsdom 自动执行
  const htmlWithScript = html.replace('</body>', `<script>\n${scriptBody}\n</script>\n</body>`);
  const dom = new JSDOM(htmlWithScript, {
    url,
    runScripts: 'dangerously',
    pretendToBeVisual: true
  });
  const { window } = dom;
  // 注入 globals（在 dom 创建前没法注入，所以这里要重新设置；
  // 但脚本已经执行过了，必须在执行前注入。改用 resources + beforeParse）
  return { dom, window };
}

// 通过 beforeParse 在脚本执行前注入 globals
function setupDOMWithGlobals({ url, html, fetchImpl }) {
  const dom = new JSDOM(html, {
    url,
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    beforeParse(win) {
      win.fetch = fetchImpl || (() => Promise.resolve({
        status: 200, ok: true, text: () => Promise.resolve('<html>ok</html>')
      }));
      win.alert = () => {};
      win.confirm = () => true;
      // localStorage 兜底（jsdom 通常自带）
      if (!win.localStorage) {
        const store = {};
        win.localStorage = {
          getItem: (k) => (k in store ? store[k] : null),
          setItem: (k, v) => { store[k] = String(v); },
          removeItem: (k) => { delete store[k]; }
        };
      }
    }
  });
  return { dom, window: dom.window };
}

function runScript(window) {
  // 通过 window.eval 在全局上下文里执行
  try {
    window.eval(scriptBody);
  } catch (e) {
    console.log('脚本执行异常:', e.message);
    console.log(e.stack.split('\n').slice(0, 5).join('\n'));
    return;
  }
  // jsdom 解析完后 readyState 卡在 loading，脚本注册了 DOMContentLoaded
  // 手动派发让 init() 执行
  if (window.document.readyState === 'loading') {
    window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  }
}

// ============================================================
// 工具：通过 DOM 触发 click 事件
// ============================================================
function click(window, el) {
  const ev = new window.MouseEvent('click', { bubbles: true, cancelable: true });
  el.dispatchEvent(ev);
}

function changeSelect(window, sel, value) {
  sel.value = value;
  sel.dispatchEvent(new window.Event('change', { bubbles: true }));
}

// ============================================================
// parseTime 单元测试（从脚本复制，确保逻辑一致；如脚本改了要同步）
// ============================================================
function parseTime(s) {
  if (!s) return null;
  const now = new Date();
  const year = now.getFullYear();
  let m;
  if (/今天/.test(s)) {
    m = s.match(/(\d{1,2}):(\d{2})/);
    if (m) return new Date(year, now.getMonth(), now.getDate(), +m[1], +m[2]).getTime();
  }
  if (/昨天/.test(s)) {
    m = s.match(/(\d{1,2}):(\d{2})/);
    if (m) {
      const d = new Date(year, now.getMonth(), now.getDate(), +m[1], +m[2]);
      return d.getTime() - 24 * 3600 * 1000;
    }
  }
  m = s.match(/(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})/);
  if (m) {
    const dt = new Date(year, +m[1] - 1, +m[2], +m[3], +m[4]);
    if (dt.getTime() > now.getTime() + 24 * 3600 * 1000) dt.setFullYear(year - 1);
    return dt.getTime();
  }
  m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})\s*(\d{1,2}):(\d{2})/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
  const ts = Date.parse(s);
  return isNaN(ts) ? null : ts;
}

function test_parseTime() {
  const now = new Date();
  const Y = now.getFullYear();
  const M = now.getMonth();
  const D = now.getDate();

  const cases = [
    { in: '今天 12:34', expect: new Date(Y, M, D, 12, 34).getTime() },
    { in: '昨天 00:00', expect: new Date(Y, M, D, 0, 0).getTime() - 86400000 },
    { in: `${M + 1}月${D}日 09:05`, expect: new Date(Y, M, D, 9, 5).getTime() },
    { in: '2024-7-6 12:00', expect: new Date(2024, 6, 6, 12, 0).getTime() },
    { in: '', expect: null },
    { in: null, expect: null }
  ];
  for (const c of cases) {
    const got = parseTime(c.in);
    const ok = got === c.expect;
    assert(`parseTime("${c.in}")`, ok, `期望 ${c.expect}，实际 ${got}`);
  }

  // 跨年场景：1 月 1 日，但今天是 12 月 30 日，应为去年
  const futureMonth = new Date(Y, M, D, 10, 0);
  futureMonth.setMonth(futureMonth.getMonth() + 2); // 2 个月后
  const ts = parseTime(`${futureMonth.getMonth() + 1}月${futureMonth.getDate()}日 10:00`);
  const expectTs = new Date(Y - 1, futureMonth.getMonth(), futureMonth.getDate(), 10, 0).getTime();
  assert('parseTime 跨年回退一年', ts === expectTs, `实际 ${ts}，期望 ${expectTs}`);
}

// ============================================================
// shouldDelete 单元测试（复制；逻辑：time/filter 模式）
// ============================================================
function makeMblog(opts) {
  return Object.assign({
    text: '',
    time: null,
    isRetweet: false,
    hasPic: false
  }, opts);
}

function test_shouldDelete_logic() {
  // 因为 shouldDelete 是私有，这里手动复刻一份，覆盖核心分支
  function sd(mblog, mode, filter) {
    if (mode === 'all') return true;
    if (mode === 'manual') return true;
    const f = filter || {};
    if (f.startTime && mblog.time && mblog.time < f.startTime) return false;
    if (f.endTime && mblog.time && mblog.time > f.endTime) return false;
    if (f.keywords && f.keywords.length > 0) {
      const hit = f.keywords.some((kw) => kw && mblog.text.indexOf(kw) !== -1);
      if (!hit) return false;
    }
    if (f.onlyRetweet && !mblog.isRetweet) return false;
    if (f.onlyOriginal && mblog.isRetweet) return false;
    if (f.onlyWithPic && !mblog.hasPic) return false;
    return true;
  }

  const ts2024 = new Date(2024, 0, 1).getTime();
  const ts2025 = new Date(2025, 0, 1).getTime();
  const ts2026 = new Date(2026, 0, 1).getTime();

  // all 模式
  assert('all 模式应删除任意微博', sd(makeMblog(), 'all', {}) === true);
  // time 窗口：窗口内
  assert('time 窗口内应删',
    sd(makeMblog({ time: ts2025 }), 'time', { startTime: ts2024, endTime: ts2026 }) === true);
  // time 窗口：早于 startTime
  assert('time 早于 startTime 应跳过',
    sd(makeMblog({ time: ts2024 }), 'time', { startTime: ts2025 }) === false);
  // time 窗口：晚于 endTime
  assert('time 晚于 endTime 应跳过',
    sd(makeMblog({ time: ts2026 }), 'time', { endTime: ts2025 }) === false);
  // time 但 mblog.time 为 null：应删（无时间信息不阻断）
  assert('time 模式但微博无时间应删',
    sd(makeMblog({ time: null }), 'time', { startTime: ts2025 }) === true);

  // 关键词
  assert('关键词命中应删',
    sd(makeMblog({ text: '今天去打卡了' }), 'filter', { keywords: ['打卡'] }) === true);
  assert('关键词不命中应跳过',
    sd(makeMblog({ text: '今天去打卡了' }), 'filter', { keywords: ['广告'] }) === false);
  assert('多关键词任一命中即删',
    sd(makeMblog({ text: '特价广告' }), 'filter', { keywords: ['广告', '促销'] }) === true);

  // 类型
  assert('onlyRetweet 但原创应跳过',
    sd(makeMblog({ isRetweet: false }), 'filter', { onlyRetweet: true }) === false);
  assert('onlyRetweet 且转发应删',
    sd(makeMblog({ isRetweet: true }), 'filter', { onlyRetweet: true }) === true);
  assert('onlyOriginal 但转发应跳过',
    sd(makeMblog({ isRetweet: true }), 'filter', { onlyOriginal: true }) === false);
  assert('onlyWithPic 但无图应跳过',
    sd(makeMblog({ hasPic: false }), 'filter', { onlyWithPic: true }) === false);

  // 组合：时间 + 关键词
  assert('组合：时间窗口外 + 关键词命中 → 跳过',
    sd(makeMblog({ time: ts2024, text: '广告' }), 'filter',
       { startTime: ts2025, keywords: ['广告'] }) === false);
  assert('组合：时间窗口内 + 关键词命中 → 删',
    sd(makeMblog({ time: ts2025, text: '广告' }), 'filter',
       { startTime: ts2024, keywords: ['广告'] }) === true);
}

// ============================================================
// 测试：tryResume 从 localStorage 恢复
// 通过预先写 localStorage，启动脚本，验证按钮状态、统计数字
// ============================================================
function test_tryResume_restores_state() {
  const savedDeleted = 42;
  const savedState = {
    running: true,
    stopRequested: false,
    mode: 'all',
    filter: {},
    deletedCount: savedDeleted,
    failedCount: 3,
    consecutiveFails: 0,
    skippedCount: 5,
    scannedCount: 50,
    currentPage: 5,
    savedAt: Date.now()
  };
  // 用一个空 fetch，防止 processCurrentPage 真删
  const fetchCalls = [];
  const mockFetch = (url) => {
    fetchCalls.push(url);
    return Promise.resolve({ status: 200, ok: true, text: () => Promise.resolve('') });
  };
  const html = buildMockHTML({ mblogs: [{ mid: 'X1', text: 'x', time: '今天 12:00' }] });
  const { window } = setupDOMWithGlobals({
    url: `https://weibo.cn/1234567890/profile?page=5`,
    html,
    fetchImpl: mockFetch
  });
  // 在脚本运行前写 localStorage
  window.localStorage.setItem('wbd_state_v1', JSON.stringify(savedState));

  runScript(window);

  // 检查统计区是否反映了 saved 状态
  const deleted = window.document.getElementById('wbd-stat-deleted').textContent;
  const failed = window.document.getElementById('wbd-stat-failed').textContent;
  const page = window.document.getElementById('wbd-stat-page').textContent;
  assert('tryResume 应恢复已删除计数', deleted === String(savedDeleted), `实际 ${deleted}`);
  assert('tryResume 应恢复失败计数', failed === '3', `实际 ${failed}`);
  assert('tryResume 应恢复当前页', page === '5', `实际 ${page}`);

  // 检查按钮状态：running=true 时 start 应 disabled
  const startBtn = window.document.getElementById('wbd-start-btn');
  assert('tryResume 后开始按钮应禁用', startBtn.disabled === true);
}

// 测试：真实 URL 格式 /{uid}/profile 下，isMyProfilePage 和 getCurrentUid 都能正确识别
function test_url_format_match() {
  // 从脚本源码提取 isMyProfilePage 用的正则和 getCurrentUid 用的正则
  const isMyProfileRe = /^\/\d+\/profile(\/|$|\?)/;
  const getUidRe = /^\/(\d+)\/profile/;

  // 真实地址
  assert('isMyProfile 应匹配 /7187852114/profile',
    isMyProfileRe.test('/7187852114/profile') === true);
  assert('isMyProfile 应匹配 /7187852114/profile?page=2',
    isMyProfileRe.test('/7187852114/profile?page=2') === true);
  assert('isMyProfile 不应匹配旧格式 /profile/7187852114',
    isMyProfileRe.test('/profile/7187852114') === false);
  assert('isMyProfile 不应匹配 /my',
    isMyProfileRe.test('/my') === false);
  assert('isMyProfile 不应匹配 /msg/list',
    isMyProfileRe.test('/msg/list') === false);

  // getCurrentUid
  const m1 = '/7187852114/profile'.match(getUidRe);
  assert('getCurrentUid 应从 /7187852114/profile 提取出 7187852114',
    m1 && m1[1] === '7187852114');
  const m2 = '/profile/7187852114'.match(getUidRe);
  assert('getCurrentUid 不应匹配旧格式 /profile/xxx',
    !m2);

  // gotoPage 拼出的 URL（脚本源码内静态字符串验证）
  const gotoPageSnippet = /const url = `https:\/\/weibo\.cn\/\$\{uid\}\/profile\?page=\$\{pageNum\}`;/;
  assert('gotoPage 应使用 /${uid}/profile?page=N 模板',
    gotoPageSnippet.test(scriptBody), '脚本源码中 URL 模板与真实格式不符');
}

// 测试：tryResume 应以 URL 为准修正 currentPage
// 复现用户报告的 bug：saved.currentPage 与 URL 不同步，导致 next 永远算成同一页
function test_tryResume_uses_url_page_over_saved() {
  // saved.currentPage = 1（旧值，bug 现场就是这种）
  // URL = ?page=2（实际跳转后的页）
  // 期望：tryResume 后 state.currentPage = 2，不是 1
  const savedState = {
    running: true,
    stopRequested: false,
    mode: 'all',
    filter: {},
    deletedCount: 5,
    failedCount: 0,
    consecutiveFails: 0,
    skippedCount: 10,
    scannedCount: 15,
    currentPage: 1,  // 故意写旧的
    savedAt: Date.now()
  };
  const mockFetch = () => Promise.resolve({
    status: 200, ok: true, text: () => Promise.resolve('<html>ok</html>')
  });
  const html = buildMockHTML({ mblogs: [] }); // 当前页没微博 → processCurrentPage 返回 empty → runResumeLoop 翻页
  const { window } = setupDOMWithGlobals({
    url: `https://weibo.cn/7187852114/profile?page=2`,  // URL 实际在第 2 页
    html,
    fetchImpl: mockFetch
  });
  window.localStorage.setItem('wbd_state_v1', JSON.stringify(savedState));

  runScript(window);

  // 验证 state.currentPage 已经修正为 URL 的 2
  const pageInPanel = window.document.getElementById('wbd-stat-page').textContent;
  assert('tryResume 应以 URL 为准把 currentPage 修正为 2',
    pageInPanel === '2', `实际 ${pageInPanel}`);

  // 进一步：runResumeLoop 应该 next = 3，gotoPage 跳到 ?page=3
  // 因为 jsdom 不真跳转，我们只能间接验证 next 计算
  // 通过 hijack location.href 捕获跳转 URL
  // 注意：jsdom 的 location.href 是只读的，赋值会触发 "Not implemented" 但不会真跳
  // 我们监听一下 currentPage 是否被改成 3（gotoPage 内部会改）
  // 这里需要在 1.5s + 一点延迟后检查（tryResume 用 setTimeout）
}

// 测试：tryResume 看到 retryAt（未来）应进入风控倒计时，不再启动 runResumeLoop
function test_tryResume_waits_for_retryAt() {
  const futureMs = Date.now() + 19 * 60 * 1000; // 19 分钟后
  const savedState = {
    running: true,
    stopRequested: false,
    mode: 'all',
    filter: {},
    deletedCount: 30,
    failedCount: 0,
    consecutiveFails: 0,
    skippedCount: 0,
    scannedCount: 30,
    currentPage: 1,
    retryAt: futureMs,
    savedAt: Date.now()
  };
  const fetchCalls = [];
  const mockFetch = (url) => {
    fetchCalls.push(url);
    return Promise.resolve({ status: 200, ok: true, text: () => Promise.resolve('') });
  };
  const html = buildMockHTML({ mblogs: [{ mid: 'A1', text: 'x', time: '今天 12:00' }] });
  const { window } = setupDOMWithGlobals({
    url: `https://weibo.cn/1234567890/profile?page=1`,
    html,
    fetchImpl: mockFetch
  });
  window.localStorage.setItem('wbd_state_v1', JSON.stringify(savedState));
  runScript(window);

  // 倒计时元素应被填充
  const cd = window.document.getElementById('wbd-retry-countdown');
  assert('风控等待中应显示倒计时文本', !!cd.textContent && /风控恢复倒计时/.test(cd.textContent), `实际 "${cd.textContent}"`);
  // 不应立即触发 fetch（runResumeLoop 不应启动）
  assert('风控等待中不应启动删除请求', fetchCalls.length === 0, `实际 fetch 调用 ${fetchCalls.length} 次`);

  // 清掉 interval，避免污染后续测试
  // 通过 stopTask 触发 clearRetryTimer：模拟点"停止"
  const stopBtn = window.document.getElementById('wbd-stop-btn');
  if (stopBtn) click(window, stopBtn);
}

// 测试：retryAt 已过期（关浏览器超过 20 分钟才回来）应清掉标记并正常继续
function test_tryResume_clears_expired_retryAt() {
  const pastMs = Date.now() - 60 * 1000; // 1 分钟前已过期
  const savedState = {
    running: true,
    stopRequested: false,
    mode: 'all',
    filter: {},
    deletedCount: 30,
    failedCount: 0,
    consecutiveFails: 0,
    skippedCount: 0,
    scannedCount: 30,
    currentPage: 1,
    retryAt: pastMs,
    savedAt: Date.now()
  };
  const html = buildMockHTML({ mblogs: [] }); // 当前页没微博 → processCurrentPage 返回 empty
  const { window } = setupDOMWithGlobals({
    url: `https://weibo.cn/1234567890/profile?page=1`,
    html,
    fetchImpl: () => Promise.resolve({ status: 200, ok: true, text: () => Promise.resolve('') })
  });
  window.localStorage.setItem('wbd_state_v1', JSON.stringify(savedState));
  runScript(window);

  // 倒计时元素应为空（已过期不进入等待）
  const cd = window.document.getElementById('wbd-retry-countdown');
  assert('过期 retryAt 不应显示倒计时', cd.textContent === '', `实际 "${cd.textContent}"`);
}


const results = [];
function assert(name, cond, info = '') {
  results.push({ name, ok: !!cond, info });
  console.log(`${cond ? '✓' : '✗'} ${name}${info ? ' | ' + info : ''}`);
}

// 测试 1：在 profile 页注入面板
function test_panel_injected_on_profile() {
  const html = buildMockHTML();
  const { window } = setupDOMWithGlobals({ url: `https://weibo.cn/1234567890/profile`, html });
  console.log('readyState:', window.document.readyState);
  console.log('location.pathname:', window.location.pathname);
  runScript(window);
  const panel = window.document.getElementById('wbd-panel');
  assert('profile 页应注入面板', !!panel);
  assert('面板应含模式选择器', !!window.document.getElementById('wbd-mode'));
  assert('面板应含开始按钮', !!window.document.getElementById('wbd-start-btn'));
}

// 测试 2：非 profile 页不注入
function test_no_panel_on_other_page() {
  const html = '<html><body></body></html>';
  const { window } = setupDOMWithGlobals({ url: `https://weibo.cn/msg/list`, html });
  runScript(window);
  const panel = window.document.getElementById('wbd-panel');
  assert('消息页不应注入面板', !panel);
}

// 测试 3：collectMblogsOnPage 解析（通过 manual 模式注入的复选框间接验证）
function test_collect_mblogs() {
  const html = buildMockHTML({
    mblogs: [
      { mid: 'A1', text: '第一条', time: '今天 12:00' },
      { mid: 'A2', text: '第二条', time: '2024-5-1 10:00', retweet: true },
      { mid: 'A3', text: '第三条', time: '昨天 09:00', pic: true }
    ]
  });
  const { window } = setupDOMWithGlobals({ url: `https://weibo.cn/1234567890/profile`, html });
  runScript(window);

  changeSelect(window, window.document.getElementById('wbd-mode'), 'manual');
  const cbs = window.document.querySelectorAll('.wbd-cb input');
  assert('manual 模式应为 3 条微博注入复选框', cbs.length === 3, `实际 ${cbs.length}`);
}

// 测试 4：手动模式点删除已勾选，触发 fetch（两次 GET 完成一次删除）
function test_manual_delete_checked_calls_fetch() {
  const fetchCalls = [];
  const mockFetch = (url) => {
    fetchCalls.push(url);
    // 第一次 GET 原始 delUrl → 返回确认页 HTML
    if (/type=del/.test(url)) {
      // 第二次 GET 真删 URL → 删除成功后 302 跳回 profile 列表页（含多个"删除"链接）
      return Promise.resolve({
        status: 200, ok: true,
        url: 'https://weibo.cn/1234567890/profile?rand=12345',
        text: () => Promise.resolve(
          '<html><body>' +
          '<div class="c" id="M_B1"><a href="/mblog/del?id=B1&rl=1&st=x">删除</a></div>' +
          '<div class="c" id="M_B2"><a href="/mblog/del?id=B2&rl=1&st=x">删除</a></div>' +
          '</body></html>'
        )
      });
    }
    // 第一次的 URL 不带 type=del，返回确认页（含"确定删除"链接）
    const m = url.match(/[?&]id=([^&]+)/);
    const mid = m ? m[1] : 'unknown';
    return Promise.resolve({
      status: 200, ok: true,
      url,
      text: () => Promise.resolve(
        `<html><body>确定要删除该微博吗?` +
        `<a href="/mblog/del?type=del&id=${mid}&act=delc&rl=1&st=mocktoken_${mid}">确定删除</a>` +
        `<a href="/mblog/del?cacel=x&type=private&id=${mid}">取消</a>` +
        `</body></html>`
      )
    });
  };
  const html = buildMockHTML({
    mblogs: [
      { mid: 'A1', text: '第一条', time: '今天 12:00' },
      { mid: 'A2', text: '第二条', time: '今天 13:00' },
      { mid: 'A3', text: '第三条', time: '今天 14:00' }
    ]
  });
  const { window } = setupDOMWithGlobals({ url: `https://weibo.cn/1234567890/profile`, html, fetchImpl: mockFetch });
  runScript(window);

  changeSelect(window, window.document.getElementById('wbd-mode'), 'manual');
  const cbs = window.document.querySelectorAll('.wbd-cb input');
  cbs[0].checked = true;
  cbs[1].checked = true;

  click(window, window.document.getElementById('wbd-delete-checked'));

  return new Promise((resolve) => {
    setTimeout(() => {
      // 每条微博需要 2 次 fetch（确认页 + 真删），共 2 条 → 4 次
      assert('应调用 fetch 4 次（每条 2 次）', fetchCalls.length === 4, `实际 ${fetchCalls.length}`);
      // 第一次和第二次应该针对 A1
      assert('第一次调用应请求 A1 的删除链接', /id=A1/.test(fetchCalls[0]) && !/type=del/.test(fetchCalls[0]));
      assert('第二次调用应请求 A1 的真删链接（type=del）', /id=A1/.test(fetchCalls[1]) && /type=del/.test(fetchCalls[1]));
      // 已删除统计
      const deleted = window.document.getElementById('wbd-stat-deleted').textContent;
      assert('统计区"已删除"应为 2', deleted === '2', `实际 ${deleted}`);
      resolve();
    }, 8000);
  });
}

// 测试 5：删除失败时（确认页含"频繁"），不计数为成功
function test_delete_one_failure_with_frequent() {
  const mockFetch = () => Promise.resolve({
    status: 200, ok: true,
    text: () => Promise.resolve('<html>您的操作过于频繁</html>')
  });
  const html = buildMockHTML({
    mblogs: [{ mid: 'F1', text: 'x', time: '今天 12:00' }]
  });
  const { window } = setupDOMWithGlobals({ url: `https://weibo.cn/1234567890/profile`, html, fetchImpl: mockFetch });
  runScript(window);

  changeSelect(window, window.document.getElementById('wbd-mode'), 'manual');
  const cb = window.document.querySelector('.wbd-cb input');
  cb.checked = true;
  click(window, window.document.getElementById('wbd-delete-checked'));

  return new Promise((resolve) => {
    setTimeout(() => {
      const deleted = window.document.getElementById('wbd-stat-deleted').textContent;
      const failed = window.document.getElementById('wbd-stat-failed').textContent;
      assert('"频繁"响应不应计为成功', deleted === '0', `已删除=${deleted}`);
      assert('"频繁"响应应计为失败', failed === '1', `失败=${failed}`);
      resolve();
    }, 4000);
  });
}

// 测试 6：st 过期 → 步骤1返回"操作失败"页 → 刷新 st 后重试成功
// 复现用户报告的偶发 bug：列表页抓的 st 放久了过期，服务端返回"操作失败"
function test_stale_st_refresh_and_retry() {
  const fetchCalls = [];
  const mockFetch = (url) => {
    fetchCalls.push(url);
    // fetchFreshSt 请求当前 profile 页：返回一个带新 st(freshst) 的操作链接
    if (/\/1234567890\/profile/.test(url) && !/mblog\/del/.test(url)) {
      return Promise.resolve({
        status: 200, ok: true,
        text: () => Promise.resolve(
          '<html><body><a href="/mblog/del?id=R1&rl=1&st=freshst">删除</a></body></html>'
        )
      });
    }
    // 真删步骤（type=del）→ 删除成功后 302 跳回 profile 列表页（url 为重定向后地址）
    if (/type=del/.test(url)) {
      return Promise.resolve({
        status: 200, ok: true,
        url: 'https://weibo.cn/1234567890/profile?rand=123456',
        text: () => Promise.resolve('<html><body>ok deleted</body></html>')
      });
    }
    // 步骤1 带旧 st（token_R1，来自 buildMockHTML）→ 模拟 st 过期，返回"操作失败"页
    if (/st=token_R1/.test(url)) {
      return Promise.resolve({
        status: 200, ok: true,
        text: () => Promise.resolve(
          '<?xml version="1.0" encoding="UTF-8"?><html><body>' +
          '<div class="me">操作失败</div></body></html>'
        )
      });
    }
    // 步骤1 带新 st（freshst）→ 返回正常确认页
    if (/st=freshst/.test(url)) {
      const m = url.match(/[?&]id=([^&]+)/);
      const mid = m ? m[1] : 'x';
      return Promise.resolve({
        status: 200, ok: true,
        text: () => Promise.resolve(
          `<html><body>确定要删除该微博吗?` +
          `<a href="/mblog/del?type=del&id=${mid}&act=delc&rl=1&st=freshst">确定删除</a>` +
          `<a href="/mblog/del?cancel=x&type=private&id=${mid}">取消</a>` +
          `</body></html>`
        )
      });
    }
    return Promise.resolve({ status: 200, ok: true, text: () => Promise.resolve('') });
  };
  const html = buildMockHTML({
    mblogs: [{ mid: 'R1', text: 'x', time: '今天 12:00' }]
  });
  const { window } = setupDOMWithGlobals({ url: `https://weibo.cn/1234567890/profile`, html, fetchImpl: mockFetch });
  runScript(window);

  changeSelect(window, window.document.getElementById('wbd-mode'), 'manual');
  const cb = window.document.querySelector('.wbd-cb input');
  cb.checked = true;
  click(window, window.document.getElementById('wbd-delete-checked'));

  return new Promise((resolve) => {
    setTimeout(() => {
      const deleted = window.document.getElementById('wbd-stat-deleted').textContent;
      const failed = window.document.getElementById('wbd-stat-failed').textContent;
      assert('st 过期后刷新重试应删除成功', deleted === '1', `已删除=${deleted}`);
      assert('st 过期重试成功后不应计失败', failed === '0', `失败=${failed}`);
      // 应该发起过一次 profile 页请求（fetchFreshSt）
      const hitFreshFetch = fetchCalls.some((u) => /\/1234567890\/profile/.test(u) && !/mblog\/del/.test(u));
      assert('st 过期时应请求 profile 页刷新 st', hitFreshFetch);
      // 重试时应使用新 st（freshst）请求步骤1
      const hitFreshSt = fetchCalls.some((u) => /st=freshst/.test(u) && !/type=del/.test(u));
      assert('重试步骤1应使用刷新后的新 st', hitFreshSt);
      resolve();
    }, 6000);
  });
}

// 测试 6b：步骤2成功页跳回 profile 列表页，且列表里含"异常/失败"等词时不误报
// 复现用户报告的 bug：删除成功后跳回主页，某条微博正文含"异常"被旧的整页子串匹配误判为失败
function test_step2_success_not_misjudged_by_keyword() {
  const mockFetch = (url) => {
    // 步骤2真删（type=del）→ 返回跳回 profile 的列表页，其中一条微博正文含"异常"
    if (/type=del/.test(url)) {
      return Promise.resolve({
        status: 200, ok: true,
        url: 'https://weibo.cn/1234567890/profile?rand=123456',  // 重定向后地址
        text: () => Promise.resolve(
          '<?xml version="1.0" encoding="UTF-8"?><html><body>' +
          '<div class="c" id="M_X1"><span class="ctt">每一个人都会有一段异常艰难的时光</span>' +
          '<a href="/mblog/del?id=X1&rl=1&st=t">删除</a></div>' +
          '<div class="c" id="M_X2"><span class="ctt">另一条</span>' +
          '<a href="/mblog/del?id=X2&rl=1&st=t">删除</a></div>' +
          '</body></html>'
        )
      });
    }
    // 步骤1 → 返回确认页
    const m = url.match(/[?&]id=([^&]+)/);
    const mid = m ? m[1] : 'x';
    return Promise.resolve({
      status: 200, ok: true,
      text: () => Promise.resolve(
        `<html><body>确定要删除该微博吗?` +
        `<a href="/mblog/del?type=del&id=${mid}&act=delc&rl=1&st=t">确定删除</a>` +
        `<a href="/mblog/del?cancel=x&type=private&id=${mid}">取消</a>` +
        `</body></html>`
      )
    });
  };
  const html = buildMockHTML({ mblogs: [{ mid: 'D1', text: 'x', time: '今天 12:00' }] });
  const { window } = setupDOMWithGlobals({ url: `https://weibo.cn/1234567890/profile`, html, fetchImpl: mockFetch });
  runScript(window);

  changeSelect(window, window.document.getElementById('wbd-mode'), 'manual');
  const cb = window.document.querySelector('.wbd-cb input');
  cb.checked = true;
  click(window, window.document.getElementById('wbd-delete-checked'));

  return new Promise((resolve) => {
    setTimeout(() => {
      const deleted = window.document.getElementById('wbd-stat-deleted').textContent;
      const failed = window.document.getElementById('wbd-stat-failed').textContent;
      assert('步骤2成功页含"异常"词应判成功（不误报）', deleted === '1', `已删除=${deleted}`);
      assert('步骤2成功页含"异常"词不应计失败', failed === '0', `失败=${failed}`);
      resolve();
    }, 4000);
  });
}

// 测试 7：isPastTimeRange 边界逻辑（复刻脚本内实现，覆盖各分支）
function test_isPastTimeRange_logic() {
  // 复刻脚本里的 isPastTimeRange：time 模式且设了 startTime 时，
  // 本页最新微博都早于 startTime → true（应结束）
  function ipr(mblogs, mode, filter) {
    if (mode !== 'time') return false;
    const start = filter.startTime;
    if (!start) return false;
    let maxTime = null;
    for (const m of mblogs) {
      if (m.time && (maxTime === null || m.time > maxTime)) maxTime = m.time;
    }
    if (maxTime === null) return false;
    return maxTime < start;
  }
  const t2024 = new Date(2024, 0, 1).getTime();
  const t2025 = new Date(2025, 0, 1).getTime();
  const t2026 = new Date(2026, 0, 1).getTime();

  assert('非 time 模式不提前结束',
    ipr([{ time: t2024 }], 'all', { startTime: t2025 }) === false);
  assert('只设 endTime 不提前结束（越翻越旧仍符合上限）',
    ipr([{ time: t2024 }], 'time', { endTime: t2025 }) === false);
  assert('本页最新仍晚于 startTime 不结束',
    ipr([{ time: t2026 }, { time: t2024 }], 'time', { startTime: t2025 }) === false);
  assert('本页最新早于 startTime 应结束',
    ipr([{ time: t2024 }], 'time', { startTime: t2025 }) === true);
  assert('全页无可解析时间不结束（保守继续翻页）',
    ipr([{ time: null }], 'time', { startTime: t2025 }) === false);
}

// 测试 8：端到端——time 模式下本页最新微博都早于 startTime，应结束任务而非翻页
function test_time_mode_stops_when_past_range() {
  const fetchCalls = [];
  const mockFetch = (url) => {
    fetchCalls.push(url);
    return Promise.resolve({ status: 200, ok: true, text: () => Promise.resolve('') });
  };
  // 本页两条都是"今天/昨天"，把 startTime 设成明天 → 本页最新也早于 startTime
  const html = buildMockHTML({
    mblogs: [
      { mid: 'T1', text: '旧微博1', time: '今天 12:00' },
      { mid: 'T2', text: '旧微博2', time: '昨天 10:00' }
    ]
  });
  const { window } = setupDOMWithGlobals({
    url: `https://weibo.cn/1234567890/profile`, html, fetchImpl: mockFetch
  });
  runScript(window);

  changeSelect(window, window.document.getElementById('wbd-mode'), 'time');
  const tomorrow = new Date(Date.now() + 24 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const startVal = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}T00:00`;
  window.document.getElementById('wbd-start').value = startVal;
  click(window, window.document.getElementById('wbd-start-btn'));

  return new Promise((resolve) => {
    setTimeout(() => {
      const deleted = window.document.getElementById('wbd-stat-deleted').textContent;
      assert('time 模式翻过范围不应删除任何微博', deleted === '0', `已删除=${deleted}`);
      // finishTask 会把 running 置回 false → setPanelRunningState(false) → 开始按钮恢复可用
      const startBtn = window.document.getElementById('wbd-start-btn');
      assert('time 模式翻过范围应结束任务（开始按钮恢复可用）',
        startBtn.disabled === false, `disabled=${startBtn.disabled}`);
      // 结束而非翻页：页码应保持在第 1 页
      const page = window.document.getElementById('wbd-stat-page').textContent;
      assert('time 模式翻过范围不应翻页', page === '1', `当前页=${page}`);
      // 也不应发起真删请求（mblog/del）
      const hitDel = fetchCalls.some((u) => /mblog\/del/.test(u));
      assert('time 模式翻过范围不应发起删除请求', !hitDel);
      resolve();
    }, 2000);
  });
}

// 测试 9：端到端——当前页翻到底一条微博都没有，应结束任务而非继续翻页
function test_empty_page_stops_task() {
  const fetchCalls = [];
  const mockFetch = (url) => {
    fetchCalls.push(url);
    return Promise.resolve({ status: 200, ok: true, text: () => Promise.resolve('') });
  };
  // 页面里没有任何微博卡片（模拟已翻到最后一页之后的空页）
  const html = buildMockHTML({ mblogs: [] });
  const { window } = setupDOMWithGlobals({
    url: `https://weibo.cn/1234567890/profile`, html, fetchImpl: mockFetch
  });
  runScript(window);

  // all 模式，直接开始
  changeSelect(window, window.document.getElementById('wbd-mode'), 'all');
  click(window, window.document.getElementById('wbd-start-btn'));

  return new Promise((resolve) => {
    setTimeout(() => {
      const deleted = window.document.getElementById('wbd-stat-deleted').textContent;
      assert('空页不应删除任何微博', deleted === '0', `已删除=${deleted}`);
      // 空页应结束任务：开始按钮恢复可用
      const startBtn = window.document.getElementById('wbd-start-btn');
      assert('空页应结束任务（开始按钮恢复可用）',
        startBtn.disabled === false, `disabled=${startBtn.disabled}`);
      // 结束而非翻页：页码保持在第 1 页
      const page = window.document.getElementById('wbd-stat-page').textContent;
      assert('空页不应翻页', page === '1', `当前页=${page}`);
      resolve();
    }, 2000);
  });
}

// ============================================================
// 主流程：因为是异步，逐个跑
// ============================================================
async function main() {
  test_panel_injected_on_profile();
  test_no_panel_on_other_page();
  test_collect_mblogs();
  await test_manual_delete_checked_calls_fetch();
  await test_delete_one_failure_with_frequent();
  await test_stale_st_refresh_and_retry();
  await test_step2_success_not_misjudged_by_keyword();
  test_parseTime();
  test_shouldDelete_logic();
  test_tryResume_restores_state();
  test_url_format_match();
  test_tryResume_uses_url_page_over_saved();
  test_tryResume_waits_for_retryAt();
  test_tryResume_clears_expired_retryAt();
  test_isPastTimeRange_logic();
  await test_time_mode_stops_when_past_range();
  await test_empty_page_stops_task();

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  console.log('');
  console.log(`总计 ${results.length}，通过 ${passed}，失败 ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error('测试运行异常：', e);
  process.exit(1);
});
