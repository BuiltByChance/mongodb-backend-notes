import { MongoClient } from 'mongodb';
import { setTimeout as delay } from 'node:timers/promises';

// Docker 节点间用服务名互访；原生验证拓扑的四个进程都在同一台主机。
const native = process.argv.includes('--native');
const members = [
  { name: 'cfg', host: 'config', port: 27118, configsvr: true },
  { name: 'shardA', host: 'shard-a', port: 27119 },
  { name: 'shardB', host: 'shard-b', port: 27120 },
].map(member => ({
  ...member,
  address: `${native ? 'localhost' : member.host}:${member.port}`,
}));

async function waitFor(label, probe) {
  const deadline = Date.now() + 120_000;
  let lastError;
  do {
    try {
      if (await probe()) return;
    } catch (error) {
      lastError = error;
    }
    await delay(1000);
  } while (Date.now() < deadline);
  throw new Error(`等待 ${label} 超时`, { cause: lastError });
}

function connectLocal(port) {
  return new MongoClient(`mongodb://127.0.0.1:${port}`, {
    directConnection: true,
    serverSelectionTimeoutMS: 2000,
  });
}

async function initiate(member) {
  const client = connectLocal(member.port);
  const admin = client.db('admin');
  try {
    await waitFor(member.name, () => client.connect());
    // 在状态以外核对启动参数，避免把其他监听相同端口的实例纳入实验。
    const startup = await admin.command({ getCmdLineOpts: 1 });
    const repl = startup.parsed.replication;
    if ((repl?.replSet ?? repl?.replSetName) !== member.name ||
        startup.parsed.sharding?.clusterRole !== (member.configsvr ? 'configsvr' : 'shardsvr')) {
      throw new Error(`端口 ${member.port} 上的副本集名称或分片角色与实验不符`);
    }
    try {
      const { config } = await admin.command({ replSetGetConfig: 1 });
      if (config.members.length !== 1 || config.members[0].host !== member.address) {
        throw new Error(`${member.name} 已有其他成员配置`);
      }
    } catch (error) {
      if (error.code !== 94) throw error; // NotYetInitialized
      const config = { _id: member.name, members: [{ _id: 0, host: member.address }] };
      if (member.configsvr) config.configsvr = true;
      await admin.command({ replSetInitiate: config });
    }
    await waitFor(`${member.name} 主节点`, async () => (await admin.command({ hello: 1 })).isWritablePrimary);
  } finally {
    await client.close();
  }
}

await Promise.all(members.map(initiate));
const router = connectLocal(27117);
try {
  const admin = router.db('admin');
  await waitFor('mongos', () => router.connect());
  if ((await admin.command({ hello: 1 })).msg !== 'isdbgrid') {
    throw new Error('端口 27117 上的进程应为 mongos');
  }
  const { parsed } = await admin.command({ getCmdLineOpts: 1 });
  if (parsed.sharding?.configDB !== `cfg/${members[0].address}`) {
    throw new Error('路由器指向的 config 副本集与实验不符');
  }
  const { shards } = await admin.command({ listShards: 1 });
  for (const shard of members.slice(1)) {
    const connectionString = `${shard.name}/${shard.address}`;
    const existing = shards.find(item => item._id === shard.name);
    if (existing && existing.host !== connectionString) throw new Error(`检查 ${shard.name} 的成员地址`);
    if (!existing) await admin.command({ addShard: connectionString, name: shard.name });
  }
  const registered = await admin.command({ listShards: 1 });
  console.log('分片已就绪', registered.shards.map(shard => shard._id).sort().join(', '));
} finally {
  await router.close();
}
