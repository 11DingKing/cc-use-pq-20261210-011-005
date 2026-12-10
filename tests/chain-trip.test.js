import assert from 'node:assert/strict';
import { test } from 'node:test';
import { areas, fleet } from '../watershed/terrain.js';
import { chainItinerary } from '../watershed/pathfinder.js';
import { chainQuote, authorizeChain } from '../dispatch/candidates.js';
import { freshDay, record } from '../dispatch/shift.js';
import { totals } from '../dispatch/quantities.js';
import { deskSnapshot, evidenceCsv, mapSnapshot, vehicleSnapshot } from '../dispatch/readout.js';
import { settlement } from '../dispatch/settlement.js';

const book = (day = freshDay(), fields = {}) => record(day, {
  action: 'reserve', revision: day.revision, plot: 'N1', second: 'N2', vehicle: 'V2',
  slot: 0, liters: 200, secondLiters: 150, note: '山腰连坡顶联运', ...fields,
}).day;
const act = (day, action, fields = {}) => record(day, {
  revision: day.revision, action, id: 'T0001', note: '当班办理', ...fields,
}).day;

test('联运路线按同一车辆逐段可行，任一段不通行则整体不可预约', () => {
  const route = chainItinerary(areas.N1, areas.N2, fleet.V2);
  assert.deepEqual(route.out.nodes, ['W0', 'G0', 'G2', 'G3', 'N1']);
  assert.deepEqual(route.leg.nodes, ['N1', 'G3', 'N2']);
  assert.deepEqual(route.back.nodes, ['N2', 'G3', 'G2', 'G0', 'W0']);
  assert.equal(route.out.minutes, 39);
  assert.equal(route.leg.minutes, 19);
  assert.equal(route.back.minutes, 42);
  assert.equal(route.backFirst.minutes, 39);
  assert.equal(route.elapsed, 39 + 16 + 19 + 16 + 42);
  assert.equal(route.names[0], '院井');
  assert.equal(route.names.at(-1), '院井');
  assert.equal(chainItinerary(areas.N5, areas.N4, fleet.V2), null);
  const blocked = chainQuote(freshDay(), { plot: 'N5', second: 'N4', vehicle: 'V2', from: 0 });
  assert.equal(blocked.reason, 'route');
});

test('联运预约一次锁住两处地块需求和同一车井水，不重复占用井水', () => {
  const day = book();
  const trip = day.trips.T0001;
  assert.equal(trip.liters, 350);
  assert.equal(trip.stops.length, 2);
  assert.deepEqual(trip.stops.map(stop => [stop.plot, stop.liters, stop.actual, stop.at, stop.skipped]),
    [['N1', 200, 0, null, false], ['N2', 150, 0, null, false]]);
  const summary = totals(day);
  assert.equal(summary.reserved, 350);
  assert.equal(summary.usable, 1320 - 350);
  assert.deepEqual(summary.byPlot.N1, { promised: 200, delivered: 0 });
  assert.deepEqual(summary.byPlot.N2, { promised: 150, delivered: 0 });
  assert.equal(deskSnapshot(day).plots.find(row => row.id === 'N1').open, 460 - 200);
  assert.throws(() => book(freshDay(), { plot: 'N1', second: 'N1' }), { code: 'plot' });
  assert.throws(() => book(freshDay(), { secondLiters: 99 }), { code: 'number' });
  const later = book(freshDay(), { slot: 60 });
  assert.throws(() => authorizeChain(later, {
    plot: 'N1', second: 'N2', vehicle: 'V2', slot: 20, liters: 200, secondLiters: 150,
  }), { code: 'occupied' });
});

test('第一处部分拒收后，第二处按余水和实际时间再判，两处签收互不覆盖', () => {
  let day = act(book(), 'draw', { at: 3 });
  assert.equal(totals(day).stock, 1320 - 350);
  day = act(day, 'deliver', { at: 48, actual: 120 });
  const trip = day.trips.T0001;
  assert.equal(trip.stops[0].actual, 120);
  assert.equal(trip.stops[1].actual, 0);
  assert.equal(trip.cargo, 230);
  assert.equal(trip.actual, 120);
  assert.deepEqual(totals(day).byPlot.N1, { promised: 0, delivered: 120 });
  assert.deepEqual(totals(day).byPlot.N2, { promised: 0, delivered: 0 });
  const snapshot = vehicleSnapshot(day, 'V2');
  assert.deepEqual(snapshot.trip.actions.map(row => row.id), ['relay', 'skip']);
  const relay = snapshot.trip.actions[0];
  assert.equal(relay.max, 150);
  assert.equal(relay.from, 48 + 16 + 19);
  assert.equal(relay.to, areas.N2.before);
  // 资格仍在时停送入口保留但标记为可履行，理由不成立的停送会被后端拒绝
  assert.equal(snapshot.trip.actions[1].eligible, true);
  assert.throws(() => act(day, 'skip', { at: 83, reason: 'late' }), { code: 'late' });
  // 早到、迟到、超量都被挡住
  assert.throws(() => act(day, 'relay', { at: 82, actual: 10 }), { code: 'early' });
  assert.throws(() => act(day, 'relay', { at: 83, actual: 151 }), { code: 'number' });
  day = act(day, 'relay', { at: 83, actual: 150 });
  assert.equal(day.trips.T0001.stops[0].actual, 120);
  assert.equal(day.trips.T0001.stops[1].actual, 150);
  assert.equal(day.trips.T0001.cargo, 80);
  assert.equal(day.trips.T0001.actual, 270);
  assert.deepEqual(totals(day).byPlot.N2, { promised: 0, delivered: 150 });
  assert.deepEqual(totals(day).byPlot.N1, { promised: 0, delivered: 120 });
  // 第二处办理后不能重复办理或跳过
  assert.throws(() => act(day, 'relay', { at: 90, actual: 1 }), { code: 'phase' });
  assert.throws(() => act(day, 'skip', { at: 90, reason: 'empty' }), { code: 'phase' });
  const afterRelay = vehicleSnapshot(day, 'V2');
  assert.equal(afterRelay.trip.actions[0].id, 'settle');
  assert.equal(afterRelay.trip.actions[0].from, 83 + 42);
  assert.throws(() => act(day, 'settle', { at: 124, back: 80 }), { code: 'early' });
  day = act(day, 'settle', { at: 125, back: 75 });
  assert.equal(day.trips.T0001.loss, 5);
  assert.equal(totals(day).ledgerWater, 1320);
  assert.equal(totals(day).stock, 1320 - 270 - 5);
});

test('第二处迟到时承诺不再履行，停送后从第一处直接回井且不覆盖第一处记录', () => {
  let day = act(book(), 'draw', { at: 3 });
  day = act(day, 'deliver', { at: 48, actual: 200 });
  assert.equal(day.trips.T0001.cargo, 150);
  // 时限内不能以迟到为由停送
  assert.throws(() => act(day, 'skip', { at: 400, reason: 'late' }), { code: 'late' });
  // 超过 N2 的 before=425 后，relay 被拒绝
  assert.throws(() => act(day, 'relay', { at: 426, actual: 10 }), { code: 'late' });
  day = act(day, 'skip', { at: 426, reason: 'late' });
  const trip = day.trips.T0001;
  assert.equal(trip.stops[0].actual, 200);
  assert.equal(trip.stops[1].actual, 0);
  assert.equal(trip.stops[1].skipped, true);
  assert.equal(trip.stops[1].at, 426);
  assert.equal(trip.cargo, 150);
  assert.deepEqual(totals(day).byPlot.N2, { promised: 0, delivered: 0 });
  const actions = vehicleSnapshot(day, 'V2').trip.actions;
  assert.equal(actions[0].id, 'settle');
  // 从第一处（48 分）走 backFirst=39 分，最早 87 分；但时间不可倒退，所以下限是当前 426
  assert.equal(actions[0].from, 426);
  assert.throws(() => act(day, 'settle', { at: 425, back: 150 }), { code: 'number' });
  day = act(day, 'settle', { at: 470, back: 150 });
  assert.equal(day.trips.T0001.loss, 0);
  assert.equal(totals(day).stock, 1320 - 200);
  assert.equal(totals(day).ledgerWater, 1320);
});

test('余水低于第二处起送量时只允许停送，余水为零时空车停送', () => {
  // 第一处实送不能超过自身承诺，因此低于起送量/空车是现场盘点出的状态，
  // 这里直接调整车载余水，验证读模型动作与后端守卫对该状态的判定一致。
  let day = freshDay();
  day = record(day, { action: 'reserve', revision: 0, plot: 'N1', second: 'N3', vehicle: 'V2',
    slot: 0, liters: 270, secondLiters: 80, note: '联运 N3' }).day;
  day = act(day, 'draw', { at: 3 });
  day = act(day, 'deliver', { at: 48, actual: 270 });
  assert.equal(day.trips.T0001.cargo, 80);
  let actions = vehicleSnapshot(day, 'V2').trip.actions;
  assert.deepEqual(actions.map(row => row.id), ['relay', 'skip']);
  assert.equal(actions[1].eligible, true);
  // 现场盘点余水只剩 70，低于 N3 起送量 80（差额按在途损耗同步，保持账面守恒）
  day.trips.T0001.cargo = 70;
  day.stock += 10;
  actions = vehicleSnapshot(day, 'V2').trip.actions;
  assert.deepEqual(actions.map(row => row.id), ['skip']);
  assert.equal(actions[0].reason, 'minimum');
  assert.equal(actions[0].eligible, false);
  assert.throws(() => record(day, { revision: day.revision, action: 'relay', id: 'T0001',
    at: 110, actual: 70, note: '强行交收' }), { code: 'minimum' });
  assert.throws(() => record(day, { revision: day.revision, action: 'skip', id: 'T0001',
    at: 110, reason: 'empty', note: '无水停送' }), { code: 'empty' });
  day = record(day, { revision: day.revision, action: 'skip', id: 'T0001',
    at: 110, reason: 'minimum', note: '余水不足起送' }).day;
  assert.equal(day.trips.T0001.stops[1].skipped, true);
  // 空车分支
  day = freshDay();
  day = record(day, { action: 'reserve', revision: 0, plot: 'N1', second: 'N2', vehicle: 'V2',
    slot: 0, liters: 200, secondLiters: 150, note: '联运' }).day;
  day = act(day, 'draw', { at: 3 });
  day = act(day, 'deliver', { at: 48, actual: 200 });
  day.trips.T0001.cargo = 0;
  day.stock += 150;
  actions = vehicleSnapshot(day, 'V2').trip.actions;
  assert.deepEqual(actions.map(row => row.id), ['skip']);
  assert.equal(actions[0].reason, 'empty');
  assert.equal(actions[0].eligible, false);
  assert.throws(() => record(day, { revision: day.revision, action: 'relay', id: 'T0001',
    at: 83, actual: 1, note: '无水强交' }), { code: 'empty' });
  day = record(day, { revision: day.revision, action: 'skip', id: 'T0001',
    at: 83, reason: 'empty', note: '车上已无水' }).day;
  assert.equal(day.trips.T0001.stops[1].skipped, true);
  assert.equal(day.trips.T0001.cargo, 0);
});

test('联运结算合并两处实送、拒收和剩余为一趟完整凭据', () => {
  let day = act(book(), 'draw', { at: 3 });
  day = act(day, 'deliver', { at: 48, actual: 120 });
  day = act(day, 'relay', { at: 83, actual: 140 });
  day = act(day, 'settle', { at: 130, back: 82 });
  const statement = settlement(day, 'T0001');
  assert.equal(statement.chain, true);
  assert.equal(statement.secondPlot, '西坡补栽区');
  assert.deepEqual(statement.amounts.stops.map(stop => [stop.received, stop.refused, stop.skipped]),
    [[120, 80, false], [140, 10, false]]);
  assert.equal(statement.amounts.requested, 350);
  assert.equal(statement.amounts.received, 260);
  assert.equal(statement.amounts.returned, 82);
  assert.equal(statement.amounts.lost, 8);
  const labels = statement.checkpoints.map(row => row.label);
  assert.deepEqual(labels, ['预约', '取水', '第一处送达', '第二处交收判定', '回井']);
  const kinds = statement.findings.map(row => row.kind);
  assert.ok(kinds.includes('short'));
  const map = mapSnapshot(day, 'T0001');
  assert.equal(map.trip.leg.nodes[0], 'N1');
  assert.equal(map.trip.backFirst.nodes.at(-1), 'W0');
  const csv = evidenceCsv(day, { version: 5, trip: 'T0001' });
  assert.match(csv, /第一处/);
  assert.match(csv, /第二处/);
  assert.match(csv, /次处实送/);
  const events = day.events.filter(row => row.trip === 'T0001');
  assert.deepEqual(events.map(row => row.action),
    ['reserve', 'draw', 'deliver', 'relay', 'settle']);
  assert.deepEqual(events.map(row => row.amount), [350, 350, 120, 140, 82]);
  assert.deepEqual(events.map(row => row.plot),
    ['北梁幼苗区', '北梁幼苗区', '北梁幼苗区', '西坡补栽区', '北梁幼苗区']);
  assert.deepEqual(events.map(row => row.stop), [1, 1, 1, 2, 0]);
  assert.ok(events.every(row => row.accounted === 1320));
});

test('联运趟次在车辆未结清前同样阻塞同车新承诺，撤回只发生在取水前', () => {
  let day = act(book(), 'draw', { at: 3 });
  const busy = chainQuote(day, { plot: 'N3', second: 'N4', vehicle: 'V2', from: 100 });
  assert.equal(busy.reason, 'out');
  assert.throws(() => act(day, 'cancel', { at: 4 }), { code: 'phase' });
  const reserved = book();
  assert.throws(() => act(reserved, 'deliver', { at: 40, actual: 10 }), { code: 'phase' });
  const cancelled = act(reserved, 'cancel', { at: 4 });
  assert.equal(totals(cancelled).usable, 1320);
  assert.equal(settlement(cancelled, 'T0001').findings[0].kind, 'released');
});
