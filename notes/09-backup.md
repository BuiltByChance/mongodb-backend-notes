# 09 · 用一次恢复验证备份

财务问“能否找回改错前的收据金额”。一次有证据的回答需要三样东西：写错前的归档、恢复数据的独立命名空间，以及原有唯一索引仍生效的证明。本章使用主线的 `rs0`。另需安装 MongoDB Database Tools，将其 `bin` 加入 PATH。实测工具版本为 `100.12.2`。[安装 Database Tools](https://www.mongodb.com/docs/database-tools/installation/) · [完整实验](../labs/09-backup.mjs)

```sh
mongodump --version
mongorestore --version
npm run lab -- 09
```

## 从静止数据取一份归档

脚本先在随机实验库的 `receipts` 中写入两行。`cents` 以分计，`paidAt` 保存为 BSON Date，`invoice` 上有名为 `invoice_unique` 的唯一索引。

| _id | invoice | cents | paidAt（UTC） |
| --- | --- | ---: | --- |
| 1 | A1 | 3600 | 2025-06-01 00:00 |
| 2 | A2 | 900 | 2025-06-02 00:00 |

脚本实际调用下面的工具参数。`<db>` 是本次生成的库名，`<archive>` 是脚本分配的临时文件路径。`--archive` 将数据和元数据写到一个文件，`--gzip` 压缩归档。`mongodump` 保存索引定义，恢复时重建索引。仅导出两行 JSON 无法完成同样的索引验收。[mongodump](https://www.mongodb.com/docs/database-tools/mongodump/)

```text
mongodump --uri=<rs0-uri> --db=<db> --collection=receipts --gzip --archive=<archive>
```

写归档期间，本实验没有并发修改源数据。业务若要求副本集全库的时间点一致性，可在适用条件下做完整 `mongodump --oplog` 并配合 `mongorestore --oplogReplay`，或在备份期间暂停写入。`--oplog` 不能和本例的 `--db`、`--collection` 同用。分片集群还需要跨分片协调，备份方式要按部署拓扑选择。[备份与恢复的一致性条件](https://www.mongodb.com/docs/v8.0/tutorial/backup-and-restore-tools/) · [mongodump 参数](https://www.mongodb.com/docs/database-tools/mongodump/)

## 在另一集合做恢复演练

归档生成后，脚本把源记录 A1 改为 99 分，模拟一次误改。恢复使用 `--nsInclude` 选择归档内的集合，用 `--nsFrom` 和 `--nsTo` 把它映射到同库中全新的 `receipts_restored`。命名空间是 `数据库名.集合名`。`--stopOnError` 使恢复阶段遇到插入错误便停止。[mongorestore 命名空间选项](https://www.mongodb.com/docs/database-tools/mongorestore/)

```text
mongorestore --uri=<rs0-uri> --gzip --archive=<archive> --stopOnError --nsInclude=<db>.receipts --nsFrom=<db>.receipts --nsTo=<db>.receipts_restored
```

| 检查 | 预期结果 | 能发现的问题 |
| --- | --- | --- |
| 按 `_id` 排序逐字段比较恢复结果与备份前的文档 | 两行完全一致，包括 `paidAt` 的日期类型 | 数据缺漏、类型或金额变化 |
| 分别查询源与恢复集合的 A1 | 源为 99 分，恢复值为 3600 分 | 恢复目标写错，或取错备份时间 |
| 查看恢复集合索引，插入新的 `_id: 3, invoice: 'A2'` | 索引键 `{ invoice: 1 }`、`unique: true`；重复写错误码 `11000` | 索引定义缺失、唯一约束未恢复 |

`npm run lab -- 09 --keep` 会保留两个集合，供手工比对；一次性临时归档仍会被清理。在真正的恢复演练中，还可记录归档时间与故障时间的距离，以及从启动恢复到业务查询通过的耗时，分别与可容忍的数据损失和中断时长核对。[官方备份演练说明](https://www.mongodb.com/docs/v8.0/tutorial/backup-and-restore-tools/)

**合上笔记回答**　备份文件非空、恢复命令退出码为 0，是否足够回答财务的问题？还要用业务键读回 A1 并核对金额。本例进一步证明恢复没有覆盖误改后的源记录，恢复集合也能继续执行原有的唯一性约束。
