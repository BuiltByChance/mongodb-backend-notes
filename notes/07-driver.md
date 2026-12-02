# 07 · 从一次请求追到连接、游标与变更流

一个导出任务读取 5 条作业记录，邮件消费者则持续监听新作业。两者都从集合读数据，但前者有末尾，后者还要处理断线后的进度。运行 `npm run lab -- 07`，观察同一个 `MongoClient` 在这两种负载下发出了哪些命令。[完整实验](../labs/07-driver.mjs)

## 一次借用连接能完成什么

服务启动时构造 `MongoClient`，将 collection 句柄交给处理请求的函数，服务退出时再 `close()`。驱动为拓扑中的各服务器维护连接池。每次发起操作可以借用已有连接，用完返还。多个进程各自建池，估算总连接数时要计入进程数、拓扑和监控连接。[驱动连接池](https://www.mongodb.com/docs/drivers/node/v6.x/connect/connection-options/connection-pools/)

实验客户端设置 `maxPoolSize: 8`。在已连上的客户端注册监听器，连续执行 12 次 `ping`。用连接编号去重，就能区分“执行了多少次操作”和“用了几条连接”。

```js
const borrowed = [];
const record = e => borrowed.push(e.connectionId);
client.on('connectionCheckedOut', record);
try {
  for (let i = 0; i < 12; i++) await db.command({ ping: 1 });
} finally {
  client.off('connectionCheckedOut', record);
}
console.log(borrowed.length, new Set(borrowed).size);
```

本地串行实测输出 `12 1`。第二个数取决于池的状态；脚本检查是否发生了复用。连接池满时，下一个请求需要等待归还。排查超时时先问失败发生在哪一步，再选指标。[连接池事件](https://www.mongodb.com/docs/drivers/node/v6.x/monitoring-and-logging/monitoring/) · [连接选项](https://www.mongodb.com/docs/drivers/node/v6.x/connect/connection-options/)

| 问题 | 对应设置或证据 |
| --- | --- |
| 在规定时间内能找到可用节点吗？ | `serverSelectionTimeoutMS`；先核对 URI、节点角色与拓扑 |
| 节点已选定，池里能借到连接吗？ | `waitQueueTimeoutMS`；观察 `connectionCheckOutFailed` 及等待时长 |
| 查询已发到服务器，扫描量是否过大？ | `explain('executionStats')`；第 04 章用扫描条数复现 |

## 一次 find 为何出现三条命令

实验种入 `_id` 为 1 到 5 的五条作业。`find()` 返回游标，第一次消费时才发送查询。`batchSize: 2` 设置单批最多两条。继续迭代时驱动通过 `getMore` 获取后续批次。空间复杂度还取决于业务是否把结果全部积存在数组里；下面逐行输出。[驱动游标](https://www.mongodb.com/docs/drivers/node/v6.x/crud/query/cursor/)

```js
const cursor = jobs.find({}, { projection: { _id: 1 }, batchSize: 2 }).sort({ _id: 1 });
for await (const doc of cursor) console.log(doc._id);
```

输出依次为 `1, 2, 3, 4, 5`。实验打开 `monitorCommands`，只记录命令名。创建游标时日志为空，消费时实测 `find → getMore → getMore`。把 `batchSize` 改成 3 并观察最后一个批次，可以验证**单批条数**与**返回总量**的区别。做这个变式时同步调整实验里关于 `getMore` 次数的断言。遇到可能提前退出的读取，代码可用 `try/finally` 关闭游标并释放服务器资源。[命令监控](https://www.mongodb.com/docs/drivers/node/v6.x/monitoring-and-logging/monitoring/)

## 消费者重启后从哪一条继续

变更流可在副本集或分片集群上订阅集合变化。每个事件的 `documentKey._id` 标识业务文档，事件自身的 `_id` 则是恢复令牌，需原样保存为 BSON。稳定复现需要先消费一次以建立游标，再制造第一个事件；否则先写入的记录可能早于订阅起点。[变更流](https://www.mongodb.com/docs/v8.0/changestreams/) · [事件字段](https://www.mongodb.com/docs/v8.0/reference/change-events/)

| 顺序 | 操作 | 可观察结果 |
| --- | --- | --- |
| 1 | 在 `jobs` 上用 `watch([{ $match: { operationType: 'insert' } }])` 建流，`tryNext()` 建立游标 | 先前的五条记录不会作为新事件返回 |
| 2 | 插入作业 6，读事件并将 `event._id` 写入 `offsets` 集合 | `event.documentKey._id === 6` |
| 3 | 关闭流，插入作业 7 | 作业 7 在消费者离线期间成功写入 |
| 4 | 从 `offsets` 读出令牌，以原过滤管道和 `resumeAfter` 重开流 | 下一条事件的 `fullDocument._id === 7` |

```js
const checkpoint = await offsets.findOne({ _id: 'email-worker' });
const resumed = jobs.watch(pipeline, { resumeAfter: checkpoint.token, maxAwaitTimeMS: 250 });
try {
  const event = await resumed.next();
  console.log(event.operationType, event.documentKey._id); // insert 7
} finally {
  await resumed.close();
}
```

服务必须决定何时推进检查点。若先写令牌、后处理作业，进程可能在两者之间退出，重启后跳过作业。若先处理、后写令牌，重启后可能再次处理它。后者适合用稳定业务键去重，例如第 06 章的转账回执。恢复还要求 oplog 保有对应历史；如果离线时间超过保留窗口，需要从业务数据重建进度。[恢复变更流](https://www.mongodb.com/docs/v8.0/changestreams/#resume-a-change-stream)

**合上笔记回答**　五行导出触发三条命令，能否据此推断建立了三个 TCP 连接？不能。命令日志说明分几次向服务器取数，连接编号说明用过哪些连接；本实验分别采集这两类证据。
