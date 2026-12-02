# 04　从订单列表设计索引

商户要看金额达到门槛的最近两笔订单。接口有三个约束：只能看本租户，同一天下的订单也要有稳定顺序，翻页时不能遗漏。复习本章时，先写出过滤、排序、投影三部分，再决定索引的字段顺序。

运行 `npm run lab -- 04`。脚本生成 240 笔订单，`_id` 为 0 至 239，租户按 `id % 4` 分为四组，金额为 `id * 100` 分。每 12 笔共享一天的 `placedAt`。下列片段均使用 Node.js 驱动。[完整实验](../labs/04-indexes.mjs)

## 1. 把查询形状写成复合索引

```js
const filter = { tenant: 't0', amountCents: { $gte: 20000 } };
const order = { placedAt: -1, _id: -1 };
const view = { _id: 1, placedAt: 1, amountCents: 1 };
const first = await orders.find(filter, { projection: view })
  .sort(order).limit(2).toArray(); // _id 为 236、232

await orders.createIndex(
  { tenant: 1, placedAt: -1, _id: -1, amountCents: 1 },
  { name: 'tenant_recent_amount' },
);
```

`tenant` 等值匹配后，这一段索引已按 `placedAt` 和 `_id` 降序排列。服务端依序检查金额，找到两笔即可停止。`_id` 提供相同时间内唯一的次序，索引显式包含它也支持列表投影。复合索引的字段从左到右决定可利用的前缀。若请求跨所有租户排序，这份索引中的每个租户都有自己的时间序列。[ESR 字段顺序](https://www.mongodb.com/docs/v8.0/tutorial/equality-sort-range-guideline/) · [复合索引](https://www.mongodb.com/docs/v8.0/core/indexes/index-types/index-compound/)

## 2. 用执行计划定位扫描、排序与回表

```js
const plan = await orders.find(filter, { projection: view }).sort(order).limit(2)
  .hint('tenant_recent_amount').explain('executionStats');
console.log(plan.executionStats.nReturned, plan.executionStats.totalKeysExamined,
            plan.executionStats.totalDocsExamined);
```

| 同一个查询 | 脚本怎样验证 | 怎样解释 |
| --- | --- | --- |
| 创建复合索引前 | 返回 2 条，`COLLSCAN`，检查 240 篇文档 | 默认的 `_id` 索引无法提供所需顺序，服务端读取全表后选出前两条 |
| 指定复合索引和列表投影 | 返回 2 条，有 `IXSCAN`，检查的文档数为 0，计划中没有 `SORT` | 过滤、排序及投影都能从索引中完成，这称为覆盖查询 |
| 去掉投影，返回含 `remark` 的全文档 | 仍然返回相同两笔，检查的文档数至少为 2 | 为取得索引里没有的字段，服务端沿索引记录取回文档 |

读报告时先对比 `nReturned` 和 `totalDocsExamined`，再看 `totalKeysExamined` 以及胜出计划的阶段。`IXSCAN` 也可能扫过大量键。`hint` 让本实验能控制候选索引；评估真实查询还要去掉 `hint`，观察优化器实际选择。经典引擎和 SBE 的计划树结构可能不同，小样本的毫秒数不足以推断线上延迟。[执行计划字段](https://www.mongodb.com/docs/v8.0/reference/explain-results/) · [覆盖查询](https://www.mongodb.com/docs/v8.0/core/query-optimization/)

**换个范围试试。** 把条件改为 `amountCents: { $lte: 800 }`。租户 `t0` 只有 0、4、8 三笔满足，按时间和编号倒序取两笔得到 `[8, 4]`。脚本用 `hint` 分别测试上面的索引和 `{ tenant: 1, amountCents: 1, placedAt: -1, _id: -1 }`。前者保留排序，后者先锁定窄金额范围，再执行 `SORT`。比较脚本打印的扫描键数和排序阶段，再决定哪种代价更符合接口的请求分布。新增索引还会增加写入时要维护的索引项。[等值、排序与范围的取舍](https://www.mongodb.com/docs/v8.0/tutorial/equality-sort-range-guideline/) · [索引的写入成本](https://www.mongodb.com/docs/v8.0/indexes/)

## 3. 用最后一条记录续页

第一页面末是 232。同一时间还有 228，后一组才从 224 开始。API 可以把末条的 `placedAt` 和 `_id` 编入页令牌。下页沿用原筛选、排序和两个字段的原始 BSON 类型。日期从接口传回时需要恢复成 `Date`。

```js
const last = first.at(-1);
const nextFilter = { ...filter, $or: [
  { placedAt: { $lt: last.placedAt } },
  { placedAt: last.placedAt, _id: { $lt: last._id } },
] };
const next = await orders.find(nextFilter, { projection: view })
  .sort(order).limit(2).toArray(); // [228, 224]
```

只写 `placedAt < last.placedAt` 会得到 `[224, 220]`，228 被跳过。偏移分页 `skip(n)` 则要从头经过被跳过的结果，深页成本随偏移增大。范围续页适合逐页向后浏览；若翻页期间有人修改排序字段或删除记录，各页仍可能看到不同的数据状态。[偏移与范围分页](https://www.mongodb.com/docs/v8.0/reference/method/cursor.skip/)

## 4. 用索引表达业务约束

**可选的外部单号。** 自建发票可以没有 `externalId`；从支付渠道导入的发票要求同一租户的字符串单号唯一。

```js
await invoices.createIndex({ tenant: 1, externalId: 1 }, {
  unique: true,
  partialFilterExpression: { externalId: { $type: 'string' } },
});
```

实验先写入两张无单号的租户 a 发票，再向 a 和 b 各写一张单号 X 的发票。四张都成功。再向 a 写入 X，服务端返回错误码 `11000`，总数仍为 4。部分索引的过滤条件决定哪些文档参与约束；复合唯一键决定用哪些字段判重。[部分索引](https://www.mongodb.com/docs/v8.0/core/index-partial/) · [唯一索引](https://www.mongodb.com/docs/v8.0/core/index-unique/)

**按数组元素检索。** 红杯标签为 `['cup', 'red']`，蓝杯为 `['cup', 'blue']`。在 `tags` 上执行 `createIndex({ tags: 1 })` 后，`find({ tags: 'red' }).hint('tags_1')` 命中 `red-mug`。MongoDB 自动为数组字段创建多键索引，一篇文档可以贡献多个不同标签的索引项。[多键索引](https://www.mongodb.com/docs/v8.0/core/indexes/index-types/index-multikey/)

## 闭卷自测

1. 返回两笔且命中索引，怎样判断它读过全文档？查看 `totalDocsExamined`，把投影中加入 `remark` 前后的统计放在一起比较。
2. 分页令牌只含日期，具体会漏哪一笔？本例会漏掉与 232 同时间、编号更小的 228。
3. 发票只建 `{ externalId: 1 }` 的唯一索引会怎样？两个租户将无法分别保存同一个 X；普通单字段唯一索引也会约束缺失字段形成的 `null` 索引键。

[回到复习目录](../README.md)
