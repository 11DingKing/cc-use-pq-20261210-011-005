import { fleet, points } from '../watershed/terrain.js';
import { selected } from './input.js';
import { phaseNames, tripStops } from './quantities.js';

function checkpoints(trip, events) {
  const rows = new Map(events.map(row => [row.action, row]));
  const relay = events.filter(row => row.action === 'relay' || row.action === 'skip').at(-1);
  const expected = [
    ['reserve', '预约', trip.acceptedAt],
    ['draw', '取水', trip.slot + trip.loadMinutes],
    ['deliver', trip.stops ? '第一处送达' : '送达',
      trip.slot + trip.loadMinutes + trip.route.out.minutes + trip.route.watering],
    ...(trip.stops ? [['relay', '第二处交收判定',
      trip.slot + trip.loadMinutes + trip.route.out.minutes + trip.route.watering
        + trip.route.leg.minutes + trip.route.watering]] : []),
    ['settle', '回井', trip.until],
  ];
  return expected.map(([action, label, target]) => {
    const actual = action === 'relay' ? relay : rows.get(action);
    return {
      action, label, target, actual: actual?.at ?? null, seq: actual?.seq ?? null,
      amount: actual?.amount ?? null, note: actual?.note ?? null,
      delay: actual ? actual.at - target : null,
    };
  });
}

function stopMeasures(trip) {
  return tripStops(trip).map((stop, index) => ({
    index, plot: points[stop.plot].name,
    requested: stop.liters,
    received: trip.drawnAt === null ? null : stop.actual,
    refused: trip.drawnAt === null ? null : stop.liters - stop.actual,
    skipped: stop.skipped ?? false,
    at: stop.at,
  }));
}

function measures(trip) {
  const measured = trip.status === 'closed' || trip.status === 'delivered';
  const base = {
    requested: trip.liters,
    loaded: trip.drawnAt === null ? null : trip.liters,
    received: measured ? trip.actual : null,
    returned: trip.status === 'closed' ? trip.returned : null,
    lost: trip.status === 'closed' ? trip.loss : null,
    onTruck: trip.cargo,
    deficit: measured ? trip.liters - trip.actual : null,
  };
  if (Array.isArray(trip.stops)) base.stops = stopMeasures(trip);
  return base;
}

function findings(trip, day) {
  if (trip.status === 'cancelled') return [{ kind: 'released', text: '预约已撤回，未扣井水。' }];
  if (trip.status === 'reserved' && day.now > trip.slot + trip.loadMinutes) {
    return [{ kind: 'window', text: '该预约取水窗口已过，井水仍为此趟保留。' }];
  }
  const result = [];
  if (Array.isArray(trip.stops)) {
    const [first, second] = trip.stops;
    if (trip.deliveredAt !== null && first.actual < first.liters) {
      result.push({ kind: 'short', text: '第一处 ' + points[first.plot].name
        + ' 部分拒收 ' + (first.liters - first.actual) + ' 升，余水保留在车内供第二处判定。' });
    }
    if (second.skipped) {
      result.push({ kind: 'skip', text: '第二处 ' + points[second.plot].name
        + ' 按现场余水与实际时间判定不再履行，未用第一处记录覆盖本处。' });
    } else if (second.at !== null && second.actual < second.liters) {
      result.push({ kind: 'short', text: '第二处 ' + points[second.plot].name
        + ' 实送低于承诺 ' + (second.liters - second.actual) + ' 升，未送足部分已恢复可承诺。' });
    }
  } else if (trip.deliveredAt !== null && trip.actual < trip.liters) {
    result.push({ kind: 'short', text: '该地块的实际收水低于预约，未送足部分已恢复可承诺。' });
  }
  if (trip.status === 'closed' && trip.loss) {
    result.push({ kind: 'loss', text: '出井水量中有 ' + trip.loss + ' 升按回井清点归为损耗。' });
  }
  const backRoute = Array.isArray(trip.stops) && trip.stops[1].skipped
    ? trip.route.backFirst : trip.route.back;
  if (trip.status === 'delivered' && trip.at + backRoute.minutes > trip.until) {
    result.push({ kind: 'returning', text: '按推荐返程预计晚于预约时段，车辆仍在外。' });
  }
  if (trip.status === 'closed' && trip.at > trip.until) {
    result.push({ kind: 'delay', text: '车辆的实际回井晚于预约时段。' });
  }
  return result;
}

export function settlement(day, id) {
  const trip = selected(day.trips, id, '趟次');
  const events = day.events.filter(row => row.trip === id);
  return {
    id,
    revision: day.revision,
    actualPhase: phaseNames[trip.status],
    vehicle: fleet[trip.vehicle].name,
    plot: points[trip.plot].name,
    secondPlot: Array.isArray(trip.stops) ? points[trip.stops[1].plot].name : null,
    route: trip.route.names,
    chain: Array.isArray(trip.stops),
    checkpoints: checkpoints(trip, events),
    amounts: measures(trip),
    findings: findings(trip, day),
    cancelled: events.find(row => row.action === 'cancel') ?? null,
  };
}
