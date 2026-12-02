import assert from 'node:assert/strict';

async function route(cursor, expectedRows) {
  const { executionStats } = await cursor.explain('executionStats');
  assert.equal(executionStats.nReturned, expectedRows);
  return executionStats.executionStages.shards.map(shard => shard.shardName).sort();
}

export default async function run(db, client) {
  const admin = client.db('admin');
  assert.equal((await admin.command({ hello: 1 })).msg, 'isdbgrid', '请连接分片实验的 mongos');
  const registered = (await admin.command({ listShards: 1 })).shards.map(s => s._id).sort();
  assert.deepEqual(registered, ['shardA', 'shardB'], '请先运行 node sharding/init.mjs');

  const orders = db.collection('tenantOrders');
  const docs = [
    { _id: 'A', tenantId: 20, status: 'open' },
    { _id: 'B', tenantId: 100, status: 'open' },
    { _id: 'C', tenantId: 140, status: 'paid' },
    { _id: 'D', tenantId: 140, status: 'open' },
  ];
  await admin.command({ shardCollection: orders.namespace, key: { tenantId: 1 } });
  await orders.insertMany(docs);
  await orders.createIndex({ status: 1 });
  await admin.command({ split: orders.namespace, middle: { tenantId: 100 } });
  const initial = await route(orders.find({ tenantId: 20 }), 1);
  assert.equal(initial.length, 1);
  const destination = registered.find(name => name !== initial[0]);
  const boundary = { tenantId: 100 };
  const current = await route(orders.find(boundary), 1);
  if (current[0] !== destination) {
    await admin.command({ moveChunk: orders.namespace, find: boundary, to: destination });
  }

  const upperRange = { tenantId: { $gte: 100, $lt: 200 } };
  const ranged = await route(orders.find(upperRange), 3);
  const indexedStatus = await route(orders.find({ status: 'open' }).hint({ status: 1 }), 3);
  assert.deepEqual(ranged, [destination]);
  assert.deepEqual(indexedStatus, registered);
  const crossesBoundary = await route(orders.find({ tenantId: { $gte: 99, $lt: 200 } }), 3);
  assert.deepEqual(crossesBoundary, registered, '跨边界时两个分片都要参与');
  const futureTenants = await route(orders.find({ tenantId: { $in: [201, 202, 203] } }), 0);
  assert.deepEqual(futureTenants, [destination]);

  const hashed = db.collection('hashedTenantOrders');
  await admin.command({ shardCollection: hashed.namespace, key: { tenantId: 'hashed' } });
  await hashed.insertMany(docs);
  const hashedEqual = await route(hashed.find({ tenantId: 140 }), 2);
  const hashedRange = await route(hashed.find(upperRange), 3);
  assert.equal(hashedEqual.length, 1);
  assert.deepEqual(hashedRange, registered);
  console.table([
    { query: '范围键 · 租户 [100,200)', rows: 3, shards: ranged.join(', ') },
    { query: '范围键 · open（指定状态索引）', rows: 3, shards: indexedStatus.join(', ') },
    { query: '哈希键 · 租户 140', rows: 2, shards: hashedEqual.join(', ') },
    { query: '哈希键 · 租户 [100,200)', rows: 3, shards: hashedRange.join(', ') },
  ]);
}
