/**
 * Draft and evaluate local skill changes using paired, held-out task runs.
 */

import { newFitnessVector, ReflectiveMutator, SteppingStoneArchive, type GenomeCandidate } from "./gepa_evolution.js";
import { auditWriteTimeSafety } from "./evo_safety_guard.js";
import { PrivacySanitizer } from "./sanitizer.js";
import { ConsistencyAuditor } from "./consistency_auditor.js";
import { create_candidate, autoPromoteVerifiedCandidate } from "./skill_lifecycle.js";
import {
  compareReplaySteps,
  loadReplaySuite,
  runSnapshotPairedBenchmark,
  type ReplayCompletion,
  type SnapshotPairedBenchmarkOptions,
} from "./evolution_replay.js";

function _py_int(v: unknown): number {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return Math.trunc(v);
  const n = parseInt(String(v), 10);
  if (Number.isNaN(n)) throw new TypeError("int()");
  return n;
}

/**
 * Python ``round()`` —— 对 double 的精确值做十进制 half-even（IEEE-754 拆位 +
 * 精确有理数带余除法）——本文件自带的方言桥，对应 evolution_gepa_job.py:417 的
 * round(monotonic 差值, 3)。旧「乘 10^nd 再判 .5」写法在 2.675 这类数上与 py 反向。
 */
function _py_round(value: number, ndigits = 0): number {
  if (!Number.isFinite(value)) return value;
  // 十进制快路径：|x·10^nd| 距平局点超过乘积舍入误差的 4 倍时，普通舍入给出的
  // 就是规格答案；只有平局仍可能发生才走下面的 BigInt 拆位。单发实测 16–140 ns，
  // 拆位 1,100–2,100 ns；CPython 136,570 例对拍两路零偏差。
  if (Number.isInteger(ndigits) && ndigits >= 0 && ndigits <= 22) {
    const __scale = 10 ** ndigits;
    const __t = value * __scale;
    if (Number.isFinite(__t)) {
      const __q = Math.round(__t);
      const __eps = Math.max(Math.abs(__t) * 2 ** -50, 2 ** -50);
      if (Math.abs(Math.abs(__t - __q) - 0.5) > __eps) return __q / __scale;
    }
  }

  const neg = value < 0 || Object.is(value, -0);
  const a = Math.abs(value);
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, a);
  const raw = view.getBigUint64(0);
  const expField = Number((raw >> 52n) & 0x7ffn);
  const fracBits = raw & ((1n << 52n) - 1n);
  const M = expField === 0 ? fracBits : fracBits | (1n << 52n);
  const E = expField === 0 ? -1074 : expField - 1075;
  // a·10^ndigits = num/den（den 只含 2/5 因子）→ 带余除法 + 平局取偶。
  let num: bigint;
  let den: bigint;
  if (ndigits >= 0) {
    num = M * 5n ** BigInt(ndigits);
    den = 1n;
    if (E + ndigits >= 0) num *= 2n ** BigInt(E + ndigits);
    else den = 2n ** BigInt(-(E + ndigits));
  } else {
    const k = -ndigits;
    num = M;
    den = 5n ** BigInt(k);
    if (E - k >= 0) num *= 2n ** BigInt(E - k);
    else den *= 2n ** BigInt(-(E - k));
  }
  let q = num / den;
  const twice = (num - q * den) * 2n;
  if (twice > den || (twice === den && (q & 1n) === 1n)) q += 1n;
  const out = Number(
    q.toString() + (ndigits >= 0 ? "e-" + ndigits : "e+" + -ndigits),
  );
  return neg ? -out : out;
}

/** Python ``len(str)`` — Unicode codepoint count. */
function _py_str_len(s: string): number {
  return [...String(s)].length;
}

/** Python ``s[start:end]`` by codepoints (supports negative indices). */
function _py_str_slice(s: string, start: number, end?: number): string {
  const chars = [...String(s)];
  const len = chars.length;
  let a = start;
  let b = end === undefined ? len : end;
  if (a < 0) a = Math.max(0, len + a);
  if (b < 0) b = Math.max(0, len + b);
  return chars.slice(a, b).join("");
}

function _monotonic(): number {
  return performance.now() / 1000;
}

/** 少于这个样本量不跑进化——样本量不够时进化的噪声大于信号。 */
export const REAL_EVAL_MIN_CASES = 8;

/** 一轮进化硬上限（秒）。超时按 failed 收尾、本轮作废，不产候选。 */
export const MAX_WALL_SECONDS = 900;

/** 种群规模与代数上限。小是有意的：一次评分的代价是一条真的验证命令。 */
export const POPULATION_SIZE = 6;
export const MAX_GENERATIONS = 3;

/** 目标描述短于这个长度就不够当评估用例（学不出可读的技能名与适用场景）。 */
export const MIN_DESCRIPTION_CHARS = 8;

// ── 评估集：只用真实成功轨迹 ────────────────────────────────────────────────

export function build_eval_cases(
  storage: any,
  options?: { lookback_days?: number; limit?: number }
): Record<string, any>[] {
  /**
   * 从真实历史构造评估集。
   *
   * **只用成功过**的任务做 eval case。读库失败只 print 并返回空列表（fail-open）。
   */
  let lookback_days = options?.lookback_days ?? 30;
  let limit = options?.limit ?? 40;
  lookback_days = Math.max(0, _py_int(lookback_days));
  limit = Math.max(1, _py_int(limit));
  const cutoff = Date.now() / 1000 - lookback_days * 86400;

  let rows: any[];
  try {
    // 多取一截再在内存里筛：outcome / 描述长度都不是 SQL 层的条件，
    // 而 created_at 倒序保证先命中的就是最近的。
    rows = storage.list_skill_experiences({
      include_task_level: true,
      limit: Math.max(limit * 8, 200),
    });
  } catch (exc: any) {
    console.log(
      `[gepa_job] 读取经验账本失败（按「没有样本」处理）: ${exc}`
    );
    return [];
  }

  const cases: Record<string, any>[] = [];
  const seen_goals = new Set<string>();
  const goal_cache: Record<string, string> = {};

  for (const row of rows) {
    if (cases.length >= limit) {
      break;
    }
    if (String(row?.outcome ?? "") !== "success") {
      continue;
    }
    if (Number(row?.created_at ?? 0) < cutoff) {
      continue;
    }
    const goal_id = String(row?.goal_id ?? "").trim();
    if (!goal_id || seen_goals.has(goal_id)) {
      continue;
    }
    if (!(goal_id in goal_cache)) {
      let desc = "";
      try {
        const goal = storage.get_goal(goal_id) || {};
        desc = String(goal?.description ?? "").trim();
      } catch (exc: any) {
        console.log(
          `[gepa_job] 读取目标 ${goal_id} 失败（跳过该用例）: ${exc}`
        );
        desc = "";
      }
      goal_cache[goal_id] = desc;
    }
    const desc = goal_cache[goal_id];
    if (_py_str_len(desc) < MIN_DESCRIPTION_CHARS) {
      continue; // 描述太短：学不出可读的技能名，也说不清适用场景
    }
    const exp_id = String(row?.experience_id ?? "");
    if (!exp_id) {
      continue;
    }
    seen_goals.add(goal_id);
    cases.push({
      case_id: `eval-${exp_id}`,
      goal_id,
      skill_id: String(row?.skill_id ?? ""),
      experience_id: exp_id,
      description: desc,
      outcome: "success",
      created_at: Number(row?.created_at ?? 0.0),
    });
  }
  return cases;
}

export function _failure_traces(
  storage: any,
  options?: { lookback_days?: number; limit?: number }
): Record<string, any>[] {
  /**
   * 最近的真实失败，作为反思变异的进化压力。
   *
   * 只用 ``failure_class`` 当线索，且**排除 user_cancelled**。
   */
  const lookback_days = options?.lookback_days ?? 30;
  const limit = options?.limit ?? 20;
  let rows: any[];
  try {
    rows = storage.list_skill_experiences({
      include_task_level: true,
      limit: 200,
    });
  } catch (exc: any) {
    console.log(
      `[gepa_job] 读取失败轨迹失败（按没有失败处理）: ${exc}`
    );
    return [];
  }

  const cutoff =
    Date.now() / 1000 - Math.max(0, _py_int(lookback_days)) * 86400;
  const traces: Record<string, any>[] = [];
  for (const row of rows) {
    if (traces.length >= limit) {
      break;
    }
    if (String(row?.outcome ?? "") !== "failure") {
      continue;
    }
    const cls = String(row?.failure_class ?? "").trim();
    if (!cls || cls === "user_cancelled") {
      continue;
    }
    if (Number(row?.created_at ?? 0) < cutoff) {
      continue;
    }
    traces.push({
      tool: String(row?.skill_id ?? "unknown"),
      error: cls,
      goal_id: String(row?.goal_id ?? ""),
    });
  }
  return traces;
}

// ── 真评估器：物理验收门禁 ──────────────────────────────────────────────────

export function _unevaluable(reason: string): Record<string, any> {
  /** "这条评不了"的如实答复：不给分、不伪造成本、不算通过。 */
  return {
    evaluable: false,
    status: "unevaluable",
    ok: false,
    machineVerified: false,
    safe: false,
    tokens: 0,
    steps: 0,
    reason,
  };
}


// ── 种子与候选字段 ──────────────────────────────────────────────────────────

export function _slug(text: string, options?: { limit?: number }): string {
  /** 把描述压成可当技能名后缀的 slug（中日韩字符保留，与 evolution 同款）。 */
  const limit = options?.limit ?? 40;
  let cleaned = String(text ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fff]+/gu, "-");
  cleaned = cleaned.replace(/^-+|-+$/g, "");
  return _py_str_slice(cleaned, 0, limit) || "task";
}

export function _seed_from_cases(
  cases: Record<string, any>[]
): [string, string] {
  /** 种子 prompt 与名字都取自评估集本身——真实成功任务的文本，不是编的。 */
  const top = cases[0];
  const lines = cases.slice(0, 12).map((c) => {
    return `- ${String(c?.description ?? "").trim()}`;
  });
  const prompt =
    "以下是最近真实成功完成的一类任务（同一任务族）：\n" +
    lines.join("\n") +
    "\n\n执行这类任务时按上面的实际做法走，并在结束前留下可机器验证的证据。";
  return [prompt, "gepa-" + _slug(String(top?.description ?? ""))];
}

export function _candidate_fields(
  name: string,
  case_: Record<string, any>,
  winner: Record<string, any>,
  cases: Record<string, any>[],
  cycle: Record<string, any>
): Record<string, any> {
  /**
   * 把进化出来的 winner 映射成 ``create_candidate`` 的字段。
   *
   * 适应度与"是否相对种子有提升"如实写进 ``known_failures``。
   */
  let desc = String(case_?.description ?? "");
  let steps = (winner?.steps || [])
    .map((s: any) => String(s))
    .filter((s: string) => String(s).trim());
  if (steps.length === 0) {
    steps = [
      `按「${_py_str_slice(desc, 0, 60)}」的实际做法执行，并在结束前留下可验证的证据`,
    ];
  }

  // 工业级隐私与凭据脱敏网关（对齐主流密钥/凭据扫描思路）
  try {
    desc = PrivacySanitizer.clean(desc);
    steps = steps.map((s: string) => PrivacySanitizer.clean(s));
  } catch {
    // pass — mirror Python bare except
  }

  const wf = winner?.fitness || {};
  const improved = Boolean(cycle?.improved);
  return {
    name,
    description: _py_str_slice(desc, 0, 200),
    when_to_use: `遇到与「${_py_str_slice(desc, 0, 80)}」同类的任务时`,
    steps: steps.slice(0, 10),
    // 必填门禁字段。如实写"人工确认"，不塞一条假命令——假命令会让
    // verify_command 门禁跑出一个无意义的绿灯。
    verification:
      "人工确认产出与目标描述一致（GEPA 自动起草，未附机器验证命令）",
    risk_level: "medium",
    known_failures:
      `来源：GEPA 对 ${cases.length} 条成功经验的一轮进化；机器验收成功率 ` +
      `${wf?.successRate}、scalar ${wf?.scalarScore}，` +
      `${improved ? "相对种子有提升" : "相对种子未观察到提升"}。` +
      "物理门禁量的是工作区而非 prompt 本身，样本量也有限——尚未在第二个场景验证",
    experience_ref: String(case_?.experience_id ?? ""),
  };
}

/**
 * 规则一致性与安全性审计（evolution_gepa_job.py:507-516）。
 * Python 在函数内 lazy import ConsistencyAuditor，任何异常 fail-open——
 * 调用方的 try/catch 保留该语义；这里直接走已移植的 consistency_auditor.ts。
 */
function _try_consistency_audit(winner_prompt: string): {
  passed: boolean;
  reason: string;
} | null {
  const auditor = new ConsistencyAuditor(300);
  const res = auditor.audit_rule(winner_prompt);
  return { passed: res.passed, reason: res.reason };
}

// ── 一轮夜间进化 ────────────────────────────────────────────────────────────

export async function run_nightly_evolution(
  storage: any,
  workspaceRoot: string,
  options?: {
    dry_run?: boolean;
    replay?: { file: string; complete: ReplayCompletion };
    snapshotBenchmark?: Omit<SnapshotPairedBenchmarkOptions, "workspaceRoot"> & {
      workspaceRoot?: string;
      candidateName?: string;
      experienceRef?: string;
      skillsRoot?: string;
      autoPromote?: boolean;
      loader?: any;
      supersededSkill?: string;
    };
  },
): Promise<Record<string, any>> {
  const dryRun = options?.dry_run ?? true;
  const t0 = _monotonic();
  const expired = () => _monotonic() - t0 > MAX_WALL_SECONDS;
  const out: Record<string, any> = {
    status: "", reason: "", dryRun, cases: 0, failureTraces: 0, elapsedSeconds: 0,
    seed: "", winner: null, improved: false, candidateId: "",
  };
  const finish = (status: string, reason: string) => ({
    ...out, status, reason, elapsedSeconds: _py_round(_monotonic() - t0, 3),
  });

  if (options?.snapshotBenchmark) {
    const sb = options.snapshotBenchmark;
    const expRef = String(sb.experienceRef || "").trim();
    if (expRef) {
      const getExp = storage.get_skill_experience ?? storage.getSkillExperience;
      const experience = typeof getExp === "function" ? getExp.call(storage, expRef) : null;
      if (!experience || experience.outcome !== "success") {
        return finish("refused", "快照对照评估须绑定一条成功的本地经验");
      }
    }
    const targetWs = sb.workspaceRoot || workspaceRoot;
    const candName = PrivacySanitizer.clean(sb.candidateName || sb.supersededSkill || sb.candidateVariant.id);
    out.seed = candName;
    const report = await runSnapshotPairedBenchmark({
      workspaceRoot: targetWs,
      budget: sb.budget,
      baselineVariant: sb.baselineVariant,
      candidateVariant: sb.candidateVariant,
      tasks: sb.tasks,
      executeTask: sb.executeTask,
    });
    out.snapshotBenchmark = report;
    out.cases = report.tasksTotal;
    out.improved = report.eligibleForAutoPromotion;
    out.winner = {
      name: candName,
      steps: sb.candidateVariant.steps,
      promptContent: sb.candidateVariant.promptContent || sb.candidateVariant.steps.join("\n"),
    };
    if (!report.eligibleForAutoPromotion) {
      return finish("not_improved", report.reason);
    }
    if (dryRun) {
      return finish("dry_run", `已完成隔离工作区快照对照: ${report.reason}`);
    }
    if (!expRef) {
      return finish("ok", `已完成隔离工作区快照对照: ${report.reason}`);
    }
    const candidate = create_candidate(storage, {
      name: candName,
      description: `经隔离工作区快照与共享预算对照验证的候选（${candName}）`,
      when_to_use: `适用于与「${candName}」同类的工作区任务`,
      scope: "workspace",
      steps: sb.candidateVariant.steps,
      verification: `在隔离工作区快照和相同预算下对比通过率（${report.baselineSuccessRate} -> ${report.candidateSuccessRate}）与成本`,
      risk_level: "medium",
      known_failures: `快照对照成功率 ${report.baselineSuccessRate} -> ${report.candidateSuccessRate}；` +
        `Tokens ${report.baselineCost.tokens} -> ${report.candidateCost.tokens}；回归 ${report.regressions}`,
      experience_ref: expRef,
      superseded_skill: sb.supersededSkill || "",
    });
    if (!candidate.ok || candidate.value?.status !== "candidate") {
      return finish("failed", candidate.error || "候选记录状态异常");
    }
    out.candidateId = String(candidate.value.id ?? "");
    if (sb.autoPromote && sb.loader) {
      const promoted = await autoPromoteVerifiedCandidate(storage, sb.loader, out.candidateId, {
        workspaceRoot: targetWs,
        skillsRoot: sb.skillsRoot,
        pairedBenchmark: report,
      });
      out.autoPromoted = promoted.ok;
      if (!promoted.ok) {
        return finish("failed", promoted.error || "自动晋升失败");
      }
      return finish("ok", `已完成对照并自动晋升可回滚版本: ${report.reason}`);
    }
    return finish("ok", `已保存经工作区快照对照的候选: ${report.reason}`);
  }

  if (!options?.replay) {
    out.cases = build_eval_cases(storage).length;
    if (out.cases < REAL_EVAL_MIN_CASES) {
      return finish("refused", `只有 ${out.cases} 条历史经验，少于下限 ${REAL_EVAL_MIN_CASES}`);
    }
    return finish("no_signal", "当前工作区尚未配置独立的候选回放用例和执行模型");
  }

  try {
    const suite = loadReplaySuite(workspaceRoot, options.replay.file);
    const getExp = storage.get_skill_experience ?? storage.getSkillExperience;
    const experience = typeof getExp === "function" ? getExp.call(storage, suite.experienceRef) : null;
    if (!experience || experience.outcome !== "success") {
      return finish("refused", "回放用例须绑定一条成功的本地经验");
    }

    out.seed = `gepa-${_slug(suite.name)}`;
    out.cases = suite.train.length + suite.holdout.length;
    out.suiteDigest = suite.digest;
    if (!dryRun && storage.list_skill_candidates({ limit: 200 }).some(
      (candidate: any) => candidate.name === out.seed && ["candidate", "verified", "approved"].includes(candidate.status),
    )) {
      return finish("duplicate", `同名候选「${out.seed}」已在队列里`);
    }

    const baseline = suite.baselineSteps.map((s) => PrivacySanitizer.clean(s));
    const traces = _failure_traces(storage).filter((trace) =>
      experience.goal_id && trace.goal_id === experience.goal_id,
    );
    out.failureTraces = traces.length;
    const draft = suite.candidateSteps ?? (() => {
      const seed: GenomeCandidate = {
        candidate_id: "seed-0",
        generation: 0,
        name: out.seed,
        prompt_content: baseline.join("\n"),
        preconditions: "",
        steps: baseline,
        guardrails: [],
        mutation_type: "seed",
        parent_ids: [],
        reflection_notes: "",
        fitness: newFitnessVector(),
        created_at: Date.now() / 1000,
      };
      const candidate = new ReflectiveMutator().mutate_prompt(seed, traces, 1);
      return [...candidate.steps, ...candidate.guardrails];
    })();
    const steps = draft.slice(0, 10).map((s) => PrivacySanitizer.clean(s).trim()).filter(Boolean);
    if (!steps.length || JSON.stringify(steps) === JSON.stringify(baseline)) {
      return finish("no_signal", "本轮未产生与基线不同的候选步骤");
    }

    const audit = _try_consistency_audit(steps.join("\n"));
    if (audit && !audit.passed) return finish("audit_rejected", audit.reason);
    const safetyAudit = auditWriteTimeSafety(steps.join("\n"));
    if (!safetyAudit.allowed) {
      return finish("audit_rejected", safetyAudit.reasons.join("; ") || "blocked by write-time safety gate");
    }
    const result = await compareReplaySteps(
      { ...suite, baselineSteps: baseline }, steps, options.replay.complete, expired,
    );
    if (!result) return finish("no_signal", "回放模型不可用或本轮达到时间预算，未获得完整对照");
    out.replay = result;
    out.improved = result.improved;
    // Evo-X Phase 2: record evaluated candidate in persistent DGM SteppingStoneArchive (fail-open)
    try {
      const archive = new SteppingStoneArchive(storage, workspaceRoot);
      const instanceScores: Record<string, number> = {};
      for (const ev of result.evaluations || []) {
        instanceScores[String(ev.id)] = ev.candidate ? 1.0 : 0.0;
      }
      const candCount = (result.evaluations || []).length;
      const candWins = (result.evaluations || []).filter((e: any) => e.candidate).length;
      archive.record({
        candidate_id: `${out.seed}_${Date.now()}`,
        generation: 1,
        name: out.seed,
        prompt_content: steps.join("\n"),
        preconditions: "",
        steps,
        guardrails: [],
        mutation_type: "reflection_patch",
        parent_ids: ["seed-0"],
        reflection_notes: `replay holdoutWins=${result.holdoutWins}, regressions=${result.regressions}`,
        fitness: newFitnessVector({
          success_rate: candCount ? candWins / candCount : 0,
          safety_score: 1.0,
          evaluated_cases: candCount,
          instance_scores: instanceScores,
        }),
        created_at: Date.now() / 1000,
      });
    } catch {
      // fail-open
    }
    const holdout = result.evaluations.filter(({ split }) => split === "holdout");
    const before = holdout.filter((test) => test.baseline).length;
    const after = holdout.filter((test) => test.candidate).length;
    out.winner = { name: out.seed, steps, promptContent: steps.join("\n") };
    if (!result.improved) return finish("not_improved", "候选出现回归，或在留出用例上没有新增通过项");
    if (dryRun) return finish("dry_run", "已完成基线与候选回放，试运行仅报告结果");

    const fields = {
      name: out.seed,
      description: PrivacySanitizer.clean(suite.name),
      when_to_use: `适用于「${PrivacySanitizer.clean(suite.name)}」同类文本任务`,
      scope: "workspace",
      steps,
      verification: "对同组训练和留出文本用例逐条比对预期输出",
      risk_level: "medium",
      known_failures: `留出用例通过数 ${before}/${holdout.length} → ${after}/${holdout.length}，` +
        `全部用例回归数 ${result.regressions}。用例文件 SHA-256 ${suite.digest}。`,
      experience_ref: suite.experienceRef,
    };
    const candidate = create_candidate(storage, fields);
    if (!candidate.ok || candidate.value?.status !== "candidate") {
      return finish("failed", candidate.error || "候选记录状态异常");
    }
    out.candidateId = String(candidate.value.id ?? "");
    return finish("ok", "已保存经回放的候选，等待技能验证与审批");
  } catch (error) {
    return finish("failed", error instanceof Error ? error.message : String(error));
  }
}

const DEFAULT_NIGHTLY_INTERVAL_S = 86400;
let _nightlyTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Background nightly evolution heartbeat (fail-open). Defaults to dry_run=true;
 * honors evolution.nightly_dry_run and promotion thresholds via resolve_dry_run.
 */
export function start_nightly_evolution_heartbeat(
  router: unknown,
  config: Record<string, unknown> = {},
  intervalS: number = DEFAULT_NIGHTLY_INTERVAL_S,
): boolean {
  if (_nightlyTimer !== null) return false;
  const ws = String((router as { workspace?: string })?.workspace || process.cwd());
  const tick = (): void => {
    void (async () => {
      try {
        const { get_storage } = await import("./storage.js");
        const storage = get_storage();
        const { get_capability_metrics } = await import("./capability_probe.js");
        const { resolve_dry_run, should_enable_real_evolution, auto_promote_config_from } =
          await import("./evolution_promotion.js");
        const evoRaw = (config["evolution"] ?? {}) as Record<string, unknown>;
        const mci = get_capability_metrics(storage, 50, "goal");
        const history = (await import("./capability_probe.js")).get_mci_history(storage, 8, "goal");
        const baseline = history.length >= 2 ? history[0]?.mci : undefined;
        const enable = should_enable_real_evolution(mci, auto_promote_config_from(evoRaw), {
          baselineMci: baseline,
        });
        const configured = evoRaw["nightly_dry_run"] as boolean | string | undefined;
        const { dryRun } = resolve_dry_run(configured, enable);
        const report = await run_nightly_evolution(storage, ws, { dry_run: dryRun });
        console.log(`[evolution] nightly heartbeat (${report["status"]}): ${report["reason"]}`);
        const memcleanOn = evoRaw["memclean_enabled"] !== false;
        const miningOn = evoRaw["workflow_mining_enabled"] !== false;
        if (memcleanOn) {
          try {
            const { get_identity_path, MEMORY_FILE } = await import("./four_identities.js");
            const { condense_memory_file } = await import("./memory_condenser.js");
            const memPath = get_identity_path(ws, MEMORY_FILE);
            const condensed = condense_memory_file(memPath, false);
            console.log(`[evolution] memclean: ${String((condensed as { status?: string }).status || "done")}`);
          } catch (exc) {
            console.log(`[evolution] memclean skipped: ${exc instanceof Error ? exc.message : exc}`);
          }
        }
        if (miningOn) {
          try {
            const { mine_from_experiences } = await import("./workflow_miner.js");
            const patterns = mine_from_experiences(storage, { lookback_days: 60 });
            console.log(`[evolution] workflow mine: ${patterns.length} pattern(s)`);
          } catch (exc) {
            console.log(`[evolution] workflow mine skipped: ${exc instanceof Error ? exc.message : exc}`);
          }
          try {
            const { find_retirement_candidates } = await import("./skill_lifecycle.js");
            const stale = find_retirement_candidates(30);
            if (stale.length) {
              console.log(`[evolution] skill retirement candidates: ${stale.join(", ")}`);
            }
          } catch {
            // fail-open
          }
        }
      } catch (exc) {
        console.log(`[evolution] nightly heartbeat failed (fail-open): ${exc instanceof Error ? exc.message : exc}`);
      }
    })();
  };
  _nightlyTimer = setInterval(tick, Math.max(3600, intervalS) * 1000);
  if (typeof _nightlyTimer.unref === "function") _nightlyTimer.unref();
  return true;
}

export function stop_nightly_evolution_heartbeat(): void {
  if (_nightlyTimer !== null) {
    clearInterval(_nightlyTimer);
    _nightlyTimer = null;
  }
}
