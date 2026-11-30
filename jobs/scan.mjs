/**
 * 示例 program 任务：巡检 → 产出下游任务。
 *
 * 默认导出的函数就是任务本身，入参是任务的 payload。
 * 这里不连真实数据源：payload.items 给什么就为每项产一条 analyze 任务。
 * 接真实数据时，把「取数」写在前面，把「为每条新数据 produce」写在后面即可。
 */
export default async function scan({ payload, produce, log }) {
  const items = Array.isArray(payload.items) ? payload.items : [];

  for (const item of items) {
    const bug = String(item);
    produce({
      type: "analyze",
      payload: { bug },
      title: `分析 ${bug}`,
      dedupe: `analyze:${bug}`,
    });
  }

  log(`本次巡检 ${items.length} 项`);
  return { result: `巡检完成：产出 ${items.length} 条 analyze 任务` };
}
