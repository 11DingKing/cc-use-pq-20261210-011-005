import { areas, fleet, points, station } from '../watershed/terrain.js';
import { authorizeChain, authorizeReservation } from './candidates.js';
import { actionNames, continuing, verifyAmounts } from './quantities.js';
import { ensure, integer, note, revision } from './input.js';

export function freshDay() {
  return { revision: 0, now: 0, stock: station.water, next: 1, trips: {}, events: [] };
}

function runState(trip, needed) {
  ensure(trip.status === needed, 'phase', '本趟状态已变化，请核对办理顺序', 409, { current: trip.status });
}
function atTime(day, raw) {
  return integer(raw.at, '现场分钟', day.now, 1440);
}
function isChain(trip) {
  return Array.isArray(trip.stops);
}

const commands = {
  reserve(day, raw) {
    const chain = typeof raw.second === 'string';
    const options = chain ? authorizeChain(day, raw) : authorizeReservation(day, raw);
    const id = 'T' + String(day.next++).padStart(4, '0');
    const trip = {
      id, plot: options.plot, vehicle: options.vehicle,
      liters: chain ? raw.liters + raw.secondLiters : raw.liters,
      slot: options.at, until: options.end, route: options.route, loadMinutes: options.load,
      status: 'reserved', acceptedAt: day.now, at: day.now, drawnAt: null, deliveredAt: null,
      cargo: 0, actual: 0, returned: 0, loss: 0,
    };
    if (chain) {
      trip.second = raw.second;
      trip.secondLiters = raw.secondLiters;
      trip.stops = [
        { plot: options.plot, liters: raw.liters, actual: 0, at: null, skipped: false },
        { plot: raw.second, liters: raw.secondLiters, actual: 0, at: null, skipped: false },
      ];
    }
    day.trips[id] = trip;
    return { trip, amount: trip.liters };
  },
  cancel(day, raw, trip) {
    runState(trip, 'reserved');
    atTime(day, raw);
    trip.status = 'cancelled';
    return { trip, amount: trip.liters };
  },
  draw(day, raw, trip) {
    runState(trip, 'reserved');
    atTime(day, raw);
    ensure(raw.at >= trip.slot && raw.at <= trip.slot + trip.loadMinutes,
      'slot', '未到取水窗口或预约已过时，需撤回再约', 409, { from: trip.slot, to: trip.slot + trip.loadMinutes });
    const busy = Object.values(day.trips).find(row => row.vehicle === trip.vehicle && row.id !== trip.id
      && continuing.has(row.status) && row.status !== 'reserved');
    ensure(!busy, 'occupied', '车辆仍承担上一趟补水', 409, { trip: busy?.id });
    ensure(day.stock >= trip.liters, 'stock', '井边实物不足', 409);
    trip.drawnAt = raw.at;
    trip.cargo = trip.liters;
    day.stock -= trip.liters;
    trip.status = 'loaded';
    return { trip, amount: trip.liters };
  },
  deliver(day, raw, trip) {
    runState(trip, 'loaded');
    const at = atTime(day, raw);
    const max = isChain(trip) ? trip.stops[0].liters : trip.cargo;
    const actual = integer(raw.actual, '交收水量', 0, max);
    ensure(at >= trip.drawnAt + trip.route.out.minutes, 'early', '预计尚未到达地块', 409,
      { earliest: trip.drawnAt + trip.route.out.minutes });
    if (isChain(trip)) {
      const stop = trip.stops[0];
      stop.actual = actual;
      stop.at = at;
      trip.actual += actual;
    } else {
      trip.actual = actual;
    }
    trip.cargo -= actual;
    trip.deliveredAt = at;
    trip.status = 'delivered';
    return { trip, amount: actual };
  },
  relay(day, raw, trip) {
    runState(trip, 'delivered');
    ensure(isChain(trip), 'phase', '本趟只有一处交收，请直接回井清点', 409);
    const stop = trip.stops[1];
    ensure(!stop.skipped && stop.at === null, 'phase', '第二处交收已办理', 409);
    const at = atTime(day, raw);
    const earliest = trip.deliveredAt + trip.route.watering + trip.route.leg.minutes;
    ensure(at >= earliest, 'early', '预计尚未到达第二处地块', 409, { earliest });
    ensure(at <= areas[stop.plot].before, 'late', '实际到达晚于第二处收水时限，承诺不再履行', 409,
      { until: areas[stop.plot].before });
    ensure(trip.cargo > 0, 'empty', '车上已无余水，第二处承诺不再履行', 409);
    ensure(trip.cargo >= areas[stop.plot].minimum, 'minimum',
      '余水低于第二处起送量，承诺不再履行，请登记停送', 409, { minimum: areas[stop.plot].minimum });
    const actual = integer(raw.actual, '交收水量', 1, Math.min(stop.liters, trip.cargo));
    stop.actual = actual;
    stop.at = at;
    trip.actual += actual;
    trip.cargo -= actual;
    trip.deliveredAt = at;
    return { trip, amount: actual };
  },
  skip(day, raw, trip) {
    runState(trip, 'delivered');
    ensure(isChain(trip), 'phase', '本趟只有一处交收，无需停办第二处', 409);
    const stop = trip.stops[1];
    ensure(!stop.skipped && stop.at === null, 'phase', '第二处交收已办理', 409);
    atTime(day, raw);
    const reasons = { late: 'late', empty: 'empty', minimum: 'minimum' };
    ensure(Object.hasOwn(reasons, raw.reason), 'reason', '请选择第二处不再履行的原因', 422);
    const earliest = trip.deliveredAt + trip.route.watering + trip.route.leg.minutes;
    if (raw.reason === 'late') {
      ensure(raw.at >= earliest, 'early', '预计尚未到达第二处地块', 409, { earliest });
      ensure(raw.at > areas[stop.plot].before, 'late', '当前仍在第二处收水时限内，可继续履行', 409,
        { until: areas[stop.plot].before });
    } else if (raw.reason === 'empty') {
      ensure(raw.at >= earliest, 'early', '预计尚未到达第二处地块', 409, { earliest });
      ensure(trip.cargo === 0, 'empty', '车上仍有余水，第二处可继续履行', 409);
    } else {
      ensure(raw.at >= earliest, 'early', '预计尚未到达第二处地块', 409, { earliest });
      ensure(trip.cargo > 0 && trip.cargo < Math.min(stop.liters, areas[stop.plot].minimum),
        'minimum', '当前余水仍达到第二处起送量，可继续履行', 409);
    }
    stop.skipped = true;
    stop.at = raw.at;
    return { trip, amount: 0 };
  },
  settle(day, raw, trip) {
    runState(trip, 'delivered');
    const at = atTime(day, raw);
    if (isChain(trip)) {
      const stop = trip.stops[1];
      ensure(stop.at !== null, 'phase', '第二处交收尚未判定，请先办理或停办', 409);
      const backFrom = stop.skipped ? trip.route.backFirst : trip.route.back;
      const origin = stop.skipped ? trip.stops[0].at : stop.at;
      ensure(at >= origin + backFrom.minutes, 'early', '预计尚未返回井口', 409,
        { earliest: origin + backFrom.minutes });
    } else {
      ensure(at >= trip.deliveredAt + trip.route.back.minutes, 'early', '预计尚未返回井口', 409,
        { earliest: trip.deliveredAt + trip.route.back.minutes });
    }
    const back = integer(raw.back, '回井水量', 0, trip.cargo);
    trip.returned = back;
    trip.loss = trip.cargo - back;
    trip.status = 'closed';
    trip.cargo = 0;
    day.stock += back;
    return { trip, amount: back };
  },
};

function eventPlot(trip, action) {
  if (!isChain(trip)) return trip.plot;
  if (action === 'relay' || action === 'skip') return trip.stops[1].plot;
  return trip.stops[0].plot;
}

export function record(input, raw) {
  revision(raw.revision, input.revision);
  ensure(Object.hasOwn(commands, raw.action), 'action', '不支持这项办理', 404);
  const reason = note(raw.note);
  const trip = raw.action === 'reserve' ? undefined : Object.hasOwn(input.trips, raw.id) && input.trips[raw.id];
  ensure(raw.action === 'reserve' || trip, 'trip', '找不到该趟补水任务', 404);

  const day = structuredClone(input);
  const { trip: changed, amount } = commands[raw.action](day, raw, trip ? day.trips[trip.id] : undefined);
  day.revision++;
  day.now = raw.action === 'reserve' ? day.now : raw.at;
  changed.at = day.now;
  const report = verifyAmounts(day);
  const plot = eventPlot(changed, raw.action);
  const entry = {
    seq: day.revision, trip: changed.id, action: raw.action, label: actionNames[raw.action], at: day.now,
    plot: points[plot].name, vehicle: fleet[changed.vehicle].name,
    stop: isChain(changed) ? (raw.action === 'relay' || raw.action === 'skip' ? 2
      : raw.action === 'settle' ? 0 : 1) : 0,
    amount, status: changed.status, note: reason, available: report.usable,
    inTransit: report.onTruck, accounted: report.ledgerWater,
  };
  day.events.push(entry);
  return { day, receipt: { revision: day.revision, id: changed.id,
    plot: areas[plot].id, status: changed.status, event: entry } };
}
