import assert from 'node:assert/strict';

async function nextInsert(stream) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const event = await stream.tryNext();
    if (event) return event;
  }
  throw new Error('15 秒内未收到插入事件');
}

export default async function run(db, client) {
  const jobs = db.collection('jobs');
  await jobs.insertMany([1, 2, 3, 4, 5].map(_id => ({ _id, queue: 'email' })));

  const checkedOut = [];
  const onCheckout = event => checkedOut.push(event.connectionId);
  client.on('connectionCheckedOut', onCheckout);
  try {
    for (let i = 0; i < 12; i++) await db.command({ ping: 1 });
  } finally {
    client.off('connectionCheckedOut', onCheckout);
  }
  const sockets = new Set(checkedOut).size;
  assert.equal(checkedOut.length, 12);
  assert.ok(sockets >= 1 && sockets < checkedOut.length);
  console.log('12 次 ping，借用连接 ' + checkedOut.length + ' 次，使用连接 ' + sockets + ' 条');

  const commands = [];
  const observe = e => { if (e.databaseName === db.databaseName) commands.push(e.commandName); };
  client.on('commandStarted', observe);
  const cursor = jobs.find({}, { projection: { _id: 1 }, batchSize: 2 }).sort({ _id: 1 });
  const ids = [];
  try {
    assert.equal(commands.length, 0);
    for await (const row of cursor) ids.push(row._id);
  } finally {
    await cursor.close();
    client.off('commandStarted', observe);
  }
  assert.deepEqual(ids, [1, 2, 3, 4, 5]);
  assert.equal(commands.filter(c => c === 'find').length, 1);
  assert.ok(commands.filter(c => c === 'getMore').length >= 2);
  console.log('游标 ' + commands.join(' → ') + '，读到 ' + ids.join(','));

  const offsets = db.collection('offsets');
  const pipeline = [{ $match: { operationType: 'insert' } }];
  const first = jobs.watch(pipeline, { maxAwaitTimeMS: 250 });
  try {
    // 驱动惰性打开流。先建立游标，再产生第一个事件。
    assert.equal(await first.tryNext(), null);
    await jobs.insertOne({ _id: 6, queue: 'email' }, { writeConcern: { w: 'majority' } });
    const event = await nextInsert(first);
    assert.equal(event.documentKey._id, 6);
    await offsets.insertOne({ _id: 'email-worker', token: event._id });
  } finally {
    await first.close();
  }

  await jobs.insertOne({ _id: 7, queue: 'email' }, { writeConcern: { w: 'majority' } });
  const checkpoint = await offsets.findOne({ _id: 'email-worker' });
  const resumed = jobs.watch(pipeline, { resumeAfter: checkpoint.token, maxAwaitTimeMS: 250 });
  try {
    const event = await nextInsert(resumed);
    assert.equal(event.operationType, 'insert');
    assert.equal(event.fullDocument._id, 7);
    console.log('变更流收到 6，停机期间写入 7，从检查点恢复后收到 ' + event.fullDocument._id);
  } finally {
    await resumed.close();
  }
}
