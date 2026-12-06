/**
 * Evolution write-gate: capability handshake + shouldReview fail-closed policy.
 * Default is NOTHING_TO_SAVE — writes only run on an explicit handler `run: true`.
 */

export type EvolutionCapability = string;

export interface EvolutionPolicyBudget {
  maxSuggestions: number;
  reviewThreshold: number;
  timeoutMs: number;
}

export const DEFAULT_EVOLUTION_BUDGET: EvolutionPolicyBudget = {
  maxSuggestions: 10,
  reviewThreshold: 1,
  timeoutMs: 1000,
};

export interface EvolutionHandshake {
  capabilities: Set<EvolutionCapability>;
  enabled: boolean;
  requester: "host" | "subagent";
  policy: EvolutionPolicyBudget;
}

export interface ShouldReviewInput {
  kind: string;
  name: string;
  usage: number;
  turnCount: number;
  context: string;
  diff: string;
}

export interface ShouldReviewResult {
  run: boolean;
  reason?: string;
}

export type ShouldReviewHandler = (
  input: ShouldReviewInput,
) => ShouldReviewResult | Promise<ShouldReviewResult>;

export class EvolutionCapabilityError extends Error {
  constructor(missing: EvolutionCapability) {
    super(`evolution capability not declared: ${missing}`);
    this.name = "EvolutionCapabilityError";
  }
}

export class EvolutionNotEnabledError extends Error {
  constructor(message = "evolution writes are not enabled for this requester") {
    super(message);
    this.name = "EvolutionNotEnabledError";
  }
}

export function requireEvolutionEnabled(
  handshake: EvolutionHandshake,
  capability: EvolutionCapability,
): void {
  if (!handshake.capabilities.has(capability)) {
    throw new EvolutionCapabilityError(capability);
  }
  if (!handshake.enabled || handshake.requester !== "host") {
    throw new EvolutionNotEnabledError(
      handshake.enabled
        ? `evolution writes forbidden for requester: ${handshake.requester}`
        : "evolution writes disabled by handshake",
    );
  }
}

const BOUNDS = {
  maxSuggestions: { min: 1, max: 10 },
  reviewThreshold: { min: 1, max: 100 },
  timeoutMs: { min: 1000, max: 60_000 },
} as const;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function clampPolicyBudget(
  partial: Partial<EvolutionPolicyBudget>,
): EvolutionPolicyBudget {
  const base = DEFAULT_EVOLUTION_BUDGET;
  return {
    maxSuggestions: clamp(
      partial.maxSuggestions ?? base.maxSuggestions,
      BOUNDS.maxSuggestions.min,
      BOUNDS.maxSuggestions.max,
    ),
    reviewThreshold: clamp(
      partial.reviewThreshold ?? base.reviewThreshold,
      BOUNDS.reviewThreshold.min,
      BOUNDS.reviewThreshold.max,
    ),
    timeoutMs: clamp(
      partial.timeoutMs ?? base.timeoutMs,
      BOUNDS.timeoutMs.min,
      BOUNDS.timeoutMs.max,
    ),
  };
}

export type EvolutionGateConfig = Partial<EvolutionPolicyBudget> & {
  onGateError?: "reject" | "ignore";
};

export const NOTHING_TO_SAVE = "NOTHING_TO_SAVE";

export const DANGEROUS_DIFF_PATTERNS: RegExp[] = [
  /rm\s+-rf/i,
  /DROP\s+TABLE/i,
  /eval\s*\(/i,
  /exec\s*\(/i,
  /child_process/i,
  /chmod\s+777/i,
  /mkfs/i,
  /:\(\)\{\s*:\|:&\s*\};:/i,
  /process\.exit/i,
];

export function evaluateDefaultPolicy(
  input: ShouldReviewInput,
  budget: EvolutionPolicyBudget,
): ShouldReviewResult {
  if (!input.diff?.trim() && !input.name?.trim()) {
    return { run: false, reason: `${NOTHING_TO_SAVE}: empty diff and name` };
  }
  if (!input.diff?.trim()) {
    return { run: false, reason: `${NOTHING_TO_SAVE}: empty diff` };
  }
  if (input.diff.length > 2000) {
    return { run: false, reason: "rule inflation: diff exceeds 2000 characters" };
  }
  for (const pat of DANGEROUS_DIFF_PATTERNS) {
    if (pat.test(input.diff)) {
      return { run: false, reason: `security rejection: dangerous pattern detected in diff (${pat.source})` };
    }
  }
  if (input.turnCount < budget.reviewThreshold) {
    return {
      run: false,
      reason: `${NOTHING_TO_SAVE}: turnCount ${input.turnCount} below reviewThreshold ${budget.reviewThreshold}`,
    };
  }
  if (budget.maxSuggestions <= 0) {
    return { run: false, reason: "maxSuggestions budget exhausted" };
  }
  return { run: true };
}

export class EvolutionGate {
  private policy: EvolutionPolicyBudget;
  private handler: ShouldReviewHandler | null = null;
  private onGateError: "reject" | "ignore";
  private turn = 0;
  private _allowedCount = 0;

  constructor(config: EvolutionGateConfig = {}) {
    const { onGateError, ...budget } = config;
    this.policy = clampPolicyBudget(budget);
    this.onGateError = onGateError ?? "reject";
  }

  getPolicy(): EvolutionPolicyBudget {
    return { ...this.policy };
  }

  setPolicy(partial: Partial<EvolutionPolicyBudget>): void {
    this.policy = clampPolicyBudget({ ...this.policy, ...partial });
    this._allowedCount = 0;
  }

  /** 清零已放行计数（maxSuggestions 预算重新可用）。 */
  resetBudget(): void {
    this._allowedCount = 0;
  }

  onShouldReview(handler: ShouldReviewHandler): void {
    this.handler = handler;
  }

  hasHandler(): boolean {
    return this.handler !== null;
  }

  private budgetExhausted(): boolean {
    return this._allowedCount >= this.policy.maxSuggestions;
  }

  /** 同步 shouldReview 裁决（decide / _applyToGuidance 同步路径专用）。
   *
   * allowUnarmed: true 时未注册 handler 视为放行（R5：保留人工 accept 既有行为）；
   * 注册了 handler 则 fail-closed——只有显式 `run: true` 放行，
   * 抛错 / 返回 Promise / 非 true 一律拒绝。
   */
  reviewSync(
    input: ShouldReviewInput,
    opts?: { allowUnarmed?: boolean },
  ): ShouldReviewResult {
    if (this.budgetExhausted()) {
      return { run: false, reason: "maxSuggestions budget exhausted" };
    }
    if (input.turnCount < this.policy.reviewThreshold) {
      return {
        run: false,
        reason: `${NOTHING_TO_SAVE}: turnCount ${input.turnCount} below reviewThreshold ${this.policy.reviewThreshold}`,
      };
    }
    const handler = this.handler;
    if (!handler) {
      if (opts?.allowUnarmed) {
        const defaultVerdict = evaluateDefaultPolicy(input, this.policy);
        if (defaultVerdict.run) {
          this._allowedCount += 1;
        }
        return defaultVerdict;
      }
      return { run: false, reason: `${NOTHING_TO_SAVE}: no shouldReview handler` };
    }
    try {
      const verdict = handler(input) as ShouldReviewResult | Promise<ShouldReviewResult>;
      if (verdict && typeof (verdict as Promise<ShouldReviewResult>).then === "function") {
        return {
          run: false,
          reason: `${NOTHING_TO_SAVE}: async shouldReview handler is not supported on the sync decide path`,
        };
      }
      const result = (verdict ?? {}) as ShouldReviewResult;
      const run = result.run === true;
      if (run) this._allowedCount += 1;
      return {
        run,
        reason: result.reason ?? (run ? undefined : NOTHING_TO_SAVE),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { run: false, reason: `gate rejected: ${message}` };
    }
  }

  evaluateDefaultPolicy(input: ShouldReviewInput): ShouldReviewResult {
    return evaluateDefaultPolicy(input, this.policy);
  }

  bumpTurn(n = 1): number {
    this.turn += Math.max(0, Math.trunc(n));
    return this.turn;
  }

  getTurn(): number {
    return this.turn;
  }

  async review(
    input: ShouldReviewInput,
    opts?: { allowUnarmed?: boolean },
  ): Promise<ShouldReviewResult> {
    if (this.budgetExhausted()) {
      return { run: false, reason: "maxSuggestions budget exhausted" };
    }
    if (input.turnCount < this.policy.reviewThreshold) {
      return {
        run: false,
        reason: `${NOTHING_TO_SAVE}: turnCount ${input.turnCount} below reviewThreshold ${this.policy.reviewThreshold}`,
      };
    }

    const handler = this.handler;
    if (!handler) {
      if (opts?.allowUnarmed) {
        const defaultVerdict = evaluateDefaultPolicy(input, this.policy);
        if (defaultVerdict.run) {
          this._allowedCount += 1;
        }
        return defaultVerdict;
      }
      return { run: false, reason: `${NOTHING_TO_SAVE}: no shouldReview handler` };
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const verdict = await Promise.race([
        Promise.resolve().then(() => handler(input)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `shouldReview timed out after ${this.policy.timeoutMs}ms`,
                ),
              ),
            this.policy.timeoutMs,
          );
        }),
      ]);

      // Fail-closed: only an explicit run:true may write.
      const run = verdict?.run === true;
      if (run) this._allowedCount += 1;
      return {
        run,
        reason: verdict?.reason ?? (run ? undefined : NOTHING_TO_SAVE),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (this.onGateError === "ignore") {
        return { run: false, reason: `${NOTHING_TO_SAVE}: gate error ignored` };
      }
      return { run: false, reason: `gate rejected: ${message}` };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

let singleton: EvolutionGate | null = null;

export function getEvolutionGate(): EvolutionGate {
  if (!singleton) singleton = new EvolutionGate();
  return singleton;
}

export function resetEvolutionGateForTests(
  config: EvolutionGateConfig = {},
): EvolutionGate {
  singleton = new EvolutionGate(config);
  return singleton;
}

export function guardEvolutionWrite(
  input: ShouldReviewInput,
): Promise<ShouldReviewResult> {
  return getEvolutionGate().review(input);
}

/** Sync review alias for mining / proposal paths (fail-closed unless allowUnarmed). */
export function turn_worth_reviewing(
  input: ShouldReviewInput,
  opts?: { allowUnarmed?: boolean },
): ShouldReviewResult {
  return getEvolutionGate().reviewSync(input, opts);
}
