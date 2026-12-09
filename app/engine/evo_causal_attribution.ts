/**
 * evo_causal_attribution.ts — Forth-and-Back Step-Level Attribution & SkillPlumber Instruction Coverage.
 *
 * Grounded in:
 * - Forth-and-Back: "Forth-and-Back: Learning from Failures via Bidirectional Reasoning"
 *   (arXiv:2612.12383, Dec 2026)
 * - SkillPlumber: "SkillPlumber: Automated Execution-Driven Skill Maintenance"
 *   (arXiv:2611.25429, Nov 2026)
 *
 * Capabilities:
 * 1. Backward Failure Attribution over `trajectory.ts` JSONL events: traces from terminal failure
 *    backwards to identify the exact root-cause step and failure taxonomy (`wrong_arg`,
 *    `missing_precondition`, `stale_assumption`, `skipped_verify`, `env_constraint`, `loop_drift`),
 *    blaming ONLY causally related injected artifacts instead of broadcasting blame session-wide.
 * 2. SkillPlumber 3-State Coverage Diagnosis: inspects every instruction in a skill against an
 *    actual execution trace (`followed` | `not_followed` | `not_covered`) and produces targeted
 *    revision actions (`revise_instruction` | `improve_trigger_salience` | `add_edge_branch`).
 */

import * as fs from "node:fs";
import { computeOverlapSimilarity, tokenizeForOverlap } from "./evo_policy_scope.js";

export type CausalFailureCategory =
  | "wrong_arg"
  | "missing_precondition"
  | "stale_assumption"
  | "skipped_verify"
  | "env_constraint"
  | "loop_drift"
  | "unknown";

export interface TrajectoryStepEvent {
  seq?: number;
  event?: string;
  tool?: string;
  name?: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  status?: string;
  error?: string;
  output?: string;
  targetPath?: string;
  memoryIds?: string[];
  [key: string]: unknown;
}

export interface InjectedArtifactRef {
  id: string;
  content: string;
  toolFamily?: string;
}

export interface StepCausalAttribution {
  failed: boolean;
  terminalStepIndex: number;
  rootCauseStepIndex: number;
  rootCauseTool: string;
  category: CausalFailureCategory;
  errorExcerpt: string;
  blamedArtifactIds: string[];
  exoneratedArtifactIds: string[];
  suggestedPatch: string;
  humanExplanation: string;
}

export function loadTrajectoryEvents(filePath: string): TrajectoryStepEvent[] {
  try {
    if (!filePath || !fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, "utf8");
    const out: TrajectoryStepEvent[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed) as TrajectoryStepEvent);
      } catch {
        // skip malformed line
      }
    }
    return out;
  } catch {
    return [];
  }
}

function _stepTool(ev: TrajectoryStepEvent): string {
  return String(ev.tool || ev.name || ev.event || "").trim();
}

function _stepErr(ev: TrajectoryStepEvent): string {
  return String(ev.error || ev.reason || ev.output || "").trim();
}

function _stepPath(ev: TrajectoryStepEvent): string {
  const args = (ev.args || {}) as Record<string, unknown>;
  return String(
    ev.targetPath || args.path || args.file_path || args.filePath || args.TargetFile || args.command || "",
  ).trim();
}

function _isFailedEvent(ev: TrajectoryStepEvent): boolean {
  if (ev.ok === false) return true;
  if (ev.status === "failed" || ev.status === "error" || ev.status === "rejected") return true;
  if (ev.event === "verify.gate" && ev["passed"] === false) return true;
  return false;
}

/**
 * Forth-and-Back Backward Failure Attribution (arXiv:2612.12383):
 * Traces backwards from the terminal failure event to pinpoint the earliest causal root-cause step
 * and selectively blame only artifacts whose subject/tool overlaps the causal chain.
 */
export function attributeTrajectoryFailure(
  events: readonly TrajectoryStepEvent[],
  injectedArtifacts: readonly InjectedArtifactRef[] = [],
): StepCausalAttribution {
  const empty: StepCausalAttribution = {
    failed: false,
    terminalStepIndex: -1,
    rootCauseStepIndex: -1,
    rootCauseTool: "",
    category: "unknown",
    errorExcerpt: "",
    blamedArtifactIds: [],
    exoneratedArtifactIds: injectedArtifacts.map((a) => a.id),
    suggestedPatch: "",
    humanExplanation: "本轮执行顺利，没有需要归因的失败步骤。",
  };

  if (!events.length) return empty;

  // 1. Find terminal failure step (scan backward)
  let terminalIdx = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    if (_isFailedEvent(events[i]!)) {
      terminalIdx = i;
      break;
    }
  }
  if (terminalIdx === -1) return empty;

  const terminal = events[terminalIdx]!;
  const termErr = _stepErr(terminal);
  const termErrLower = termErr.toLowerCase();
  const termTool = _stepTool(terminal);
  const termPath = _stepPath(terminal);

  // 2. Trace backward to locate the causal origin step
  let rootIdx = terminalIdx;
  let category: CausalFailureCategory = "unknown";
  let suggestedPatch = "";
  let humanExplanation = "";

  // Pattern A: Verification gate or test failed -> trace back to the most recent edit/write step
  const isVerifyFail =
    terminal.event === "verify.gate" ||
    /\b(?:vitest|jest|pytest|tsc|eslint|build|test|assert|compile)\b/i.test(`${termTool} ${termPath} ${termErr}`);
  if (isVerifyFail) {
    let editIdx = -1;
    for (let i = terminalIdx - 1; i >= 0; i--) {
      const t = _stepTool(events[i]!).toLowerCase();
      if (/(?:edit|write|patch|replace|save|create)/.test(t)) {
        editIdx = i;
        break;
      }
    }
    if (editIdx !== -1) {
      rootIdx = editIdx;
      const editPath = _stepPath(events[editIdx]!);
      // Check if file was read before being edited
      const wasReadBefore = events
        .slice(0, editIdx)
        .some((e) => /(?:read|view|inspect|cat|get_content)/i.test(_stepTool(e)) && (!editPath || _stepPath(e).includes(editPath)));
      if (!wasReadBefore && editPath) {
        category = "stale_assumption";
        suggestedPatch = `修改 ${editPath} 前必须先读取当前文件内容再执行编辑，避免基于过时假设改错。`;
        humanExplanation = `第 ${editIdx + 1} 步在未先读取文件的情况下直接修改了 ${editPath}，导致后续验证失败。`;
      } else {
        category = "skipped_verify";
        suggestedPatch = `修改 ${editPath || "关键文件"} 后应立即运行局部验证命令确认无回归，再继续下一步。`;
        humanExplanation = `第 ${editIdx + 1} 步修改 ${editPath || "文件"} 引入了验证报错，在第 ${terminalIdx + 1} 步暴露。`;
      }
    }
  }

  // Pattern B: Repeated identical failing tool calls -> loop_drift
  if (category === "unknown") {
    const repeatedFails = events
      .slice(0, terminalIdx + 1)
      .filter((e) => _isFailedEvent(e) && _stepTool(e) === termTool);
    if (repeatedFails.length >= 3) {
      const firstRepeatIdx = events.findIndex((e) => _isFailedEvent(e) && _stepTool(e) === termTool);
      rootIdx = firstRepeatIdx >= 0 ? firstRepeatIdx : terminalIdx;
      category = "loop_drift";
      suggestedPatch = `当 ${termTool} 连续失败时，停止原样重试，先检查报错根因并切换策略。`;
      humanExplanation = `工具 ${termTool} 从第 ${rootIdx + 1} 步起连续失败 ${repeatedFails.length} 次，陷入重复重试。`;
    }
  }

  // Pattern C: Missing file / resource / dependency -> missing_precondition
  if (
    category === "unknown" &&
    /(?:enoent|not found|cannot find|no such file|missing|undefined|not installed|command not found)/i.test(termErrLower)
  ) {
    category = "missing_precondition";
    suggestedPatch = `调用 ${termTool || "工具"} 前先确认目标文件、依赖包或环境变量已就绪。`;
    humanExplanation = `第 ${terminalIdx + 1} 步缺少前置条件（文件或依赖不存在），导致执行中断。`;
  }

  // Pattern D: Invalid argument / schema / syntax / type error -> wrong_arg
  if (
    category === "unknown" &&
    /(?:invalid arg|typeerror|syntaxerror|schema|expected|unexpected token|must be|positional)/i.test(termErrLower)
  ) {
    category = "wrong_arg";
    suggestedPatch = `调用 ${termTool || "工具"} 前先核对参数类型与必填字段，避免传参格式不匹配。`;
    humanExplanation = `第 ${terminalIdx + 1} 步调用 ${termTool || "工具"} 时参数格式或类型有误。`;
  }

  // Pattern E: Permission / sandbox / network / timeout -> env_constraint
  if (
    category === "unknown" &&
    /(?:permission|eacces|eperm|readonly|sandbox|timeout|timed out|403|forbidden|network)/i.test(termErrLower)
  ) {
    category = "env_constraint";
    suggestedPatch = `遇到环境或权限约束（${termTool || "操作"}）时，优先在允许的工作区范围或受控途径内处理。`;
    humanExplanation = `第 ${terminalIdx + 1} 步受限于环境权限、沙箱边界或超时限制。`;
  }

  if (!suggestedPatch) {
    suggestedPatch = `在执行 ${termTool || "关键步骤"} 前先检查输入条件，并保留最小化验证步骤。`;
    humanExplanation = `第 ${rootIdx + 1} 步（${termTool || "执行步骤"}）触发异常并导致本轮失败。`;
  }

  // 3. Selective Artifact Blame Assignment (only blame artifacts overlapping the causal step!)
  const rootEv = events[rootIdx] || terminal;
  const causalText = [
    _stepTool(rootEv),
    _stepPath(rootEv),
    _stepErr(rootEv),
    termTool,
    termPath,
    termErr,
  ]
    .filter(Boolean)
    .join(" ");
  const causalTokens = tokenizeForOverlap(causalText);

  const blamedArtifactIds: string[] = [];
  const exoneratedArtifactIds: string[] = [];

  for (const art of injectedArtifacts) {
    const artTokens = tokenizeForOverlap(art.content);
    let overlap = 0;
    for (const t of artTokens) if (causalTokens.has(t)) overlap += 1;
    const toolFamily = art.toolFamily || "";
    const toolMatch =
      Boolean(toolFamily) &&
      toolFamily !== "any" &&
      causalText.toLowerCase().includes(toolFamily.toLowerCase());
    const sim = computeOverlapSimilarity(art.content, causalText);

    if (overlap >= 2 || sim >= 0.15 || (toolMatch && overlap >= 1)) {
      blamedArtifactIds.push(art.id);
    } else {
      exoneratedArtifactIds.push(art.id);
    }
  }

  return {
    failed: true,
    terminalStepIndex: terminalIdx,
    rootCauseStepIndex: rootIdx,
    rootCauseTool: _stepTool(rootEv) || termTool,
    category,
    errorExcerpt: termErr.slice(0, 220),
    blamedArtifactIds,
    exoneratedArtifactIds,
    suggestedPatch,
    humanExplanation,
  };
}

// ---------------------------------------------------------------------------
// SkillPlumber 3-State Instruction Coverage Diagnosis (arXiv:2611.25429)
// ---------------------------------------------------------------------------

export type InstructionCoverageState = "followed" | "not_followed" | "not_covered";
export type SkillRevisionActionKind =
  | "revise_instruction"
  | "improve_trigger_salience"
  | "add_edge_branch";

export interface InstructionCoverageItem {
  index: number;
  instruction: string;
  state: InstructionCoverageState;
  matchedStepIndices: number[];
  failedDuringStep: boolean;
}

export interface SkillRevisionAction {
  action: SkillRevisionActionKind;
  instructionIndex?: number;
  targetInstruction?: string;
  rationale: string;
  suggestedText: string;
}

export interface SkillCoverageReport {
  totalInstructions: number;
  followedCount: number;
  notFollowedCount: number;
  coverageRatio: number;
  items: InstructionCoverageItem[];
  revisionActions: SkillRevisionAction[];
}

export function extractSkillInstructions(skillTextOrSteps: string | readonly string[]): string[] {
  if (Array.isArray(skillTextOrSteps)) {
    return skillTextOrSteps.map((s) => String(s).trim()).filter(Boolean);
  }
  const lines = String(skillTextOrSteps || "").split(/\r?\n/);
  const out: string[] = [];
  let inFrontmatter = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (i === 0 && trimmed === "---") {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === "---") inFrontmatter = false;
      continue;
    }
    const m = /^(?:\d+[.)]|[-*])\s+(.+)$/.exec(trimmed);
    if (m && m[1] && m[1].trim().length >= 8) {
      out.push(m[1].trim());
    }
  }
  return out;
}

/**
 * Diagnoses skill instructions against an actual execution trajectory using SkillPlumber's
 * 3-state taxonomy (`followed` / `not_followed` / `not_covered`) and emits concrete revision actions.
 */
export function diagnoseSkillCoverage(
  skillTextOrSteps: string | readonly string[],
  traceSteps: readonly TrajectoryStepEvent[],
): SkillCoverageReport {
  const instructions = extractSkillInstructions(skillTextOrSteps);
  const stepTexts = traceSteps.map((ev) =>
    `${_stepTool(ev)} ${_stepPath(ev)} ${_stepErr(ev)} ${JSON.stringify(ev.args || {})}`.toLowerCase(),
  );

  const items: InstructionCoverageItem[] = [];
  const revisionActions: SkillRevisionAction[] = [];

  for (let i = 0; i < instructions.length; i++) {
    const inst = instructions[i]!;
    const instTokens = [...tokenizeForOverlap(inst)].filter((t) => t.length >= 3);
    const matchedStepIndices: number[] = [];

    for (let s = 0; s < stepTexts.length; s++) {
      const st = stepTexts[s]!;
      const stepToks = tokenizeForOverlap(st);
      let hits = 0;
      for (const t of instTokens) {
        if (stepToks.has(t) || st.includes(t)) hits += 1;
      }
      const ratio = instTokens.length ? hits / instTokens.length : 0;
      if (hits >= 2 || (instTokens.length <= 3 && hits >= 1) || ratio >= 0.35) {
        matchedStepIndices.push(s);
      }
    }

    const followed = matchedStepIndices.length > 0;
    const failedDuringStep = matchedStepIndices.some((idx) => _isFailedEvent(traceSteps[idx]!));

    items.push({
      index: i,
      instruction: inst,
      state: followed ? "followed" : "not_followed",
      matchedStepIndices,
      failedDuringStep,
    });

    if (followed && failedDuringStep) {
      const failStep = traceSteps[matchedStepIndices.find((idx) => _isFailedEvent(traceSteps[idx]!))!]!;
      revisionActions.push({
        action: "revise_instruction",
        instructionIndex: i,
        targetInstruction: inst,
        rationale: `指令已被执行，但在步骤中报错：${_stepErr(failStep).slice(0, 120)}`,
        suggestedText: `${inst}（注意规避：${_stepErr(failStep).slice(0, 80) || "先检查前置条件"}）`,
      });
    } else if (!followed) {
      revisionActions.push({
        action: "improve_trigger_salience",
        instructionIndex: i,
        targetInstruction: inst,
        rationale: "该条技能指令在执行轨迹中未被遵循，需强化触发条件或提前置顶。",
        suggestedText: `【必检】在对应场景下显式执行：${inst}`,
      });
    }
  }

  // Detect failures NOT covered by any existing skill instruction (`not_covered`)
  const coveredFailIndices = new Set(
    items.flatMap((it) => it.matchedStepIndices.filter((idx) => _isFailedEvent(traceSteps[idx]!))),
  );
  for (let s = 0; s < traceSteps.length; s++) {
    if (_isFailedEvent(traceSteps[s]!) && !coveredFailIndices.has(s)) {
      const ev = traceSteps[s]!;
      const attribution = attributeTrajectoryFailure(traceSteps.slice(0, s + 1));
      items.push({
        index: -1,
        instruction: `[未覆盖异常] ${_stepTool(ev)}: ${_stepErr(ev).slice(0, 100)}`,
        state: "not_covered",
        matchedStepIndices: [s],
        failedDuringStep: true,
      });
      revisionActions.push({
        action: "add_edge_branch",
        rationale: `运行中遇到现有技能未覆盖的边界错误（${attribution.category}）：${_stepErr(ev).slice(0, 120)}`,
        suggestedText: attribution.suggestedPatch,
      });
    }
  }

  const followedCount = items.filter((it) => it.state === "followed").length;
  const notFollowedCount = items.filter((it) => it.state === "not_followed").length;
  const coverageRatio =
    instructions.length > 0 ? Number((followedCount / instructions.length).toFixed(4)) : 1;

  return {
    totalInstructions: instructions.length,
    followedCount,
    notFollowedCount,
    coverageRatio,
    items,
    revisionActions,
  };
}
