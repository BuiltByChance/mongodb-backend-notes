# 06 · 扣库存、转账与重复请求

先写清业务约束。库存要始终大于等于零；A 转给 B 的钱必须一扣一加；用户对同一笔转账点两次，只能记账一次。这三个约束覆盖的文档和请求范围不同。

运行 `npm run lab -- 06`。实验使用独立集合分别验证库存竞争、转账提交与回滚、真实的事务写冲突，以及对同一事务再次提交。[完整实验](../labs/06-transactions.mjs)

## 1. 单文档条件更新防止超卖

库存文档为 `{ _id: 'mug', available: 5 }`。两位用户同时各预留 4 件。先读出 5，再在应用内计算新值并写回，两次都可能按同一个旧值做决定。把业务前置条件和数量变化放进同一条更新。

```js
const reserve = () => stock.updateOne(
  { _id: 'mug', available: { $gte: 4 } },
  { $inc: { available: -4 } },
);
const results = await Promise.all([reserve(), reserve()]);
console.log(results.map(r => r.modifiedCount).sort());         // [0, 1]
console.log((await stock.findOne({ _id: 'mug' })).available);    // 1
```

MongoDB 对单文档更新提供原子性，执行时仍会检查过滤条件。第一次成功后余量为 1，另一次更新匹配不到。应用要检查 `matchedCount` 或本例中的 `modifiedCount`，把零匹配解释为商品不存在或余量不足。`updateMany` 逐篇修改时每篇文档内部原子，若要求所有文档一起生效，应考虑多文档事务。[单文档原子性](https://www.mongodb.com/docs/v8.0/core/write-operations-atomicity/)

## 2. 把转账回执、借方、贷方纳入同一事务

A 初始有 1000 分，B 为 0 分。请求 `req-1` 要从 A 向 B 转入 300 分。回执记录调用方的稳定请求号和业务参数。下面是脚本中 `transfer(id, from, to, cents)` 的事务主体。

```js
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
}, {
  readPreference: 'primary', readConcern: { level: 'snapshot' },
  writeConcern: { w: 'majority' },
}));
```

每个数据库操作传入同一 `session` 并依次 `await`。漏传会让该操作在事务之外执行；Node.js 驱动不支持在一个事务内部用 `Promise.all` 并行执行数据库操作。事务级 `snapshot` 用于一致的读视图，`majority` 写关注用于提交确认。这些选项设置在事务上。[Node.js 事务 API 与选项](https://www.mongodb.com/docs/drivers/node/v6.x/crud/transactions/) · [读关注](https://www.mongodb.com/docs/v8.0/reference/read-concern/)

| 请求顺序 | 可核对的结果 | 业务解释 |
| --- | --- | --- |
| `req-1`，A → B，300 | `committed`，A=700，B=300 | 新增回执、扣款和入账一同提交 |
| 再次发送相同的 `req-1` | `replayed`，余额仍是 700 和 300 | 唯一 `_id` 拦住重复插入；事务外按请求号回查并核对参数，返回原业务结果 |
| 同一 `req-1` 改为 500 | 抛出「请求号已用于其他参数」 | 同一个请求号不能改变付款方、收款方或金额 |
| `req-2`，A → 不存在的账户，100 | 抛出「收款方不存在」，A 仍是 700，`req-2` 回执不存在 | 前面已经执行的扣款和回执插入随异常一起回滚 |

脚本只针对回执 `_id` 的重复键错误处理重放，并读取多数已提交的回执。其他错误继续向上抛出。实际接口可在回执里保存需要原样返回的订单号、响应金额等字段。若换成新的请求号，服务端会把它作为新的业务动作。[唯一键](https://www.mongodb.com/docs/v8.0/core/index-unique/) · [事务错误处理](https://www.mongodb.com/docs/v8.0/core/transactions-in-applications/)

## 3. 重试时，到底重做哪一步

**遇到瞬态事务错误，重试整个事务。** 实验把计数器设为 0。第一次事务读到 0 后，让另一个会话先加 1 并提交，再让持有旧快照的事务尝试加 1。两次写触及同一文档，服务端产生写冲突。`withTransaction` 会在符合重试条件时重新运行回调。脚本验证回调执行至少两次、最终值为 2：一次是外部会话提交的加 1，一次是本事务最终提交的加 1。为了每次都能复现冲突，外部写由测试代码在第一次回调中显式触发。[事务中的写冲突](https://www.mongodb.com/docs/v8.0/core/transactions-production-consideration/) · [TransientTransactionError](https://www.mongodb.com/docs/v8.0/core/transactions-in-applications/)

**提交结果未知，重试同一事务的提交。** 驱动的回调 API 会对带 `UnknownTransactionCommitResult` 标签的可重试提交错误再次提交。用一个独立计数器复现「重复提交」的效果，代码保留同一会话和事务号：

```js
await client.withSession(async session => {
  session.startTransaction(transactionOptions);
  await counters.updateOne({ _id: 'commit' }, { $inc: { value: 1 } }, { session });
  await session.commitTransaction();
  await session.commitTransaction();
}); // 初始 0，最后 1
```

这个小实验显式调用两次提交，模拟第一次答复未被调用方采用。若另起一个事务重新执行 `$inc`，则会产生第二次业务写入。生产代码优先使用驱动的 `withTransaction` 处理相应的错误标签。回调可能重复执行，因此支付调用、发邮件等外部副作用需要独立的幂等机制；需要可靠发送时，可以在原事务内写待发送事件，由发送方按事件号投递和去重。[提交结果未知时的处理](https://www.mongodb.com/docs/v8.0/core/transactions-in-applications/)

**区分驱动重发与用户重发。** 在符合条件的部署上，`retryWrites` 允许驱动为带确认的某些写操作处理暂时性失败，例如事务外的 `updateOne`。用户再次发起 HTTP 请求会进入新的业务调用。上面两次相同 `req-1` 的实验，正是业务层需要单独设计幂等键的场景。事务内某一条写语句不单独按可重试写规则重放。[可重试写支持的操作](https://www.mongodb.com/docs/v8.0/core/retryable-writes/)

## 闭卷自测

1. 两位用户各要 4 件，库存 5，能只用 `$inc` 吗？还需同时检查 `available >= 4`。只按主键匹配，两次都可能成功并扣成负数。
2. 收款账户不存在时，`updateOne` 会自动因零匹配而中止事务吗？零匹配属于正常结果。代码必须检查计数并抛错，否则借方扣款仍可能提交。
3. 写冲突后回调跑了两遍，为什么最终余额没有重复变化？首轮事务已中止，只有重试后提交的修改生效。回调中的外部 HTTP 调用则不受数据库回滚管理。

[回到复习目录](../README.md)
