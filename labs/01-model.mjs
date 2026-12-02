import assert from 'node:assert/strict';
import { Decimal128, ObjectId } from 'mongodb';

export default async function run(db) {
  const customers = db.collection('customers');
  const orders = await db.createCollection('orders', {
    validator: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['customerId', 'placedAt', 'total', 'shipTo', 'items'],
        properties: {
          customerId: { bsonType: 'string' },
          placedAt: { bsonType: 'date' },
          total: { bsonType: 'decimal', minimum: 0 },
          shipTo: {
            bsonType: 'object',
            required: ['city'],
            properties: { city: { bsonType: 'string' } }
          },
          items: {
            bsonType: 'array', minItems: 1, maxItems: 20,
            items: {
              bsonType: 'object',
              required: ['sku', 'qty'],
              properties: {
                sku: { bsonType: 'string' },
                qty: { bsonType: 'int', minimum: 1 }
              }
            }
          }
        }
      }
    }
  });
  await customers.insertOne({ _id: 'c1', city: '南京' });
  const customer = await customers.findOne({ _id: 'c1' });
  const order = {
    _id: new ObjectId('650000000000000000000001'),
    customerId: customer._id,
    placedAt: new Date('2025-01-01T00:00:00Z'),
    total: Decimal128.fromString('39.90'),
    shipTo: { city: customer.city },
    items: [{ sku: 'tea', qty: 2 }]
  };
  await orders.insertOne(order);
  const [types] = await orders.aggregate([{ $project: {
    _id: 0, idType: { $type: '$_id' },
    timeType: { $type: '$placedAt' }, moneyType: { $type: '$total' }
  } }]).toArray();
  assert.deepEqual(types, { idType: 'objectId', timeType: 'date', moneyType: 'decimal' });
  assert.equal(await orders.findOne({ _id: order._id.toHexString() }), null);
  const savedOrder = await orders.findOne({ _id: new ObjectId(order._id.toHexString()) });
  assert.equal(savedOrder.total.toString(), '39.90');
  console.log('BSON 字段类型 = objectId / date / decimal，订单金额 = 39.90');

  await customers.updateOne({ _id: 'c1' }, { $set: { city: '苏州' } });
  const snapshot = await orders.findOne({ _id: order._id });
  const current = await customers.findOne({ _id: snapshot.customerId });
  assert.equal(snapshot.shipTo.city, '南京');
  assert.equal(current.city, '苏州');
  console.log('订单收货城市 = 南京，客户当前城市 = 苏州');

  for (const patch of [
    { total: '39.90' },
    { items: [{ sku: 'tea', qty: 0 }] },
    { items: Array.from({ length: 21 }, () => ({ sku: 'tea', qty: 1 })) }
  ]) {
    await assert.rejects(
      orders.updateOne({ _id: order._id }, { $set: patch }),
      (err) => err.code === 121
    );
  }
  assert.equal((await orders.findOne({ _id: order._id })).items.length, 1);
  console.log('错误金额类型、零数量、21 条明细均触发校验错误 121');
}
