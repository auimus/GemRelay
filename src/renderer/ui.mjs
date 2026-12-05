import { activityStats, activityLogs } from './activity.mjs';

const api = window.studio;
const $ = (selector, root = document) => root.querySelector(selector);
const esc = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const paths = {
  chart: '<path d="M3 3v17h18M8 16v-4m5 4V8m5 8V5"/>',
  log: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8m-8 4h8m-8 4h5"/>',
  skill: '<path d="M11 3l2.5 5.5L19 11l-5.5 2.5L11 19l-2.5-5.5L3 11l5.5-2.5L11 3ZM19 16v6m-3-3h6"/>',
  layout: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M10 3h4l.7 2.4 2 .9 2.3-.8 2 3.5-1.7 1.8v2.4L21 15l-2 3.5-2.3-.8-2 .9L14 21h-4l-.7-2.4-2-.9-2.3.8L3 15l1.7-1.8v-2.4L3 9l2-3.5 2.3.8 2-.9z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>',
  external: '<path d="M14 4h6v6m0-6-9 9m7 0v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 4H6a2 2 0 0 0-2 2v10"/>',
  download: '<path d="M12 3v11m-4-4 4 4 4-4M4 16v4h16v-4"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  search: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m15 15 4 4"/>',
  shield: '<path d="M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11Z"/><path d="m8.5 12 2.2 2.2 4.8-5"/>',
  settings: '<path d="M4 6h16M4 12h16M4 18h16"/><circle cx="8" cy="6" r="2" fill="currentColor"/><circle cx="15" cy="12" r="2" fill="currentColor"/><circle cx="9" cy="18" r="2" fill="currentColor"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5"/>',
  window: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 9h18"/>',
};
const icon = (name, size = 18) => '<svg aria-hidden="true" width="' + size + '" height="' + size +
  '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">' + paths[name] + '</svg>';
const navs = [['overview', '连接概览', 'layout'], ['projects', '项目管理', 'folder'],
  ['tasks', '任务与终端', 'window'],
  ['stats', '调用统计', 'chart'], ['logs', '调用日志', 'log'], ['resources', '本机资源', 'layers'],
  ['settings', '连接设置', 'gear'], ['updates', '软件更新', 'download']];
const phases = { online: '已连接', offline: '未连接', starting: '连接中', error: '连接失败' };
const state = { page: 'overview', projects: [], settings: {}, status: { phase: 'offline' }, resourceFilter: '', resourceTab: 'servers',
  setupOpen: null, activity: null, logFilters: { query: '', outcome: 'all' }, checkingUpdates: false, updateResult: null };
let catalog, selected = '', timer;
let taskProject = '', taskData = { config: { enabled: false, profiles: [] }, jobs: [] };
let taskAdvanced = false;

function toast(text, bad = false) {
  const node = $('#toast');
  node.textContent = text;
  node.className = 'show' + (bad ? ' failure' : '');
  clearTimeout(timer);
  timer = setTimeout(() => { node.className = ''; }, 3800);
}
async function refresh() { Object.assign(state, await api.snapshot()); render(); }
async function act(action) {
  try { await action(); } catch (error) { toast(error.message, true); }
}
function setPage(page) {
  if (!navs.some(n => n[0] === page)) return;
  state.page = page;
  render();
  $('#main').scrollTop = 0;
  $('#main').focus({ preventScroll: true });
  if (page === 'resources' && !catalog) void act(async () => { catalog = await api.resources(); if (state.page === 'resources') render(); });
  if (page === 'stats' || page === 'logs') void act(refreshActivity);
  if (page === 'tasks') void act(refreshTasks);
}
function button(label, action, ico, cls = '', disabled = false) {
  return '<button type="button" class="button ' + cls + '" data-action="' + action + '"' +
    (disabled ? ' disabled' : '') + '>' + (ico ? icon(ico, 16) : '') + esc(label) + '</button>';
}
function head(label, text, action = '') {
  return '<div class="page-head"><div><h1>' + esc(label) + '</h1><p>' + esc(text) + '</p></div>' + action + '</div>';
}
function pill(kind, text) { return '<span class="pill ' + kind + '"><i></i>' + esc(text) + '</span>'; }
function diagram() {
  return '<svg class="diagram" viewBox="0 0 300 155" aria-hidden="true" fill="none">' +
    '<defs><pattern id="grid" width="16" height="16" patternUnits="userSpaceOnUse"><circle cx="1" cy="1" r="1" fill="#686fba" opacity=".36"/></pattern>' +
    '<linearGradient id="pulse" x1="28" x2="270" gradientUnits="userSpaceOnUse"><stop stop-color="#575cad" stop-opacity=".2"/><stop offset=".5" stop-color="#9695ff"/><stop offset="1" stop-color="#575cad" stop-opacity=".2"/></linearGradient></defs>' +
    '<rect width="300" height="155" fill="url(#grid)"/><path d="M30 76h240" stroke="url(#pulse)" stroke-width="2"/>' +
    '<circle cx="150" cy="76" r="42" stroke="#41467b" stroke-dasharray="3 6"/><circle cx="150" cy="76" r="32" fill="#242b5b" stroke="#6665c8"/>' +
    '<rect x="26" y="55" width="43" height="42" rx="12" fill="#191e3a" stroke="#4c518d"/><rect x="231" y="55" width="43" height="42" rx="12" fill="#191e3a" stroke="#4c518d"/>' +
    '<path d="M39 68h17v12H39zM44 84h7m83-8 7-7m-7 7 7 7m25-7-7-7m7 7-7 7m90-18c0 6-3 10-9 11 6 1 9 5 9 11 1-6 5-10 11-11-6-1-10-5-11-11Z" stroke="#b6b9fe" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.55"/>' +
    '<circle cx="93" cy="76" r="3" fill="#9a9afe"/><circle cx="207" cy="76" r="3" fill="#9a9afe"/>' +
    '<g fill="#a2a8d4" font-family="ui-monospace, monospace" font-size="9" text-anchor="middle" letter-spacing="1.2"><text x="48" y="121">LOCAL</text><text x="150" y="137">BRIDGE</text><text x="252" y="121">GEMINI</text></g></svg>';
}
const rows = () => state.projects.map(p => '<tr class="' + (selected === p.id ? 'selected' : '') + '"><td><button class="project-name" data-select="' + esc(p.id) +
  '" title="' + esc(p.path) + '"><span class="folder-icon">' + icon('folder', 17) + '</span><span><strong>' + esc(p.name) +
  '</strong><small>' + esc(p.path) + '</small></span></button></td><td><button class="id-button mono" title="复制项目 ID" data-copy-id="' +
  esc(p.id) + '">' + esc(p.id) + icon('copy', 13) + '</button></td><td>' + pill(p.access === 'write' ? 'violet' : 'neutral',
  p.access === 'write' ? '读写' : '只读') + '</td><td class="action-cell"><button class="icon-button" title="管理项目" aria-label="管理 ' +
  esc(p.name) + '" data-edit="' + esc(p.id) + '">' + icon('settings', 17) + '</button></td></tr>').join('');
function projectList() {
  return '<section class="surface projects"><div class="section-head"><div><h2>共享项目 <span class="count">' + state.projects.length +
    '</span></h2><p>只开放此处添加的目录。</p></div>' + button('添加项目', 'add', 'plus', 'secondary') +
    '</div>' + (!state.projects.length ? '<div class="empty"><span class="empty-icon">' + icon('folder', 27) +
      '</span><h3>还没有共享项目</h3><p>添加要交给 Gemini 的目录，新项目默认只读。</p>' + button('添加第一个项目', 'add', 'plus', 'quiet') + '</div>'
      : '<div class="table-scroll"><table><thead><tr><th>项目</th><th>项目 ID</th><th>权限</th><th><span class="sr-only">操作</span></th></tr></thead><tbody>' +
      rows() + '</tbody></table></div>') + '</section>';
}
function overview() {
  const configured = !!(state.tokenSaved && state.settings.origin);
  const live = state.status.phase === 'online', busy = state.status.phase === 'starting';
  const manual = state.status.manualOAuth;
  const url = state.status.url || (state.settings.origin ? state.settings.origin + '/mcp' : '配置 ngrok 后显示固定地址');
  const caption = live ? 'HTTPS 隧道在线 · 请在 Gemini 完成账号关联' : state.settings.origin ? '地址已保存 · 尚未开放' : '等待 ngrok 配置';
  return head('连接概览', '连接 Gemini 和你选择的本机项目。') +
    '<section class="connection"><div class="connection-core"><div class="kicker">PUBLIC ENDPOINT</div><div class="connection-heading"><h2>Gemini 入口</h2>' +
    pill(live ? 'green' : busy ? 'violet' : state.status.phase === 'error' ? 'red' : 'neutral', phases[state.status.phase]) + '</div>' +
    '<p class="endpoint-caption">' + esc(caption) + '</p><div class="endpoint" title="' + esc(url) + '"><code>' + esc(url) + '</code>' +
    '<button class="icon-button" data-action="copyUrl" title="复制连接地址" aria-label="复制连接地址"' + (!live ? ' disabled' : '') + '>' + icon('copy', 16) + '</button></div>' +
    '<div class="hero-actions">' + (live || busy ? button('停止连接', 'stop', null, 'secondary') :
      button(configured ? '启动连接' : '配置 ngrok', configured ? 'start' : 'settings', configured ? null : 'arrow', 'primary')) +
    (live && !manual ? button('设置客户端凭据', 'setupGemini', 'arrow', 'primary') : '') +
    (live ? button('复制客户端 ID', 'copyClientId', 'copy', 'secondary', !manual) +
      button('复制客户端密钥', 'copyClientSecret', 'lock', 'secondary', !manual) : '') + '</div></div>' + diagram() +
    '<div class="connection-foot"><span>' + icon('shield', 15) + ' OAuth 授权</span><span>ngrok 免费域名</span><span>' +
    esc(state.status.phase === 'offline' && !configured ? '等待配置' : state.status.message) + '</span></div></section>' +
    geminiAuth() + projectList();
}
function geminiAuth() {
  const online = state.status.phase === 'online';
  const manual = state.status.manualOAuth;
  return '<details class="surface settings connect-setup" id="gemini-auth"' + ((state.setupOpen ?? !manual) ? ' open' : '') +
    '><summary><span><strong>连接说明与重定向</strong><small>首次配置一次，之后复用同一地址和凭据</small></span>' +
    '<span class="setup-state">' + pill(manual ? 'green' : 'neutral', manual ? '凭据已生成' : '首次配置') + '</span></summary>' +
    '<div class="connect-guide"><ol><li>复制上方 MCP 地址，在 Gemini 的「关联应用」里添加自定义应用。</li>' +
    '<li>展开「其他设置」，复制重定向 URI 并粘贴到下方，生成客户端凭据。</li>' +
    '<li>把客户端 ID 和密钥填回 Gemini，确认关联并保存；之后在对话中用 <code>@GemRelay</code> 选择应用。</li>' +
    '<li>批量改文件时先看 Gemini 给出的预览，确认后再应用。建议把「Apply a confirmed batch of project file changes」设为「始终询问」。</li></ol>' +
    button('打开 Gemini 关联应用', 'gemini', 'external', 'secondary') + '</div>' +
    '<form id="manual-oauth-form"><fieldset' + (online ? '' : ' disabled') + '>' +
    '<label for="oauth-redirect">Gemini 重定向 URI</label><div class="redirect-input">' +
    '<input id="oauth-redirect" name="redirect" type="url" required maxlength="1024" spellcheck="false" autocomplete="off" ' +
    'placeholder="在 Gemini 的「其他设置」中点击「复制重定向 URI」" value="' + esc(manual?.redirectUri) + '">' +
    '<button class="button ' + (manual ? 'secondary' : 'primary') + '" type="submit">生成客户端凭据</button></div>' +
    '<p>' + (online ? '凭据只绑定此回调。请把密钥仅粘贴到 Gemini 的「其他设置」。' : '启动连接后即可生成或复制凭据。') + '</p>' +
    '<div class="row-actions">' +
    button('复制客户端 ID', 'copyClientId', 'copy', 'secondary', !manual) +
    button('复制客户端密钥', 'copyClientSecret', 'lock', 'secondary', !manual) + '</div>' +
    '</fieldset></form></details>';
}
function diagnosticCard() {
  const active = state.status.diagnostics;
  return '<section class="surface settings utility" id="oauth-diagnostics"><div><h2>关联诊断</h2><p>' +
    (active ? '正在记录。到 Gemini 重试一次，再回来复制诊断。' : '只记录请求阶段、状态码和错误分类，不记录凭据。') +
    '</p></div><div class="row-actions">' +
    button(active ? '重新记录' : '开始诊断', 'startDiagnostics', null, 'secondary', state.status.phase !== 'online') +
    button('复制诊断', 'copyDiagnostics', 'copy', 'secondary', !active) + '</div></section>';
}
function settings() {
  const active = ['online', 'starting'].includes(state.status.phase);
  return head('连接设置', '配置一次，Gemini 可重复使用同一地址。') +
    '<section class="surface settings"><div class="section-head"><div><h2>ngrok 免费账户</h2><p>第一次启动时由客户端下载官方 CLI，无需手动安装。</p></div>' +
    button('打开 ngrok 控制台', 'ngrok', 'external', 'secondary') + '</div><form id="settings-form"><fieldset' + (active ? ' disabled' : '') + '>' +
    '<label for="domain">免费域名</label><input id="domain" name="domain" spellcheck="false" placeholder="your-name.ngrok-free.app" value="' +
    esc(state.settings.origin ?? '') + '" required><p>在 ngrok 控制台的 Domains 中复制。</p>' +
    '<label for="token">Authtoken</label><input id="token" name="token" type="password" autocomplete="off" placeholder="' +
    (state.tokenSaved ? '已保存 · 留空保留' : '粘贴 ngrok Authtoken') + '"' + (!state.tokenSaved ? ' required' : '') +
    '><p>' + (state.persistent ? '令牌使用系统安全存储保存。' : '当前系统未启用安全存储，令牌只保留到本次退出。') + '</p>' +
    '<button class="button primary" type="submit">保存设置</button></fieldset></form></section>' +
    diagnosticCard() +
    '<section class="surface settings utility"><div><h2>连接凭据</h2><p>撤销会清除 OAuth 会话及手动客户端凭据。</p></div>' +
    '<div class="row-actions">' + button('撤销授权', 'revoke', null, 'quiet') +
    button('清除 Authtoken', 'clearToken', null, 'quiet', !state.tokenSaved) + '</div></section>' +
    '<section class="surface settings utility"><div><h2>后台运行</h2><p>关闭窗口只隐藏界面，连接保持运行。用托盘菜单或重新打开客户端回到窗口。</p></div>' +
    button('退出客户端', 'quit', null, 'secondary') + '</section>' +
    '<div class="settings-links"><button class="text-link" data-action="terms">ngrok 服务条款 ' + icon('external', 13) + '</button></div>';
}
function updateStatusContent() {
  if (state.checkingUpdates) return '<strong>正在检查更新…</strong><p>正在读取 GitHub Releases。</p>';
  const result = state.updateResult;
  if (!result) return '<strong>尚未检查</strong><p>比较本机版本与 GitHub 上标记为最新的正式版。</p>';
  const version = 'v' + esc(result.version);
  const message = {
    available: ['发现新版本 ' + version, '点击「查看发布页」查看更新说明并手动下载。'],
    current: ['已是最新版本', 'GitHub 最新正式版：' + version + '。'],
    ahead: ['本机版本较新', 'GitHub 最新正式版：' + version + '，无需降级。'],
    unpublished: ['暂无正式发布', 'GitHub 还没有正式 Release，预发布版本不参与检查。'],
    unreachable_repo: ['GitHub 仓库访问失败', '请在浏览器打开发布页，确认仓库仍可公开访问。'],
    rate_limited: ['GitHub 查询频率受限', '请稍后重试，或直接打开发布页。'],
    network_error: ['连接 GitHub 失败', '请检查网络或系统代理，再试一次。'],
    invalid_release: ['发布版本号格式有误', 'GitHub 正式 Release 的标签应类似 v0.5.1。'],
    invalid_version: ['当前版本号格式有误', '请从 GitHub 发布页获取正式版本。'],
  }[result.status] ?? ['检查失败', 'GitHub 暂时没有返回有效结果，请稍后重试。'];
  return '<strong>' + message[0] + '</strong><p>' + message[1] + '</p>';
}
function updatesPage() {
  return head('软件更新', '从 GitHub 查看 GemRelay 的正式版本。') +
    '<section class="surface"><div class="section-head"><div><h2>当前版本</h2><p>GitHub · auimus/GemRelay</p></div>' +
    '<code class="update-version">' + (state.version ? 'v' + esc(state.version) : '—') + '</code></div>' +
    '<div class="update-panel"><div id="update-status" role="status">' + updateStatusContent() + '</div><div class="row-actions">' +
    button('检查更新', 'checkUpdates', 'download', 'primary', state.checkingUpdates || !state.version) +
    button('查看发布页', 'openUpdateRelease', 'external', 'secondary') + '</div></div></section>' +
    '<section class="surface utility"><div><h2>更新方式</h2><p>GemRelay 只检查版本；下载、替换和重启由你决定。</p></div></section>';
}
function paintUpdateStatus() {
  const status = $('#update-status');
  if (!status) return;
  status.innerHTML = updateStatusContent();
  $('[data-action="checkUpdates"]').disabled = state.checkingUpdates || !state.version;
}
async function checkUpdates() {
  if (state.checkingUpdates) return;
  state.checkingUpdates = true;
  paintUpdateStatus();
  try { state.updateResult = await api.checkForUpdate(); }
  catch { state.updateResult = { status: 'error' }; }
  finally { state.checkingUpdates = false; paintUpdateStatus(); }
}
function resourceRows() {
  if (!catalog) return '<div class="empty thin">正在读取 Antigravity 本机配置…</div>';
  const query = state.resourceFilter.toLowerCase().trim();
  const entries = catalog[state.resourceTab].filter(v => !query || [v.name, v.source].some(x => x.toLowerCase().includes(query)));
  if (!entries.length) return '<div class="empty thin">没有匹配的本机资源。</div>';
  return '<div class="resources-list">' + entries.map(item => '<div class="resource-row"><span class="folder-icon">' +
    icon(state.resourceTab === 'servers' ? 'layers' : 'skill', 16) + '</span><span><strong>' + esc(item.name) + '</strong><small>' +
    esc(item.description || (item.enabled === false ? '已在配置中停用' :
      item.transport ? item.transport + ' · ' + (item.available ? '可桥接' : '仅盘点') : item.source)) + '</small></span><span class="inner-source">' +
    esc(item.source) + '</span></div>').join('') + '</div>';
}
function resources() {
  return head('本机资源', '查看 Antigravity 的 MCP 与 Skills。可桥接工具保留原有权限；Skill 只读取指令。', button('刷新资源', 'refreshResources', null, 'secondary')) +
    '<section class="surface"><div class="section-head"><div class="tabs">' + ['servers', 'skills'].map((kind, i) =>
      '<button data-resource="' + kind + '" class="' + (kind === state.resourceTab ? 'active' : '') + '">' +
      ['MCP 服务器', 'Skills'][i] + ' <span>' + (catalog?.[kind].length ?? '—') + '</span></button>').join('') +
    '</div><label class="search">' + icon('search', 15) + '<input id="resource-search" aria-label="搜索资源" placeholder="搜索名称或来源" value="' +
    esc(state.resourceFilter) + '"></label></div><div id="resource-results">' + resourceRows() + '</div></section>';
}
function activityContent() {
  return state.page === 'stats' ? activityStats(state.activity, esc) : activityLogs(state.activity, state.logFilters, esc, pill);
}
function renderActivityContent() {
  if ($('#activity-content')) $('#activity-content').innerHTML = activityContent();
}
async function refreshActivity() {
  state.activity = await api.activity();
  renderActivityContent();
}
function activityPage() {
  const logs = state.page === 'logs';
  const { query, outcome } = state.logFilters;
  return '<div class="page-head activity-head"><h1>' + (logs ? '调用日志' : '调用统计') + '</h1><div class="row-actions">' +
    (logs ? button('关联诊断', 'openDiagnostics', null, 'quiet') : '') +
    button('刷新', 'refreshActivity', null, 'secondary') + '</div></div>' +
    (logs ? '<div class="activity-toolbar"><label class="search">' + icon('search', 15) +
      '<input id="activity-search" aria-label="搜索工具或 Skill" placeholder="搜索工具或 Skill" value="' + esc(query) + '"></label>' +
      '<select id="activity-outcome" aria-label="按调用结果筛选">' +
      [['all', '全部结果'], ['success', '成功'], ['failure', '失败']].map(([value, label]) =>
        '<option value="' + value + '"' + (value === outcome ? ' selected' : '') + '>' + label + '</option>').join('') +
      '</select><span>仅保留最近 ' + (state.activity?.logLimit ?? 300) + ' 条</span></div>' : '') +
    '<div id="activity-content" class="activity-content">' + activityContent() + '</div>';
}
function renderBridgeStatus() {
  $('#side-state').innerHTML = '<span class="status-dot ' + state.status.phase + '"></span><span>桥接状态</span><strong>' +
    esc(phases[state.status.phase]) + '</strong>';
}
const jobLabels = { awaiting_approval: '待确认', starting: '启动中', running: '运行中', stopping: '停止中', exited: '已退出',
  denied: '已拒绝', cancelled: '已取消', timeout: '超时', failed: '启动或执行失败', revoked: '授权已撤销', expired: '已过期',
  configuration_changed: '配置已变更，请重新发起' };
const taskButtons = (text, action, id, cls = 'secondary') => '<button class="button ' + cls + '" type="button" data-task-action="' +
  action + '" data-task-id="' + esc(id) + '">' + esc(text) + '</button>';
function taskRows(open = new Set()) {
  const rows = taskData.jobs.filter(job => job.status === 'awaiting_approval' || job.projectId === taskProject).slice().reverse();
  return rows.length ? rows.map(job => '<details class="surface task-item" data-job="' + esc(job.jobId) + '"' +
    (job.status === 'awaiting_approval' || open.has(job.jobId) ? ' open' : '') +
    '><summary>' + esc(job.name) + ' · ' + esc(jobLabels[job.status] ?? job.status) +
    (job.exitCode === null ? '' : ' · 退出码 ' + esc(job.exitCode)) + '</summary><p class="break">项目：' +
    esc(state.projects.find(p => p.id === job.projectId)?.name ?? job.projectId) +
    (job.profile.cwd === '.' ? '' : ' / ' + esc(job.profile.cwd)) + '</p>' +
    '<details class="task-exec-detail"><summary>程序与参数</summary><p class="break"><code>' + esc(job.profile.exe) + '</code></p>' +
    '<p class="break"><code>' + esc(JSON.stringify(job.profile.kind === 'program' ? job.profile.args : [job.profile.npm, 'run', job.profile.kind])) + '</code></p></details>' +
    (job.status === 'awaiting_approval' ? '<div class="row-actions">' + taskButtons('允许启动', 'approve', job.jobId, 'primary') +
      taskButtons('拒绝', 'deny', job.jobId) + '</div>' : job.status === 'running' || job.status === 'starting' ?
      taskButtons('取消任务', 'cancel', job.jobId) : '') +
    ((job.stdout.text || job.stderr.text) ? '<pre class="task-output">' + esc(job.stdout.text + (job.stderr.text ? '\n[stderr]\n' + job.stderr.text : '')) + '</pre>' : '') + '</details>').join('') :
    '<p class="thin">暂无任务。发起后可在此确认或查看输出。</p>';
}
async function refreshTasks(whole = true) {
  if (!state.projects.some(project => project.id === taskProject)) taskProject = selected || state.projects[0]?.id || '';
  const projectId = taskProject;
  const snapshot = await api.taskSnapshot(projectId);
  if (projectId !== taskProject) return;
  taskData = snapshot;
  if (state.page !== 'tasks') return;
  if (whole) render();
  else if ($('#task-jobs')) {
    const open = new Set([...document.querySelectorAll('#task-jobs details[open]')].map(item => item.dataset.job));
    $('#task-jobs').innerHTML = taskRows(open);
  }
}
function taskPanel() {
  const config = taskData.config;
  const project = state.projects.find(p => p.id === taskProject);
  const options = state.projects.map(p => '<option value="' + esc(p.id) + '"' + (p.id === taskProject ? ' selected' : '') + '>' + esc(p.name) + '</option>').join('');
  const enabled = config.enabled && project?.access === 'write';
  return head('任务与终端', '启用项目后，在 Gemini 里直接发出构建或测试请求。') +
    '<section class="surface settings task-panel"><div class="row-actions task-project-row"><label>共享项目 <select id="task-project"><option value="">请选择</option>' + options + '</select></label>' +
    (project ? '<div class="row-actions">' + pill(config.enabled && project.access === 'write' ? 'green' : 'neutral',
      config.enabled && project.access === 'write' ? '允许发起任务' : '任务执行已关闭') +
      (project.access === 'write' ? taskButtons(config.enabled ? '关闭任务执行' : '启用任务执行', config.enabled ? 'disable' : 'enable', project.id,
        enabled ? 'secondary' : 'primary') : '') + '</div>' : '') + '</div>' +
    (project?.access === 'read' ? '<p class="thin">请先在项目管理中将这个项目设为读写。</p>' : '') +
    '<div class="task-quick"><h2>常用命令</h2><p>GemRelay 自动查找本机 Node.js 和 npm。</p><p>在 Gemini 说：<strong>在「' +
    esc(project?.name ?? '我的项目') + '」里运行 <code>npm run build</code>（或 <code>npm test</code>），然后告诉我结果。</strong></p>' +
    '<p class="thin">在下方确认后，命令才会在项目根目录启动。</p></div></section>' +
    '<section class="surface settings task-panel"><div class="row-actions"><h2>执行记录</h2>' + taskButtons('刷新', 'refresh', '') +
    '</div><div id="task-jobs">' + taskRows() + '</div></section>' +
    '<details id="task-advanced" class="surface settings task-panel"' + (taskAdvanced ? ' open' : '') + '><summary>高级设置 · 自定义程序与固定预设</summary>' +
    (project?.access === 'write' ? '<form id="task-form"><div class="task-fields">' +
    '<label>任务名称<input name="name" required maxlength="80" placeholder="例如：前端构建"></label>' +
    '<label>类型<select name="kind"><option value="build">npm run build</option><option value="test">npm run test</option><option value="program">登记开发程序</option></select></label>' +
    '<label>程序路径<input name="exe" required placeholder="Node 或开发程序的本机路径">' + taskButtons('浏览', 'pick', 'exe') + '</label>' +
    '<label>npm-cli.js<input name="npm" placeholder="npm 预设需要；开发程序留空">' + taskButtons('浏览', 'pick', 'npm') + '</label>' +
    '<label>工作目录<input name="cwd" value="." required></label><label>超时（秒）<input name="timeout" type="number" min="5" max="600" value="300" required></label>' +
    '<label>开发程序参数（JSON 数组）<input name="args" value="[]" required></label>' +
    '<label>交互方式<select name="io"><option value="none">非交互</option><option value="pipe">管道输入输出</option>' +
    (state.platform === 'win32' ? '' : '<option value="pty">PTY</option>') + '</select></label></div>' +
    '<div class="row-actions"><label><input type="checkbox" name="recurring" checked> 保存为长期任务</label>' +
    '<label><input type="checkbox" name="autoApprove"> 固定非交互预设免重复确认</label>' +
    '<button class="button primary" type="submit">登记任务</button></div></form>' : '') +
    '<div class="task-profiles">' + config.profiles.map(p => '<div class="row-actions"><strong>' + esc(p.name) + '</strong><code>' + esc(p.id) +
    '</code><span>' + (p.recurring ? '长期' : '一次性') + (p.autoApprove ? ' · 免重复确认' : ' · 需确认') + '</span>' +
    taskButtons('移除', 'remove', p.id) + '</div>').join('') + '</div></details>';
}
function render() {
  $('#navigation').innerHTML = navs.map(([id, label, img]) => '<button class="nav-button' + (id === state.page ? ' active' : '') +
    '" data-page="' + id + '"' + (id === state.page ? ' aria-current="page"' : '') + '>' + icon(img) + esc(label) + '</button>').join('');
  renderBridgeStatus();
  $('#platform').textContent = ({ win32: 'WINDOWS', darwin: 'MACOS', linux: 'LINUX' })[state.platform] ?? 'DESKTOP';
  $('#version').textContent = state.version ? 'v' + state.version : '';
  $('#main').innerHTML = state.page === 'stats' || state.page === 'logs' ? activityPage() :
    state.page === 'settings' ? settings() : state.page === 'updates' ? updatesPage() : state.page === 'resources' ? resources() : state.page === 'tasks' ? taskPanel() :
    state.page === 'projects' ? head('项目管理', '按项目 ID 分配读写权限，切换项目不需要更换连接地址。',
      button('导入旧清单', 'import', null, 'secondary')) + projectList() : overview();
}
function modal(title, text, label, onConfirm, danger = false) {
  const dialog = $('#modal');
  dialog.innerHTML = '<div class="dialog-content"><h2 id="modal-title">' + esc(title) + '</h2><p>' + esc(text) +
    '</p><form method="dialog" class="dialog-actions"><button class="button secondary" value="cancel" autofocus>取消</button><button class="button ' +
    (danger ? 'danger' : 'primary') + '" value="confirm">' + esc(label) + '</button></form></div>';
  dialog.addEventListener('close', () => { if (dialog.returnValue === 'confirm') void act(onConfirm); }, { once: true });
  dialog.returnValue = '';
  dialog.showModal();
}
function editProject(project) {
  const dialog = $('#modal');
  dialog.innerHTML = '<div class="dialog-content"><div class="kicker">WORKSPACE PERMISSIONS</div><h2 id="modal-title">' +
    esc(project.name) + '</h2><p class="break">' + esc(project.path) + '</p><div class="inline-meta">' + pill(project.access === 'write' ? 'violet' : 'neutral',
    project.access === 'write' ? '读写' : '只读') + '<code>' + esc(project.id) + '</code></div><form method="dialog" class="dialog-actions">' +
    '<button class="button secondary" value="cancel" autofocus>关闭</button><button class="button quiet" value="tasks">任务与终端</button><button class="button quiet" value="remove">移除</button><button class="button primary" value="permission">' +
    (project.access === 'write' ? '设为只读' : '设为读写') + '</button></form></div>';
  dialog.addEventListener('close', () => {
    if (dialog.returnValue === 'tasks') { taskProject = project.id; setPage('tasks'); }
    if (dialog.returnValue === 'permission') {
      const next = project.access === 'read' ? 'write' : 'read';
      if (next === 'write') modal('允许修改项目？', 'Gemini 通过 OAuth 授权后，可写入此项目中的受支持文本文件。', '允许读写', async () => {
        await api.permission(project.id, next); await refresh(); toast('已设为读写。');
      });
      else void act(async () => { await api.permission(project.id, next); await refresh(); toast('已设为只读。'); });
    }
    if (dialog.returnValue === 'remove') modal('移除共享项目？', '这会撤销 Gemini 对该项目的访问，不会删除本机文件。', '移除项目', async () => {
      await api.remove(project.id); selected = ''; await refresh(); toast('已移除访问权限。');
    }, true);
  }, { once: true });
  dialog.returnValue = '';
  dialog.showModal();
}
document.addEventListener('click', event => {
  const setupSummary = event.target.closest('#gemini-auth > summary');
  if (setupSummary) { state.setupOpen = !setupSummary.parentElement.open; return; }
  const taskSummary = event.target.closest('#task-advanced > summary');
  if (taskSummary) { taskAdvanced = !taskSummary.parentElement.open; return; }
  const target = event.target.closest('button');
  if (!target || target.disabled) return;
  if (target.dataset.taskAction) {
    const { taskAction, taskId } = target.dataset;
    if (taskAction === 'enable') {
      modal('为此项目启用任务？', '构建脚本以当前系统用户运行，目录不是沙盒。请仅为你信任的项目和程序开启。', '启用任务', async () => {
        await api.taskEnable(taskId, true); await refreshTasks();
      });
    } else void act(async () => {
      if (taskAction === 'pick') { const value = await api.taskPick(taskId); if (value && $('#task-form')) $('#task-form').elements.namedItem(taskId).value = value; return; }
      if (taskAction === 'disable') await api.taskEnable(taskId, false);
      if (taskAction === 'remove') await api.taskRemove(taskProject, taskId);
      if (taskAction === 'approve' || taskAction === 'deny') await api.taskDecision(taskId, taskAction === 'approve');
      if (taskAction === 'cancel') await api.taskCancel(taskId);
      await refreshTasks(taskAction === 'disable' || taskAction === 'remove');
      if ($('#task-jobs') && !['disable', 'remove'].includes(taskAction)) $('#task-jobs').innerHTML = taskRows();
    });
    return;
  }
  const { action, page, copyId, select, edit, resource } = target.dataset;
  if (page) setPage(page);
  if (resource) { state.resourceTab = resource; render(); }
  if (copyId) void act(async () => { await api.copyId(copyId); toast('项目 ID 已复制。'); });
  if (select || edit) {
    selected = select || edit;
    for (const row of document.querySelectorAll('.projects tbody tr')) row.classList.toggle('selected', row.contains(target));
    const project = state.projects.find(x => x.id === selected);
    if (project) editProject(project);
  }
  if (!action) return;
  if (action === 'quit') { modal('退出客户端？', 'ngrok 桥接会停止，Gemini 暂时访问不到本机项目。', '退出客户端', api.quit, true); return; }
  if (action === 'settings') { setPage('settings'); return; }
  if (action === 'setupGemini') {
    state.setupOpen = true;
    if (state.page !== 'overview') setPage('overview');
    if ($('#gemini-auth')) $('#gemini-auth').open = true;
    $('#gemini-auth')?.scrollIntoView({ block: 'start' });
    $('#oauth-redirect')?.focus({ preventScroll: true });
    return;
  }
  if (action === 'openDiagnostics') {
    setPage('settings');
    $('#oauth-diagnostics')?.scrollIntoView({ block: 'start' });
    return;
  }
  if (action === 'revoke') { modal('撤销 Gemini 授权？', '连接将停止，现有 OAuth 会话会被清除。', '撤销授权', async () => {
    await api.revoke(); await refresh(); toast('已撤销授权。');
  }, true); return; }
  if (action === 'clearToken') { modal('清除 Authtoken？', '连接会停止；下次启动需要重新输入令牌。', '清除', async () => {
    await api.clearToken(); await refresh(); toast('已清除令牌。');
  }, true); return; }
  void act(async () => {
    if (action === 'add') { const p = await api.add(); if (p) { selected = p.id; await refresh(); toast('已添加只读项目。'); } }
    else if (action === 'import') { const r = await api.import(); if (r) { await refresh(); toast('导入 ' + r.count + ' 项；跳过 ' + r.skipped + ' 项。'); } }
    else if (action === 'start') { const next = await api.start(); if (next.phase === 'error') toast(next.message, true); }
    else if (action === 'stop') await api.stop();
    else if (action === 'refreshResources') { catalog = await api.resources(); if (state.page === 'resources') render(); }
    else if (action === 'refreshActivity') await refreshActivity();
    else if (action === 'checkUpdates') await checkUpdates();
    else if (action === 'copyClientId' || action === 'copyClientSecret') {
      const secret = action === 'copyClientSecret';
      await api.copyManualCredential(secret ? 'secret' : 'id');
      toast(secret ? '客户端密钥已复制，请仅粘贴到 Gemini。' : '客户端 ID 已复制。');
    }
    else if (action === 'startDiagnostics') {
      await api.startDiagnostics();
      state.status.diagnostics = true;
      if ($('#oauth-diagnostics')) $('#oauth-diagnostics').outerHTML = diagnosticCard();
      toast('诊断已开始，请到 Gemini 重试一次。');
    }
    else if (action === 'copyDiagnostics') { await api.copyDiagnostics(); toast('关联诊断已复制。'); }
    else { await api.action(action); if (action === 'copyUrl') toast('HTTPS 地址已复制。'); }
  });
});
document.addEventListener('submit', event => {
  if (event.target.id === 'task-form') {
    event.preventDefault();
    const form = new FormData(event.target);
    const id = taskProject;
    const input = { projectId: id, name: form.get('name'), kind: form.get('kind'), exe: form.get('exe'),
      ...(form.get('npm') && { npm: form.get('npm') }), cwd: form.get('cwd'), io: form.get('io'),
      recurring: form.has('recurring'), autoApprove: form.has('autoApprove'), timeout: Number(form.get('timeout')) };
    try { input.args = JSON.parse(form.get('args')); } catch { toast('参数必须为 JSON 数组。', true); return; }
    const save = async () => { await api.taskAdd(input); await refreshTasks(); toast('任务已登记。'); };
    if (input.autoApprove) modal('允许预设免重复确认？', 'Gemini 可在此项目直接触发固定构建或测试。项目源码仍可能改变实际执行行为。', '确认登记', save);
    else void act(save);
    return;
  }
  if (event.target.id === 'manual-oauth-form') {
    event.preventDefault();
    const form = event.target;
    const submit = form.querySelector('button[type="submit"]');
    if (submit.disabled) return;
    submit.disabled = true;
    void act(async () => {
      try {
        await api.setupManualClient(new FormData(form).get('redirect'));
        await refresh();
        toast('客户端凭据已就绪。');
      } finally { submit.disabled = false; }
    });
    return;
  }
  if (event.target.id !== 'settings-form') return;
  event.preventDefault();
  void act(async () => {
    const data = new FormData(event.target);
    await api.saveSettings(data.get('domain'), data.get('token'));
    await refresh(); setPage('overview'); toast('设置已保存。');
  });
});
document.addEventListener('input', event => {
  if (event.target.id === 'activity-search') {
    state.logFilters.query = event.target.value;
    renderActivityContent();
    return;
  }
  if (event.target.id !== 'resource-search') return;
  state.resourceFilter = event.target.value;
  $('#resource-results').innerHTML = resourceRows();
});
document.addEventListener('change', event => {
  if (event.target.id === 'task-project') { taskProject = event.target.value; void act(refreshTasks); return; }
  if (event.target.id === 'activity-outcome') {
    state.logFilters.outcome = event.target.value;
    renderActivityContent();
  }
});
setInterval(() => {
  if ((state.page === 'stats' || state.page === 'logs') && !document.hidden) void act(refreshActivity);
  if (state.page === 'tasks' && !document.hidden) void act(() => refreshTasks(false));
}, 4000);
api.onTaskPending(() => {
  if (state.page === 'tasks') void act(() => refreshTasks(false));
  else if (!$('#modal')?.open) setPage('tasks');
  else toast('Gemini 发起了任务，请到「任务与终端」确认。');
});
api.onStatus(status => {
  state.status = status;
  if (state.page === 'updates') renderBridgeStatus();
  else if (state.page !== 'settings') render();
  else {
    if ($('#oauth-diagnostics')) $('#oauth-diagnostics').outerHTML = diagnosticCard();
  }
});
render();
void act(refresh);
