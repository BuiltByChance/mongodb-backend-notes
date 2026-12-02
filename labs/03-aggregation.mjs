import assert from 'node:assert/strict';

export default async function run(db) {
  const orders = db.collection('orders');
  await orders.insertMany([
    { _id: 'o1', status: 'paid', customerId: 'c1', paidAt: new Date('2025-01-01T15:59:00Z'),
      lines: [{ sku: 'tea', qty: 2, unitFen: 500 }, { sku: 'cup', qty: 1, unitFen: 800 }] },
    { _id: 'o2', status: 'paid', customerId: 'guest', paidAt: new Date('2025-01-01T16:00:00Z'),
      lines: [{ sku: 'tea', qty: 1, unitFen: 400 }] },
    { _id: 'o3', status: 'draft', customerId: 'c1',
      lines: [{ sku: 'cup', qty: 9, unitFen: 800 }] }
  ]);
  await db.collection('customers').insertOne({ _id: 'c1', name: '小林' });

  const paid = { $match: { status: 'paid' } };
  const lineStages = [
    paid,
    { $unwind: '$lines' },
    { $set: { lineFen: { $multiply: ['$lines.qty', '$lines.unitFen'] } } }
  ];
  const paidOrders = await orders.aggregate([paid, { $count: 'orderCount' }]).toArray();
  assert.deepEqual(paidOrders, [{ orderCount: 2 }]);
  const counts = await orders.aggregate([...lineStages, { $count: 'lineCount' }]).toArray();
  assert.deepEqual(counts, [{ lineCount: 3 }]);
  const bySku = await orders.aggregate([
    ...lineStages,
    { $group: { _id: '$lines.sku', units: { $sum: '$lines.qty' }, salesFen: { $sum: '$lineFen' } } },
    { $sort: { salesFen: -1, _id: 1 } }
  ]).toArray();
  assert.deepEqual(bySku, [
    { _id: 'tea', units: 3, salesFen: 1400 },
    { _id: 'cup', units: 1, salesFen: 800 }
  ]);
  console.log('已付明细 3 行；茶 3 件 / 1400 分，杯 1 件 / 800 分');

  const daily = await orders.aggregate([
    ...lineStages,
    { $group: {
      _id: { $dateToString: { date: '$paidAt', format: '%Y-%m-%d', timezone: 'Asia/Shanghai' } },
      salesFen: { $sum: '$lineFen' }
    } },
    { $sort: { _id: 1 } }
  ]).toArray();
  assert.deepEqual(daily, [{ _id: '2025-01-01', salesFen: 1800 }, { _id: '2025-01-02', salesFen: 400 }]);
  const utcDaily = await orders.aggregate([
    ...lineStages,
    { $group: {
      _id: { $dateToString: { date: '$paidAt', format: '%Y-%m-%d' } },
      salesFen: { $sum: '$lineFen' }
    } }
  ]).toArray();
  assert.deepEqual(utcDaily, [{ _id: '2025-01-01', salesFen: 2200 }]);

  const lookup = { $lookup: {
    from: 'customers', localField: 'customerId', foreignField: '_id', as: 'customer'
  } };
  const joined = await orders.aggregate([
    paid, lookup, { $project: { hits: { $size: '$customer' } } }, { $sort: { _id: 1 } }
  ]).toArray();
  assert.deepEqual(joined, [{ _id: 'o1', hits: 1 }, { _id: 'o2', hits: 0 }]);
  const names = await orders.aggregate([
    paid, lookup, { $unwind: { path: '$customer', preserveNullAndEmptyArrays: true } },
    { $project: { label: { $ifNull: ['$customer.name', '访客'] } } },
    { $sort: { _id: 1 } }
  ]).toArray();
  assert.deepEqual(names, [{ _id: 'o1', label: '小林' }, { _id: 'o2', label: '访客' }]);
  const registered = await orders.aggregate([paid, lookup, { $unwind: '$customer' }, { $count: 'n' }]).toArray();
  assert.deepEqual(registered, [{ n: 1 }]);
  console.log('上海 1 月 1 日 / 2 日 = 1800 / 400 分；两笔支付分别显示小林、访客');
}
