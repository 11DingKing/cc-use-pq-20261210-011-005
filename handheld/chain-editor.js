import { box, button, field, h, number, select, status, submit, time } from './dom.js';
import { load, send } from './transport.js';

const liters = value => value + ' 升';
const blocked = {
  route: '两处之间或往返存在本车不通行的窄段或陡坡',
  water: '井水或车容装不下两处起送量之和',
  out: '本车上一趟尚未回井',
  met: '两处地块需水都已被覆盖',
  late: '第二处到场或回井超过时限',
  occupied: '车辆在所选时间已有预约，可顺延取水时间再查询',
};

function chainPanel(info, reload, signal) {
  const plotOptions = info.plots.map(row => [row.id, row.name]);
  const first = select('plot', plotOptions);
  const second = select('second', [['', '不安排第二处（单地块趟次）'], ...plotOptions], '');
  const truck = select('vehicle', info.vehicles.map(row => [row.id, row.name]));
  const from = number('from', info.minute, info.minute, 1440);
  const firstAmount = number('liters', 0, 0, 0);
  const secondAmount = number('secondLiters', 0, 0, 0);
  secondAmount.disabled = true;
  const explanation = h('div', { 'aria-live': 'polite' });
  const feedback = h('div');
  const reason = h('input', { name: 'note', required: true, maxlength: 100 });
  const confirm = button('确认联运预约', 'submit');
  const check = button('查询联运建议');
  let current = null;
  let serial = 0;

  function render() {
    const live = current && !current.reason;
    firstAmount.min = live ? current.firstMinimum : 0;
    firstAmount.max = live ? current.firstCapacity : 0;
    firstAmount.value = live ? current.firstCapacity : 0;
    secondAmount.min = live ? current.secondMinimum : 0;
    secondAmount.max = live ? current.secondCapacity : 0;
    secondAmount.value = live ? current.secondCapacity : 0;
    confirm.disabled = !live || current.from !== Number(from.value) || current.revision !== info.revision;
    if (!current) {
      explanation.replaceChildren(status('选择两处不同地块后查询联运建议。'));
    } else if (current.reason) {
      explanation.replaceChildren(...[
        status(blocked[current.reason] ?? '该联运组合目前不可预约', true),
        current.conflict ? status('与 ' + current.conflict + ' 让开车辆占用后可再查询。', true) : null,
      ].filter(Boolean));
    } else {
      explanation.replaceChildren(
        h('p', {}, '取水 ' + time(current.at) + ' · 预计回井 ' + time(current.end)
          + ' · 第一处可约 ' + liters(current.firstMinimum) + ' 至 ' + liters(current.firstCapacity)
          + ' · 第二处可约 ' + liters(current.secondMinimum) + ' 至 ' + liters(current.secondCapacity)),
        h('p', { class: 'minor' }, '联运路线：' + current.route.names.join(' → ')));
    }
  }
  render();

  second.addEventListener('change', () => {
    secondAmount.disabled = !second.value;
    current = null;
    render();
  });
  for (const input of [first, truck, from]) input.addEventListener('change', () => {
    current = null;
    render();
  });

  check.addEventListener('click', async () => {
    if (!second.value) {
      feedback.replaceChildren(status('请先选择第二处地块；单地块预约请使用上方预约面板。', true));
      return;
    }
    if (second.value === first.value) {
      feedback.replaceChildren(status('两处交收需选择不同地块。', true));
      return;
    }
    const sequence = ++serial;
    check.disabled = true;
    try {
      const params = new URLSearchParams({
        plot: first.value, second: second.value, vehicle: truck.value, from: from.value,
      });
      current = await load('chain?' + params, signal);
      if (signal.aborted || sequence !== serial) return;
      render();
      if (current.revision !== info.revision) {
        feedback.replaceChildren(status('账面已改变，请刷新调度台。', true));
      } else {
        feedback.replaceChildren();
      }
    } catch (err) {
      if (!signal.aborted) feedback.replaceChildren(status(err.message, true));
    } finally { check.disabled = false; }
  });

  const form = h('form', {},
    h('div', { class: 'field-grid' },
      field('联运第一处地块', first), field('联运第二处地块', second), field('联运调度车辆', truck),
      field('联运起始分钟', from), field('联运第一处水量（升）', firstAmount),
      field('联运第二处水量（升）', secondAmount), field('联运说明', reason)),
    explanation, h('div', { class: 'actions' }, check, confirm), feedback);
  submit(form, confirm, async data => {
    try {
      const values = {
        action: 'reserve', revision: current.revision,
        plot: first.value, second: second.value, vehicle: truck.value,
        slot: current.at, liters: Number(firstAmount.value),
        secondLiters: Number(secondAmount.value), note: data.get('note'),
      };
      const result = await send(values);
      if (!signal.aborted) await reload('已创建联运预约 ' + result.body.id + '，一次取水按序办理两处交收。');
    } catch (err) {
      if (!signal.aborted) feedback.replaceChildren(status(err.message, true));
    }
  });
  return box(h('h2', {}, '联运预约（一趟两处交收）'), form);
}

export function chainBox(info, reload, signal) {
  return chainPanel(info, reload, signal);
}
