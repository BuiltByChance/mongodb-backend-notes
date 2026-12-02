import { MongoClient } from 'mongodb';
import { authUri } from '../scripts/connections.mjs';

// 仅用于首次启动的原生 --auth 实例；Docker 镜像会自行创建同名管理账号。
const password = process.env.MONGO_REVIEW_ADMIN_PASSWORD;
if (!password) throw new Error('请先设置 MONGO_REVIEW_ADMIN_PASSWORD');
const adminClient = new MongoClient(authUri, {
  auth: { username: 'review_admin', password }, authSource: 'admin', serverSelectionTimeoutMS: 15000
});
try {
  let existed = true;
  try {
    await adminClient.connect();
  } catch (err) {
    if (err.code !== 18) throw err;
    existed = false;
  }
  if (!existed) {
    const localClient = new MongoClient(authUri);
    try {
      await localClient.db('admin').command({
        createUser: 'review_admin', pwd: password, roles: [{ role: 'root', db: 'admin' }]
      });
    } finally {
      await localClient.close();
    }
  }
  console.log('review_admin 已就绪');
} finally {
  await adminClient.close();
}
