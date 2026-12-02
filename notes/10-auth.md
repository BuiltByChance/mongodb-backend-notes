# 10 · 让报表账号能读收据，并验证它没有写权限

报表服务拿到账号后需要回答两个问题：服务器认出了哪个用户？该用户能对哪些数据做什么？本章在单独的 `127.0.0.1:27217` 启用访问控制，以匿名客户端、只读用户和错填认证库的用户分别连接。前九章的订单和副本集无需改动。[角色与权限](https://www.mongodb.com/docs/v8.0/core/authorization/) · [完整实验](../labs/10-auth.mjs)

## 启动独立的认证环境

先在项目根目录完成 `npm ci`。PowerShell 用户在本终端生成一次管理口令。macOS 或 Linux 用户可改用第二段中的环境变量命令。当前终端保留该变量直到实验和容器清理结束。

```powershell
$env:MONGO_REVIEW_ADMIN_PASSWORD = [guid]::NewGuid().ToString('N')
```

```sh
export MONGO_REVIEW_ADMIN_PASSWORD="$(node -p "require('node:crypto').randomBytes(24).toString('hex')")"
```

```sh
docker compose -f auth/compose.yaml up -d
npm run lab -- 10
docker compose -f auth/compose.yaml down
```

这个容器用内存文件系统存储实验数据，重新启动时按当前环境变量初始化管理账号。`review_admin` 在 `admin` 认证，用来建测试数据和授权。应用的读请求用单独的 `reporter` 账号发起。[镜像初始化变量](https://hub.docker.com/_/mongo) · [SCRAM 认证](https://www.mongodb.com/docs/v8.0/tutorial/configure-scram-client-authentication/)

<details>
<summary>Windows 原生 MongoDB 的启动方式</summary>

在项目根目录的新 PowerShell 窗口运行下列命令，保持该窗口运行。使用全新的专用目录。

```powershell
New-Item -ItemType Directory -Force .local/auth-data | Out-Null
mongod --auth --bind_ip 127.0.0.1 --port 27217 --dbpath .local/auth-data
```

回到保有 `MONGO_REVIEW_ADMIN_PASSWORD` 的终端，先运行 `node auth/init.mjs`，再运行 `npm run lab -- 10`。初始化脚本通过 localhost 例外创建第一个管理员。原生数据目录跨重启保留，用原口令可以重跑；如需全新练习，可以停机后另选空目录。完成后在数据库窗口按 Ctrl+C。[localhost 例外的生效条件](https://www.mongodb.com/docs/v8.0/core/localhost-exception/)

</details>

## 把身份和权限分别验证

实验生成随机库名，在 `invoices` 插入 `{ _id: 'A1', cents: 3600 }`，再在**这个库**创建用户，只授予本库的 `read` 角色。内建角色的权限由资源范围和可执行动作构成。一个用户获得多个角色时，权限取并集。[内建角色](https://www.mongodb.com/docs/v8.0/reference/built-in-roles/) · [权限动作](https://www.mongodb.com/docs/v8.0/reference/privilege-actions/)

```js
// db 是管理客户端取得的本次实验库，password 是每次实验生成的随机值
await db.command({
  createUser: 'reporter', pwd: password,
  roles: [{ role: 'read', db: db.databaseName }]
});
const reporter = new MongoClient('mongodb://127.0.0.1:27217/', {
  auth: { username: 'reporter', password }, authSource: db.databaseName
});
```

| 用哪个身份发起什么操作 | 预期观察 | 排查方向 |
| --- | --- | --- |
| 匿名客户端读取 `invoices` | 服务器拒绝，错误码 `13` | 目标实例已启用访问控制 |
| `reporter` 在创建它的库认证，再查 A1 | 返回 `cents: 3600` | 凭据有效，而且拥有本库的读取权限 |
| 同一个 `reporter` 写入 A2 | `13 Unauthorized` | 核对业务动作及其所在数据库，决定是否确实需要写权限 |
| 相同用户名和口令，改为在 `admin` 认证 | `18 AuthenticationFailed` | 核对用户名、口令和 `authSource` |

`authSource` 告诉服务器到哪里验证身份。实际查询哪个库由 `client.db(name)` 指定，查询是否放行再由授权决定。只读报表账号的验收既要有一条成功查询，也要有一条应被拒绝的写请求。脚本在完成后移除本轮创建的用户，对应连接均在 `finally` 中关闭。[连接串认证选项](https://www.mongodb.com/docs/v8.0/reference/connection-string-options/) · [错误码](https://www.mongodb.com/docs/manual/reference/error-codes/)

**合上笔记回答**　相同口令下，把 `authSource` 改对后错误码从 18 变为写入时的 13，说明哪一步已经修好？用户身份验证已通过，下一步核对目标库上的写入权限。对于这个只读报表接口，写入失败正是验收条件。
