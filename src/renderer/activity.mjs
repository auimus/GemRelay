const integer = new Intl.NumberFormat('zh-CN');
const dateTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const format = value => integer.format(value);
const card = (label, value, caption) => '<div class="metric"><span>' + label + '</span><strong>' +
  value + '</strong><small>' + caption + '</small></div>';
const warning = snapshot => snapshot.durable ? '' :
  '<p class="activity-warning" role="status">部分调用记录暂未保存到本机，请检查应用数据目录。</p>';
const loading = '<section class="surface"><div class="empty thin">正在读取本机调用记录…</div></section>';

export function activityStats(snapshot, esc) {
  if (!snapshot) return loading;
  const { total, today, tools, recent } = snapshot;
  const max = Math.max(1, ...recent.map(row => row.total));
  const trend = recent.map(row => {
    const full = row.total ? Math.max(3, Math.round(row.total / max * 66)) : 0;
    const failed = row.failure ? Math.max(1, Math.round(row.failure / row.total * full)) : 0;
    return '<li><span class="trend-count">' + format(row.total) +
      '</span><svg aria-hidden="true" width="34" height="70" viewBox="0 0 34 70">' +
      '<line x1="2" y1="68" x2="32" y2="68" class="trend-track"/>' +
      '<rect x="2" y="' + (68 - full) + '" width="30" height="' + full + '" rx="4" class="trend-count-bar"/>' +
      (failed ? '<rect x="2" y="' + (68 - full) + '" width="30" height="' + failed + '" rx="3" class="trend-fail-bar"/>' : '') +
      '</svg><time datetime="' + esc(row.date) + '">' + esc(row.date.slice(5)) + '</time></li>';
  }).join('');
  const toolsRows = tools.map(row => '<tr><td><code>' + esc(row.name) + '</code></td><td>' +
    format(row.total) + '</td><td>' + format(row.success) + '</td><td>' + format(row.failure) + '</td></tr>').join('');
  return warning(snapshot) + '<div class="metric-grid">' +
    card('累计工具调用', format(total.total), '已执行的工具请求') +
    card('今日调用', format(today.total), '本机当天') +
    card('累计成功率', total.total ? Math.round(total.success / total.total * 100) + '%' : '—',
      format(total.success) + ' 成功 · ' + format(total.failure) + ' 失败') +
    card('Skill 调用', format(snapshot.skillCalls.total), format(snapshot.skillCalls.success) + ' 成功 · 指令读取') + '</div>' +
    '<section class="surface"><div class="section-head"><div><h2>近 7 天的工具调用</h2><p>按本机日期汇总</p></div>' +
    '<div class="trend-legend"><span>成功</span><span>失败</span></div></div><ol class="activity-trend">' +
    trend + '</ol></section><section class="surface"><div class="section-head"><h2>工具明细</h2></div>' +
    '<table class="activity-table"><thead><tr><th scope="col">工具</th><th scope="col">总计</th><th scope="col">成功</th><th scope="col">失败</th></tr></thead>' +
    '<tbody>' + toolsRows + '</tbody></table></section>';
}

export function activityLogs(snapshot, filters, esc, pill) {
  if (!snapshot) return loading;
  const query = filters.query.trim().toLowerCase();
  const rows = snapshot.logs.filter(event => (!query || event.tool.includes(query)) &&
      (filters.outcome === 'all' || event.success === (filters.outcome === 'success')));
  if (!rows.length) return warning(snapshot) + '<section class="surface"><div class="empty thin"><h3>' +
    (snapshot.logs.length ? '没有符合条件的调用' : '还没有调用记录') +
    '</h3><p>' + (snapshot.logs.length ? '试试换个工具名或结果条件。' : 'Gemini 实际执行工具后，记录会出现在这里。') +
    '</p></div></section>';
  return warning(snapshot) + '<section class="surface"><table class="activity-table log-table"><thead><tr>' +
    '<th scope="col">时间</th><th scope="col">工具 / Skill</th><th scope="col">结果</th><th scope="col">耗时</th></tr></thead><tbody>' +
    rows.map(event => '<tr><td><time>' + esc(dateTime.format(event.time)) + '</time></td><td>' +
      (event.kind === 'skill' ? '<span class="activity-kind">Skill</span>' : '') + '<code>' +
      esc(event.tool) + '</code></td><td>' + pill(event.success ? 'green' : 'red', event.success ? '成功' : '失败') +
      '</td><td>' + format(event.durationMs) + ' ms</td></tr>').join('') + '</tbody></table></section>';
}
