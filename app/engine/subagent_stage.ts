/**
 * subagent_stage.ts — display stage for a sub-agent run.
 *
 * Ten states aligned with the run-stage vocabulary the UI and the run ledger
 * share (queued / preparing / thinking / using_tool / waiting_confirmation /
 * background / stopping / completed / failed / stopped).
 *
 * Append-only: never renumber and never rename a shipped value, because these
 * strings are persisted in the run ledger and read back by older builds.
 */

export const SUBAGENT_STAGES = [
  "queued",
  "preparing",
  "thinking",
  "using_tool",
  "waiting_confirmation",
  "background",
  "stopping",
  "completed",
  "failed",
  "stopped",
] as const;

export type SubagentStage = (typeof SUBAGENT_STAGES)[number];

const _RANK: Record<SubagentStage, number> = {
  queued: 0,
  preparing: 1,
  thinking: 2,
  using_tool: 3,
  waiting_confirmation: 4,
  background: 5,
  stopping: 6,
  completed: 7,
  failed: 8,
  stopped: 9,
};

const _TERMINAL = new Set<SubagentStage>(["completed", "failed", "stopped"]);

export function is_terminal_stage(stage: SubagentStage): boolean {
  return _TERMINAL.has(stage);
}

/** Monotonic: a run never walks backwards and never leaves a terminal stage. */
export function transition_stage(
  current: SubagentStage | null,
  next: SubagentStage,
): SubagentStage {
  if (current === null) return next;
  if (is_terminal_stage(current)) return current;
  if (current === next) return current;
  if (_RANK[next] > _RANK[current]) return next;
  return current;
}

/** Map a runtime status (subagent_runtime.ts) onto a display stage. */
export function stage_from_status(status: string): SubagentStage {
  switch (status) {
    case "spawning":
      return "preparing";
    case "running":
      return "background";
    case "settling":
      return "stopping";
    case "completed":
      return "completed";
    case "killed":
      return "stopped";
    case "":
      return "queued";
    default:
      // error / timeout / stale / orphan_recovered / spawn_error / lost
      return "failed";
  }
}

export const SUBAGENT_STAGE_LABELS: Record<SubagentStage, string> = {
  queued: "排队中",
  preparing: "准备中",
  thinking: "思考中",
  using_tool: "使用工具",
  waiting_confirmation: "等待确认",
  background: "后台执行中",
  stopping: "正在停止",
  completed: "已完成",
  failed: "失败",
  stopped: "已停止",
};
