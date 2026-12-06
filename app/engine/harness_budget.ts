/**
 * harness_budget.ts — 主 Agent 与子 Agent 共享的三元预算（Token + 时间 + 工具步数）与检查点暂停/续跑。
 *
 * 对齐 ZCode 双预算（tokenBudget / tokensUsed / timeUsedSeconds / status）并叠加 Ovolve 工具步数上限：
 * - 父会话与所有派生子代理（`parent::sub::child` 或显式 `parent_session_id`）共享同一份 SQLite 预算账本。
 * - 在发起下一次模型调用或工具调用前检查剩余预算；到限时立即落盘检查点与暂停原因，不发起超额调用。
 * - 补充预算后自动恢复 `active` 状态，并可基于最近检查点接着执行未完成部分。
 */

import { build_checkpoint, load_latest_checkpoint, resume_from_checkpoint } from "./checkpoint.js";

export type HarnessBudgetStatus = "active" | "paused";

export interface SharedHarnessBudgetState {
  budgetId: string;
  tokenBudget: number;
  tokensUsed: number;
  timeBudgetSeconds: number;
  timeUsedSeconds: number;
  stepBudget: number;
  stepsUsed: number;
  status: HarnessBudgetStatus;
  pauseReason: string;
  pauseDetail: string;
  pausedPrompt: string;
  checkpointSeq: number | null;
  updatedAt: number;
}

export interface HarnessBudgetLimits {
  tokenBudget?: number;
  timeBudgetSeconds?: number;
  stepBudget?: number;
}

export interface HarnessBudgetTopUp extends HarnessBudgetLimits {
  addTokens?: number;
  addTimeSeconds?: number;
  addSteps?: number;
}

export interface HarnessBudgetCheckVerdict {
  ok: boolean;
  reason: string;
  detail: string;
  state: SharedHarnessBudgetState | null;
}

const KV_NAMESPACE = "harness_budget";

export function resolveBudgetRootSessionId(
  sessionId: string,
  parentSessionId?: string | null,
): string {
  const raw = String(parentSessionId || sessionId || "default_session").trim();
  const root = raw.split("::sub::")[0]?.trim();
  return root || "default_session";
}

function withKvTx<T>(storage: any, fn: () => T): T {
  const db = typeof storage?._db === "function" ? storage._db("kv") : null;
  if (!db || typeof db.exec !== "function") {
    return fn();
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  }
}

function evaluateExhaustion(
  state: SharedHarnessBudgetState,
  pendingTimeSeconds = 0,
): { exhausted: boolean; reason: string; detail: string } {
  const effectiveTime = state.timeUsedSeconds + Math.max(0, pendingTimeSeconds);
  if (state.tokenBudget > 0 && state.tokensUsed >= state.tokenBudget) {
    return {
      exhausted: true,
      reason: "token_budget_exhausted",
      detail: `共享 Token 预算已达上限（已用 ${state.tokensUsed} / 上限 ${state.tokenBudget}）`,
    };
  }
  if (state.timeBudgetSeconds > 0 && effectiveTime >= state.timeBudgetSeconds) {
    return {
      exhausted: true,
      reason: "time_budget_exhausted",
      detail: `共享时间预算已达上限（已用 ${Number(effectiveTime.toFixed(2))}s / 上限 ${state.timeBudgetSeconds}s）`,
    };
  }
  if (state.stepBudget > 0 && state.stepsUsed >= state.stepBudget) {
    return {
      exhausted: true,
      reason: "step_budget_exhausted",
      detail: `共享工具步数预算已达上限（已用 ${state.stepsUsed} / 上限 ${state.stepBudget}）`,
    };
  }
  return { exhausted: false, reason: "", detail: "" };
}

export function getHarnessBudget(
  storage: any,
  sessionId: string,
  parentSessionId?: string | null,
): SharedHarnessBudgetState | null {
  if (!storage || typeof storage.kvGet !== "function") return null;
  const budgetId = resolveBudgetRootSessionId(sessionId, parentSessionId);
  const raw = storage.kvGet(budgetId, KV_NAMESPACE);
  if (!raw || typeof raw !== "object") return null;
  return { ...(raw as SharedHarnessBudgetState), budgetId };
}

export function configureHarnessBudget(
  storage: any,
  sessionId: string,
  limits: HarnessBudgetLimits,
  clock: () => number = () => Date.now() / 1000,
): SharedHarnessBudgetState {
  const budgetId = resolveBudgetRootSessionId(sessionId);
  return withKvTx(storage, () => {
    const prev = (storage.kvGet(budgetId, KV_NAMESPACE) || null) as Partial<SharedHarnessBudgetState> | null;
    const next: SharedHarnessBudgetState = {
      budgetId,
      tokenBudget:
        limits.tokenBudget !== undefined
          ? Math.max(0, Math.trunc(limits.tokenBudget))
          : Math.max(0, Math.trunc(prev?.tokenBudget ?? 0)),
      tokensUsed: Math.max(0, Math.trunc(prev?.tokensUsed ?? 0)),
      timeBudgetSeconds:
        limits.timeBudgetSeconds !== undefined
          ? Math.max(0, Number(limits.timeBudgetSeconds))
          : Math.max(0, Number(prev?.timeBudgetSeconds ?? 0)),
      timeUsedSeconds: Math.max(0, Number(prev?.timeUsedSeconds ?? 0)),
      stepBudget:
        limits.stepBudget !== undefined
          ? Math.max(0, Math.trunc(limits.stepBudget))
          : Math.max(0, Math.trunc(prev?.stepBudget ?? 0)),
      stepsUsed: Math.max(0, Math.trunc(prev?.stepsUsed ?? 0)),
      status: prev?.status ?? "active",
      pauseReason: prev?.pauseReason ?? "",
      pauseDetail: prev?.pauseDetail ?? "",
      pausedPrompt: prev?.pausedPrompt ?? "",
      checkpointSeq: prev?.checkpointSeq ?? null,
      updatedAt: clock(),
    };
    const ex = evaluateExhaustion(next, 0);
    if (!ex.exhausted) {
      next.status = "active";
      next.pauseReason = "";
      next.pauseDetail = "";
    }
    storage.kvSet(budgetId, next, KV_NAMESPACE);
    return next;
  });
}

export function recordHarnessUsage(
  storage: any,
  sessionId: string,
  delta: { tokens?: number; timeSeconds?: number; steps?: number },
  opts?: { parentSessionId?: string | null; clock?: () => number },
): SharedHarnessBudgetState | null {
  if (!storage || typeof storage.kvGet !== "function") return null;
  const budgetId = resolveBudgetRootSessionId(sessionId, opts?.parentSessionId);
  const clock = opts?.clock ?? (() => Date.now() / 1000);

  return withKvTx(storage, () => {
    const prev = storage.kvGet(budgetId, KV_NAMESPACE) as SharedHarnessBudgetState | null;
    if (!prev || typeof prev !== "object") return null;
    const next: SharedHarnessBudgetState = {
      ...prev,
      budgetId,
      tokensUsed: prev.tokensUsed + Math.max(0, Math.trunc(delta.tokens ?? 0)),
      timeUsedSeconds: prev.timeUsedSeconds + Math.max(0, Number(delta.timeSeconds ?? 0)),
      stepsUsed: prev.stepsUsed + Math.max(0, Math.trunc(delta.steps ?? 0)),
      updatedAt: clock(),
    };
    storage.kvSet(budgetId, next, KV_NAMESPACE);
    return next;
  });
}

export function checkHarnessBudgetBeforeCall(
  storage: any,
  sessionId: string,
  opts?: { parentSessionId?: string | null; pendingTimeSeconds?: number },
): HarnessBudgetCheckVerdict {
  const state = getHarnessBudget(storage, sessionId, opts?.parentSessionId);
  if (!state) {
    return { ok: true, reason: "", detail: "", state: null };
  }
  const ex = evaluateExhaustion(state, opts?.pendingTimeSeconds ?? 0);
  if (ex.exhausted) {
    return { ok: false, reason: ex.reason, detail: ex.detail, state };
  }
  if (state.status === "paused") {
    return {
      ok: false,
      reason: state.pauseReason || "budget_paused",
      detail: state.pauseDetail || "共享预算已暂停，补充预算后可继续运行",
      state,
    };
  }
  return { ok: true, reason: "", detail: "", state };
}

export function pauseHarnessBudgetWithCheckpoint(
  storage: any,
  sessionId: string,
  opts: {
    reason: string;
    detail: string;
    pausedPrompt?: string;
    goalId?: string;
    runId?: string;
    parentSessionId?: string | null;
    pendingTimeSeconds?: number;
    clock?: () => number;
  },
): { state: SharedHarnessBudgetState; checkpoint: Record<string, any> | null } {
  const budgetId = resolveBudgetRootSessionId(sessionId, opts.parentSessionId);
  const clock = opts.clock ?? (() => Date.now() / 1000);

  const state = withKvTx(storage, () => {
    const prev = (storage.kvGet(budgetId, KV_NAMESPACE) || {
      budgetId,
      tokenBudget: 0,
      tokensUsed: 0,
      timeBudgetSeconds: 0,
      timeUsedSeconds: 0,
      stepBudget: 0,
      stepsUsed: 0,
      status: "paused" as const,
      pauseReason: "",
      pauseDetail: "",
      pausedPrompt: "",
      checkpointSeq: null,
      updatedAt: clock(),
    }) as SharedHarnessBudgetState;

    const next: SharedHarnessBudgetState = {
      ...prev,
      budgetId,
      timeUsedSeconds: prev.timeUsedSeconds + Math.max(0, Number(opts.pendingTimeSeconds ?? 0)),
      status: "paused",
      pauseReason: opts.reason,
      pauseDetail: opts.detail,
      pausedPrompt: opts.pausedPrompt || prev.pausedPrompt || "",
      updatedAt: clock(),
    };
    storage.kvSet(budgetId, next, KV_NAMESPACE);
    return next;
  });

  // Record pause event before building checkpoint so EventStore always has a stream anchor
  try {
    if (typeof storage?.trace_event === "function") {
      storage.trace_event({
        session_id: budgetId,
        event_type: "harness.budget_paused",
        payload: {
          budget_id: budgetId,
          triggered_by_session: sessionId,
          pause_reason: opts.reason,
          pause_detail: opts.detail,
          tokens_used: state.tokensUsed,
          token_budget: state.tokenBudget,
          time_used_seconds: state.timeUsedSeconds,
          time_budget_seconds: state.timeBudgetSeconds,
          steps_used: state.stepsUsed,
          step_budget: state.stepBudget,
        },
        importance: "high",
        run_id: opts.runId || null,
        goal_id: opts.goalId || null,
      });
    }
  } catch {
    // fail-open
  }

  let checkpoint: Record<string, any> | null = null;
  try {
    const cpRes = build_checkpoint(storage, {
      session_id: budgetId,
      goal_id: opts.goalId,
      run_id: opts.runId,
      turn_state: "paused_budget",
      current_phase: opts.reason,
      scope: `budget:${opts.reason}:${Math.trunc(clock() * 1000)}`,
    });
    if (cpRes.ok && cpRes.value) {
      checkpoint = {
        ...cpRes.value,
        pause_reason: opts.reason,
        pause_detail: opts.detail,
        paused_prompt: state.pausedPrompt,
        budget_snapshot: { ...state },
      };
      // Persist enriched checkpoint event with pause_reason explicitly attached
      if (typeof storage?.trace_event === "function") {
        storage.trace_event({
          session_id: budgetId,
          event_type: "system.checkpoint_created",
          payload: checkpoint,
          importance: "critical",
          idempotency_key: `checkpoint:budget_pause:${budgetId}:${checkpoint.last_event_seq}:${state.stepsUsed}:${state.tokensUsed}`,
          run_id: opts.runId || null,
          goal_id: opts.goalId || null,
        });
      }
      const loaded = load_latest_checkpoint(storage, { session_id: budgetId });
      if (loaded.ok && loaded.value) {
        checkpoint = loaded.value;
      }
    }
  } catch {
    // fail-open
  }

  const finalState = withKvTx(storage, () => {
    const cur = (storage.kvGet(budgetId, KV_NAMESPACE) || state) as SharedHarnessBudgetState;
    const updated: SharedHarnessBudgetState = {
      ...cur,
      checkpointSeq: checkpoint?.checkpoint_event_seq ?? checkpoint?.last_event_seq ?? cur.checkpointSeq ?? null,
      updatedAt: clock(),
    };
    storage.kvSet(budgetId, updated, KV_NAMESPACE);
    return updated;
  });

  return { state: finalState, checkpoint };
}

export function topUpHarnessBudget(
  storage: any,
  sessionId: string,
  topUp: HarnessBudgetTopUp,
  clock: () => number = () => Date.now() / 1000,
): SharedHarnessBudgetState {
  const budgetId = resolveBudgetRootSessionId(sessionId);
  return withKvTx(storage, () => {
    const prev = (storage.kvGet(budgetId, KV_NAMESPACE) || {
      budgetId,
      tokenBudget: 0,
      tokensUsed: 0,
      timeBudgetSeconds: 0,
      timeUsedSeconds: 0,
      stepBudget: 0,
      stepsUsed: 0,
      status: "active" as const,
      pauseReason: "",
      pauseDetail: "",
      pausedPrompt: "",
      checkpointSeq: null,
      updatedAt: clock(),
    }) as SharedHarnessBudgetState;

    const tokenBudget =
      topUp.tokenBudget !== undefined
        ? Math.max(0, Math.trunc(topUp.tokenBudget))
        : prev.tokenBudget > 0 || (topUp.addTokens ?? 0) > 0
          ? prev.tokenBudget + Math.max(0, Math.trunc(topUp.addTokens ?? 0))
          : 0;

    const timeBudgetSeconds =
      topUp.timeBudgetSeconds !== undefined
        ? Math.max(0, Number(topUp.timeBudgetSeconds))
        : prev.timeBudgetSeconds > 0 || (topUp.addTimeSeconds ?? 0) > 0
          ? prev.timeBudgetSeconds + Math.max(0, Number(topUp.addTimeSeconds ?? 0))
          : 0;

    const stepBudget =
      topUp.stepBudget !== undefined
        ? Math.max(0, Math.trunc(topUp.stepBudget))
        : prev.stepBudget > 0 || (topUp.addSteps ?? 0) > 0
          ? prev.stepBudget + Math.max(0, Math.trunc(topUp.addSteps ?? 0))
          : 0;

    const next: SharedHarnessBudgetState = {
      ...prev,
      budgetId,
      tokenBudget,
      timeBudgetSeconds,
      stepBudget,
      updatedAt: clock(),
    };
    const ex = evaluateExhaustion(next, 0);
    if (!ex.exhausted) {
      next.status = "active";
      next.pauseReason = "";
      next.pauseDetail = "";
    }
    storage.kvSet(budgetId, next, KV_NAMESPACE);
    return next;
  });
}

export function buildBudgetResumeContext(
  storage: any,
  sessionId: string,
  parentSessionId?: string | null,
): { prompt: string; contextBlock: string; checkpoint: Record<string, any> | null } {
  const budgetId = resolveBudgetRootSessionId(sessionId, parentSessionId);
  const state = getHarnessBudget(storage, budgetId);
  const cpRes = load_latest_checkpoint(storage, { session_id: budgetId });
  const cp = cpRes.ok ? cpRes.value : null;
  let dontRedo: string[] = [];
  if (cp) {
    const resumed = resume_from_checkpoint(storage, cp);
    if (resumed.ok && resumed.value) {
      dontRedo = resumed.value.dont_redo || [];
    }
  }
  const prompt = state?.pausedPrompt || cp?.paused_prompt || "请基于检查点继续完成剩余任务。";
  const lines = [
    "<budget-resume>",
    `任务此前因预算达限暂停（原因: ${cp?.pause_reason || "budget_paused"}），现已补充预算并从检查点恢复。`,
  ];
  if (dontRedo.length > 0) {
    lines.push(`以下副作用调用已在暂停前完成，切勿重复执行: ${dontRedo.join(", ")}`);
  }
  lines.push("请接着暂停前已完成的步骤继续完成剩余工作。", "</budget-resume>");
  return { prompt, contextBlock: lines.join("\n"), checkpoint: cp ?? null };
}
