# 01 · 从订单详情页推导文档模型

一次下单需要记录收货地址、下单时间、金额和若干商品。三个月后，客户可能已经搬家，客服仍要看到当时的收货城市。这个时间差决定了哪些数据应随订单保存。

按[环境说明](../README.md)启动数据库后，在项目根目录运行 `npm run lab -- 01`。脚本创建 `customers` 和 `orders` 两个集合。数据库容纳集合，集合容纳 BSON 文档，同一文档内的对象和数组也能参与查询。下文使用 Node.js 驱动语法，完整的建表、样本和断言见[实验 01](../labs/01-model.mjs)。

## 1. 用正确的 BSON 类型写入、查询

实验用固定的 `ObjectId` 让结果容易核对。业务代码通常可以省略 `_id`，由驱动生成。`placedAt` 记录一个时间点，`total` 保存精确十进制价格。用字符串构造 `Decimal128`，可以保留十进制输入的精度；JS 浮点数如果在进入构造函数前已舍入，数据库无法还原原值。[BSON 类型与 ObjectId](https://www.mongodb.com/docs/v8.0/reference/bson-types/)

```js
const id = new ObjectId('650000000000000000000001');
// 下面是实验写入 orders 的文档
const order = {
  _id: id, customerId: 'c1',
  placedAt: new Date('2025-01-01T00:00:00Z'),
  total: Decimal128.fromString('39.90'),
  shipTo: { city: '南京' }, items: [{ sku: 'tea', qty: 2 }]
};
```

用数据库表达式查看实际存储类型。`$project` 决定返回的字段，`$type` 读取字段值的 BSON 类型。预期三个值依次是 `objectId`、`date`、`decimal`。

```js
await orders.aggregate([{ $project: {
  _id: 0, idType: { $type: '$_id' },
  timeType: { $type: '$placedAt' }, moneyType: { $type: '$total' }
} }]).toArray();
await orders.findOne({ _id: id.toHexString() });               // null
const row = await orders.findOne({ _id: new ObjectId(id.toHexString()) });
row.total.toString();                                           // '39.90'
```

排查“明明存在却返回空”的详情接口时，可以先检查 URL 参数经过驱动时的类型。24 位十六进制字符串与 `ObjectId` 有相同的显示文本，但在上述等值查询中属于不同的 BSON 类型。[BSON 类型](https://www.mongodb.com/docs/v8.0/reference/bson-types/)

## 2. 给历史事实做快照，用引用查当前资料

`customers` 起初有 `{ _id: 'c1', city: '南京' }`。下单时复制地址到 `orders.shipTo`，用 `orders.customerId` 保存客户标识。订单详情一次读取就能拿到当时的地址和商品明细。要展示客户当前资料，按引用再查一次。MongoDB 中的普通引用是一个字段值，应用可以自行决定何时读取对应记录。[内嵌文档](https://www.mongodb.com/docs/v8.0/data-modeling/embedding/) · [文档引用](https://www.mongodb.com/docs/v8.0/data-modeling/referencing/)

```js
await customers.updateOne({ _id: 'c1' }, { $set: { city: '苏州' } });
const snapshot = await orders.findOne({ _id: id });
const current = await customers.findOne({ _id: snapshot.customerId });
[snapshot.shipTo.city, current.city]; // ['南京', '苏州']
```

建模时给数组估一个业务上限。本例把每单最多 20 行明细写进校验规则，实现有界内嵌。若把该客户历年所有订单都追加进同一文档，增长上界将取决于整个客户生命周期，而且单个 BSON 文档有 16 MiB 上限。当前模型按订单分别存储，用同一个 `customerId` 将多笔订单关联到客户。[文档大小限制](https://www.mongodb.com/docs/v8.0/reference/limits/#mongodb-limit-BSON-Document-Size)

## 3. 让数据库拒绝破坏约定的更新

接口、导入程序和后台任务都可能写订单。实验用 `db.createCollection('orders', { validator: { $jsonSchema: … } })` 建立共同的写入约束。`required` 约束字段存在，`properties` 约束值；可选字段如需允许显式 `null`，须把它列入允许类型。下面是完整规则中的两个字段。[JSON Schema 校验](https://www.mongodb.com/docs/v8.0/core/schema-validation/specify-json-schema/)

```js
total: { bsonType: 'decimal', minimum: 0 },
items: {
  bsonType: 'array', minItems: 1, maxItems: 20,
  items: { bsonType: 'object', required: ['sku', 'qty'],
    properties: { sku: { bsonType: 'string' }, qty: { bsonType: 'int', minimum: 1 } } }
}
```

把下表的 `patch` 分别代入 `orders.updateOne({ _id: id }, { $set: patch })`。脚本捕获每次错误，最后再次读取订单，商品行数仍为 1。

| 写入的 patch | 哪一条约束生效 | 可观察结果 |
| --- | --- | --- |
| `{ total: '39.90' }` | 字符串违反 decimal 类型约束 | 服务器错误码 121 |
| `{ items: [{ sku: 'tea', qty: 0 }] }` | 商品数量最小为 1 | 121 |
| `{ items: Array.from({ length: 21 }, () => ({ sku: 'tea', qty: 1 })) }` | 该业务的 20 行上限 | 121 |

## 自测

1. 客户更新常用地址后，售后页应读哪个字段？如果要寄一份新合同，又该查哪里？
2. 客户端用字符串传入订单编号和金额，各会在哪一步出错？

**核对**　售后页读 `orders.shipTo`，寄新合同需重新读取并确认客户当前地址。编号以字符串查询时得到空结果；金额以字符串写入时触发 121。两种情况分别检查过滤器的 BSON 类型和集合校验器。
