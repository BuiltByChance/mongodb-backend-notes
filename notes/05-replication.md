# 05 · 付款以后，下一次查询能读到什么

提交付款的接口收到写入确认，页面随即请求订单详情。要解释页面能读到哪一个状态，先回答三个问题：驱动向哪个成员读，服务端允许读哪个版本，刚才的写满足了什么确认条件。

运行 `npm run lab -- 05`。本实验连接单节点 WiredTiger 副本集 `rs0`，通过真实的 `hello`、oplog、会话和写确认错误观察协议行为。副本集成员和 oplog 的查询使用实验环境的管理权限。[完整实验](../labs/05-replication.mjs)

## 1. 从拓扑和 oplog 找到一笔写入

```js
const hello = await client.db('admin').command({ hello: 1 });
const status = await client.db('admin').command({ replSetGetStatus: 1 });
console.log(hello.setName, hello.isWritablePrimary);           // rs0 true
console.log(status.members.map(m => m.stateStr));              // ['PRIMARY']
console.log(status.writeMajorityCount);                        // 1
```

主节点接收应用写入，产生按顺序记录修改的 oplog。从节点异步拉取并应用 oplog。在多个投票成员组成的副本集中，主节点失联时，合资格的成员可以通过选举成为新主节点，选举需要多数票。此处仅有一个主节点，停掉它就没有其他成员可以接任。实验 URI 的 `directConnection=true` 用于访问指定的本地进程；应用接入多节点时应使用能发现成员的副本集连接，成员公布的地址也必须可达。[复制机制](https://www.mongodb.com/docs/v8.0/replication/) · [选举](https://www.mongodb.com/docs/v8.0/core/replica-set-elections/) · [hello](https://www.mongodb.com/docs/v8.0/reference/command/hello/)

```js
await orders.insertOne({ _id: 'r1', state: 'placed' }, { writeConcern: { w: 1 } });
const event = await client.db('local').collection('oplog.rs').findOne({
  ns: db.databaseName + '.orders', op: 'i', 'o._id': 'r1',
});
console.log(event.op, event.o.state);                           // i placed
```

`ns` 指向本次实验的集合，`op: 'i'` 标记插入。这里的 oplog 帮助核对复制的数据源。它只保存一定范围的历史，旧条目会被淘汰。[副本集 oplog](https://www.mongodb.com/docs/v8.0/core/replica-set-oplog/)

## 2. 读位置、读可见性、写确认分别怎样配置

| 选项 | 回答的问题 | 实验中的取值和观察 |
| --- | --- | --- |
| `readPreference` | 选哪个成员执行读？ | `primary` 从主节点读到 `placed`；之后 `secondaryPreferred` 在无从节点时也能从主节点读到 `paid` |
| `readConcern` | 所选成员可以返回哪些版本？ | `local` 允许读取该节点已应用的数据，发生故障时这些数据可能回滚；`majority` 从多数提交的视图返回数据 |
| `writeConcern` | 写操作达到什么条件才返回确认？ | `w: 1` 等待主节点确认；`w: 'majority'` 等待副本集达到多数确认。标准三数据节点、各一票配置中多数为 2，本实验为 1 |

在 MongoDB 8.0 默认日志配置下，多数写确认等待所需成员把 oplog 记录写入本地持久日志。各从节点随后应用记录，读取某个从节点时仍要考虑它的进度。单次 `majority` 读所见的是该成员可提供的多数提交视图，其新鲜度还取决于路由和会话约束。[读偏好](https://www.mongodb.com/docs/v8.0/core/read-preference/) · [读关注](https://www.mongodb.com/docs/v8.0/reference/read-concern/) · [写关注及 8.0 行为](https://www.mongodb.com/docs/v8.0/reference/write-concern/)

**复现无法满足的写确认。** 再插入订单 `r2`，把选项设为 `{ writeConcern: { w: 2, wtimeoutMS: 2000 } }`。单节点无法凑齐两个确认，驱动抛出错误码 `100`（`UnsatisfiableWriteConcern`）。脚本捕获后按主键回查，看到 `r2.state === 'placed'`。同样，在配置上可以满足、但实际等待确认超过 `wtimeout` 时，之前已成功的数据修改也不会因确认超时自动撤销。调用方应凭稳定请求号查明业务结果，再决定是否补偿或重放。[写确认与超时](https://www.mongodb.com/docs/v8.0/reference/write-concern/)

## 3. 在同一会话中读到刚刚写入的状态

```js
await client.withSession({ causalConsistency: true }, async session => {
  await orders.updateOne({ _id: 'r1', state: 'placed' }, { $set: { state: 'paid' } },
    { session, writeConcern: { w: 'majority' } });
  const paid = await orders.findOne({ _id: 'r1' }, {
    session, readPreference: 'secondaryPreferred', readConcern: { level: 'majority' },
  });
  console.log(paid.state);                                      // paid
});
```

会话记住前一次操作的逻辑时间；后续读可以要求服务端提供至少到该时间的数据。脚本记录写后的 `session.operationTime`，验证读后的逻辑时间大于等于它。在同一因果一致会话中顺序执行操作，配合多数写和多数读，可以保证读己之写、单调读、单调写和后写遵循先读。该保证作用于有关联的操作；两个独立 HTTP 请求若各自新建会话，就缺少这条因果依赖。此处观察到的 `paid` 来自唯一的主节点。[因果一致性的保证矩阵](https://www.mongodb.com/docs/v8.0/core/causal-consistency-read-write-concerns/) · [Node.js 会话要求](https://www.mongodb.com/docs/drivers/node/v6.x/crud/transactions/)

## 闭卷自测

想验证主从读和故障切换，可以接着做[三成员选主演练](../replication/README.md)。驱动会记录读取订单所用节点的地址，再让旧主主动让位，用同一个客户端从新主读回这张订单。

1. 三个有投票权的数据节点，主节点和一个从节点达到多数写确认。能立即从另一个从节点读到同一写入吗？它可能尚未应用对应日志。对写后读建立显式的因果依赖，落后的成员需要等到满足读取条件。
2. 为什么 `r2` 报错后仍存在？主节点已经执行写入，无法满足的是「两个成员确认」这一要求。把同一个业务动作改用新的请求号重做，可能产生重复订单。
3. 为什么单节点副本集能跑下一章的事务？该部署支持逻辑会话和副本集事务。单节点发生故障时，业务仍须等待它恢复。

[回到复习目录](../README.md)
