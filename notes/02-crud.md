# 02 · 读准查询结果，写准状态转换

订单列表要返回选定字段，支付回调要处理重复投递，购物车需要在首次访问时创建。本章用三笔订单区分“匹配了哪些文档”“匹配了哪一行商品”和“实际修改了几笔”。

在项目根目录运行 `npm run lab -- 02`。[实验 02](../labs/02-crud.mjs) 使用 `insertMany` 写入下表，断言 `insertedCount === 3`。各节使用同一批数据，所有查询都在更新之前执行。

| `_id` | status | amountFen（分） | coupon | items（sku × qty） |
| --- | --- | ---: | --- | --- |
| o1 | paid | 1200 | 显式 null | A × 1，B × 3 |
| o2 | paid | 1200 | VIP | A × 2 |
| o3 | draft | 500 | 缺失 | 空数组 |

## 1. 按范围筛选，并为列表固定顺序

同一个过滤器中的字段条件同时生效。`$gte` 包含下界，`$lt` 排除上界。这里 `$in` 允许两种状态，金额区间将 o3 排除。`find` 返回游标，排序、投影和限制行数都可在取回数据之前指定。列表只需要编号和金额，两单又金额相同，追加唯一的 `_id` 作为次排序键即可稳定顺序。[投影](https://www.mongodb.com/docs/v8.0/tutorial/project-fields-from-query-results/) · [排序的一致性](https://www.mongodb.com/docs/v8.0/reference/method/cursor.sort/)

```js
await orders.find(
  { status: { $in: ['paid', 'draft'] }, amountFen: { $gte: 1000, $lt: 1500 } },
  { projection: { _id: 1, amountFen: 1 } }
).sort({ amountFen: -1, _id: 1 }).limit(2).toArray();
// [{ _id: 'o1', amountFen: 1200 }, { _id: 'o2', amountFen: 1200 }]
```

## 2. 明确“没有优惠券”在库中的两种写法

`coupon` 是本例的标量可选字段。以下过滤器逐个代入 `orders.find(filter).project({ _id: 1 }).sort({ _id: 1 })`。迁移旧订单时，字段是否缺失可能决定一条记录是否已处理，此时必须选对条件。[查询 null 与缺失字段](https://www.mongodb.com/docs/v8.0/tutorial/query-for-null-fields/)

| 过滤器 | 命中编号 | 含义 |
| --- | --- | --- |
| `{ coupon: null }` | o1、o3 | 显式空值或字段缺失 |
| `{ coupon: { $type: 'null' } }` | o1 | BSON 类型为空值 |
| `{ coupon: { $exists: false } }` | o3 | 没有该字段 |

## 3. 查“同一行 A 商品至少买两件”

```js
const loose = { 'items.sku': 'A', 'items.qty': { $gte: 2 } };
const sameLine = { items: { $elemMatch: { sku: 'A', qty: { $gte: 2 } } } };
// find(loose) 命中 o1、o2；find(sameLine) 只命中 o2
```

o1 的 A 行满足 SKU 条件，B 行满足数量条件，两项可以由不同元素提供。业务要求同一行同时满足时，用 `$elemMatch` 将条件绑定在一个数组元素上。[查询内嵌文档数组](https://www.mongodb.com/docs/v8.0/tutorial/query-array-of-documents/)

## 4. 把状态前提写入更新过滤器

支付回调把 o3 从 `draft` 改为 `paid`。单文档更新会原子地检查条件并执行修改，省去了先读状态、再无条件写入的竞争窗口。处理结果时同时看 `matchedCount` 和 `modifiedCount`。[单文档原子性](https://www.mongodb.com/docs/v8.0/core/write-operations-atomicity/) · [updateOne](https://www.mongodb.com/docs/v8.0/reference/method/db.collection.updateOne/)

```js
const filter = { _id: 'o3', status: 'draft' };
const change = { $set: { status: 'paid' } };
await orders.updateOne(filter, change);          // matchedCount 1, modifiedCount 1
await orders.updateOne(filter, change);          // 0, 0：回调重放，旧状态已消失
await orders.updateOne({ _id: 'o3' }, change);   // 1, 0：找到订单，值已经相同
```

如果需求改成“给 o1 的 A 行数量加 1”，文档过滤器锁定订单，`arrayFilters` 筛选要改的元素。若一张订单有多行 A，所有满足条件的行都将更新。这里 A/B 从 `[1, 3]` 变成 `[2, 3]`。重复执行 `$inc` 会再次累加，须结合业务事件的去重要求决定重试方式。[过滤位置运算符](https://www.mongodb.com/docs/v8.0/reference/operator/update/positional-filtered/)

```js
await orders.updateOne({ _id: 'o1' }, { $inc: { 'items.$[line].qty': 1 } },
  { arrayFilters: [{ 'line.sku': 'A' }] });
```

## 5. 首次创建、整条替换与条件删除

购物车按唯一 `_id` 定位。`upsert: true` 让一次更新在无匹配时插入，`$setOnInsert` 只在新增路径设置初始字段。实验依次执行两次相同操作，第一次 `upsertedCount` 为 1，第二次 `matchedCount` 为 1、`modifiedCount` 为 0。[upsert](https://www.mongodb.com/docs/v8.0/reference/method/db.collection.updateOne/) · [$setOnInsert](https://www.mongodb.com/docs/v8.0/reference/operator/update/setOnInsert/)

```js
const update = { $setOnInsert: { owner: 'c1' }, $set: { state: 'open' } };
await carts.updateOne({ _id: 'cart1' }, update, { upsert: true });
await carts.updateOne({ _id: 'cart1' }, update, { upsert: true });
await carts.replaceOne({ _id: 'cart1' }, { state: 'closed' });
// 读回 { _id: 'cart1', state: 'closed' }，原 owner 已移除
await carts.deleteOne({ _id: 'cart1', state: 'closed' }); // deletedCount 1
await carts.deleteOne({ _id: 'cart1', state: 'closed' }); // deletedCount 0
```

`replaceOne` 用新文档替换已有内容，已有 `_id` 会保留；接收部分字段的 PATCH 接口可用 `$set` 保留其余字段。删除操作也可以带状态条件，本例仅清理已关闭的购物车。[文档替换](https://www.mongodb.com/docs/v8.0/reference/method/db.collection.replaceOne/) · [删除文档](https://www.mongodb.com/docs/v8.0/tutorial/delete-documents/)

## 自测

1. 哪个查询能找出所有“尚未补录 coupon 字段”的记录？返回几笔？
2. 哪两种情形都可能使一次已确认请求返回 `modifiedCount: 0`？
3. 希望购物车关闭后继续保留 owner，应怎样改写实验中的替换操作？

**核对**　用 `$exists: false`，仅 o3。若过滤器无匹配，`matchedCount` 为 0；匹配但目标值已相同，则为 1。关闭购物车用 `updateOne({ _id: 'cart1' }, { $set: { state: 'closed' } })`。
