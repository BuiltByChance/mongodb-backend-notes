# 三成员副本集实战 · 主节点让位之后，订单还在吗？

同一套结账代码连接副本集，写入一张 3900 分的订单，从一个从节点读出它，再要求主节点主动让位。观察驱动能否发现新主节点，以及在新主上能否读到之前已经确认的订单。对应[第 05 章](../notes/05-replication.md)。

## 启动并复现

在已安装 Node.js、npm 和 Docker Compose 的机器上，从本项目根目录执行。若已按[根目录说明](../README.md)安装依赖，可跳过第一行。

```sh
npm ci
docker compose -f replication/compose.yaml up -d
node replication/election.mjs
```

三个 MongoDB Community 8.0.38 进程分别有一个数据卷，共用容器网络命名空间。它们在副本集 `reviewElect` 中登记为 `localhost:27317`、`localhost:27318`、`localhost:27319`。容器内三者互通，宿主机上的驱动也能通过已映射到回环地址的三个端口完成成员发现。该拓扑用于在一台机器上观察选举，三个进程共用宿主机。

首次执行会初始化副本集，后续执行复用该副本集。脚本等待一主两从就绪，创建带随机后缀的临时实验库，结束时删除该库。可直接再次运行 `node replication/election.mjs`。三个节点每个配置 256 MiB 的 WiredTiger 缓存，容器还需要缓存以外的进程内存。

<details>
<summary>使用 Windows 原生 MongoDB 8.0.38</summary>

把 `mongod.exe` 所在的目录加入 PATH，在项目根目录用 PowerShell 运行 `npm ci`。在三个 PowerShell 窗口中都进入项目根目录，分别把下面第一行的端口设为 `27317`、`27318`、`27319`，各自执行整段命令。

```powershell
$memberPort = 27317
$memberDir = New-Item -ItemType Directory -Force ".local/replication/$memberPort"
mongod --replSet reviewElect --port $memberPort --bind_ip 127.0.0.1 --dbpath $memberDir.FullName --oplogSize 128 --wiredTigerCacheSizeGB 0.25
```

在第四个 PowerShell 窗口从项目根目录运行 `node replication/election.mjs`。再次执行同一命令可以复测。结束后，在三个运行 `mongod` 的窗口分别按 Ctrl+C，保留各节点的数据目录即可在下次启动时沿用副本集配置。[官方副本集实验部署说明](https://www.mongodb.com/docs/v8.0/tutorial/deploy-replica-set-for-testing/)

</details>

## 解读输出

一次运行会打印类似以下结果。选举决定实际端口，身份与端口的对应关系可随每次运行改变。

```text
原 PRIMARY = localhost:27317
多数写已确认，从 SECONDARY localhost:27318 读到 { _id: 'o1', totalFen: 3900 }
新 PRIMARY = localhost:27319 ，原记录 = { _id: 'o1', totalFen: 3900 }
PASS election
```

| 观察点 | 脚本中的操作 | 如何验证 |
| --- | --- | --- |
| 多数确认 | `insertOne(order, { session, writeConcern: { w: 'majority', wtimeoutMS: 15000 } })` | 返回 `acknowledged: true`，三数据投票节点配置下 `replSetGetStatus.writeMajorityCount` 为 2 |
| 从节点能读到刚写的订单 | 同一因果一致会话，以 `readPreference: 'secondary'` 和 `readConcern: { level: 'majority' }` 读订单 | 官方驱动的 `commandStarted` 事件记录实际发送 find 的地址，确认该地址属于从节点，再比较金额 |
| 主节点切换 | 对旧主执行 `{ replSetStepDown: 60, secondaryCatchUpPeriodSecs: 10 }` | 脚本继续使用原有副本集客户端，等待 `hello.me` 变为另一个地址且 `isWritablePrimary` 为真 |
| 原订单可读 | 以 `readPreference: 'primary'` 再查同一编号 | find 实际发给新主，文档的编号和金额与切换前完全一致 |

多数确认不要求等待三份副本全部应用该写入。读取偏好决定由哪类成员服务读取；因果一致会话配合多数写、多数读，可以使后续从节点读取满足“读到自己先前的写入”。实验设置读取超时，复制进度异常时会报错。[写关注](https://www.mongodb.com/docs/v8.0/reference/write-concern/) · [因果一致性保证](https://www.mongodb.com/docs/v8.0/core/causal-consistency-read-write-concerns/) · [读取偏好](https://www.mongodb.com/docs/v8.0/core/read-preference/)

`replSetStepDown` 让旧主在指定期间暂停参选，允许已追上的从节点触发选举。选出新主前存在无法接受主节点写入的窗口，实验通过成员发现等待角色切换。完成断言后脚本对旧主执行 `replSetFreeze: 0` 以便立即重跑。[主节点让位](https://www.mongodb.com/docs/v8.0/reference/command/replSetStepDown/) · [副本集选举](https://www.mongodb.com/docs/v8.0/core/replica-set-elections/)

## 停止

```sh
docker compose -f replication/compose.yaml down
```

上述命令保留三个数据卷，下一次启动可复用成员配置。希望彻底清空这组实验节点时，使用 `docker compose -f replication/compose.yaml down -v`。完整的启动参数和断言见[Compose 文件](compose.yaml)和[实验脚本](election.mjs)。
