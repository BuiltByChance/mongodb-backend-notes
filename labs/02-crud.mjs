import assert from 'node:assert/strict';

export default async function run(db) {
  const orders = db.collection('orders');
  const write = await orders.insertMany([
    { _id: 'o1', status: 'paid', amountFen: 1200, coupon: null,
      items: [{ sku: 'A', qty: 1 }, { sku: 'B', qty: 3 }] },
    { _id: 'o2', status: 'paid', amountFen: 1200, coupon: 'VIP',
      items: [{ sku: 'A', qty: 2 }] },
    { _id: 'o3', status: 'draft', amountFen: 500, items: [] }
  ]);
  assert.equal(write.insertedCount, 3);
  const rows = await orders.find(
    { status: { $in: ['paid', 'draft'] }, amountFen: { $gte: 1000, $lt: 1500 } },
    { projection: { _id: 1, amountFen: 1 } }
  ).sort({ amountFen: -1, _id: 1 }).limit(2).toArray();
  assert.deepEqual(rows, [{ _id: 'o1', amountFen: 1200 }, { _id: 'o2', amountFen: 1200 }]);

  async function ids(filter) {
    const docs = await orders.find(filter).project({ _id: 1 }).sort({ _id: 1 }).toArray();
    return docs.map((doc) => doc._id);
  }
  assert.deepEqual(await ids({ coupon: null }), ['o1', 'o3']);
  assert.deepEqual(await ids({ coupon: { $type: 'null' } }), ['o1']);
  assert.deepEqual(await ids({ coupon: { $exists: false } }), ['o3']);
  assert.deepEqual(await ids({ 'items.sku': 'A', 'items.qty': { $gte: 2 } }), ['o1', 'o2']);
  assert.deepEqual(await ids({ items: { $elemMatch: { sku: 'A', qty: { $gte: 2 } } } }), ['o2']);
  console.log('金额筛选 = o1,o2；coupon 为 null 或缺失 = o1,o3；A 至少两件 = o2');

  const paid = await orders.updateOne({ _id: 'o3', status: 'draft' }, { $set: { status: 'paid' } });
  assert.equal(paid.modifiedCount, 1);
  const replay = await orders.updateOne({ _id: 'o3', status: 'draft' }, { $set: { status: 'paid' } });
  assert.equal(replay.matchedCount, 0);
  const same = await orders.updateOne({ _id: 'o3' }, { $set: { status: 'paid' } });
  assert.deepEqual([same.matchedCount, same.modifiedCount], [1, 0]);
  await orders.updateOne({ _id: 'o1' }, { $inc: { 'items.$[line].qty': 1 } },
    { arrayFilters: [{ 'line.sku': 'A' }] });
  assert.deepEqual((await orders.findOne({ _id: 'o1' })).items.map((item) => item.qty), [2, 3]);

  const carts = db.collection('carts');
  const update = { $setOnInsert: { owner: 'c1' }, $set: { state: 'open' } };
  const created = await carts.updateOne({ _id: 'cart1' }, update, { upsert: true });
  const found = await carts.updateOne({ _id: 'cart1' }, update, { upsert: true });
  assert.deepEqual([created.upsertedCount, found.matchedCount, found.modifiedCount], [1, 1, 0]);
  await carts.replaceOne({ _id: 'cart1' }, { state: 'closed' });
  assert.deepEqual(await carts.findOne({ _id: 'cart1' }), { _id: 'cart1', state: 'closed' });
  const removed = await carts.deleteOne({ _id: 'cart1', state: 'closed' });
  const repeated = await carts.deleteOne({ _id: 'cart1', state: 'closed' });
  assert.deepEqual([removed.deletedCount, repeated.deletedCount], [1, 0]);
  console.log('支付重放匹配 0；A/B 的数量 = 2/3；购物车删除计数依次为 1、0');
}
