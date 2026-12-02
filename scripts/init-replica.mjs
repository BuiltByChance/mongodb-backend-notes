import { setTimeout as delay } from 'node:timers/promises';
import { MongoClient } from 'mongodb';

const client = new MongoClient('mongodb://127.0.0.1:27017/?directConnection=true', {
  serverSelectionTimeoutMS: 30000
});
try {
  const admin = client.db('admin');
  const hello = await admin.command({ hello: 1 });
  if (hello.setName && hello.setName !== 'rs0') throw new Error('27017 上已有其他副本集');
  if (!hello.setName) {
    if (!hello.isreplicaset) throw new Error('该端口上的 mongod 需要使用 --replSet rs0 启动');
    try {
      await admin.command({
        replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: 'localhost:27017' }] }
      });
    } catch (err) {
      if (err.codeName !== 'AlreadyInitialized') throw err;
    }
  }
  const until = Date.now() + 45000;
  for (;;) {
    const state = await admin.command({ hello: 1 });
    if (state.setName === 'rs0' && state.isWritablePrimary) break;
    if (Date.now() > until) throw new Error('45 秒内未选出 rs0 PRIMARY');
    await delay(250);
  }
  console.log('rs0 PRIMARY 已就绪，127.0.0.1:27017');
} finally {
  await client.close();
}
