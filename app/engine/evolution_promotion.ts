/**
 * evolution_promotion.ts — W7 (E1(2)(3)): GEPA 自动转正门槛 + 对照臂.
 *
 * 纪律（HANDOFF W7）：
 * - nightly_dry_run 新增 "auto" 档；显式 true/false 的用户行为不变。
 * - auto 档用**真实口径 MCI**（capability_probe 的 source:"goal"）判定：
 *   样本数够 + 近 window_days 无 >2% 回退 → 才允许 dry_run=False。
 * - 落候选前强制 winner.fitness.improved && !no_signal。
 * - 晋升后跑对照臂：MCI 相对基线下降 > max_mci_drop → 经 evolution_undo 回滚。
 * - 全链路 fail-open；本模块只做判定，实际 undo 由调用方执行（传入 undo 回调）。
 */

export interface AutoPromoteConfig {
  min_real_runs: number;
  max_mci_drop: number;
  window_days: number;
}

export const DEFAULT_AUTO_PROMOTE: AutoPromoteConfig = {
  min_real_runs: 50,
  max_mci_drop: 0.02,
  window_days: 7,
};

export interface EnableDecision {
  enable: boolean;
  reason: string;
}

/** 读配置里的 evolution.auto_promote 段；缺省 → 默认门槛。 */
export function auto_promote_config_from(raw: any): AutoPromoteConfig {
  try {
    const ap = raw && typeof raw === "object" ? raw["auto_promote"] : null;
    if (!ap || typeof ap !== "object") return { ...DEFAULT_AUTO_PROMOTE };
    return {
      min_real_runs: Number(ap["min_real_runs"] ?? DEFAULT_AUTO_PROMOTE.min_real_runs),
      max_mci_drop: Number(ap["max_mci_drop"] ?? DEFAULT_AUTO_PROMOTE.max_mci_drop),
      window_days: Number(ap["window_days"] ?? DEFAULT_AUTO_PROMOTE.window_days),
    };
  } catch {
    return { ...DEFAULT_AUTO_PROMOTE };
  }
}

/** auto 档判定：真实样本足 + 近期 MCI 未显著回退 → 允许真实进化。 */
export function should_enable_real_evolution(
  currentMci: { sampleSize?: number; mci?: number } | null | undefined,
  config: AutoPromoteConfig = DEFAULT_AUTO_PROMOTE,
  opts: { baselineMci?: number } = {}
): EnableDecision {
  const sample = Number(currentMci?.sampleSize ?? 0);
  if (sample < config.min_real_runs) {
    return { enable: false, reason: `真实 run 样本 ${sample} < ${config.min_real_runs}，保持 dry_run` };
  }
  if (opts.baselineMci !== undefined && Number.isFinite(opts.baselineMci)) {
    const drop = Number(opts.baselineMci) - Number(currentMci?.mci ?? 0);
    if (drop > config.max_mci_drop) {
      return {
        enable: false,
        reason: `近 ${config.window_days} 天 MCI 回退 ${drop.toFixed(4)} > ${config.max_mci_drop}，保持 dry_run`,
      };
    }
  }
  return { enable: true, reason: "真实样本充足且 MCI 未显著回退" };
}

/** winner 可落候选判据：improved 且 有真实信号（非 no_signal）。 */
export function is_promotable(fitness: { improved?: boolean; no_signal?: boolean } | null | undefined): boolean {
  if (!fitness) return false;
  return fitness.improved === true && fitness.no_signal !== true;
}

export interface RegressionResult {
  regressed: boolean;
  drop: number;
}

/** 对照臂：MCI 相对基线下降 > max_mci_drop → 需回滚。 */
export function check_mci_regression(
  baselineMci: number,
  afterMci: number,
  maxDrop: number = DEFAULT_AUTO_PROMOTE.max_mci_drop
): RegressionResult {
  const drop = Number(baselineMci) - Number(afterMci);
  return { regressed: drop > maxDrop, drop };
}

export interface PromotionDecision {
  action: "promote" | "rollback" | "skip";
  reason: string;
}

/** 综合门禁：先判可否落候选，再判对照臂回退。 */
export function decide_promotion(
  fitness: { improved?: boolean; no_signal?: boolean } | null | undefined,
  baselineMci: number,
  afterMci: number,
  config: AutoPromoteConfig = DEFAULT_AUTO_PROMOTE
): PromotionDecision {
  if (!is_promotable(fitness)) {
    return { action: "skip", reason: "winner 未改善或无真实信号（no_signal），不产候选" };
  }
  const reg = check_mci_regression(baselineMci, afterMci, config.max_mci_drop);
  if (reg.regressed) {
    return {
      action: "rollback",
      reason: `晋升后 MCI 回退 ${reg.drop.toFixed(4)} > ${config.max_mci_drop}，需经 evolution_undo 回滚该候选`,
    };
  }
  return { action: "promote", reason: "机器判据通过且对照臂未回退" };
}

/** 解析 nightly_dry_run 配置：true/false 原样；"auto" 交给 should_enable_real_evolution。 */
export function resolve_dry_run(
  configured: boolean | "auto" | string | undefined,
  enableDecision: EnableDecision
): { dryRun: boolean; status: string } {
  if (configured === "auto") {
    return { dryRun: !enableDecision.enable, status: enableDecision.enable ? "auto-live" : "auto-dry" };
  }
  // 显式 true/false 的行为逐字不变。
  const dry = configured === undefined ? true : configured === false ? false : configured === true ? true : true;
  return { dryRun: dry, status: dry ? "dry_run" : "live" };
}
