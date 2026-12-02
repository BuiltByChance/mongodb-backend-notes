import assert from 'node:assert/strict';

export default async function run(db, client) {
  const admin = client.db('admin');
  const hello = await admin.command({ hello: 1 });
  const status = await admin.command({ replSetGetStatus: 1 });
  assert.equal(hello.setName, 'rs0');
  assert.equal(hello.isWritablePrimary, true);
  assert.equal(status.members.length, 1);
  assert.equal(status.members[0].stateStr, 'PRIMARY');
  assert.equal(status.writeMajorityCount, 1);
  console.log('副本集', hello.setName, status.members.map(m => m.stateStr),
    '多数写确认所需成员数', status.writeMajorityCount);

  const orders = db.collection('orders');
  await orders.insertOne({ _id: 'r1', state: 'placed' }, {
    writeConcern: { w: 1 },
  });
  const event = await client.db('local').collection('oplog.rs').findOne({
    ns: `${db.databaseName}.orders`, op: 'i', 'o._id': 'r1',
  });
  assert.equal(event.o.state, 'placed');
  const placed = await orders.findOne({ _id: 'r1' }, {
    readPreference: 'primary', readConcern: { level: 'local' },
  });
  assert.equal(placed.state, 'placed');
  console.log('oplog 操作', event.op, '本地读取状态', placed.state);

  await client.withSession({ causalConsistency: true }, async session => {
    const updated = await orders.updateOne({ _id: 'r1', state: 'placed' }, {
      $set: { state: 'paid' },
    }, { session, writeConcern: { w: 'majority' } });
    assert.equal(updated.modifiedCount, 1);
    const writeTime = session.operationTime;
    assert.ok(writeTime);
    const paid = await orders.findOne({ _id: 'r1' }, {
      session, readPreference: 'secondaryPreferred', readConcern: { level: 'majority' },
    });
    assert.equal(paid.state, 'paid');
    assert.ok(session.operationTime.compare(writeTime) >= 0);
    console.log('同一会话的多数读', paid.state, '写入操作时间', writeTime.toString());
  });

  await assert.rejects(
    orders.insertOne({ _id: 'r2', state: 'placed' }, {
      writeConcern: { w: 2, wtimeoutMS: 2000 },
    }),
    err => err.code === 100, // UnsatisfiableWriteConcern
  );
  const r2 = await orders.findOne({ _id: 'r2' }, { readPreference: 'primary' });
  assert.equal(r2?.state, 'placed');
  console.log('两个节点的确认条件无法满足，按请求号回查 r2 仍可见');
}
