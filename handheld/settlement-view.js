import { anchor, box, h, status, table, text, time } from './dom.js';
import { load } from './transport.js';

const asTime = value => value === null ? '—' : time(value);
const liters = value => value === null ? '—' : value + ' 升';
function deviation(value) {
  if (value === null) return '—';
  if (value === 0) return '如期';
  return (value < 0 ? '提早 ' : '推迟 ') + Math.abs(value) + ' 分钟';
}
function checkpointTable(data) {
  return table('预约与实际办理', ['动作', '承诺时间', '实际时间', '差值', '办理量', '说明'],
    data.checkpoints.map(step => [
      step.label, asTime(step.target), asTime(step.actual), deviation(step.delay),
      liters(step.amount), step.note ?? '—',
    ]));
}
function stopTable(data) {
  return table('两处交收凭据', ['交收处', '地块', '承诺', '实送', '拒收', '现场时间', '结果'],
    data.amounts.stops.map(stop => [
      '第' + (stop.index + 1) + '处', stop.plot, liters(stop.requested), liters(stop.received),
      liters(stop.refused), asTime(stop.at), stop.skipped ? '停送，未用他处记录覆盖' : '已签收',
    ]));
}
function waterRows(data) {
  const labels = [
    ['requested','预约水量'], ['loaded','实取'], ['received','合计实送'], ['returned','回井'],
    ['lost','损耗'], ['onTruck','尚在车载'], ['deficit','未达到预约'],
  ];
  return h('dl', { class: 'totals' }, labels.map(([id,name]) =>
    h('div', {}, h('dt', {}, name), h('dd', {}, liters(data.amounts[id])))));
}

export async function show(main, signal) {
  const id = new URLSearchParams(location.search).get('trip') ?? '';
  const data = await load('settlement?trip=' + encodeURIComponent(id), signal);
  if (signal.aborted) return;
  const params = new URLSearchParams({ trip: data.id, version: data.revision });
  const findings = data.findings.map(row => status(row.text, row.kind !== 'released'));
  const title = data.secondPlot ? data.plot + ' → ' + data.secondPlot : data.plot;
  main.replaceChildren(h('h1', {}, '趟次结算 ' + data.id),
    box(h('p', {}, title + ' · ' + data.vehicle + ' · ' + data.actualPhase),
      text(data.route.join(' → ')), waterRows(data),
      data.chain ? stopTable(data) : null, findings),
    box(checkpointTable(data), data.cancelled ? text('撤回于 ' + time(data.cancelled.at)
      + ' · ' + data.cancelled.note) : null),
    h('div', { class: 'actions' }, anchor('/history?' + params, '查看同版本原据'),
      anchor('/api/water.csv?' + params, '下载同版本 CSV'), anchor('/', '返回井边调度')));
}
