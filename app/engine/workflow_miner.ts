/**
 * workflow_miner.py -> workflow_miner.ts — Success Trajectory -> Abstract Workflow mining (AWM + ExpeL).
 *
 * Implements:
 *   - Fingerprint extraction (signature_for_goal)
 *   - Multi-sample step abstraction (_abstract_steps) with strict majority voting
 *   - Degradation checking and exponential time decay
 *   - Experience ledger mining (mine_from_experiences)
 *   - Workflow pattern recall (recall_workflow)
 */

import * as crypto from "crypto";
import { normalize_error as normalizeError } from "./evolution.js";

export const MIN_SUPPORT_FOR_ACTIVE = 2;
export const DEGRADE_FAILURE_RATE = 0.5;
export const MIN_STEP_LEN = 6;
export const STEP_PRESENCE_RATIO = 0.5;
export const MINE_SCAN_LIMIT = 500;
export const DEFAULT_LOOKBACK_DAYS = 60;
export const RECALL_HALF_LIFE_DAYS = 30.0;
export const TOOL_ONLY_BASE = 0.5;
export const TOOL_ONLY_SPAN = 0.4;
export const MIN_TOOL_OVERLAP = 0.5;

export function signatureForGoal(desc: string, tools: string[]): string {
  const toolKey = Array.from(new Set((tools || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean)))
    .sort()
    .join(",");
  const basis = `${normalizeError(desc)}\x1f${toolKey}`;
  return crypto.createHash("sha256").update(basis, "utf-8").digest("hex").slice(0, 16);
}

export const signature_for_goal = signatureForGoal;

export function toolsForGoal(storage: any, goalId: string): string[] {
  try {
    const db = storage._db ? storage._db("sessions") : storage.db;
    const stmt = db.prepare(
      "SELECT DISTINCT tool_name FROM tool_side_effects WHERE goal_id=? AND tool_name IS NOT NULL AND tool_name<>''"
    );
    const rows = stmt.all(String(goalId || ""));
    const set = new Set<string>();
    for (const r of rows) {
      if (r.tool_name) set.add(String(r.tool_name));
    }
    return Array.from(set).sort();
  } catch {
    return [];
  }
}

export const tools_for_goal = toolsForGoal;

export function stepsForGoal(storage: any, goalId: string): string[] {
  const steps: string[] = [];
  try {
    const list = storage.list_goal_iterations ? storage.list_goal_iterations(goalId, 20) : [];
    for (const it of list) {
      const summary = String(it?.verdict_reason || it?.evidence_digest || "").trim();
      if (summary) {
        steps.push(normalizeError(summary).slice(0, 160));
      }
    }
  } catch {}
  return steps;
}

export const _steps_for_goal = stepsForGoal;

export function abstractSteps(stepLists: string[][]): string[] {
  const n = stepLists.length;
  if (n === 0) return [];

  const counts = new Map<string, number>();
  const order: string[] = [];

  for (const steps of stepLists) {
    for (const step of steps) {
      const s = String(step || "").trim();
      if (s.length < MIN_STEP_LEN) continue;
      if (!counts.has(s)) {
        counts.set(s, 0);
        order.push(s);
      }
      counts.set(s, counts.get(s)! + 1);
    }
  }

  // Strictly greater than 50%
  return order.filter((s) => (counts.get(s)! || 0) / n > STEP_PRESENCE_RATIO);
}

export const _abstract_steps = abstractSteps;

export function isDegraded(outcomes: Array<[number, boolean]>, window = 5): boolean {
  const recent = [...outcomes].sort((a, b) => b[0] - a[0]).slice(0, window);
  if (recent.length < 2) return false;
  const fails = recent.filter(([, ok]) => !ok).length;
  return fails / recent.length > DEGRADE_FAILURE_RATE;
}

export const _is_degraded = isDegraded;

export function decay(ageSeconds: number): number {
  const ageDays = Math.max(0, Number(ageSeconds || 0)) / 86400.0;
  return Math.pow(0.5, ageDays / RECALL_HALF_LIFE_DAYS);
}

export const _decay = decay;

export function mineFromExperiences(
  storage: any,
  options: { lookback_days?: number } = {}
): Array<Record<string, any>> {
  // 1:1 镜像 workflow_miner.py:185-299 `mine_from_experiences`。
  // 一个目标 = 一个样本；落库走 trigger_signature 上的 UPSERT（只作废不删除），
  // 回读库里的行才算数（archived 状态只有回读才是真的）。
  const lookbackDays = options.lookback_days ?? DEFAULT_LOOKBACK_DAYS;
  const patterns: Array<Record<string, any>> = [];

  let rows: any[] = [];
  try {
    rows = storage.list_skill_experiences
      ? storage.list_skill_experiences({ limit: MINE_SCAN_LIMIT, include_task_level: true })
      : [];
  } catch (exc) {
    console.log(`[workflow_miner] 读取经验台账失败，本次不挖掘：${exc}`);
    return patterns;
  }

  // Python int(lookback_days)：严格截断取整。
  const cutoff =
    Date.now() / 1000 - Math.max(0, Math.trunc(Number(lookbackDays) || 0)) * 86400;

  // 先按 goal 聚合：同一目标的多条经验是一个样本，不是多个独立验证。
  const byGoal = new Map<string, { success: any[]; failure: any[] }>();
  for (const r of rows || []) {
    const gid = String(r["goal_id"] || "");
    if (!gid) continue;
    let ts = 0; // Python float() 失败退 0.0（workflow_miner.py:213-215）
    try {
      ts = Number(r["created_at"] || 0);
      if (!Number.isFinite(ts)) ts = 0;
    } catch {
      ts = 0;
    }
    if (ts && ts < cutoff) continue;

    if (!byGoal.has(gid)) {
      byGoal.set(gid, { success: [], failure: [] });
    }
    const bucket = byGoal.get(gid)!;
    if (r["outcome"] === "success") {
      bucket.success.push([r, ts]);
    } else {
      bucket.failure.push([r, ts]);
    }
  }

  // 再按触发指纹折叠。失败样本也进同一个桶——没有它们，"这类任务成功 3 次
  // 失败 2 次"就算不出来，degraded 也就无从判起。
  const buckets = new Map<
    string,
    {
      signature: string;
      desc: string;
      tools: string[];
      success: Array<{ goal_id: string; ts: number; exp_id: string }>;
      failure: Array<{ goal_id: string; ts: number }>;
      outcomes: Array<[number, boolean]>;
    }
  >();

  for (const [gid, bucket] of byGoal.entries()) {
    if (bucket.success.length === 0 && bucket.failure.length === 0) continue;

    let desc = "";
    try {
      const goalRow = storage.get_goal ? storage.get_goal(gid) : null;
      desc = String((goalRow || {})["description"] || "");
    } catch {
      desc = "";
    }

    const tools = toolsForGoal(storage, gid);
    const sig = signatureForGoal(desc, tools);

    if (!buckets.has(sig)) {
      buckets.set(sig, {
        signature: sig,
        desc,
        tools,
        success: [],
        failure: [],
        outcomes: [],
      });
    }

    const entry = buckets.get(sig)!;
    entry.tools = Array.from(new Set([...entry.tools, ...tools])).sort();

    for (const [r, ts] of bucket.success) {
      entry.success.push({ goal_id: gid, ts, exp_id: String(r["experience_id"] || "") });
      entry.outcomes.push([ts, true]);
    }
    for (const [, ts] of bucket.failure) {
      entry.failure.push({ goal_id: gid, ts });
      entry.outcomes.push([ts, false]);
    }
  }

  const now = Date.now() / 1000;
  for (const [sig, entry] of buckets.entries()) {
    const samples = entry.success;
    if (samples.length === 0) continue; // 没有成功样本就没有工作流可谈

    const stepLists = samples.map((s) => stepsForGoal(storage, s.goal_id));
    const steps = abstractSteps(stepLists);
    const support = samples.length;
    const withFailures = isDegraded(entry.outcomes);
    let status: string;
    if (withFailures) {
      status = "degraded";
    } else if (support >= MIN_SUPPORT_FOR_ACTIVE) {
      status = "active";
    } else {
      status = "candidate";
    }

    let lastValidated = 0;
    for (const s of samples) lastValidated = Math.max(lastValidated, s.ts);
    lastValidated = lastValidated || now;

    // Python `sum(len(by_goal[s["goal_id"]]["success"]) for s in samples)`：
    // 同一目标的多条成功经验都计进 success_count。
    let successCount = 0;
    for (const s of samples) {
      const b = byGoal.get(String(s["goal_id"]));
      successCount += b ? b.success.length : 0;
    }

    const sourceExperienceIds = Array.from(
      new Set(samples.map((s) => s.exp_id).filter((x) => x))
    ).sort();

    const pattern: Record<string, any> = {
      pattern_id: `wf_${sig}`,
      trigger_signature: sig,
      steps,
      preconditions: normalizeError(entry.desc).slice(0, 200),
      postconditions: "",
      required_tools: [...entry.tools].sort(),
      support_count: support,
      success_count: successCount,
      last_validated_at: lastValidated,
      created_at: now,
      updated_at: now,
      status,
      source_experience_ids: sourceExperienceIds,
    };

    try {
      upsertPattern(storage, pattern);
    } catch (exc) {
      console.log(`[workflow_miner] 落库 ${sig} 失败：${exc}`);
      continue;
    }
    // 回读而不是回传本地算出来的字典：`archived` 这类"库里才算数"的状态
    // 只有回读才是真的（本地算的是 excluded.status）。
    const stored = loadPattern(storage, sig);
    patterns.push(Object.keys(stored).length > 0 ? stored : pattern);
  }

  // Python patterns.sort(key=lambda p: (-p["support_count"], -p["last_validated_at"]))
  // 稳定排序：比较器里不返回布尔，键相等保持插入序。
  patterns.sort((a, b) => {
    const ds = Number(b["support_count"]) - Number(a["support_count"]);
    if (ds !== 0) return ds;
    return Number(b["last_validated_at"]) - Number(a["last_validated_at"]);
  });
  return patterns;
}

export const mine_from_experiences = mineFromExperiences;

function _dbsOrThrow(storage: any): any {
  if (typeof storage?._db === "function") {
    return storage._db("memory");
  }
  const dbs = storage && (storage._dbs || storage.dbs);
  const m = dbs && typeof dbs.get === "function" ? dbs.get("memory") : dbs ? dbs["memory"] : undefined;
  if (!m) throw new Error("memory db unavailable");
  return m;
}

function upsertPattern(storage: any, pattern: Record<string, any>): void {
  const m = _dbsOrThrow(storage);
  const sql =
    "INSERT INTO workflow_patterns (pattern_id, trigger_signature, steps_json," +
    " preconditions, postconditions, required_tools, support_count," +
    " success_count, last_validated_at, created_at, updated_at, status," +
    " source_experience_ids)" +
    " VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)" +
    " ON CONFLICT(trigger_signature) DO UPDATE SET" +
    " steps_json=excluded.steps_json," +
    " preconditions=excluded.preconditions," +
    " postconditions=excluded.postconditions," +
    " required_tools=excluded.required_tools," +
    " support_count=excluded.support_count," +
    " success_count=excluded.success_count," +
    " last_validated_at=excluded.last_validated_at," +
    " updated_at=excluded.updated_at," +
    " source_experience_ids=excluded.source_experience_ids," +
    " status=CASE WHEN workflow_patterns.status='archived'" +
    " THEN 'archived' ELSE excluded.status END";
  const params = [
    String(pattern["pattern_id"]), String(pattern["trigger_signature"]),
    JSON.stringify(pattern["steps"] ?? []),
    String(pattern["preconditions"] ?? ""), String(pattern["postconditions"] ?? ""),
    JSON.stringify(pattern["required_tools"] ?? []),
    Math.trunc(Number(pattern["support_count"])), Math.trunc(Number(pattern["success_count"])),
    Number(pattern["last_validated_at"]), Number(pattern["created_at"]),
    Number(pattern["updated_at"]), String(pattern["status"]),
    JSON.stringify(pattern["source_experience_ids"] ?? []),
  ];
  if (typeof m.prepare === "function") {
    m.prepare(sql).run(...params);
  } else if (typeof m.execute === "function") {
    m.execute(sql, params);
    if (typeof m.commit === "function") m.commit();
  }
}

const _upsert_pattern = upsertPattern;

function loadPattern(storage: any, signature: string): Record<string, any> {
  let row: any;
  try {
    const m = _dbsOrThrow(storage);
    const sql = "SELECT * FROM workflow_patterns WHERE trigger_signature=?";
    if (typeof m.prepare === "function") {
      row = m.prepare(sql).get(signature);
    } else if (typeof m.execute === "function") {
      row = m.execute(sql, [signature]).fetchone?.();
    }
  } catch (exc) {
    console.log(`[workflow_miner] 回读 ${signature} 失败：${exc}`);
    return {};
  }
  return row ? rowToPattern(row) : {};
}

const _load_pattern = loadPattern;

export function recallWorkflow(
  patterns: Array<Record<string, any>>,
  goalDesc: string,
  targetTools: string[] = [],
  limit = 3
): Array<Record<string, any>> {
  const wantSig = signatureForGoal(goalDesc, targetTools);
  const targetToolSet = new Set((targetTools || []).map((t) => t.toLowerCase()));
  const scored: Array<{ score: number; pattern: Record<string, any> }> = [];

  const now = Date.now() / 1000;

  for (const pat of patterns) {
    if (pat.status === "archived") continue;

    let baseScore = 0.0;
    if (pat.trigger_signature === wantSig) {
      baseScore = 1.0;
    } else if (targetToolSet.size > 0 && pat.recommended_tools && pat.recommended_tools.length > 0) {
      const patTools = new Set((pat.recommended_tools as string[]).map((t) => t.toLowerCase()));
      let match = 0;
      for (const t of targetToolSet) {
        if (patTools.has(t)) match++;
      }
      const overlap = match / Math.max(targetToolSet.size, patTools.size);
      if (overlap >= MIN_TOOL_OVERLAP) {
        baseScore = TOOL_ONLY_BASE + TOOL_ONLY_SPAN * overlap;
      }
    }

    if (baseScore <= 0) continue;

    const ageSec = Math.max(0, now - Number(pat.last_used_at || now));
    let finalScore = baseScore * decay(ageSec);

    if (pat.status === "candidate") finalScore *= 0.7;
    if (pat.status === "degraded") finalScore *= 0.3;

    scored.push({ score: finalScore, pattern: pat });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => ({ ...s.pattern, recall_score: Math.round(s.score * 1000) / 1000 }));
}

export const recall_workflow = recallWorkflow;

// ── 工业门禁 + 领域拓扑隔离（Python workflow_miner.py 尾部） ──────────────────

export const MIN_CONFIDENCE_SUCCESS_RATE = 0.75;
export const MIN_SUPPORT_COUNT = 2;

/** 提取任务/工作流领域作用域指纹（前端/后端/工具链拓扑划分）。 */
export function extractDomainScope(text: string, tools: string[] | null = null): string {
  const combined = `${text || ""} ${(tools || []).join(" ")}`.toLowerCase();
  const frontendKeys = ["react", "vue", "frontend", "ui", "css", "html", "tsx", "jsx", "tailwind", "vite", "webpack", "npm"];
  if (frontendKeys.some((k) => combined.includes(k))) return "frontend";
  const backendKeys = ["python", "pytest", "django", "flask", "fastapi", "backend", "pip", "sql", "sqlite", "database"];
  if (backendKeys.some((k) => combined.includes(k))) return "backend";
  return "general";
}

export const extract_domain_scope = extractDomainScope;

function _jsonList(raw: unknown): any[] {
  try {
    const val = typeof raw === "string" ? JSON.parse(raw) : raw || [];
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

/** Python `_row_to_pattern`：workflow_patterns 行 → pattern dict。 */
export function rowToPattern(row: any): Record<string, any> {
  return {
    pattern_id: row["pattern_id"],
    trigger_signature: row["trigger_signature"],
    steps: _jsonList(row["steps_json"]),
    preconditions: row["preconditions"],
    postconditions: row["postconditions"],
    required_tools: _jsonList(row["required_tools"]),
    support_count: Number(row["support_count"] || 0),
    success_count: Number(row["success_count"] || 0),
    last_validated_at: Number(row["last_validated_at"] || 0),
    created_at: Number(row["created_at"] || 0),
    updated_at: Number(row["updated_at"] || 0),
    status: row["status"],
    source_experience_ids: _jsonList(row["source_experience_ids"]),
  };
}

export const _row_to_pattern = rowToPattern;

/**
 * 召回打分：支持度 × 成功率 × 时间衰减 × 匹配强度。
 * 含领域拓扑隔离与工业置信度门禁（support≥2 且 success_rate≥0.75）。
 * 1:1 镜像 Python `pattern_score`。
 */
export function patternScore(
  pattern: Record<string, any>,
  signature: string,
  tools: string[],
  opts: { now?: number; goal_desc?: string } = {}
): number {
  const now = opts.now !== undefined && opts.now !== null ? Number(opts.now) : Date.now() / 1000;
  const goalDesc = opts.goal_desc ?? "";

  // 1. 领域拓扑隔离门禁
  if (goalDesc) {
    const goalDomain = extractDomainScope(goalDesc, tools);
    const steps = Array.isArray(pattern["steps"]) ? (pattern["steps"] as string[]) : [];
    const patDomain =
      pattern["domain"] ||
      extractDomainScope(
        `${pattern["name"] || ""} ${steps.join(" ")}`,
        Array.isArray(pattern["required_tools"]) ? (pattern["required_tools"] as string[]) : []
      );
    if (goalDomain !== "general" && patDomain !== "general" && goalDomain !== patDomain) {
      return 0.0;
    }
  }

  let base: number;
  if (pattern["trigger_signature"] === signature) {
    base = 1.0;
  } else {
    const want = new Set(
      (tools || []).map((t) => String(t).trim().toLowerCase()).filter(Boolean)
    );
    const have = new Set(
      ((pattern["required_tools"] as string[]) || [])
        .map((t) => String(t).trim().toLowerCase())
        .filter(Boolean)
    );
    if (want.size === 0 || have.size === 0) return 0.0;
    let inter = 0;
    for (const t of want) if (have.has(t)) inter++;
    const union = want.size + have.size - inter;
    const overlap = union > 0 ? inter / union : 0;
    if (overlap < MIN_TOOL_OVERLAP) return 0.0;
    base = TOOL_ONLY_BASE + TOOL_ONLY_SPAN * overlap;
  }

  const support = Math.max(1, Number(pattern["support_count"] || 0));
  const rate = Math.min(1.0, Math.max(0.0, Number(pattern["success_count"] || 0) / support));

  // 2. 工业级高置信度门禁：必须至少独立成功 2 次，且成功率 >= 0.75
  if (support < MIN_SUPPORT_COUNT || rate < MIN_CONFIDENCE_SUCCESS_RATE) {
    return 0.0;
  }

  const ref = Number(pattern["last_validated_at"] || pattern["updated_at"] || 0);
  return base * support * rate * decay(now - ref);
}

export const pattern_score = patternScore;

function _memDb(storage: any): any {
  if (typeof storage?._db === "function") return storage._db("memory");
  const dbs = storage && (storage._dbs || storage.dbs);
  if (dbs && typeof dbs.get === "function") return dbs.get("memory");
  if (dbs && dbs["memory"]) return dbs["memory"];
  return undefined;
}

/**
 * plan 阶段召回：按触发指纹取 active 工作流。
 * Fail-Open：存储炸了、表还没建、JSON 坏了都返回空列表。
 */
export function recallForGoal(
  desc: string,
  tools: string[],
  storage: any,
  opts: { limit?: number } = {}
): Array<Record<string, any>> {
  const limit = opts.limit ?? 3;
  const results: Array<Record<string, any>> = [];
  try {
    const m = _memDb(storage);
    if (!m) return [];
    const sql = "SELECT * FROM workflow_patterns WHERE status='active'";
    const rows = typeof m.prepare === "function"
      ? m.prepare(sql).all()
      : (m.execute?.(sql)?.fetchall?.() ?? []);
    const now = Date.now() / 1000;
    const signature = signatureForGoal(desc, tools);
    for (const row of rows || []) {
      const pattern = rowToPattern(row);
      const score = patternScore(pattern, signature, tools, { now, goal_desc: desc });
      if (score <= 0) continue;
      // Python round(score, 6) half-even；分数远离 .5 半值点，直接截到 6 位。
      pattern["score"] = Math.round(score * 1e6) / 1e6;
      results.push(pattern);
    }
    // Python sorted 稳定 + 键函数三元组倒序
    results.sort((a, b) => {
      const ds = Number(b["score"] || 0) - Number(a["score"] || 0);
      if (ds !== 0) return ds;
      const dsup = Number(b["support_count"] || 0) - Number(a["support_count"] || 0);
      if (dsup !== 0) return dsup;
      return Number(b["last_validated_at"] || 0) - Number(a["last_validated_at"] || 0);
    });
  } catch (exc) {
    console.log(`[workflow_miner] 召回失败（降级为空）：${exc}`);
    return [];
  }
  return results.slice(0, Math.max(0, Number(limit) | 0));
}

export const recall_for_goal = recallForGoal;

/**
 * 这个签名下的流程支持度。返回 `[signature, support_count]`。
 * 1:1 镜像 workflow_miner.py:477-493 `support_for_goal`。
 *
 * 只读 ``workflow_patterns``（挖掘产物），不现算——"现在该不该升级决策"和
 * "挖掘器下次跑会算出什么"是两件事，读现成的行才能保证同一轮观察里决策
 * 与召回看到的是同一份事实。
 */
export function supportForGoal(
  storage: any,
  desc: string,
  tools: string[]
): [string, number] {
  const signature = signatureForGoal(desc, tools);
  let row: any;
  try {
    row = _dbsOrThrow(storage)
      .prepare("SELECT support_count FROM workflow_patterns WHERE trigger_signature=?")
      .get(signature);
  } catch (exc) {
    console.log(`[workflow_miner] 读取支持度失败：${exc}`);
    return [signature, 0];
  }
  // Python `int(row["support_count"] or 0) if row else 0`。
  return [signature, row ? Math.trunc(Number(row["support_count"] || 0)) : 0];
}

export const support_for_goal = supportForGoal;

/**
 * 给观察补上工作流证据：``workflowSignature`` / ``workflowSupport``。
 * 1:1 镜像 workflow_miner.py:496-515 `annotate_observation`。
 *
 * **Fail-Open**：一切异常都只 print，观察保持字段缺省（0）→ 分类落回既有四路。
 * 学习是增强，绝不能因为存储故障让一次观察归类失败。
 *
 * :param desc: 目标描述。传空时从 ``storage.get_goal`` 现取。
 */
export function annotateObservation(
  obs: any,
  storage: any,
  options: { desc?: string } = {}
): void {
  try {
    // Python `getattr(obs, "goal_id", "")`；TS 侧 EvolutionObservation 字段
    // 是 camelCase（goalId），两处都兜一下保持对鸭子类型的宽容。
    const goalId = String((obs && (obs["goalId"] || obs["goal_id"])) || "");
    if (!goalId) return;
    let text = options.desc ?? "";
    if (!text) {
      const goalRow = storage.get_goal ? storage.get_goal(goalId) : null;
      text = String((goalRow || {})["description"] || "");
    }
    const [sig, support] = supportForGoal(storage, text, toolsForGoal(storage, goalId));
    obs["workflowSignature"] = sig;
    obs["workflowSupport"] = Math.trunc(Number(support));
  } catch (exc) {
    console.log(`[workflow_miner] 观察注记跳过（保留缺省）：${exc}`);
  }
}

export const annotate_observation = annotateObservation;
