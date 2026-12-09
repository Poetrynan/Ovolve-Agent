/**
 * evo_human_overview.ts — Calm, Plain-Language User View Model for Ovolve Evo-X.
 *
 * Product principle:
 *   Backend intelligence runs at the 2026.12 research frontier (Policy-Key scope,
 *   SAVER/EVOMAL shield, BEAM Bayesian beliefs, S-Code Verified Repairs, FGSE/DoppelVet,
 *   RBC 3-arm curation, Critic RVD, Meta-Harness), while the user-facing UI stays
 *   radically clean, human-readable, and completely free of academic/engineering jargon.
 */

import { evaluateBeliefInDomain } from "./evo_belief_model.js";
import { listPlaybookBullets, type PlaybookBullet } from "./evo_playbook.js";
import { listExperienceItems, type EvoExperienceItem } from "./evo_experience_bank.js";
import { getActiveCriticCalibration } from "./evo_critic_calibrator.js";
import { loadHarnessPolicy, type MetaHarnessPolicy } from "./evo_meta_harness.js";

export type HumanHealthTone = "effective" | "observing" | "review_needed" | "paused";

export interface HumanHabitSummary {
  id: string;
  content: string;
  whenText: string;
  sectionLabel: string;
  healthTone: HumanHealthTone;
  healthLabel: string;
  sourceSessionId: string;
  updatedAt: number;
}

export interface HumanRepairSummary {
  id: string;
  title: string;
  description: string;
  kindLabel: string;
  healthTone: HumanHealthTone;
  healthLabel: string;
  updatedAt: number;
}

export interface EvoHumanOverview {
  summary: {
    rememberedHabits: number;
    verifiedRepairs: number;
    autoFilteredCount: number;
    activePlaybookMode: "normal" | "minimal";
    criticCalibrated: boolean;
  };
  habits: HumanHabitSummary[];
  repairs: HumanRepairSummary[];
  harnessPolicy: MetaHarnessPolicy;
}

function _healthFromBullet(b: PlaybookBullet): { tone: HumanHealthTone; label: string } {
  if (b.status !== "active" || b.provenance.revoked) {
    return { tone: "paused", label: "已自动暂停" };
  }
  const ev = evaluateBeliefInDomain(b.belief, b.scopeKey.taskDomain);
  if (b.belief.state === "refuted" || (b.causalBeta !== null && b.causalBeta < -0.05 && (b.causalPValue ?? 1) <= 0.1)) {
    return { tone: "review_needed", label: "建议停用" };
  }
  if (b.belief.state === "verified" || (b.belief.state === "supported" && ev.lcb >= 0.52)) {
    return { tone: "effective", label: "实测有效" };
  }
  return { tone: "observing", label: "观察中" };
}

function _healthFromExp(e: EvoExperienceItem): { tone: HumanHealthTone; label: string } {
  if (e.status !== "active" || e.provenance.revoked) {
    return { tone: "paused", label: "已自动暂停" };
  }
  if (e.kind === "verified_repair" || e.belief.state === "verified" || e.belief.state === "supported") {
    return { tone: "effective", label: "实测有效" };
  }
  if (e.belief.state === "refuted") {
    return { tone: "review_needed", label: "建议停用" };
  }
  return { tone: "observing", label: "观察中" };
}

const SECTION_LABELS: Record<string, string> = {
  tool_strategies: "操作习惯",
  failure_guardrails: "避坑提醒",
  code_snippets: "常用写法",
  domain_heuristics: "项目约定",
};

function _getActiveArm(storage: any, workspaceRoot: string): string {
  try {
    const db =
      typeof storage?._db === "function"
        ? storage._db("memory")
        : storage?.dbs?.get?.("memory") ?? null;
    if (!db) return "curated";
    const row =
      typeof db.prepare === "function"
        ? db.prepare("SELECT value_json FROM evo_kv WHERE key=?").get(`rbc_active_arm:${workspaceRoot || "*"}`)
        : db.execute("SELECT value_json FROM evo_kv WHERE key=?", [`rbc_active_arm:${workspaceRoot || "*"}`]).fetchone();
    if (!row?.value_json) return "curated";
    return JSON.parse(String(row.value_json)).arm || "curated";
  } catch {
    return "curated";
  }
}

export function buildEvoHumanOverview(
  storage: any,
  opts: { workspaceRoot?: string; limit?: number } = {},
): EvoHumanOverview {
  const ws = opts.workspaceRoot || "";
  const limit = Math.max(1, Math.min(100, opts.limit ?? 50));
  const allBullets = listPlaybookBullets(storage, { workspaceRoot: ws, includeInactive: true });
  const activeBullets = allBullets.filter((b) => b.status === "active" && !b.provenance.revoked);
  const autoFilteredBullets = allBullets.filter((b) => b.status !== "active" || b.provenance.revoked);

  const allExps = listExperienceItems(storage, { workspaceRoot: ws, includeInactive: true });
  const activeExps = allExps.filter((e) => e.status === "active" && !e.provenance.revoked);
  const autoFilteredExps = allExps.filter((e) => e.status !== "active" || e.provenance.revoked);

  const habits: HumanHabitSummary[] = activeBullets.slice(0, limit).map((b) => {
    const h = _healthFromBullet(b);
    return {
      id: b.id,
      content: b.content,
      whenText: b.precondition && b.precondition !== "general" ? b.precondition : "通用场景",
      sectionLabel: SECTION_LABELS[b.section] || "操作习惯",
      healthTone: h.tone,
      healthLabel: h.label,
      sourceSessionId: b.provenance.sourceSessionId,
      updatedAt: b.updatedAt,
    };
  });

  const repairs: HumanRepairSummary[] = activeExps.slice(0, limit).map((e) => {
    const h = _healthFromExp(e);
    return {
      id: e.id,
      title: e.title,
      description: e.description || e.strategyContent.slice(0, 140),
      kindLabel:
        e.kind === "verified_repair"
          ? "已验证修复"
          : e.polarity === "failure_guardrail"
            ? "避坑经验"
            : "有效策略",
      healthTone: h.tone,
      healthLabel: h.label,
      updatedAt: e.updatedAt,
    };
  });

  const activeArm = _getActiveArm(storage, ws);
  const criticCal = getActiveCriticCalibration(storage);

  return {
    summary: {
      rememberedHabits: activeBullets.length,
      verifiedRepairs: activeExps.filter((e) => e.kind === "verified_repair").length,
      autoFilteredCount: autoFilteredBullets.length + autoFilteredExps.length,
      activePlaybookMode: activeArm === "empty" ? "minimal" : "normal",
      criticCalibrated: Boolean(criticCal?.active),
    },
    habits,
    repairs,
    harnessPolicy: loadHarnessPolicy(storage),
  };
}
