import { anchor, box, button, field, h, number, select, status, submit, time } from './dom.js';
import { api, send } from './transport.js';

const skipReasons = {
  late: '实际到达晚于第二处收水时限',
  empty: '车上已无余水可供第二处',
  minimum: '余水低于第二处起送量',
};

function actionForm(snapshot, step, submitAction) {
  const timeBox = number('at', step.from, step.from, step.to ?? 1440);
  const remark = h('input', { name: 'note', maxlength: 100, required: true });
  const amount = step.key ? number('liters', step.max, step.id === 'relay' ? 1 : 0, step.max) : null;
  const go = button(step.name, 'submit');
  const amountLabel = step.id === 'settle' ? '回井升数' : '实送升数';
  const reasonSelect = step.id === 'skip' ? select('reason', [
    ['late', skipReasons.late], ['empty', skipReasons.empty], ['minimum', skipReasons.minimum],
  ], step.reason ?? 'late') : null;
  const disabledHint = step.id === 'skip' && step.eligible
    ? status('第二处当前仍应履行；如确已晚到、无水或余水低于起送量，按实际情况选择原因提交，由调度台裁决。') : null;
  const form = h('form', {},
    field('现场分钟', timeBox),
    amount && field(amountLabel, amount),
    reasonSelect && field('停送原因', reasonSelect),
    field('办理说明', remark), disabledHint, go);
  submit(form, go, data => submitAction({
    action: step.id, revision: snapshot.revision, id: snapshot.trip.id,
    at: Number(data.get('at')), note: data.get('note'),
    ...(step.key ? { [step.key]: Number(data.get('liters')) } : {}),
    ...(step.id === 'skip' ? { reason: data.get('reason') } : {}),
  }));
  return form;
}

function stopLines(trip) {
  if (!trip.chain || !trip.stops) return null;
  return h('ol', { class: 'stops' }, trip.stops.map((stop, index) =>
    h('li', { class: stop.skipped ? 'skipped' : '' }, h('strong', {}, '第' + (index + 1) + '处 · ' + stop.plotName),
      h('p', { class: 'minor' }, '承诺 ' + stop.liters + ' 升 · 实送 '
        + (stop.at === null ? '待办理' : stop.skipped ? '停送 0 升' : stop.actual + ' 升')
        + (stop.at !== null ? ' · ' + time(stop.at) : '')))));
}

function nextStopNotice(trip) {
  if (!trip.chain || trip.status !== 'delivered' || trip.stops[1].at !== null) return null;
  const relay = trip.actions.find(step => step.id === 'relay');
  const skip = trip.actions.find(step => step.id === 'skip');
  if (!relay) {
    return status('第二处已不再具备履行条件：' + skipReasons[skip.reason] + '，请在下方登记停送后回井。', true);
  }
  return h('p', { class: 'minor' }, '第二处仍应履行：最早 ' + time(relay.from)
    + ' 可签收，当前余水 ' + trip.cargo + ' 升，最多可交 ' + relay.max + ' 升。');
}

function tripCard(snapshot, submitAction) {
  const trip = snapshot.trip;
  if (!trip) return box(h('h2', {}, '暂无待办'), h('p', {}, '井边完成预约后会在此显示。'));
  const drawWindow = trip.status === 'reserved' && trip.actions[0]?.to !== undefined;
  const forms = trip.actions.length
    ? trip.actions.map(step => actionForm(snapshot, step, submitAction))
    : [status('取水窗口已过，请由井边撤回后另约。', true)];
  return box(h('h2', {}, trip.plotName + (trip.chain ? ' 等两处交收' : '')),
    h('p', { class: 'phase' }, trip.phase + ' · ' + trip.id),
    h('dl', { class: 'inline' }, [
      ['预约', trip.liters + ' 升'], ['车载', trip.cargo + ' 升'],
      ['实送', trip.actual + ' 升'], ['取水窗口', time(trip.slot)],
    ].map(([name, value]) => h('div', {}, h('dt', {}, name), h('dd', {}, value)))),
    stopLines(trip),
    h('p', { class: 'minor' }, trip.route.join(' → ')),
    drawWindow && h('p', { class: 'minor' },
      '本趟可从 ' + time(trip.actions[0].from) + ' 取水，最迟 ' + time(trip.actions[0].to) + '。'),
    nextStopNotice(trip),
    h('div', { class: 'forms' }, forms));
}

export async function mobile(main, vehicle, signal) {
  const region = h('div', { class: 'mobile' });
  const messages = h('div', { 'aria-live': 'polite' });
  const reload = button('读取最新任务');
  const work = h('div');
  const heading = h('h1', {}, '车辆任务');
  const connection = h('p', { class: 'minor' });
  let snapshot;
  let tag;
  let pending;
  let busy = false;

  function paint() {
    heading.textContent = snapshot?.vehicle ?? '车辆任务';
    work.replaceChildren(...(snapshot ? [tripCard(snapshot, submitAction)] : []));
    region.dataset.revision = String(snapshot?.revision ?? '');
    connection.textContent = snapshot
      ? '井边记录至 ' + time(snapshot.minute) + ' · 本车预约 ' + snapshot.pending + ' 趟' + (snapshot.expired ? ' · 过期 ' + snapshot.expired + ' 趟' : '') : '';
  }

  async function refresh(force = false) {
    const result = await api('vehicle/' + encodeURIComponent(vehicle), {
      signal, headers: !force && tag ? { 'If-None-Match': tag } : {},
    });
    if (signal.aborted) return;
    if (result.body) {
      snapshot = result.body;
      tag = result.tag;
      paint();
    }
  }

  function retryControl() {
    const resend = button('重试刚才办理');
    resend.addEventListener('click', retry);
    return resend;
  }

  function pendingMessage(message) {
    messages.replaceChildren(...[status(message, true), pending ? retryControl() : null].filter(Boolean));
    if (pending) work.querySelector('button[type=submit]')?.setAttribute('aria-disabled', 'true');
  }

  function allowNewRequest() {
    const input = work.querySelector('button[type=submit]');
    if (input) input.removeAttribute('aria-disabled');
  }

  async function transmit() {
    const current = pending;
    const reply = await send(current.body, current.operation);
    pending = undefined;
    messages.replaceChildren(status('已登记 ' + reply.body.id + ' 第 ' + reply.body.revision + ' 版。'));
    await refresh(true);
  }

  async function retry() {
    if (busy || !pending) return;
    busy = true;
    try { await transmit(); }
    catch (err) { failed(err); }
    finally { busy = false; }
  }

  function failed(err) {
    if (signal.aborted) return;
    const retryable = err instanceof TypeError && pending;
    if (!retryable) pending = undefined;
    pendingMessage(retryable ? '连接中断，可能尚未收到回执。可重试同一笔办理。' : err.message);
    if (!retryable) allowNewRequest();
  }

  async function submitAction(body) {
    if (busy || pending) return;
    pending = { body, operation: crypto.randomUUID() };
    await retry();
  }

  reload.addEventListener('click', async () => {
    if (busy) return;
    reload.disabled = true;
    try {
      await refresh();
      if (pending) {
        pendingMessage('已核对最新井边任务，仍可重试先前的办理并查询原回执。');
      } else {
        messages.replaceChildren(status('已核对井边任务。'));
      }
    } catch (err) {
      if (!signal.aborted) pendingMessage('当前无法连接井边，请恢复网络后再读取。');
    } finally { reload.disabled = false; }
  });
  main.replaceChildren(region);
  region.append(heading, connection, messages, work, h('div', { class: 'actions' }, reload, anchor('/', '井边调度')));
  try { await refresh(); }
  catch (err) {
    if (!signal.aborted) messages.replaceChildren(status(err.message, true));
  }
}
