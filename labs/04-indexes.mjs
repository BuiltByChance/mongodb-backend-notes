import assert from 'node:assert/strict';

function listStages(plan) {
  if (plan === null || typeof plan !== 'object') return [];
  const children = Object.values(plan).flatMap(listStages);
  return typeof plan.stage === 'string' ? [plan.stage, ...children] : children;
}

export default async function run(db) {
  const orders = db.collection('orders');
  const start = Date.UTC(2025, 0, 1);
  await orders.insertMany(Array.from({ length: 240 }, (_, id) => ({
    _id: id,
    tenant: `t${id % 4}`,
    placedAt: new Date(start + Math.floor(id / 12) * 86400000),
    amountCents: id * 100,
    remark: '待配送',
  })));

  const view = { _id: 1, placedAt: 1, amountCents: 1 };
  const order = { placedAt: -1, _id: -1 };
  const filter = { tenant: 't0', amountCents: { $gte: 20000 } };
  const query = () => orders.find(filter, { projection: view }).sort(order).limit(2);
  const planBefore = await query().explain('executionStats');
  const indexName = await orders.createIndex(
    { tenant: 1, placedAt: -1, _id: -1, amountCents: 1 },
    { name: 'tenant_recent_amount' },
  );
  const planAfter = await query().hint(indexName).explain('executionStats');
  const summaries = [planBefore, planAfter].map(plan => {
    const { nReturned, totalKeysExamined, totalDocsExamined } = plan.executionStats;
    const winner = plan.queryPlanner.winningPlan;
    return {
      nReturned, totalKeysExamined, totalDocsExamined,
      stages: listStages(winner.queryPlan ?? winner),
    };
  });
  const [before, after] = summaries;
  assert.equal(before.nReturned, 2);
  assert.equal(before.totalDocsExamined, 240);
  assert.ok(before.stages.includes('COLLSCAN'));
  assert.equal(after.nReturned, 2);
  assert.ok(after.totalKeysExamined > 0);
  assert.equal(after.totalDocsExamined, 0);
  assert.ok(after.stages.includes('IXSCAN'));
  assert.ok(!after.stages.includes('SORT'));
  const first = await query().toArray();
  assert.deepEqual(first.map(doc => doc._id), [236, 232]);
  console.log('执行计划（建索引前 / 指定索引后）', before, after);

  const full = await orders.find(filter).sort(order).limit(2)
    .hint(indexName).explain('executionStats');
  assert.ok(full.executionStats.totalDocsExamined >= 2);
  const rangeFirst = await orders.createIndex(
    { tenant: 1, amountCents: 1, placedAt: -1, _id: -1 },
    { name: 'tenant_amount_recent' },
  );
  const small = () => orders.find({ tenant: 't0', amountCents: { $lte: 800 } },
    { projection: view }).sort(order).limit(2);
  for (const index of [indexName, rangeFirst]) {
    assert.deepEqual((await small().hint(index).toArray()).map(doc => doc._id), [8, 4]);
    const plan = await small().hint(index).explain('executionStats');
    const winner = plan.queryPlanner.winningPlan;
    const stages = listStages(winner.queryPlan ?? winner);
    assert.equal(stages.includes('SORT'), index === rangeFirst);
    console.log('低金额订单', index, '扫描键数', plan.executionStats.totalKeysExamined, stages);
  }

  const last = first.at(-1);
  const boundary = { $or: [
    { placedAt: { $lt: last.placedAt } },
    { placedAt: last.placedAt, _id: { $lt: last._id } },
  ] };
  const second = await orders.find({ ...filter, ...boundary }, { projection: view })
    .sort(order).limit(2).toArray();
  assert.deepEqual(second.map(doc => doc._id), [228, 224]);
  const wrong = await orders.find({ ...filter, placedAt: { $lt: last.placedAt } })
    .sort(order).limit(2).toArray();
  assert.deepEqual(wrong.map(doc => doc._id), [224, 220]);
  console.log('两页订单', first.map(doc => doc._id), second.map(doc => doc._id));

  const invoices = db.collection('invoices');
  await invoices.createIndex({ tenant: 1, externalId: 1 }, {
    unique: true,
    partialFilterExpression: { externalId: { $type: 'string' } },
  });
  await invoices.insertMany([
    { _id: 1, tenant: 'a' }, { _id: 2, tenant: 'a' },
    { _id: 3, tenant: 'a', externalId: 'X' },
    { _id: 4, tenant: 'b', externalId: 'X' },
  ]);
  await assert.rejects(
    invoices.insertOne({ _id: 5, tenant: 'a', externalId: 'X' }),
    err => err.code === 11000,
  );
  assert.equal(await invoices.countDocuments(), 4);

  const catalog = db.collection('catalog');
  await catalog.insertMany([
    { _id: 'red-mug', tags: ['cup', 'red'] },
    { _id: 'blue-mug', tags: ['cup', 'blue'] },
  ]);
  const tagsIndex = await catalog.createIndex({ tags: 1 });
  const red = await catalog.find({ tags: 'red' }).hint(tagsIndex).toArray();
  assert.deepEqual(red.map(doc => doc._id), ['red-mug']);
  console.log('部分唯一索引保留 4 条发票，多键索引命中 red-mug');
}
