import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { replicaUri } from '../scripts/connections.mjs';

const exec = promisify(execFile);
export default async function run(db) {
  const source = db.collection('receipts');
  const restored = db.collection('receipts_restored');
  await source.createIndex({ invoice: 1 }, { name: 'invoice_unique', unique: true });
  await source.insertMany([
    { _id: 1, invoice: 'A1', cents: 3600, paidAt: new Date('2025-06-01T00:00:00Z') },
    { _id: 2, invoice: 'A2', cents: 900, paidAt: new Date('2025-06-02T00:00:00Z') }
  ]);
  const before = await source.find().sort({ _id: 1 }).toArray();
  const scratch = await mkdtemp(join(tmpdir(), 'mongo-review-dump-'));
  const archive = join(scratch, 'receipts.archive.gz');
  try {
    await exec('mongodump', [
      '--uri=' + replicaUri, '--db=' + db.databaseName, '--collection=receipts',
      '--gzip', '--archive=' + archive
    ]);
    assert.ok((await stat(archive)).size > 0);
    await source.updateOne({ _id: 1 }, { $set: { cents: 99 } });
    await exec('mongorestore', [
      '--uri=' + replicaUri, '--gzip', '--archive=' + archive, '--stopOnError',
      '--nsInclude=' + source.namespace, '--nsFrom=' + source.namespace,
      '--nsTo=' + restored.namespace
    ]);
    assert.deepEqual(await restored.find().sort({ _id: 1 }).toArray(), before);
    assert.equal((await source.findOne({ _id: 1 })).cents, 99);
    const index = (await restored.indexes()).find(i => i.name === 'invoice_unique');
    assert.deepEqual(index?.key, { invoice: 1 });
    assert.equal(index.unique, true);
    await assert.rejects(restored.insertOne({ _id: 3, invoice: 'A2' }), { code: 11000 });
    console.log('恢复 2 条收据，第一笔 3600 分；原集合为 99 分；重复发票被唯一索引拒绝');
  } catch (err) {
    if (err.code === 'ENOENT') throw new Error('请按第 09 章将 Database Tools 的 bin 目录加入 PATH', { cause: err });
    throw err;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
