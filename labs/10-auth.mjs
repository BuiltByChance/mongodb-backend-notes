import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { authUri } from '../scripts/connections.mjs';

export default async function run(db) {
  await db.collection('invoices').insertOne({ _id: 'A1', cents: 3600 });
  const anonymous = new MongoClient(authUri);
  try {
    await assert.rejects(anonymous.db(db.databaseName).collection('invoices').findOne({}), { code: 13 });
  } finally {
    await anonymous.close();
  }
  const password = randomBytes(24).toString('hex');
  const account = new MongoClient(authUri, {
    auth: { username: 'reporter', password }, authSource: db.databaseName
  });
  await db.command({ createUser: 'reporter', pwd: password, roles: [{ role: 'read', db: db.databaseName }] });
  try {
    const invoices = account.db(db.databaseName).collection('invoices');
    assert.equal((await invoices.findOne({ _id: 'A1' })).cents, 3600);
    await assert.rejects(invoices.insertOne({ _id: 'A2' }), { code: 13 });
    const wrongSource = new MongoClient(authUri, {
      auth: { username: 'reporter', password }, authSource: 'admin'
    });
    try {
      await assert.rejects(wrongSource.connect(), { code: 18 });
    } finally {
      await wrongSource.close();
    }
    console.log('匿名读取被拒绝 13；reporter 读到 3600；写入被拒绝 13；错误认证库返回 18');
  } finally {
    await account.close();
    await db.command({ dropUser: 'reporter' });
  }
}
