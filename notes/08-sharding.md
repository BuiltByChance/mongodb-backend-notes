# 08 · 分片键怎样改变一次订单查询

租户列表页要查一段租户编号，运营页要找所有待处理订单。即使两种查询都能用索引，路由成本也可能相差很大。本章用同样的四张订单跑四次查询，在执行计划里数实际参与的分片。

## 准备两个分片

在项目根目录执行以下命令。需要 Node.js、能运行 Linux 容器的 Docker 和 Compose v2，并预留本机 27117–27120 端口。首次安装依赖后可跳过第一行。本章使用独立的 Compose 项目。

```sh
npm ci
docker compose -f sharding/compose.yaml up -d
node sharding/init.mjs
npm run lab -- 08
```

初始化成功会打印 `分片已就绪 shardA, shardB`。再次实验只需重复最后一条命令。若重启了容器，可重新执行初始化，它会核对已有副本集和分片。用完执行 `docker compose -f sharding/compose.yaml down`，下次启动时会复用数据卷。配置、初始化及查询分别见 [Compose 环境](../sharding/compose.yaml)、[初始化脚本](../sharding/init.mjs) 和[本章实验](../labs/08-sharding.mjs)。

要自己改过滤条件，运行 `npm run lab -- 08 --keep` 并复制最后打印的库名，再执行 `docker compose -f sharding/compose.yaml exec router mongosh --quiet --port 27117`。在 shell 中把下例的占位文本替换成该次库名。

```js
const lab = db.getSiblingDB("复制刚才打印的完整库名");
const result = lab.tenantOrders.find({ tenantId: 100 }).explain("executionStats");
result.executionStats.executionStages.shards.map(s => s.shardName); // 仅一个分片
```

| 组件 | 本机端口 | 在实验中观察什么 |
| --- | --- | --- |
| `mongos` 路由器 | 27117 | 应用连接它。执行 `hello` 返回 `msg: "isdbgrid"`，执行 `listShards` 可见两个分片 |
| 配置服务器副本集 `cfg` | 27118 | 保存哪段键值归哪个分片等元数据，路由器据此找到目标 |
| 分片副本集 `shardA`、`shardB` | 27119、27120 | 分别承载订单数据。路由器从涉及的分片取得结果后合并 |

三个副本集各用一个成员，方便在一台开发机上观察路由。初始化端口和应用端口均绑定本机回环地址。脚本的前两个断言分别核对路由器身份与分片名单。[官方分片部署示例](https://www.mongodb.com/docs/v8.0/tutorial/deploy-shard-cluster/) · [mongos 路由](https://www.mongodb.com/docs/v8.0/core/sharded-cluster-query-router/)

<details>
<summary>Windows 原生运行同一实验</summary>

准备 8.0.38 的 `mongod.exe`、`mongos.exe`，将两者所在目录加入 PATH。在项目根目录打开 PowerShell，执行一次 `npm ci` 并建立三个专用数据目录。

```powershell
New-Item -ItemType Directory -Force -Path .local/sharding/cfg, .local/sharding/shardA, .local/sharding/shardB
```

再开四个终端，都进入项目根目录。每个终端运行下列命令中的一条，并保持进程运行。原生环境中副本集成员使用 `localhost` 相互发现。

```powershell
mongod --configsvr --replSet cfg --port 27118 --bind_ip 127.0.0.1 --dbpath .local/sharding/cfg
mongod --shardsvr --replSet shardA --port 27119 --bind_ip 127.0.0.1 --dbpath .local/sharding/shardA
mongod --shardsvr --replSet shardB --port 27120 --bind_ip 127.0.0.1 --dbpath .local/sharding/shardB
mongos --configdb cfg/localhost:27118 --port 27117 --bind_ip 127.0.0.1
```

回到第一个终端，依次执行 `node sharding/init.mjs --native` 和 `npm run lab -- 08`。初始化脚本等待选主及路由器就绪。若要接着手动查询，可用本机安装的 `mongosh --port 27117`。结束时先在路由器终端按 Ctrl+C，再依次停止三个数据库进程；下次可以复用专用目录继续实验。

</details>

## 实验一　固定一个可预测的边界

将集合 `tenantOrders` 按范围键 `{ tenantId: 1 }` 分片。先在空集合上运行 `shardCollection`，服务端会建立支持分片键的索引；对已有数据的集合执行相同操作，要先准备可支持此键的索引。[shardCollection](https://www.mongodb.com/docs/v8.0/reference/command/shardcollection/)

| 订单 | tenantId | status |
| --- | ---: | --- |
| A | 20 | open |
| B | 100 | open |
| C | 140 | paid |
| D | 140 | open |

下面是脚本的关键命令，`ns` 是当前实验库的完整集合名。写入四条数据后，脚本以 100 为界拆分数据范围，再把上半段移到另一分片。边界下端包含、上端排除，恰好等于 100 的订单 B 会和 C、D 一起迁移。真实集群的均衡器根据数据量等条件决定迁移，本例手动分布四条数据，让每次复习都能观察同样的现象。[数据范围](https://www.mongodb.com/docs/v8.0/core/sharding-data-partitioning/) · [split](https://www.mongodb.com/docs/v8.0/reference/command/split/) · [moveChunk](https://www.mongodb.com/docs/v8.0/reference/command/movechunk/)

```js
await admin.command({ shardCollection: ns, key: { tenantId: 1 } });
// 插入上表四条订单后执行，destination 取持有租户 20 的分片之外的另一个分片
await admin.command({ split: ns, middle: { tenantId: 100 } });
await admin.command({ moveChunk: ns, find: { tenantId: 100 }, to: destination });
```

## 实验二　查三条记录，要访问几个分片？

两个查询都返回三条记录。左列描述了路由器在发出查询前掌握的信息。

| 过滤条件 | 返回的订单 | 实际参与分片数 |
| --- | --- | ---: |
| `{ tenantId: { $gte: 100, $lt: 200 } }` 完全落在上半段 | B、C、D | 1 |
| `{ status: 'open' }`，指定已有的 `{ status: 1 }` 索引 | A、B、D | 2 |

先判断查询覆盖几个键值范围，再看目标分片内部怎样扫描。给 `status` 建索引能帮助各分片定位订单；查询条件仍然允许这些订单落在任意租户。路由器必须向两个分片发出请求。实验用 `hint` 固定第二个查询的索引，避免四条小样本的计划选择干扰观察。[路由与广播](https://www.mongodb.com/docs/v8.0/core/sharded-cluster-query-router/)

```js
const plan = await orders.find({ status: 'open' }).hint({ status: 1 }).explain('executionStats');
console.log(plan.executionStats.nReturned); // 3
console.log(plan.executionStats.executionStages.shards.map(s => s.shardName).sort());
// ['shardA', 'shardB']
```

`nReturned` 回答“返回多少条”，`shards` 回答“哪些分片参与”。运行配套脚本会同时验证这两项。执行时间受本机状态影响，不适合用这四条记录估算生产延迟。[官方 explain 字段说明](https://www.mongodb.com/docs/v8.0/reference/explain-results/)

## 实验三　同一段租户编号换成哈希键

另建空集合 `hashedTenantOrders`，把同样的数据写入以 `{ tenantId: 'hashed' }` 分片的集合。MongoDB 按服务端计算的哈希值划分范围。相同租户号有相同哈希值，因此等值查找可以定向。连续的原始编号经过哈希后可能分散到不同范围。[哈希分片](https://www.mongodb.com/docs/v8.0/core/hashed-sharding/)

```js
await admin.command({ shardCollection: hashed.namespace, key: { tenantId: 'hashed' } });
await hashed.insertMany(docs);
// docs 与上表相同，下面两个查询各自执行 explain('executionStats')
hashed.find({ tenantId: 140 });                    // C、D；一个分片
hashed.find({ tenantId: { $gte: 100, $lt: 200 } }); // B、C、D；两个分片
```

运行结果表中，范围键和哈希键的 `[100, 200)` 查询都返回三条，但参与的分片数分别是 1 和 2。具体哪个分片拥有上半段可随数据库的初始分布变化。

## 复习时怎么选键

1. **先列访问模式。** 以上表为样本，分别写出“按单个租户”“按连续租户区间”“跨租户看状态”的过滤条件，预测上面的四行实验结果。范围键的优势取决于请求跨过多少个边界。
2. **同时看取值个数与频率。** 四条订单只有三个租户号，租户 140 占一半。把它的订单扩展到一万条，这一万条在单字段租户分片键下仍有相同键值，哈希后也一样。在吞吐受大租户限制的业务中，应结合请求是否带上订单维度，再评估复合键。可从实验三的等值查询看到两笔 140 订单只由一个分片返回。[选择分片键](https://www.mongodb.com/docs/v8.0/core/sharding-choose-a-shard-key/)
3. **检查新写入将落在哪里。** 在实验一的两段布局下，依次增加 201、202、203 都落入上半段。实际业务若持续按递增编号写入，当时持有最大键范围的分片会承受集中写入。哈希能分散不同编号，代价可从实验三的范围查询读出。[单调键与哈希分片](https://www.mongodb.com/docs/v8.0/core/hashed-sharding/)

**自测**　在实验一的布局下，把 `$gte: 100` 改成 `$gte: 99`，上限仍是 200。结果仍是 B、C、D，路由会怎样变？先画出 `[99, 200)` 与两个范围的交集，再对照脚本中“跨边界”的断言。即使左侧分片中没有符合条件的文档，路由器也会访问它，因为 99 落在它拥有的范围里。
