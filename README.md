# MongoDB 后端开发复习笔记

从订单详情、支付回调和库存预留出发，复习 MongoDB 怎样存数据、怎样执行查询，以及并发和故障会改变哪些结果。每章都有实验数据、运行命令、预期观察和自动断言。先预测结果，再运行实验；答错时可以沿着对应段落回查官方手册。

示例使用 MongoDB Community Server **8.0.38**、官方 Node.js 驱动 **6.21.0**。服务端语义按 8.0 手册，驱动示例按 6.x 文档。各章独立建库，可以跳读。用其他语言开发时，可将过滤条件、更新文档和聚合管道移植到自己的驱动，把会话、游标和错误处理换成对应 API。[MongoDB 8.0 手册](https://www.mongodb.com/docs/v8.0/) · [Node.js 驱动 6.x](https://www.mongodb.com/docs/drivers/node/v6.x/) · [8.0 版本记录](https://www.mongodb.com/docs/v8.0/release-notes/8.0-changelog/)

## 复习路线

| 章 | 读完应能回答 | 实验里看什么 |
| --- | --- | --- |
| [01　BSON 与文档建模](notes/01-model.md) | 客户搬家后，订单该显示哪个地址？ | 历史快照为南京，当前资料为苏州；金额类型错误触发 121 |
| [02　CRUD 与查询语义](notes/02-crud.md) | 为什么两条数组条件会匹配到不同商品？支付回调重放如何识别？ | 比较点路径与 `$elemMatch`，区分 `matchedCount` 与 `modifiedCount` |
| [03　聚合管道](notes/03-aggregation.md) | 为什么两笔已付订单展开后会变成三条记录？ | 手算 SKU 销售额，按上海营业日汇总，保留没有客户资料的订单 |
| [04　索引、执行计划与分页](notes/04-indexes.md) | 同样返回两条订单，服务器实际读了多少？ | 比较全表扫描和覆盖查询，翻过同一时间戳的分页边界 |
| [05　副本集与读写一致性](notes/05-replication.md) | 确认失败后，写入是否已经发生？ | 查 oplog，观察 `w: 2` 的错误，再按业务键回查 |
| [06　并发、事务与重试](notes/06-transactions.md) | 两人抢最后五件库存，或转账请求提交两次，会怎样？ | 库存剩 1 件；失败转账回滚，重复回执不会重复扣款 |
| [07　驱动、游标与变更流](notes/07-driver.md) | 五条结果分几次取回？消费者重启从哪里继续？ | 观察 `find/getMore`；持久化恢复令牌，再读取离线期间写入的事件 |
| [08　分片键与查询路由](notes/08-sharding.md) | 有状态索引的查询仍会访问几个分片？ | 在两个真实分片上对照范围键、哈希键和广播查询的 `explain` |
| [09　备份与恢复](notes/09-backup.md) | 怎样证明能找回误改前的数据和唯一索引？ | 把收据恢复到另一集合，检查金额、日期类型和重复键错误 |
| [10　认证与权限](notes/10-auth.md) | 报表账号能读不能写，和口令验证失败有何区别？ | 用三个真实连接分别得到读取成功、错误码 13 和错误码 18 |

第一次按 **01 → 07** 读，熟悉数据模型、查询和事务。第二轮按故障场景读 **05 → [三成员选主演练](replication/README.md) → 08 → 09 → 10**。如果时间只够做一个性能实验，从第 04 章开始，先解释扫描量的差异，再看具体耗时。

## 跑通第一个实验

准备 Node.js 22 或 24、npm，以及支持 Linux 容器的 Docker Compose v2。下载仓库后，从含 `package.json` 的根目录运行。Windows PowerShell 如果限制执行 `npm.ps1`，把命令中的 `npm` 写成 `npm.cmd` 即可。

```sh
git clone https://github.com/BuiltByChance/mongodb-backend-notes.git
cd mongodb-backend-notes
```

```sh
npm ci
docker compose up -d
npm run rs:init
npm run lab -- 01
```

出现 `rs0 PRIMARY 已就绪` 后，实验会写入订单、修改客户地址、尝试三次违反校验规则的更新，最后输出 `PASS 01`。主线只暴露本机 `127.0.0.1:27017`，使用单成员副本集，使事务和变更流能在同一套小环境中运行。`rs:init` 可重复执行。[测试用副本集](https://www.mongodb.com/docs/v8.0/tutorial/deploy-replica-set-for-testing/)

<details>
<summary>Windows 原生启动，无需 Docker</summary>

安装或解压 MongoDB Community 8.0.38，把含 `mongod.exe` 的 `bin` 目录加入 PATH。确认 27017 空闲。从仓库根目录启动一个前台进程，保持终端打开。[Windows 安装文档](https://www.mongodb.com/docs/v8.0/tutorial/install-mongodb-on-windows/)

```powershell
New-Item -ItemType Directory -Force .local/rs-data | Out-Null
mongod --replSet rs0 --bind_ip 127.0.0.1 --port 27017 --dbpath .local/rs-data
```

另开终端，进入同一目录运行 `npm ci`、`npm run rs:init`、`npm run lab -- 01`。学习结束时在运行 `mongod` 的窗口按 Ctrl+C。下次从同一个数据目录启动即可。

</details>

## 重跑、观察和清理

```sh
npm run lab                # 连续运行 01–07
npm run lab -- 02 03       # 只复习查询和聚合
npm run lab -- 04 --keep   # 保留这一次的索引和订单数据
```

脚本输出本轮的 `mongo_review_章节号_随机后缀` 数据库名。默认在结束时清理本轮库，使用 `--keep` 可留下现场。要手工探索，先从输出复制**完整库名**。若已安装 `mongosh`，可按下列方法在主线副本集中查看集合；Node.js 实验本身无需安装 shell。

```sh
mongosh "mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true"
```

```js
const lab = db.getSiblingDB('替换为本次输出的完整库名');
lab.getCollectionNames();
lab.orders.getIndexes(); // 在保留的第 04 章库中执行
```

在仓库根目录运行 `docker compose down` 停止主线环境，命名卷会保留数据。其他实验使用下表所列拓扑，具体启停命令在对应章节。

| 实验 | 所需环境 | 一旦环境就绪，运行 |
| --- | --- | --- |
| 01–07 | 单成员副本集 `rs0` | `npm run lab` |
| [选主与故障切换](replication/README.md) | 三个有投票权的数据节点，27317–27319 | `node replication/election.mjs` |
| [08 分片](notes/08-sharding.md) | 路由器 27117，配置节点与分片节点 27118–27120 | `npm run lab -- 08` |
| [09 恢复演练](notes/09-backup.md) | `rs0`，本机 PATH 中有 `mongodump`、`mongorestore` | `npm run lab -- 09` |
| [10 权限](notes/10-auth.md) | 启用访问控制的独立实例 27217 | `npm run lab -- 10` |

本版验证环境为 Windows 原生 MongoDB 8.0.38、Node.js 24.15.0 和 Database Tools 100.12.2。十章断言均已实跑通过，三成员选主演练连续通过两轮。四套容器配置均经 Docker Compose v2.39.4 解析；容器启动路径本次未实跑。

## 闭卷用三个问题串起来

1. **重复支付**　先说清一次更新匹配几条、实际改了几条，再解释两个账户跨文档更新时如何避免部分成功，以及新请求为何仍需业务请求号。用第 02、06 章核对。
2. **查询变慢**　先手算聚合每个阶段剩几条，再数一个分片上扫描的键和文档，最后数这条查询发往几个分片。这三个数分别由第 03、04、08 章验证。
3. **故障之后**　区分客户端收到了什么确认、故障切换后读到了哪一笔，以及备份能恢复到哪个时点。用第 05 章、三成员演练和第 09 章分别取证。
