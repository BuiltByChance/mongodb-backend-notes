import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { MongoClient } from 'mongodb';

const name = 'reviewElect';
const hosts = [27317, 27318, 27319].map(port => 'localhost:' + port);
const options = { family: 4, serverSelectionTimeoutMS: 45000 };
const direct = hosts.map(host => new MongoClient('mongodb://' + host + '/?directConnection=true', options));
const cluster = new MongoClient('mongodb://' + hosts.join(',') + '/?replicaSet=' + name, {
  ...options, monitorCommands: true
});

async function until(description, probe) {
  const deadline = Date.now() + 60000;
  do {
    const result = await probe();
    if (result) return result;
    await delay(300);
  } while (Date.now() < deadline);
  throw new Error('等待超时：' + description);
}

async function prepare() {
  for (const member of direct) {
    const state = await member.db('admin').command({ hello: 1 });
    assert.ok(state.setName === name || state.isreplicaset === true, '该端口需要启动 reviewElect 副本集');
  }
  const admin = direct[0].db('admin');
  const hello = await admin.command({ hello: 1 });
  if (!hello.setName) {
    try {
      await admin.command({ replSetInitiate: { _id: name, members: hosts.map((host, _id) => ({ _id, host })) } });
    } catch (err) {
      if (err.codeName !== 'AlreadyInitialized') throw err;
    }
  }
  await cluster.connect();
  const status = await until('一主两从全部就绪', async () => {
    const state = await cluster.db('admin').command({ replSetGetStatus: 1 });
    return state.members.filter(m => m.stateStr === 'SECONDARY' && m.health === 1).length === 2 && state;
  });
  assert.equal(status.set, name);
  assert.deepEqual(status.members.map(member => member.name).sort(), hosts);
  assert.equal(status.writeMajorityCount, 2);
  return status.members.find(member => member.stateStr === 'PRIMARY').name;
}

try {
  const oldPrimary = await prepare();
  const original = direct[hosts.indexOf(oldPrimary)].db('admin');
  const admin = cluster.db('admin');
  const db = cluster.db('mongo_review_election_' + randomUUID().replaceAll('-', ''));
  const orders = db.collection('orders');
  const session = cluster.startSession({ causalConsistency: true });
  let findHost;
  cluster.on('commandStarted', event => {
    if (event.commandName === 'find' && event.databaseName === db.databaseName) {
      // 本实验的监听地址均为 IPv4 回环。监控事件可能返回解析后的地址。
      findHost = event.address.replace(/^127\.0\.0\.1:/, 'localhost:');
    }
  });
  console.log('原 PRIMARY =', oldPrimary);
  try {
    const order = { _id: 'o1', totalFen: 3900 };
    const write = await orders.insertOne(order, { session, writeConcern: { w: 'majority', wtimeoutMS: 15000 } });
    assert.equal(write.acknowledged, true);
    const copy = await orders.findOne({ _id: 'o1' }, {
      session, readPreference: 'secondary', readConcern: { level: 'majority' }, maxTimeMS: 15000
    });
    assert.deepEqual(copy, order);
    assert.ok(hosts.includes(findHost) && findHost !== oldPrimary);
    console.log('多数写已确认，从 SECONDARY', findHost, '读到', copy);

    await original.command({ replSetStepDown: 60, secondaryCatchUpPeriodSecs: 10 });
    try {
      const elected = await until('发现新 PRIMARY', async () => {
        const hello = await admin.command({ hello: 1 });
        return hello.isWritablePrimary && hello.me !== oldPrimary && hello.me;
      });
      const after = await orders.findOne({ _id: 'o1' }, { session, readPreference: 'primary', readConcern: { level: 'majority' } });
      assert.deepEqual(after, order);
      assert.equal(findHost, elected);
      console.log('新 PRIMARY =', elected, '，原记录 =', after);
    } finally {
      // 解除让位节点的参选冷却期，便于紧接着再做一次实验。
      await original.command({ replSetFreeze: 0 });
    }
  } finally {
    await session.endSession();
    await db.dropDatabase();
  }
  console.log('PASS election');
} finally {
  await Promise.all([...direct, cluster].map(client => client.close()));
}
