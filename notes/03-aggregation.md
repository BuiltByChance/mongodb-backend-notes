# 03 · 用聚合管道核算已付订单

同一批支付数据要回答三个问题：哪款商品销售额最高、上海营业日收入多少、订单列表显示哪个客户名称。先写下每个阶段的输入单位与输出单位，再选择分组键，可以避免把商品行数当成订单数。

在项目根目录运行 `npm run lab -- 03`。[实验 03](../labs/03-aggregation.mjs) 会建立下列订单。`unitFen` 是成交时的单价，单位为分；客户集合只有 `{ _id: 'c1', name: '小林' }`。以下代码中的 `orders` 为驱动的集合对象。

| 订单 | 状态 | 客户 | 支付时间（UTC） | lines（件数 × 单价） |
| --- | --- | --- | --- | --- |
| o1 | paid | c1 | 2025-01-01 15:59 | tea 2 × 500，cup 1 × 800 |
| o2 | paid | guest | 2025-01-01 16:00 | tea 1 × 400 |
| o3 | draft | c1 | 缺失 | cup 9 × 800 |

## 1. 从订单到商品行，再到商品汇总

`aggregate` 按顺序传递文档。`$match` 的条件与普通查询相同。`$unwind` 为数组的每个元素输出一行。`$set` 添加计算字段，表达式中的 `'$lines.qty'` 指向当前文档的字段。这里最容易算错的一步是展开之后继续用 `$sum: 1` 数订单。[聚合管道](https://www.mongodb.com/docs/v8.0/core/aggregation-pipeline/) · [$unwind](https://www.mongodb.com/docs/v8.0/reference/operator/aggregation/unwind/)

```js
const paid = { $match: { status: 'paid' } };
const lineStages = [
  paid,
  { $unwind: '$lines' },
  { $set: { lineFen: { $multiply: ['$lines.qty', '$lines.unitFen'] } } }
];
await orders.aggregate([...lineStages, { $count: 'lineCount' }]).toArray();
// [{ lineCount: 3 }]
```

| 阶段结束后 | 一条文档代表什么 | 阶段输出 |
| --- | --- | --- |
| `$match` | 一笔已付订单 | o1、o2，共 2 单 |
| `$unwind` | 一条已付商品明细 | o1/tea、o1/cup、o2/tea，共 3 行 |
| `$set` | 带行金额的明细 | 分别为 1000、800、400 分 |
| 下方 `$group` | 一个 SKU | tea 共 3 件，cup 共 1 件 |

```js
await orders.aggregate([
  ...lineStages,
  { $group: {
    _id: '$lines.sku', units: { $sum: '$lines.qty' }, salesFen: { $sum: '$lineFen' }
  } },
  { $sort: { salesFen: -1, _id: 1 } }
]).toArray();
// [{ _id: 'tea', units: 3, salesFen: 1400 }, { _id: 'cup', units: 1, salesFen: 800 }]
```

同一 SKU 可能有不同成交价。先算每行金额再相加，才能保留两次 tea 成交价 500、400 的差异。`$group._id` 指定分组键，`$sum` 累加组内数值；`$group` 不保证输出顺序，所以榜单最后按销售额和唯一分组键排序。[分组行为与累加器](https://www.mongodb.com/docs/v8.0/reference/operator/aggregation/group/)

## 2. 按上海营业日结账

上海的 1 月 2 日零点对应 UTC 的 1 月 1 日 16:00。o1 和 o2 相隔一分钟，却落在两个营业日。让数据库按指定时区生成分组键，可以直接从同一份 BSON Date 数据得到当地日报。[日期格式和时区](https://www.mongodb.com/docs/v8.0/reference/operator/aggregation/dateToString/)

```js
await orders.aggregate([
  ...lineStages,
  { $group: {
    _id: { $dateToString: { date: '$paidAt', format: '%Y-%m-%d', timezone: 'Asia/Shanghai' } },
    salesFen: { $sum: '$lineFen' }
  } },
  { $sort: { _id: 1 } }
]).toArray();
// [{ _id: '2025-01-01', salesFen: 1800 }, { _id: '2025-01-02', salesFen: 400 }]
```

核账时可把两份报表分别加总。商品维度是 `1400 + 800`，日期维度是 `1800 + 400`，两者都应得到 2200 分。若把 7200 分的草稿也算进营收，先检查 `$match` 的支付状态和计算口径。

## 3. 关联客户，同时保留访客订单

`$lookup` 做左外连接。它给每条输入文档附加一个数组，命中记录时该数组含有客户文档，未命中时为空。只关联到外部集合的唯一 `_id`，每张订单最多匹配一个客户。先观察该数组大小，便于判断记录消失发生在哪个阶段。[关联查询](https://www.mongodb.com/docs/v8.0/reference/operator/aggregation/lookup/)

```js
const lookup = { $lookup: {
  from: 'customers', localField: 'customerId', foreignField: '_id', as: 'customer'
} };
await orders.aggregate([
  paid, lookup, { $project: { hits: { $size: '$customer' } } }, { $sort: { _id: 1 } }
]).toArray();
// [{ _id: 'o1', hits: 1 }, { _id: 'o2', hits: 0 }]
```

默认 `{ $unwind: '$customer' }` 遇到空数组会丢掉该订单，实验中此时计数为 1。订单列表应同时显示访客，于是展开时保留空结果，并用 `$ifNull` 设置展示名。`$project` 中未显式排除的 `_id` 会一并返回。[$unwind 的空数组行为](https://www.mongodb.com/docs/v8.0/reference/operator/aggregation/unwind/)

```js
await orders.aggregate([
  paid, lookup,
  { $unwind: { path: '$customer', preserveNullAndEmptyArrays: true } },
  { $project: { label: { $ifNull: ['$customer.name', '访客'] } } },
  { $sort: { _id: 1 } }
]).toArray();
// [{ _id: 'o1', label: '小林' }, { _id: 'o2', label: '访客' }]
```

## 自测

1. 统计已付订单数时，`$count` 放在 `paid` 之后和 `$unwind: '$lines'` 之后各是多少？
2. 省略营业日时区，按默认 UTC 分组会得到哪些日期和金额？
3. `$lookup` 之后访客还在，接口返回时却消失，应首先检查什么？

**核对**　先数订单为 2，展开后数明细为 3。UTC 下只有 2025-01-01 一组，共 2200 分。检查随后的 `$unwind` 是否保留空数组，以及是否又用 `$match` 将无客户资料的订单排除。
