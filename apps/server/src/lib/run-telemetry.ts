/**
 * 零 LLM 成本的执行遥测聚合器（Execution Telemetry）。
 *
 * 从一次或一组运行的 messages 里提炼出结构化「体检报告」：
 * - 总耗时、总步数、按工具聚合的耗时与失败率
 * - 最慢的 Top-N 步骤
 * - 「失败 → 后续成功」的修复对（最宝贵的工艺知识来源，如盲猜文案超时后实际出现的 DOM 文本）
 * - 单步微操循环（如连续多次 mobile_tap/mobile_snapshot 或 browser_tabs）
 * - 摩擦信号（frictionSignals）：用于决定是否触发工艺复盘，无需人工 👍/👎 反馈
 */

export interface TraceMessage {
  seq: number;
  role: string;
  runId?: string | null;
  createdAt: Date | string | number;
  content: any;
}

export interface ToolMetric {
  toolName: string;
  calls: number;
  errors: number;
  totalSec: number;
  avgSec: number;
}

export interface SlowStepMetric {
  seq: number;
  toolName: string;
  sec: number;
  ok: boolean;
  inputPreview: string;
  errorPreview?: string;
}

export interface FailureRecoveryPair {
  toolName: string;
  failSeq: number;
  failSec: number;
  failInput: string;
  failReason: string;
  observedHints?: string[];
  recoverSeq?: number;
  recoverInput?: string;
}

export interface MicroLoopMetric {
  kind: 'mobile_micro_loop' | 'browser_churn';
  count: number;
  totalSec: number;
  summary: string;
}

export interface BatchEfficiencyMetric {
  toolName: 'browser_run' | 'mobile_run';
  calls: number;
  totalInnerSteps: number;
  avgStepsPerCall: number;
  singleStepCalls: number;
  totalSec: number;
}

export interface SubtaskWasteMetric {
  calls: number;
  failures: number;
  stepLimitHits: number;
  totalSec: number;
}

export interface FrictionSignal {
  code: 'slow_run' | 'high_steps' | 'high_tool_failure' | 'micro_loop' | 'runtime_pkg_install' | 'shallow_batch' | 'subtask_waste';
  severity: 'medium' | 'high';
  detail: string;
}

export interface ExecutionProfile {
  totalDurationSec: number;
  totalSteps: number;
  totalToolCalls: number;
  totalToolErrors: number;
  byTool: ToolMetric[];
  slowestSteps: SlowStepMetric[];
  failureRecoveries: FailureRecoveryPair[];
  microLoops: MicroLoopMetric[];
  batchEfficiency: BatchEfficiencyMetric[];
  subtaskWaste: SubtaskWasteMetric;
  domainsTouched: string[];
  frictionSignals: FrictionSignal[];
}

export interface FrictionThresholds {
  slowRunSec?: number;
  highSteps?: number;
  minToolErrors?: number;
  mobileMicroLoopCount?: number;
  browserChurnCount?: number;
}

const DEFAULT_THRESHOLDS: Required<FrictionThresholds> = {
  slowRunSec: 180,
  highSteps: 35,
  minToolErrors: 3,
  mobileMicroLoopCount: 10,
  browserChurnCount: 14,
};

function toEpochSec(v: Date | string | number): number {
  if (typeof v === 'number') return v > 1e12 ? v / 1000 : v;
  if (v instanceof Date) return v.getTime() / 1000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t / 1000 : 0;
}

function compactJson(val: unknown, maxLen = 140): string {
  try {
    const s = JSON.stringify(val);
    return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
  } catch {
    return '';
  }
}

function extractToolFailure(toolName: string, output: any): { failed: boolean; reason?: string; hints?: string[] } {
  const val = output?.value ?? output;
  if (!val || typeof val !== 'object') return { failed: false };

  // browser_run: { run: { ok: false, failed: { reason, newText } } }
  if (toolName === 'browser_run' && val.run && typeof val.run === 'object') {
    if (val.run.ok === false || val.run.failed) {
      const f = val.run.failed ?? {};
      const hints = Array.isArray(f.newText) ? f.newText.map(String).slice(0, 8) : undefined;
      return { failed: true, reason: String(f.reason ?? val.error ?? 'browser_run failed').slice(0, 180), hints };
    }
    return { failed: false };
  }

  // mobile_run: { ok: false, failed: { reason } }
  if (toolName === 'mobile_run' && (val.ok === false || val.failed)) {
    return { failed: true, reason: String(val.failed?.reason ?? val.error ?? 'mobile_run failed').slice(0, 180) };
  }

  if (val.ok === false || val.error || val.denied === true || val.timedOut === true) {
    const reason = String(val.error ?? val.message ?? (val.timedOut ? 'timed out' : 'ok=false')).slice(0, 180);
    return { failed: true, reason };
  }

  if (typeof val.exitCode === 'number' && val.exitCode !== 0) {
    const stderr = String(val.stderr ?? '').trim().slice(0, 140);
    return { failed: true, reason: `exitCode=${val.exitCode}${stderr ? `: ${stderr}` : ''}` };
  }

  return { failed: false };
}

function extractHost(raw: unknown): string | null {
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw)) return null;
  try {
    const h = new URL(raw).hostname.toLowerCase();
    return h && h !== 'localhost' && h !== '127.0.0.1' ? h : null;
  } catch {
    return null;
  }
}

function extractDomainsFromInput(input: any): string[] {
  const found = new Set<string>();
  const add = (v: unknown) => {
    const h = extractHost(v);
    if (h) found.add(h);
  };
  if (input && typeof input === 'object') {
    add(input.url);
    if (Array.isArray(input.steps)) {
      for (const st of input.steps) add(st?.url);
    }
  }
  return [...found];
}

export function buildExecutionProfile(messages: TraceMessage[], thresholds: FrictionThresholds = {}): ExecutionProfile {
  const cfg = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const sorted = [...messages].sort((a, b) => a.seq - b.seq);
  if (!sorted.length) {
    return {
      totalDurationSec: 0,
      totalSteps: 0,
      totalToolCalls: 0,
      totalToolErrors: 0,
      byTool: [],
      slowestSteps: [],
      failureRecoveries: [],
      microLoops: [],
      batchEfficiency: [],
      subtaskWaste: { calls: 0, failures: 0, stepLimitHits: 0, totalSec: 0 },
      domainsTouched: [],
      frictionSignals: [],
    };
  }

  // 按 runId 分组计算每步耗时，避免跨对话/跨 run 的人工等待间隔污染耗时
  const byToolMap = new Map<string, { calls: number; errors: number; totalSec: number }>();
  const stepRecords: {
    seq: number;
    runId: string;
    toolName: string;
    sec: number;
    ok: boolean;
    inputPreview: string;
    failReason?: string;
    hints?: string[];
  }[] = [];

  let totalSteps = 0;
  let totalToolCalls = 0;
  let totalToolErrors = 0;
  let totalDurationSec = 0;
  let runtimePkgInstalls = 0;
  const domainsSet = new Set<string>();
  const batchAgg = new Map<'browser_run' | 'mobile_run', { calls: number; totalInnerSteps: number; singleStepCalls: number; totalSec: number }>();
  const subtaskWaste: SubtaskWasteMetric = { calls: 0, failures: 0, stepLimitHits: 0, totalSec: 0 };

  let prevRunId: string | null = null;
  let prevTs = toEpochSec(sorted[0].createdAt);

  for (let i = 0; i < sorted.length; i++) {
    const m = sorted[i];
    const rid = m.runId ?? '__single__';
    const ts = toEpochSec(m.createdAt);
    if (rid !== prevRunId) {
      prevRunId = rid;
      prevTs = ts;
    }

    if (m.role !== 'assistant') {
      if (m.role === 'user') prevTs = ts;
      continue;
    }

    const dt = Math.max(0, ts - prevTs);
    prevTs = ts;
    totalDurationSec += dt;
    totalSteps++;

    const parts = Array.isArray(m.content?.content) ? m.content.content : [];
    const tcs = parts.filter((p: any) => p && typeof p === 'object' && p.type === 'tool-call');
    if (!tcs.length) continue;

    // 紧随其后的 tool 消息里查找对应的 tool-result
    const resultsById = new Map<string, any>();
    const nextMsg = sorted[i + 1];
    if (nextMsg && nextMsg.role === 'tool' && Array.isArray(nextMsg.content?.content)) {
      for (const p of nextMsg.content.content) {
        if (p && typeof p === 'object' && p.type === 'tool-result' && p.toolCallId) {
          resultsById.set(String(p.toolCallId), p.output);
        }
      }
    }

    const perCallSec = dt / tcs.length;
    for (const tc of tcs) {
      const toolName = String(tc.toolName ?? 'unknown');
      const input = tc.input ?? {};
      const inputPreview = compactJson(input, 150);
      totalToolCalls++;

      for (const d of extractDomainsFromInput(input)) domainsSet.add(d);

      if (toolName === 'browser_run' || toolName === 'mobile_run') {
        const innerLen = Array.isArray(input?.steps) ? input.steps.length : 0;
        const b = batchAgg.get(toolName) ?? { calls: 0, totalInnerSteps: 0, singleStepCalls: 0, totalSec: 0 };
        b.calls++;
        b.totalInnerSteps += innerLen;
        if (innerLen <= 1) b.singleStepCalls++;
        b.totalSec += perCallSec;
        batchAgg.set(toolName, b);
      }

      if (toolName === 'bash' && typeof input?.command === 'string' && /\b(pip3?\s+install|npm\s+install\s+-g|apt-get\s+install)\b/i.test(input.command)) {
        runtimePkgInstalls++;
      }

      const out = tc.toolCallId ? resultsById.get(String(tc.toolCallId)) : undefined;
      const fail = extractToolFailure(toolName, out);
      if (fail.failed) totalToolErrors++;

      if (toolName === 'run_subtask') {
        subtaskWaste.calls++;
        subtaskWaste.totalSec += perCallSec;
        if (fail.failed) {
          subtaskWaste.failures++;
          if (/步上限|step limit/i.test(fail.reason ?? '')) subtaskWaste.stepLimitHits++;
        }
      }

      const agg = byToolMap.get(toolName) ?? { calls: 0, errors: 0, totalSec: 0 };
      agg.calls++;
      if (fail.failed) agg.errors++;
      agg.totalSec += perCallSec;
      byToolMap.set(toolName, agg);

      stepRecords.push({
        seq: m.seq,
        runId: rid,
        toolName,
        sec: perCallSec,
        ok: !fail.failed,
        inputPreview,
        failReason: fail.reason,
        hints: fail.hints,
      });
    }
  }

  const byTool: ToolMetric[] = [...byToolMap.entries()]
    .map(([toolName, v]) => ({
      toolName,
      calls: v.calls,
      errors: v.errors,
      totalSec: Number(v.totalSec.toFixed(1)),
      avgSec: Number((v.totalSec / Math.max(1, v.calls)).toFixed(1)),
    }))
    .sort((a, b) => b.totalSec - a.totalSec);

  const slowestSteps: SlowStepMetric[] = [...stepRecords]
    .sort((a, b) => b.sec - a.sec)
    .slice(0, 6)
    .map((s) => ({
      seq: s.seq,
      toolName: s.toolName,
      sec: Number(s.sec.toFixed(1)),
      ok: s.ok,
      inputPreview: s.inputPreview,
      ...(s.failReason ? { errorPreview: s.failReason } : {}),
    }));

  // 提炼「失败 → 后续成功」修复对（最多保留 8 条最具代表性的）
  const failureRecoveries: FailureRecoveryPair[] = [];
  for (let i = 0; i < stepRecords.length && failureRecoveries.length < 8; i++) {
    const cur = stepRecords[i];
    if (cur.ok) continue;
    let recover: (typeof stepRecords)[number] | undefined;
    for (let j = i + 1; j < Math.min(stepRecords.length, i + 6); j++) {
      if (stepRecords[j].runId === cur.runId && stepRecords[j].toolName === cur.toolName && stepRecords[j].ok) {
        recover = stepRecords[j];
        break;
      }
    }
    failureRecoveries.push({
      toolName: cur.toolName,
      failSeq: cur.seq,
      failSec: Number(cur.sec.toFixed(1)),
      failInput: cur.inputPreview,
      failReason: cur.failReason ?? 'failed',
      ...(cur.hints?.length ? { observedHints: cur.hints } : {}),
      ...(recover ? { recoverSeq: recover.seq, recoverInput: recover.inputPreview } : {}),
    });
  }

  // 识别单步微操循环
  const microLoops: MicroLoopMetric[] = [];
  const mobileSingle = stepRecords.filter((s) => ['mobile_tap', 'mobile_snapshot', 'mobile_type', 'mobile_swipe'].includes(s.toolName));
  if (mobileSingle.length >= cfg.mobileMicroLoopCount) {
    const sec = mobileSingle.reduce((acc, s) => acc + s.sec, 0);
    microLoops.push({
      kind: 'mobile_micro_loop',
      count: mobileSingle.length,
      totalSec: Number(sec.toFixed(1)),
      summary: `手机单步微操（mobile_tap/snapshot/type/swipe）共 ${mobileSingle.length} 次，耗时 ${sec.toFixed(0)}s，应改用 mobile_run 合并`,
    });
  }
  const browserObs = stepRecords.filter((s) => ['browser_snapshot', 'browser_tabs', 'browser_screenshot', 'browser_network'].includes(s.toolName));
  if (browserObs.length >= cfg.browserChurnCount) {
    const sec = browserObs.reduce((acc, s) => acc + s.sec, 0);
    microLoops.push({
      kind: 'browser_churn',
      count: browserObs.length,
      totalSec: Number(sec.toFixed(1)),
      summary: `浏览器观察/切页（snapshot/tabs/screenshot/network）共 ${browserObs.length} 次，耗时 ${sec.toFixed(0)}s，操作过于碎片化`,
    });
  }

  const batchEfficiency: BatchEfficiencyMetric[] = [...batchAgg.entries()].map(([toolName, b]) => ({
    toolName,
    calls: b.calls,
    totalInnerSteps: b.totalInnerSteps,
    avgStepsPerCall: Number((b.totalInnerSteps / Math.max(1, b.calls)).toFixed(2)),
    singleStepCalls: b.singleStepCalls,
    totalSec: Number(b.totalSec.toFixed(1)),
  }));
  subtaskWaste.totalSec = Number(subtaskWaste.totalSec.toFixed(1));
  const domainsTouched = [...domainsSet].sort();

  // 计算摩擦信号
  const frictionSignals: FrictionSignal[] = [];
  if (totalDurationSec >= cfg.slowRunSec) {
    frictionSignals.push({
      code: 'slow_run',
      severity: totalDurationSec >= cfg.slowRunSec * 2 ? 'high' : 'medium',
      detail: `总耗时 ${Math.round(totalDurationSec)}s（阈值 ${cfg.slowRunSec}s）`,
    });
  }
  if (totalSteps >= cfg.highSteps) {
    frictionSignals.push({
      code: 'high_steps',
      severity: totalSteps >= cfg.highSteps * 2 ? 'high' : 'medium',
      detail: `总步数 ${totalSteps} 步（阈值 ${cfg.highSteps} 步）`,
    });
  }
  if (totalToolErrors >= cfg.minToolErrors) {
    const rate = Math.round((totalToolErrors / Math.max(1, totalToolCalls)) * 100);
    frictionSignals.push({
      code: 'high_tool_failure',
      severity: totalToolErrors >= 8 || rate >= 25 ? 'high' : 'medium',
      detail: `工具失败 ${totalToolErrors}/${totalToolCalls} 次（${rate}%）`,
    });
  }
  for (const loop of microLoops) {
    frictionSignals.push({ code: 'micro_loop', severity: loop.totalSec >= 120 ? 'high' : 'medium', detail: loop.summary });
  }
  for (const be of batchEfficiency) {
    if (be.calls >= 4 && be.avgStepsPerCall <= 1.5) {
      frictionSignals.push({
        code: 'shallow_batch',
        severity: be.calls >= 10 ? 'high' : 'medium',
        detail: `${be.toolName} 调用 ${be.calls} 次（耗时 ${be.totalSec}s），但平均每次仅 ${be.avgStepsPerCall} 步（其中 ${be.singleStepCalls} 次只传 1 步），退化为单步操作，应合并同页连续步骤`,
      });
    }
  }
  if (subtaskWaste.failures >= 1) {
    frictionSignals.push({
      code: 'subtask_waste',
      severity: subtaskWaste.failures >= 2 ? 'high' : 'medium',
      detail: `run_subtask 失败 ${subtaskWaste.failures}/${subtaskWaste.calls} 次（累计 ${subtaskWaste.totalSec}s${subtaskWaste.stepLimitHits ? `，其中 ${subtaskWaste.stepLimitHits} 次撞步数上限` : ''}），造成主任务重做浪费`,
    });
  }
  if (runtimePkgInstalls > 0) {
    frictionSignals.push({
      code: 'runtime_pkg_install',
      severity: 'medium',
      detail: `任务中现场执行了 ${runtimePkgInstalls} 次依赖包安装（pip/npm/apt），拖慢单次执行`,
    });
  }

  return {
    totalDurationSec: Number(totalDurationSec.toFixed(1)),
    totalSteps,
    totalToolCalls,
    totalToolErrors,
    byTool,
    slowestSteps,
    failureRecoveries,
    microLoops,
    batchEfficiency,
    subtaskWaste,
    domainsTouched,
    frictionSignals,
  };
}

export function needsProceduralReflection(profile: ExecutionProfile): boolean {
  return profile.frictionSignals.length > 0;
}

/** 渲染给工艺复盘模型的紧凑体检报告（纯结构化执行事实，不含网页正文指令） */
export function renderTelemetryReport(profile: ExecutionProfile): string {
  const lines: string[] = [];
  lines.push(`总耗时：${profile.totalDurationSec}s｜总步数：${profile.totalSteps}｜工具调用：${profile.totalToolCalls} 次（失败 ${profile.totalToolErrors} 次）`);

  if (profile.domainsTouched.length) {
    lines.push(`涉及域名：${profile.domainsTouched.join('、')}`);
  }

  if (profile.frictionSignals.length) {
    lines.push('\n## 触发的摩擦信号');
    for (const s of profile.frictionSignals) lines.push(`- [${s.severity}/${s.code}] ${s.detail}`);
  }

  if (profile.batchEfficiency.length) {
    lines.push('\n## 批量工具步长效率');
    for (const b of profile.batchEfficiency) {
      lines.push(`- ${b.toolName}: ${b.calls} 次，平均 ${b.avgStepsPerCall} 步/次（单步调用 ${b.singleStepCalls} 次），累计 ${b.totalSec}s`);
    }
  }

  if (profile.byTool.length) {
    lines.push('\n## 工具耗时与失败分布（按耗时降序）');
    for (const t of profile.byTool.slice(0, 10)) {
      lines.push(`- ${t.toolName}: ${t.calls} 次（失败 ${t.errors} 次），累计 ${t.totalSec}s，均 ${t.avgSec}s/次`);
    }
  }

  if (profile.slowestSteps.length) {
    lines.push('\n## 最慢步骤 Top-6');
    for (const s of profile.slowestSteps) {
      lines.push(`- seq=${s.seq} ${s.toolName} (${s.sec}s, ${s.ok ? 'ok' : 'FAILED'}): ${s.inputPreview}${s.errorPreview ? ` → 错误：${s.errorPreview}` : ''}`);
    }
  }

  if (profile.failureRecoveries.length) {
    lines.push('\n## 失败与恢复样本（重点提炼避坑规则与真实标志词）');
    for (const f of profile.failureRecoveries) {
      lines.push(`- seq=${f.failSeq} ${f.toolName} (${f.failSec}s) 失败：${f.failReason}｜入参：${f.failInput}`);
      if (f.observedHints?.length) lines.push(`  实际出现文本：${f.observedHints.join(' / ')}`);
      if (f.recoverInput) lines.push(`  后续成功（seq=${f.recoverSeq}）：${f.recoverInput}`);
    }
  }

  return lines.join('\n');
}
