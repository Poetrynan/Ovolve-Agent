/**
 * skill_usage.ts — 技能与规则使用度计量及经验槽位体系
 *
 * 借鉴 Qoder CN 的 `~/.qoder-cn/skill-usage.json` 运行时计量与 17-27 类类型化经验槽位设计：
 * 记录技能与规则的调用频次、成功/失败率、延迟表现，并支持基于时间窗口的衰减与退役判定。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { dbDir } from "./user_dirs.js";

export interface SkillUsageEntry {
  usageCount: number;
  successCount: number;
  failureCount: number;
  lastUsedAt: number;
  weight: number; // 0.0 - 1.0 (初始 1.0)
  avgLatencyMs?: number;
}

export type TypedExperienceSlot =
  | "learned_skill"
  | "common_pitfall"
  | "workflow_pattern"
  | "user_preference";

/**
 * 将经验或错误类型归一化为标准化经验槽位。
 */
export function categorizeExperienceSlot(type: string): TypedExperienceSlot {
  const norm = (type || "").toLowerCase().trim();
  if (norm.includes("failure") || norm.includes("pitfall") || norm.includes("error") || norm.includes("denied")) {
    return "common_pitfall";
  }
  if (norm.includes("correction") || norm.includes("preference")) {
    return "user_preference";
  }
  if (norm.includes("workflow") || norm.includes("pattern")) {
    return "workflow_pattern";
  }
  return "learned_skill";
}

export class SkillUsageTracker {
  private _filePath: string;
  private _data: Record<string, SkillUsageEntry> = {};

  constructor(opts?: { filePath?: string }) {
    if (opts?.filePath) {
      this._filePath = opts.filePath;
    } else {
      const root = dbDir();
      if (!fs.existsSync(root)) {
        fs.mkdirSync(root, { recursive: true });
      }
      this._filePath = path.join(root, "skill-usage.json");
    }
    this._load();
  }

  private _load(): void {
    try {
      if (fs.existsSync(this._filePath)) {
        const raw = fs.readFileSync(this._filePath, "utf8");
        this._data = JSON.parse(raw);
      }
    } catch {
      this._data = {};
    }
  }

  private _save(): void {
    try {
      const dir = path.dirname(this._filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this._filePath, JSON.stringify(this._data, null, 2), "utf8");
    } catch (e) {
      console.error(`[skill_usage] failed to save usage metrics: ${e}`);
    }
  }

  recordInvocation(skillName: string, success: boolean, latencyMs?: number): void {
    const key = skillName.trim();
    if (!key) return;

    const existing = this._data[key] || {
      usageCount: 0,
      successCount: 0,
      failureCount: 0,
      lastUsedAt: Date.now(),
      weight: 1.0,
      avgLatencyMs: 0,
    };

    existing.usageCount += 1;
    if (success) {
      existing.successCount += 1;
    } else {
      existing.failureCount += 1;
    }
    existing.lastUsedAt = Date.now();

    if (typeof latencyMs === "number" && latencyMs >= 0) {
      const prevTotal = (existing.avgLatencyMs || 0) * (existing.usageCount - 1);
      existing.avgLatencyMs = Math.round((prevTotal + latencyMs) / existing.usageCount);
    }

    this._data[key] = existing;
    this._save();
  }

  getStats(skillName: string): SkillUsageEntry | undefined {
    return this._data[skillName.trim()];
  }

  setCustomStats(skillName: string, stats: Partial<SkillUsageEntry>): void {
    const key = skillName.trim();
    const current = this._data[key] || {
      usageCount: 0,
      successCount: 0,
      failureCount: 0,
      lastUsedAt: Date.now(),
      weight: 1.0,
    };
    this._data[key] = { ...current, ...stats };
    this._save();
  }

  listTopSkills(limit: number = 10): { name: string; stats: SkillUsageEntry }[] {
    const entries = Object.entries(this._data).map(([name, stats]) => ({
      name,
      stats,
    }));
    entries.sort((a, b) => b.stats.usageCount - a.stats.usageCount);
    return entries.slice(0, Math.max(1, limit));
  }

  /**
   * 衰减长期未使用的技能权重，并返回达到退役阈值的技能名称列表。
   */
  decayUnusedSkills(opts?: {
    daysThreshold?: number;
    decayFactor?: number;
    retireWeightThreshold?: number;
  }): string[] {
    const daysThreshold = opts?.daysThreshold ?? 14;
    const decayFactor = opts?.decayFactor ?? 0.6;
    const retireWeightThreshold = opts?.retireWeightThreshold ?? 0.3;

    const thresholdMs = daysThreshold * 86400 * 1000;
    const now = Date.now();
    const retireCandidates: string[] = [];

    for (const [name, stats] of Object.entries(this._data)) {
      if (now - stats.lastUsedAt > thresholdMs) {
        stats.weight = parseFloat((stats.weight * decayFactor).toFixed(3));
        if (stats.weight < retireWeightThreshold) {
          retireCandidates.push(name);
        }
      }
    }

    this._save();
    return retireCandidates;
  }

  allStats(): Record<string, SkillUsageEntry> {
    return { ...this._data };
  }
}

let singleton: SkillUsageTracker | null = null;

export function getSkillUsageTracker(): SkillUsageTracker {
  if (!singleton) {
    singleton = new SkillUsageTracker();
  }
  return singleton;
}
