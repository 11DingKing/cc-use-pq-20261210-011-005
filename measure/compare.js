import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright-core';
import { service } from '../dispatch/server.js';
import { browserWindow } from './window.js';

async function call(origin, body, operation) {
  const request = body && {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Water-Operation': operation ?? randomUUID() },
    body: JSON.stringify(body),
  };
  const response = await fetch(origin + (body ? '/api/actions' : '/api/desk'), request);
  return { code: response.status, body: await response.json() };
}

async function booking(page, origin) {
  await page.goto(origin);
  await page.getByRole('heading', { name: '北梁养护站' }).waitFor();
  await page.getByText('比较各车和地块').click();
  const summary = page.getByRole('table', { name: '当前可办条件' });
  await summary.waitFor();
  assert.match(await summary.getByRole('row').filter({ hasText: '南沟幼苗区' }).filter({ hasText: '补水大车' }).innerText(), /不通行/);
  const reserveForm = page.locator('form', { has: page.getByRole('button', { name: '确认预约' }) });
  await reserveForm.getByLabel('目标地块').selectOption('N1');
  await reserveForm.getByLabel('调度车辆').selectOption('V1');
  await reserveForm.getByLabel('预约水量（升）').fill('200');
  await reserveForm.getByLabel('预约说明').fill('北坡幼苗补水');
  await reserveForm.getByRole('button', { name: '确认预约' }).click();
  await page.getByText('已创建预约 T0001').waitFor();
}
async function perform(page, label, at, memo, version, water) {
  await page.getByLabel('现场分钟').fill(String(at));
  if (water) await page.getByLabel(water.label).fill(String(water.liters));
  await page.getByLabel('办理说明').fill(memo);
  await page.getByRole('button', { name: label }).click();
  await page.locator('.mobile[data-revision="' + version + '"]').waitFor();
}
async function performForm(page, label, at, memo, version, water) {
  const form = page.locator('form', { has: page.getByRole('button', { name: label }) }).first();
  await form.getByLabel('现场分钟').fill(String(at));
  if (water) await form.getByLabel(water.label).fill(String(water.liters));
  await form.getByLabel('办理说明').fill(memo);
  await form.getByRole('button', { name: label }).click();
  await page.locator('.mobile[data-revision="' + version + '"]').waitFor();
}
async function chainBooking(origin) {
  const body = {
    action: 'reserve', revision: 0, plot: 'N1', second: 'N2', vehicle: 'V2',
    slot: 0, liters: 200, secondLiters: 150, note: '山腰连坡顶联运',
  };
  const response = await fetch(origin + '/api/actions', {
    method: 'POST', headers: { 'Content-Type': 'application/json',
      'X-Water-Operation': randomUUID() }, body: JSON.stringify(body),
  });
  assert.equal(response.status, 201);
  return response.json();
}

async function chainShowcase(browser, mode) {
  const local = service(resolve('dist', mode));
  await new Promise(done => local.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + local.address().port;
  const truck = await browserWindow(browser, true);
  const desk = await browserWindow(browser, false);
  const budget = 14 * 1024;
  const phonePhaseNames = [];
  try {
    await desk.phase('井边登记联运趟次', async () => {
      const receipt = await chainBooking(origin);
      assert.equal(receipt.id, 'T0001');
      assert.equal(receipt.status, 'reserved');
    }, true);
    await truck.phase('390 像素冷缓存打开车辆链接', async () => {
      await truck.page.goto(origin + '/mobile/V2');
      await truck.page.getByRole('heading', { name: '补水大车' }).waitFor();
      await truck.page.getByRole('button', { name: '井口取水' }).waitFor();
      // 首屏仅凭首个数据包就能看到两处承诺与第二处待办理状态
      await truck.page.getByText('第1处 · 北梁幼苗区').waitFor();
      await truck.page.getByText('第2处 · 西坡补栽区').waitFor();
      await truck.page.getByText('承诺 200 升').waitFor();
      await truck.page.getByText('承诺 150 升').waitFor();
    }, true);
    phonePhaseNames.push('390 像素冷缓存打开车辆链接');
    await truck.phase('联运取水', async () => {
      await perform(truck.page, '井口取水', 3, '井口一次装足两处水量', 2);
      await truck.page.getByRole('button', { name: '第一处确认实送' }).waitFor();
    });
    phonePhaseNames.push('联运取水');
    await truck.phase('第一处部分拒收', async () => {
      await performForm(truck.page, '第一处确认实送', 48, '山腰只收 120 升', 3,
        { label: '实送升数', liters: 120 });
      // 第一处拒收不覆盖第二处：第二处仍应履行，余水与最多可交量直接可见
      await truck.page.getByText('第二处仍应履行').waitFor();
      await truck.page.getByText('最多可交 150 升').waitFor();
      await truck.page.getByRole('button', { name: '第二处确认实送' }).waitFor();
    });
    phonePhaseNames.push('第一处部分拒收');
    await truck.phase('第二处照实签收', async () => {
      await performForm(truck.page, '第二处确认实送', 83, '坡顶独立接收人签收 150 升', 4,
        { label: '实送升数', liters: 150 });
      await truck.page.getByRole('button', { name: '结清回井' }).waitFor();
      await truck.page.getByText('停送 0 升').waitFor({ state: 'hidden' });
    });
    phonePhaseNames.push('第二处照实签收');
    const report = await truck.report();
    const usedPhases = report.phases.filter(row => phonePhaseNames.includes(row.name));
    assert.equal(usedPhases.length, phonePhaseNames.length);
    // 到第二处可办理有效动作为止，JavaScript 线路传输总量维持在 14 KiB 内
    const jsWire = usedPhases.reduce((sum, row) => sum + row.scripts.transfer, 0);
    const coldWire = usedPhases[0].scripts.transfer;
    assert.ok(coldWire > 0);
    // 拆分构建下冷缓存后的 JavaScript 线路传输总量维持在 14 KiB 内；
    // 整包构建把全部视图打进单文件，只参与同源功能对照，不适用该线路预算。
    if (mode === 'split') {
      assert.ok(jsWire <= budget, '联运手机端 JS 传输 ' + jsWire + ' 字节超过 14 KiB 预算');
    }
    await truck.phase('返井清点合成完整凭据', async () => {
      await performForm(truck.page, '结清回井', 125, '余 75 升回井，5 升途中损耗', 5,
        { label: '回井升数', liters: 75 });
      await truck.page.getByRole('heading', { name: '暂无待办' }).waitFor();
    });
    const totals = (await call(origin)).body.figures;
    assert.deepEqual(totals, { stock: 1045, usable: 1045, reserved: 0, cargo: 0,
      delivered: 270, lost: 5, starting: 1320 });
    await desk.phase('联运结算两处凭据', async () => {
      await desk.page.goto(origin + '/settlement?trip=T0001');
      const evidence = await desk.page.getByRole('table', { name: '两处交收凭据' });
      await evidence.waitFor();
      await evidence.getByText('北梁幼苗区').waitFor();
      await evidence.getByText('西坡补栽区').waitFor();
      await desk.page.getByRole('table', { name: '预约与实际办理' }).waitFor();
    }, true);
    assert.deepEqual(report.error, []);
    assert.ok(report.phases.every(row => !row.overflow));
    return { jsWire, budget, totals, report, coldWire };
  } finally {
    await Promise.all([truck.close(), desk.close()]);
    local.closeAllConnections();
    await new Promise(done => local.close(done));
  }
}

async function chainSkipShowcase(browser, mode) {
  const local = service(resolve('dist', mode));
  await new Promise(done => local.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + local.address().port;
  const truck = await browserWindow(browser, true);
  try {
    await fetch(origin + '/api/actions', {
      method: 'POST', headers: { 'Content-Type': 'application/json',
        'X-Water-Operation': randomUUID() },
      body: JSON.stringify({ action: 'reserve', revision: 0, plot: 'N1', second: 'N2',
        vehicle: 'V2', slot: 0, liters: 200, secondLiters: 150, note: '可能晚到的联运' }),
    });
    await truck.phase('冷开联运任务', async () => {
      await truck.page.goto(origin + '/mobile/V2');
      await truck.page.getByRole('button', { name: '井口取水' }).waitFor();
    }, true);
    await truck.phase('取水并在第一处交清', async () => {
      await perform(truck.page, '井口取水', 3, '装水', 2);
      await performForm(truck.page, '第一处确认实送', 48, '山腰收 200 升', 3,
        { label: '实送升数', liters: 200 });
      // 时限内显示第二处实送，停送入口提示当前仍应履行
      await truck.page.getByRole('button', { name: '第二处确认实送' }).waitFor();
      await truck.page.getByText('第二处当前仍应履行').waitFor();
    });
    await truck.phase('晚到后第二处资格改判为停送', async () => {
      // 以现场分钟 426 试探实送会被后端按时限拒绝
      const refused = await fetch(origin + '/api/actions', {
        method: 'POST', headers: { 'Content-Type': 'application/json',
          'X-Water-Operation': randomUUID() },
        body: JSON.stringify({ action: 'relay', revision: 3, id: 'T0001',
          at: 426, actual: 10, note: '晚到强交' }),
      });
      assert.equal(refused.status, 409);
      assert.equal((await refused.json()).code, 'late');
      // 车手按实际晚到时间在停送表单选择迟到原因提交
      await performForm(truck.page, '第二处停送登记', 426, '实际晚到，第二处不再履行', 4);
      await truck.page.getByText('停送 0 升').waitFor();
      // 第一处记录仍然保留，没有被停送覆盖
      await truck.page.getByText('实送 200 升').waitFor();
      await truck.page.getByRole('button', { name: '结清回井' }).waitFor();
    });
    await truck.phase('从第一处原路返井清点', async () => {
      await performForm(truck.page, '结清回井', 470, '150 升原车带回', 5,
        { label: '回井升数', liters: 150 });
      await truck.page.getByRole('heading', { name: '暂无待办' }).waitFor();
    });
    const totals = (await call(origin)).body.figures;
    assert.deepEqual(totals, { stock: 1120, usable: 1120, reserved: 0, cargo: 0,
      delivered: 200, lost: 0, starting: 1320 });
    const report = await truck.report();
    assert.deepEqual(report.error, []);
    assert.ok(report.phases.every(row => !row.overflow));
    return { totals };
  } finally {
    await truck.close();
    local.closeAllConnections();
    await new Promise(done => local.close(done));
  }
}
async function download(page) {
  const waiting = page.waitForEvent('download');
  await page.getByRole('link', { name: '下载补水 CSV' }).click();
  const file = await waiting;
  assert.equal(file.suggestedFilename(), 'watering-register.csv');
  const chunks = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function showcase(browser, mode) {
  const local = service(resolve('dist', mode));
  await new Promise(done => local.listen(0, '127.0.0.1', done));
  const origin = 'http://127.0.0.1:' + local.address().port;
  const desk = await browserWindow(browser, false);
  const truck = await browserWindow(browser, true);
  try {
    await desk.phase('井边预约', () => booking(desk.page, origin), true);
    await truck.phase('车辆冷开', async () => {
      await truck.page.goto(origin + '/mobile/V1');
      await truck.page.getByRole('heading', { name: '北梁幼苗区' }).waitFor();
      await truck.page.getByRole('button', { name: '井口取水' }).waitFor();
    }, true);
    await truck.phase('取水与陈旧动作', async () => {
      await perform(truck.page, '井口取水', 3, '井口装水', 2);
      const stale = await call(origin, { action: 'cancel', id: 'T0001', revision: 1, at: 3, note: '旧端拟撤回' });
      assert.equal(stale.code, 409);
      assert.equal(stale.body.code, 'stale');
      await truck.page.getByRole('button', { name: '确认实送' }).waitFor();
    });
    await truck.phase('断线确认和重试同一个回执', async () => {
      await truck.offline(true);
      await truck.page.getByLabel('现场分钟').fill('45');
      await truck.page.getByLabel('实送升数').fill('160');
      await truck.page.getByLabel('办理说明').fill('石阶上只送到一部分');
      await truck.page.getByRole('button', { name: '确认实送' }).click();
      await truck.page.getByRole('button', { name: '重试刚才办理' }).waitFor();
      assert.equal((await call(origin)).body.figures.cargo, 200);
      await truck.offline(false);
      await truck.page.getByRole('button', { name: '重试刚才办理' }).click();
      await truck.page.locator('.mobile[data-revision="3"]').waitFor();
      await truck.page.getByRole('button', { name: '结清回井' }).waitFor();
    });
    await truck.phase('回井计量', async () => {
      await perform(truck.page, '结清回井', 75, '其余有 5 升途中损耗', 4, { label: '回井升数', liters: 35 });
      await truck.page.getByRole('heading', { name: '暂无待办' }).waitFor();
    });
    const totals = (await call(origin)).body.figures;
    assert.deepEqual(totals, { stock: 1155, usable: 1155, reserved: 0, cargo: 0, delivered: 160, lost: 5, starting: 1320 });

    await desk.phase('打开路线详情', async () => {
      await desk.page.goto(origin + '/map?trip=T0001');
      await desk.page.getByRole('table', { name: '推荐路线' }).waitFor();
    }, true);
    await desk.phase('按需展开山路图', async () => {
      await desk.page.getByRole('button', { name: '展开山路图' }).click();
      await desk.page.getByRole('img', { name: '补水路线示意图' }).waitFor();
      await desk.page.getByLabel('图示方向').selectOption('all');
    });
    await desk.phase('从账房查该趟结算', async () => {
      await desk.page.goto(origin + '/settlement?trip=T0001');
      await desk.page.getByRole('table', { name: '预约与实际办理' }).waitFor();
      await desk.page.getByText('出井水量中有 5 升按回井清点归为损耗。').waitFor();
    }, true);
    const csv = await desk.phase('按任务读取原据', async () => {
      await desk.page.getByRole('link', { name: '查看同版本原据' }).click();
      const evidence = desk.page.getByRole('table', { name: '现场水量原据' });
      await evidence.getByText('地块实送').waitFor();
      assert.equal(await evidence.getByRole('row').count(), 5);
      const text = await download(desk.page);
      assert.match(text, /"回井水量"|车辆回井/);
      assert.doesNotMatch(text, /旧端拟撤回/);
      return text;
    }, true);
    const small = await truck.report();
    const operator = await desk.report();
    assert.deepEqual(small.error, []);
    assert.deepEqual(operator.error, []);
    assert.ok(small.phases.every(row => !row.overflow));
    return { small, operator, totals, csv };
  } finally {
    await Promise.all([truck.close(), desk.close()]);
    local.closeAllConnections();
    await new Promise(done => local.close(done));
  }
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? undefined,
  args: ['--no-sandbox', '--disable-dev-shm-usage'] });
try {
  const manifest = JSON.parse(await readFile('dist/split/manifest.json', 'utf8'));
  const split = await showcase(browser, 'split');
  const single = await showcase(browser, 'single');
  assert.deepEqual(split.totals, single.totals);
  assert.equal(split.csv, single.csv);
  const cold = split.small.phases[0];
  const all = single.small.phases[0];
  assert.deepEqual(cold.scripts.runs.map(row => row.path), [manifest.entry]);
  assert.deepEqual(cold.data.runs.map(row => row.path), ['/api/vehicle/V1']);
  assert.ok(cold.scripts.body < all.scripts.body * .65);
  const map = manifest.files.find(row => row.source.includes('handheld/map-paint.js'));
  assert.equal(split.operator.phases.find(p => p.name === '打开路线详情').scripts.runs.some(row => row.path === map.href), false);
  assert.equal(split.operator.phases.find(p => p.name === '按需展开山路图').scripts.runs.some(row => row.path === map.href), true);
  const chainSplit = await chainShowcase(browser, 'split');
  const chainSingle = await chainShowcase(browser, 'single');
  assert.deepEqual(chainSplit.totals, chainSingle.totals);
  assert.ok(chainSplit.jsWire <= chainSplit.budget);
  assert.ok(chainSplit.coldWire <= chainSplit.budget);
  assert.ok(chainSingle.jsWire > chainSplit.jsWire);
  const skipSplit = await chainSkipShowcase(browser, 'split');
  const skipSingle = await chainSkipShowcase(browser, 'single');
  assert.deepEqual(skipSplit.totals, skipSingle.totals);
  console.log(JSON.stringify({ chromium: browser.version(),
    cold: { split: cold.scripts.body, single: all.scripts.body,
      splitWire: cold.scripts.transfer, singleWire: all.scripts.transfer },
    chain: {
      splitWire: chainSplit.jsWire, singleWire: chainSingle.jsWire,
      budget: chainSplit.budget, coldSplitWire: chainSplit.coldWire,
    },
    results: [split, single],
  }, null, 2));
} finally { await browser.close(); }
