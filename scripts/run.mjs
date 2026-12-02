import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { replicaUri, routerUri, authUri } from './connections.mjs';

const chapters = {
  '01': 'model', '02': 'crud', '03': 'aggregation', '04': 'indexes',
  '05': 'replication', '06': 'transactions', '07': 'driver',
  '08': 'sharding', '09': 'backup', '10': 'auth'
};
const args = process.argv.slice(2);
const keep = args.includes('--keep');
const selected = args.filter(arg => arg !== '--keep');
const ids = selected.length ? selected : ['01', '02', '03', '04', '05', '06', '07'];

async function runChapter(id) {
  const uri = id === '08' ? routerUri : id === '10' ? authUri : replicaUri;
  const options = { serverSelectionTimeoutMS: 15000, waitQueueTimeoutMS: 4000,
    maxPoolSize: 8, monitorCommands: true, appName: 'mongodb-review-' + id };
  if (id === '10') {
    if (!process.env.MONGO_REVIEW_ADMIN_PASSWORD) throw new Error('请按第 10 章设置 MONGO_REVIEW_ADMIN_PASSWORD');
    options.authSource = 'admin';
    options.auth = { username: 'review_admin', password: process.env.MONGO_REVIEW_ADMIN_PASSWORD };
  }
  const client = new MongoClient(uri, options);
  const db = client.db('mongo_review_' + id + '_' + randomUUID().replaceAll('-', ''));
  try {
    await client.connect();
    const hello = await client.db('admin').command({ hello: 1 });
    if (id === '08') {
      if (hello.msg !== 'isdbgrid') throw new Error('27117 需要连接实验 mongos');
    } else if (id !== '10' && (hello.setName !== 'rs0' || !hello.isWritablePrimary)) {
      throw new Error('请先运行 npm run rs:init 并确认 rs0 已选出 PRIMARY');
    }
    const { default: run } = await import('../labs/' + id + '-' + chapters[id] + '.mjs');
    console.log('\n' + id + ' ' + chapters[id] + '  ' + db.databaseName);
    try {
      await run(db, client);
    } finally {
      if (!keep) await db.dropDatabase();
    }
    console.log('PASS ' + id + (keep ? '  已保留 ' + db.databaseName : ''));
  } finally {
    await client.close();
  }
}

try {
  for (const id of ids) {
    if (!Object.hasOwn(chapters, id)) throw new Error('请选择两位章节编号 01 至 10，可加 --keep');
  }
  for (const id of ids) await runChapter(id);
} catch (err) {
  console.error(err);
  process.exitCode = 1;
}
