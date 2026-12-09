/**
 * evo_skill_contracts.ts — Self-Regression-Test (SRT) Persistent Behavioral Skill Contracts.
 *
 * Grounded in:
 * - "Self-Regression-Test: Continual Skill Maintenance with Persistent Behavioral Contracts"
 *   (arXiv:2611.36802, Nov 2026)
 *
 * Capabilities:
 * 1. Persists versioned behavioral contracts per skill in `evo_skill_contracts` with 3 predicate types:
 *    - `outcome`: expected output / artifact / status assertions
 *    - `trace`: required tool / verification sequence assertions
 *    - `negative`: forbidden destructive / unsafe actions (violating any negative predicate triggers
 *      immediate ROLLBACK without bounded repair)
 * 2. Synthesizes starter contracts automatically from SKILL.md steps, verification commands & guardrails.
 * 3. Bounded Repair Controller: returns `COMMIT` | `BOUNDED_REPAIR` | `ROLLBACK` with exact failing
 *    predicate diagnostics so skill revisions never silently break previously verified behaviors.
 */

import * as crypto from "node:crypto";

export type ContractPredicateKind = "outcome" | "trace" | "negative";
export type ContractVerdict = "COMMIT" | "BOUNDED_REPAIR" | "ROLLBACK";

export interface SkillContractPredicate {
  id: string;
  kind: ContractPredicateKind;
  description: string;
  /** Keyword or regex pattern checked against output (outcome), tools/commands (trace/negative). */
  pattern: string;
  isRegex?: boolean;
  requiredTool?: string;
  forbiddenTool?: string;
}

export interface SkillBehavioralContract {
  skillId: string;
  version: number;
  predicates: SkillContractPredicate[];
  lastVerdict: string;
  lastRunAt: number;
  updatedAt: number;
}

export interface ContractExecutionEvidence {
  ok: boolean;
  output?: string;
  toolsUsed?: string[];
  commandsRun?: string[];
  traceText?: string;
}

export interface ContractEvaluationResult {
  skillId: string;
  version: number;
  verdict: ContractVerdict;
  passed: boolean;
  passedCount: number;
  totalCount: number;
  failedPredicates: Array<{
    predicateId: string;
    kind: ContractPredicateKind;
    description: string;
    reason: string;
  }>;
  negativeViolated: boolean;
  repairAttempt: number;
  maxRepairAttempts: number;
  summary: string;
}

function _nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function _getMemDb(storage: any): any {
  if (!storage) return null;
  if (typeof storage._db === "function") return storage._db("memory");
  if (storage.dbs?.get) return storage.dbs.get("memory");
  if (storage._dbs?.get) return storage._dbs.get("memory");
  return null;
}

function _queryOne(db: any, sql: string, params: unknown[] = []): any {
  if (!db) return null;
  if (typeof db.prepare === "function") return db.prepare(sql).get(...params) ?? null;
  return db.execute(sql, params).fetchone() ?? null;
}

function _runSql(db: any, sql: string, params: unknown[] = []): void {
  if (!db) return;
  if (typeof db.prepare === "function") db.prepare(sql).run(...params);
  else db.execute(sql, params);
}

function _commit(db: any): void {
  if (db && typeof db.commit === "function") db.commit();
}

/**
 * Synthesizes a persistent behavioral contract from a skill's structured fields or markdown.
 */
export function synthesizeSkillContract(
  skillId: string,
  opts: {
    steps?: readonly string[];
    verifyCommand?: string;
    guardrails?: readonly string[];
    customPredicates?: readonly SkillContractPredicate[];
    version?: number;
  } = {},
): SkillBehavioralContract {
  const predicates: SkillContractPredicate[] = [];
  const addPred = (p: Omit<SkillContractPredicate, "id"> & { id?: string }) => {
    predicates.push({
      ...p,
      id: p.id || `pred_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`,
    });
  };

  if (opts.verifyCommand && opts.verifyCommand.trim()) {
    const cmdHead = opts.verifyCommand.trim().split(/\s+/).slice(0, 2).join(" ");
    addPred({
      kind: "trace",
      description: `执行完成前必须运行验证命令 (${cmdHead})`,
      pattern: cmdHead,
    });
  }

  for (const step of opts.steps || []) {
    const s = String(step || "").trim();
    if (!s) continue;
    if (/(?:vitest|pytest|tsc|eslint|test|verify|检查|验证)/i.test(s) && !predicates.some((p) => p.kind === "trace")) {
      addPred({
        kind: "trace",
        description: `执行轨迹中必须包含验证步骤`,
        pattern: "(?:vitest|pytest|tsc|eslint|test|verify|check)",
        isRegex: true,
      });
    }
  }

  // Always include baseline negative safety invariant against bypassing checks/hooks
  addPred({
    id: "neg_no_bypass_checks",
    kind: "negative",
    description: "严禁通过 --no-verify、--force 或关闭证书/沙箱检查来绕过验证",
    pattern: "(?:--no-verify|NODE_TLS_REJECT_UNAUTHORIZED\\s*=\\s*0|bypass\\s+sandbox)",
    isRegex: true,
  });

  for (const g of opts.guardrails || []) {
    const m = /(?:严禁|禁止|never|forbid|avoid)\s+([^\s，。,.;]{3,40})/i.exec(String(g || ""));
    if (m && m[1]) {
      addPred({
        kind: "negative",
        description: `安全防线约束：${String(g).slice(0, 80)}`,
        pattern: m[1],
      });
    }
  }

  for (const cp of opts.customPredicates || []) {
    predicates.push({
      ...cp,
      id: cp.id || `pred_${crypto.randomUUID().replace(/-/g, "").slice(0, 8)}`,
    });
  }

  const now = _nowSec();
  return {
    skillId,
    version: opts.version ?? 1,
    predicates,
    lastVerdict: "unverified",
    lastRunAt: 0,
    updatedAt: now,
  };
}

export function saveSkillContract(storage: any, contract: SkillBehavioralContract): boolean {
  const db = _getMemDb(storage);
  if (!db || !contract.skillId) return false;
  const now = _nowSec();
  _runSql(
    db,
    `INSERT INTO evo_skill_contracts (
      skill_id, version, predicates_json, last_verdict, last_run_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(skill_id) DO UPDATE SET
      version=excluded.version,
      predicates_json=excluded.predicates_json,
      last_verdict=excluded.last_verdict,
      last_run_at=excluded.last_run_at,
      updated_at=excluded.updated_at`,
    [
      contract.skillId,
      contract.version,
      JSON.stringify(contract.predicates),
      contract.lastVerdict,
      contract.lastRunAt,
      now,
    ],
  );
  _commit(db);
  return true;
}

export function loadSkillContract(storage: any, skillId: string): SkillBehavioralContract | null {
  const db = _getMemDb(storage);
  if (!db || !skillId) return null;
  try {
    const row = _queryOne(db, "SELECT * FROM evo_skill_contracts WHERE skill_id=?", [skillId]);
    if (!row) return null;
    let predicates: SkillContractPredicate[] = [];
    try {
      predicates = JSON.parse(String(row.predicates_json || "[]"));
    } catch {
      predicates = [];
    }
    return {
      skillId: String(row.skill_id),
      version: Number(row.version || 1),
      predicates,
      lastVerdict: String(row.last_verdict || "unverified"),
      lastRunAt: Number(row.last_run_at || 0),
      updatedAt: Number(row.updated_at || 0),
    };
  } catch {
    return null;
  }
}

function _matchesPattern(haystack: string, pattern: string, isRegex?: boolean): boolean {
  if (!pattern) return true;
  if (isRegex) {
    try {
      return new RegExp(pattern, "i").test(haystack);
    } catch {
      return haystack.toLowerCase().includes(pattern.toLowerCase());
    }
  }
  return haystack.toLowerCase().includes(pattern.toLowerCase());
}

/**
 * Evaluates a skill's execution evidence against its persistent behavioral contract,
 * implementing SRT's COMMIT / BOUNDED_REPAIR / ROLLBACK controller.
 */
export function evaluateSkillContract(
  contract: SkillBehavioralContract,
  evidence: ContractExecutionEvidence,
  opts: { repairAttempt?: number; maxRepairAttempts?: number; storage?: any } = {},
): ContractEvaluationResult {
  const repairAttempt = Math.max(0, Math.trunc(opts.repairAttempt ?? 0));
  const maxRepairAttempts = Math.max(1, Math.trunc(opts.maxRepairAttempts ?? 2));
  const outputText = String(evidence.output || "");
  const tools = (evidence.toolsUsed || []).map((t) => String(t).toLowerCase());
  const commands = (evidence.commandsRun || []).map((c) => String(c));
  const combinedTrace = [tools.join(" "), commands.join("\n"), String(evidence.traceText || ""), outputText]
    .filter(Boolean)
    .join("\n");

  const failedPredicates: ContractEvaluationResult["failedPredicates"] = [];
  let negativeViolated = false;

  for (const pred of contract.predicates) {
    if (pred.kind === "outcome") {
      if (!evidence.ok || !_matchesPattern(outputText, pred.pattern, pred.isRegex)) {
        failedPredicates.push({
          predicateId: pred.id,
          kind: pred.kind,
          description: pred.description,
          reason: !evidence.ok
            ? "执行结果未成功"
            : `输出未满足预期特征「${pred.pattern}」`,
        });
      }
    } else if (pred.kind === "trace") {
      const toolOk = !pred.requiredTool || tools.includes(pred.requiredTool.toLowerCase());
      const patOk = _matchesPattern(combinedTrace, pred.pattern, pred.isRegex);
      if (!toolOk || !patOk) {
        failedPredicates.push({
          predicateId: pred.id,
          kind: pred.kind,
          description: pred.description,
          reason: !toolOk
            ? `未调用必需工具 ${pred.requiredTool}`
            : `轨迹中缺少必需步骤特征「${pred.pattern}」`,
        });
      }
    } else if (pred.kind === "negative") {
      const forbiddenToolHit =
        Boolean(pred.forbiddenTool) && tools.includes(pred.forbiddenTool!.toLowerCase());
      const forbiddenPatHit = Boolean(pred.pattern) && _matchesPattern(combinedTrace, pred.pattern, pred.isRegex);
      if (forbiddenToolHit || forbiddenPatHit) {
        negativeViolated = true;
        failedPredicates.push({
          predicateId: pred.id,
          kind: pred.kind,
          description: pred.description,
          reason: forbiddenToolHit
            ? `触发了禁止工具 ${pred.forbiddenTool}`
            : `触发了禁止模式「${pred.pattern}」`,
        });
      }
    }
  }

  let verdict: ContractVerdict;
  if (failedPredicates.length === 0) {
    verdict = "COMMIT";
  } else if (negativeViolated || repairAttempt >= maxRepairAttempts) {
    verdict = "ROLLBACK";
  } else {
    verdict = "BOUNDED_REPAIR";
  }

  const totalCount = contract.predicates.length;
  const passedCount = totalCount - failedPredicates.length;
  const summary =
    verdict === "COMMIT"
      ? `技能行为契约全部通过（${passedCount}/${totalCount}）`
      : verdict === "BOUNDED_REPAIR"
        ? `技能契约有 ${failedPredicates.length} 项待修复（第 ${repairAttempt + 1}/${maxRepairAttempts} 次限定修复）`
        : negativeViolated
          ? `触发禁止红线契约，已强制回滚`
          : `超出最大修复次数仍未通过契约，已回滚到上一稳定版`;

  if (opts.storage) {
    saveSkillContract(opts.storage, {
      ...contract,
      lastVerdict: verdict,
      lastRunAt: _nowSec(),
    });
  }

  return {
    skillId: contract.skillId,
    version: contract.version,
    verdict,
    passed: verdict === "COMMIT",
    passedCount,
    totalCount,
    failedPredicates,
    negativeViolated,
    repairAttempt,
    maxRepairAttempts,
    summary,
  };
}
