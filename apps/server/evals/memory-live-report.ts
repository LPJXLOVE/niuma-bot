import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const dir = path.resolve(process.argv[2]);
const data = JSON.parse(readFileSync(path.join(dir, 'results.json'), 'utf8'));
const calls = readdirSync(path.join(dir, 'calls')).filter(f => f.endsWith('.json')).map(f => JSON.parse(readFileSync(path.join(dir, 'calls', f), 'utf8')));
const median = (xs: number[]) => { const a = xs.filter(Number.isFinite).sort((a, b) => a - b); return a.length ? a.length % 2 ? a[(a.length - 1) / 2] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2 : null; };
const p95 = (xs: number[]) => { const a = xs.filter(Number.isFinite).sort((a, b) => a - b); return a.length ? a[Math.ceil(a.length * 0.95) - 1] : null; };
const sum = (rows: any[], value: (r: any) => number) => rows.reduce((n, r) => n + value(r), 0);
function usage(rows: any[]) {
  const reported = rows.filter(r => r.usage);
  const input = sum(reported, r => r.usage.input), cached = sum(reported, r => r.usage.cached ?? 0);
  const output = sum(reported, r => r.usage.output), uncached = sum(reported, r => r.usage.uncached ?? 0);
  return { calls: rows.length, reported: reported.length, cacheReported: reported.filter(r => r.usage.cached !== null).length, input, cached, uncached, output, hitRate: input ? cached / input : null, estimatedOffPeakUsd: (uncached * 0.15 + cached * 0.003 + output * 0.6) / 1e6 };
}
function selectorStats(rows: any[]) {
  let valid = 0, truncated = 0, empty = 0;
  for (const r of rows) {
    try {
      const j = JSON.parse(r.responseText), choice = j.choices?.[0];
      if (choice?.finish_reason === 'length') truncated++;
      const parsed = JSON.parse(choice?.message?.content?.match(/\{[\s\S]*\}/)?.[0] ?? 'null');
      if (parsed && Array.isArray(parsed.memoryIds) && Array.isArray(parsed.episodeIds)) { valid++; if (!parsed.memoryIds.length && !parsed.episodeIds.length) empty++; }
    } catch {}
  }
  return { calls: rows.length, valid, truncated, validEmpty: empty };
}
const probeIds = [...new Set(data.results.filter((r: any) => r.kind === 'accuracy').map((r: any) => r.probe))] as string[];
const perProbe = probeIds.map(probe => ({ probe, ...Object.fromEntries(['before', 'after'].map(arm => { const rows = data.results.filter((r: any) => r.kind === 'accuracy' && r.probe === probe && r.arm === arm); return [arm, { pass: rows.filter((r: any) => r.pass).length, total: rows.length, errors: rows.filter((r: any) => r.infrastructureError).length, replies: rows.map((r: any) => ({ rep: r.rep, pass: r.pass, reply: r.reply, error: r.infrastructureError, durationMs: r.durationMs })) }]; })) }));
let improved = 0, regressed = 0, bothPass = 0, bothFail = 0;
const completedPairs = { total: 0, beforePass: 0, afterPass: 0, improved: 0, regressed: 0 };
for (const r of data.results.filter((r: any) => r.kind === 'accuracy' && r.arm === 'before')) {
  const after = data.results.find((a: any) => a.kind === 'accuracy' && a.arm === 'after' && a.probe === r.probe && a.rep === r.rep);
  if (!after) continue;
  if (!r.infrastructureError && !after.infrastructureError) {
    completedPairs.total++;
    if (r.pass) completedPairs.beforePass++;
    if (after.pass) completedPairs.afterPass++;
    if (!r.pass && after.pass) completedPairs.improved++;
    if (r.pass && !after.pass) completedPairs.regressed++;
  }
  if (!r.pass && after.pass) improved++; else if (r.pass && !after.pass) regressed++; else if (r.pass) bothPass++; else bothFail++;
}
const arms = ['before', 'after'].map(arm => {
  const rows = calls.filter(r => r.arm === arm), probes = data.results.filter((r: any) => r.kind === 'accuracy' && r.arm === arm), cache = data.results.filter((r: any) => r.kind === 'cache' && r.arm === arm);
  const warmCalls = rows.filter(r => r.tag?.kind === 'cache' && r.tag?.turn >= 2);
  return { arm, accuracy: { pass: probes.filter((r: any) => r.pass).length, total: probes.length, executionErrors: probes.filter((r: any) => r.infrastructureError).length, medianProbeMs: median(probes.map((r: any) => r.durationMs)), p95ProbeMs: p95(probes.map((r: any) => r.durationMs)), medianWholeCaseMs: median(probes.map((r: any) => r.totalCaseMs)), p95WholeCaseMs: p95(probes.map((r: any) => r.totalCaseMs)) }, allUsage: usage(rows), probeUsage: usage(rows.filter(r => r.tag?.kind === 'accuracy' && r.tag.phase === 'probe')), cacheAllUsage: usage(rows.filter(r => r.tag?.kind === 'cache')), subsequentTurnsAllUsage: usage(warmCalls), subsequentTurnsMainUsage: usage(warmCalls.filter(r => r.category === 'main')), subsequentTurnMedianMs: median(cache.filter((r: any) => r.turn >= 2).map((r: any) => r.durationMs)), subsequentTurnP95Ms: p95(cache.filter((r: any) => r.turn >= 2).map((r: any) => r.durationMs)), cacheTaskPass: { pass: cache.filter((r: any) => r.pass).length, total: cache.length }, selector: selectorStats(rows.filter(r => r.category === 'selector')), categoryUsage: Object.fromEntries(['main', 'reflection', 'selector', 'consolidation', 'helper'].map(category => [category, usage(rows.filter(r => r.category === category))])) };
});
for (const arm of arms) {
  const answered = data.results.filter((r: any) => r.kind === 'accuracy' && r.arm === arm.arm && typeof r.reply === 'string');
  Object.assign(arm.accuracy, { answeredPass: answered.filter((r: any) => r.pass).length, answeredTotal: answered.length });
}
const controls = (name: string) => existsSync(path.join(dir, name)) ? readFileSync(path.join(dir, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
const environmentControls = controls('environment-control.jsonl'), executionControls = controls('execution-control.jsonl');
const report = { generatedAt: new Date().toISOString(), meta: data.meta, paired: { improved, regressed, bothPass, bothFail }, completedPairs, environment: { firstCompletedContainerStopAt: environmentControls[0]?.at ?? null, completedContainersStopped: environmentControls.length, cancellationsAfterDeadline: executionControls }, arms, perProbe, cacheByTurn: [1, 2, 3, 4, 5, 6].map(turn => ({ turn, ...Object.fromEntries(['before', 'after'].map(arm => [arm, { usage: usage(calls.filter(r => r.arm === arm && r.tag?.kind === 'cache' && r.tag.turn === turn)), medianMs: median(data.results.filter((r: any) => r.kind === 'cache' && r.arm === arm && r.turn === turn).map((r: any) => r.durationMs)) }])) })) };
writeFileSync(path.join(dir, 'comparison.json'), JSON.stringify(report, null, 2) + '\n');
const pct = (x: number | null) => x === null ? '未上报' : `${(100 * x).toFixed(1)}%`;
const sec = (x: number | null) => x === null ? '—' : `${(x / 1000).toFixed(2)}s`;
const [before, after] = arms;
const lines = [
  '# DeepSeek Flash 真实记忆对照', '',
  `模型：${data.meta.requestedModel}。旧版提交：${data.meta.baselineCommit}。各用例计划重复 ${data.meta.repeat} 次。两组均关闭向量。`, '',
  '| 指标 | 修改前 | 修改后 |', '|---|---:|---:|',
  `| 完整记忆用例通过（含执行上限） | ${before.accuracy.pass}/${before.accuracy.total} | ${after.accuracy.pass}/${after.accuracy.total} |`,
  `| 已完成提问的答对数 | ${(before.accuracy as any).answeredPass}/${(before.accuracy as any).answeredTotal} | ${(after.accuracy as any).answeredPass}/${(after.accuracy as any).answeredTotal} |`,
  `| 执行异常／超时（包含在未通过中） | ${before.accuracy.executionErrors} | ${after.accuracy.executionErrors} |`,
  `| 提问轮中位耗时 | ${sec(before.accuracy.medianProbeMs)} | ${sec(after.accuracy.medianProbeMs)} |`,
  `| 提问轮 P95 耗时（小样本） | ${sec(before.accuracy.p95ProbeMs)} | ${sec(after.accuracy.p95ProbeMs)} |`,
  `| 完整训练＋提问中位耗时 | ${sec(before.accuracy.medianWholeCaseMs)} | ${sec(after.accuracy.medianWholeCaseMs)} |`,
  `| 完整训练＋提问 P95 耗时（小样本） | ${sec(before.accuracy.p95WholeCaseMs)} | ${sec(after.accuracy.p95WholeCaseMs)} |`,
  `| 全流程输入 token | ${before.allUsage.input} | ${after.allUsage.input} |`,
  `| 全流程实际缓存命中率 | ${pct(before.allUsage.hitRate)} | ${pct(after.allUsage.hitRate)} |`,
  `| 全流程输出 token（含推理） | ${before.allUsage.output} | ${after.allUsage.output} |`,
  `| 全流程模型费用估算 USD | ${before.allUsage.estimatedOffPeakUsd.toFixed(6)} | ${after.allUsage.estimatedOffPeakUsd.toFixed(6)} |`, '',
  '## 连续对话后续轮（第 2—6 轮）', '',
  '| 指标 | 修改前 | 修改后 |', '|---|---:|---:|',
  `| 所有调用实际缓存命中率 | ${pct(before.subsequentTurnsAllUsage.hitRate)} | ${pct(after.subsequentTurnsAllUsage.hitRate)} |`,
  `| 主模型调用实际缓存命中率 | ${pct(before.subsequentTurnsMainUsage.hitRate)} | ${pct(after.subsequentTurnsMainUsage.hitRate)} |`,
  `| 所有调用未命中 token | ${before.subsequentTurnsAllUsage.uncached} | ${after.subsequentTurnsAllUsage.uncached} |`,
  `| 用户轮次中位耗时 | ${sec(before.subsequentTurnMedianMs)} | ${sec(after.subsequentTurnMedianMs)} |`,
  `| 用户轮次 P95 耗时（小样本） | ${sec(before.subsequentTurnP95Ms)} | ${sec(after.subsequentTurnP95Ms)} |`,
  `| 所有调用费用估算 USD | ${before.subsequentTurnsAllUsage.estimatedOffPeakUsd.toFixed(6)} | ${after.subsequentTurnsAllUsage.estimatedOffPeakUsd.toFixed(6)} |`, '',
  '## 分题结果', '', '| 用例 | 修改前 | 修改后 |', '|---|---:|---:|',
  ...perProbe.map((p: any) => `| ${p.probe} | ${p.before.pass}/${p.before.total} | ${p.after.pass}/${p.after.total} |`), '',
  `成对结果：改善 ${improved}，退步 ${regressed}，两组都通过 ${bothPass}，两组都失败 ${bothFail}。`, '',
  `双方都完成的配对用例共 ${completedPairs.total} 对：旧版答对 ${completedPairs.beforePass}，新版答对 ${completedPairs.afterPass}。此项明确排除任一方执行异常的配对，不替换上面的完整用例结果。`, '',
  `选择器：修改前 ${before.selector.valid}/${before.selector.calls} 有效 JSON、${before.selector.truncated} 次被输出上限截断；修改后 ${after.selector.valid}/${after.selector.calls} 有效 JSON、${after.selector.truncated} 次截断。`, '',
  '## 证据与限制', '',
  '- `protocol.json` 在首个用例前写入评判条件；`source-fingerprints.json`、补丁和新增模块记录实现版本。',
  '- `calls/` 逐次保存真实请求、响应、模型名和原始 usage；不保存认证请求头或 API 密钥。`results.json` 保存训练后、提问前的记忆状态与最终回答。',
  '- 全流程费用包含捕获到的主回答、复盘、选择器等辅助调用；缓存统计来自 DeepSeek 的 usage。直接连通性预检不包含在两组对照中。',
  '- 费用按本次查到的官方非高峰价格估算，不是账单金额；实际价格、账户优惠或其他同时进行的账户流量可能不同。',
  '- 两组共享服务商账户缓存，已交替运行顺序，仍不能完全排除共享缓存和网络波动。后续轮不等同于严格冷/热缓存实验。',
  ...(environmentControls.length ? [`- 评测中已完成用例的容器积累到 26 个，存在资源竞争。${environmentControls[0].at} 开始停止已完成用例的容器，记录于 environment-control.jsonl。完整任务耗时和超时受此干扰，不能直接归因于记忆算法；另做按用例清理容器的补测。`] : []),
  ...(executionControls.length ? ['- 执行超过原定 240 秒上限后，清理辅助进程取消仍存活的任务，避免阻塞后续用例；未提供或代填任何用户答案。取消时间均记录在 execution-control.jsonl。'] : []),
  '- 这是有限合成样本；重复题目存在相关性，不把小样本通过率当成普遍准确率。首字时间未测，耗时为 API 任务轮次总耗时。',
  '- 每次用户任务预设 240 秒执行上限。超时计入完整用例未通过，不等同于模型答错；没有完成最终提问的用例单独列出，耗时分位数只使用已测得的完成耗时。',
  '- 本轮冻结实现，没有按观察到的回答修改评分标准或生产代码。两用户隔离等未在本次实现中修复的诊断题也保留在结果里。', '',
  '价格依据：[DeepSeek 官方价格](https://api-docs.deepseek.com/quick_start/pricing/)。', '',
];
writeFileSync(path.join(dir, 'comparison.md'), lines.join('\n'));
console.log(JSON.stringify({ arms, paired: report.paired }, null, 2));
