import assert from 'node:assert/strict';

const transactionOptions = {
  readPreference: 'primary',
  readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
};

export default async function run(db, client) {
  const stock = db.collection('stock');
  await stock.insertOne({ _id: 'mug', available: 5 });
  const reserve = () => stock.updateOne(
    { _id: 'mug', available: { $gte: 4 } }, { $inc: { available: -4 } },
  );
  const attempts = await Promise.all([reserve(), reserve()]);
  assert.equal(attempts.reduce((n, r) => n + r.modifiedCount, 0), 1);
  assert.equal((await stock.findOne({ _id: 'mug' })).available, 1);
  console.log('两次并发预留 4 件，仅一次成功，剩余 1 件');

  const accounts = db.collection('accounts');
  const receipts = await db.createCollection('receipts');
  await accounts.insertMany([{ _id: 'A', cents: 1000 }, { _id: 'B', cents: 0 }]);

  // 实验输入固定为正整数分。回执的 _id 是调用方提供的业务请求号。
  async function transfer(id, from, to, cents) {
    assert.ok(Number.isSafeInteger(cents) && cents > 0 && from !== to);
    try {
      await client.withSession(session => session.withTransaction(async () => {
        await receipts.insertOne({ _id: id, from, to, cents }, { session });
        const debit = await accounts.updateOne(
          { _id: from, cents: { $gte: cents } }, { $inc: { cents: -cents } }, { session },
        );
        if (debit.modifiedCount !== 1) throw new Error('付款方不存在或余额不足');
        const credit = await accounts.updateOne(
          { _id: to }, { $inc: { cents } }, { session },
        );
        if (credit.matchedCount !== 1) throw new Error('收款方不存在');
      }, transactionOptions));
    } catch (err) {
      if (err.code !== 11000 || err.keyPattern?._id !== 1) throw err;
      const prior = await receipts.findOne({ _id: id }, {
        readPreference: 'primary', readConcern: { level: 'majority' },
      });
      if (!prior) throw err;
      if (prior.from !== from || prior.to !== to || prior.cents !== cents) {
        throw new Error('请求号已用于其他参数');
      }
      return 'replayed';
    }
    return 'committed';
  }

  assert.equal(await transfer('req-1', 'A', 'B', 300), 'committed');
  assert.equal(await transfer('req-1', 'A', 'B', 300), 'replayed');
  await assert.rejects(transfer('req-1', 'A', 'B', 500), /其他参数/);
  await assert.rejects(transfer('req-2', 'A', 'missing', 100), /收款方不存在/);
  const balances = await accounts.find().sort({ _id: 1 }).toArray();
  assert.deepEqual(balances.map(doc => doc.cents), [700, 300]);
  assert.equal(await receipts.countDocuments(), 1);
  assert.equal(await receipts.findOne({ _id: 'req-2' }), null);
  console.log('转账、请求重放与回滚后余额', balances.map(doc => doc.cents), '回执 1 张');

  const counters = db.collection('counters');
  await counters.insertOne({ _id: 'conflict', value: 0 });
  let runs = 0;
  await client.withSession(session => session.withTransaction(async () => {
    runs++;
    await counters.findOne({ _id: 'conflict' }, { session });
    if (runs === 1) {
      // 模拟另一位客户在本事务读完后写入。此操作刻意使用另一会话。
      await counters.updateOne({ _id: 'conflict' }, { $inc: { value: 1 } });
    }
    await counters.updateOne({ _id: 'conflict' }, { $inc: { value: 1 } }, { session });
  }, transactionOptions));
  assert.ok(runs >= 2);
  assert.equal((await counters.findOne({ _id: 'conflict' })).value, 2);
  console.log('写冲突触发事务回调重新执行，回调次数', runs, '计数器 2');

  await counters.insertOne({ _id: 'commit', value: 0 });
  await client.withSession(async session => {
    session.startTransaction(transactionOptions);
    await counters.updateOne({ _id: 'commit' }, { $inc: { value: 1 } }, { session });
    await session.commitTransaction();
    // 重放同一事务的提交，模拟调用方没有拿到第一次提交的确定答复。
    await session.commitTransaction();
  });
  assert.equal((await counters.findOne({ _id: 'commit' })).value, 1);
  console.log('同一事务提交两次，计数器 1');
}
