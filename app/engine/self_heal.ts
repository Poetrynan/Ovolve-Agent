/**
 * self_heal.ts — exception signatures + give-up gate for self-heal restarts.
 *
 * Why this exists
 * ---------------
 * A self-heal loop that restarts on every failure can livelock: the same
 * exception keeps recurring, each restart "heals" it for a moment, and the
 * process burns budget forever. This module fingerprints failures and refuses
 * to heal past a threshold so a human gets asked instead.
 *
 * Signature format: `${type}: ${first 200 of String(message)}` (message trimmed).
 * After N=5 records of the SAME signature, shouldHeal returns "give_up".
 * Different signatures are counted independently. State is JSON
 * `{ "<sig>": count }` so a restart can resume the gate instead of resetting it.
 *
 * Intended wiring (later task): recovery.ts / instance_lock.ts write state
 * before a restart and consult this gate instead of restarting blindly.
 */

import * as fs from "node:fs";
import * as path from "node:path";

/** Same signature recorded this many times → stop healing, ask a human. */
export const SELF_HEAL_GIVEUP_N = 5;

export type HealDecision = "heal" | "give_up" | "observe";

/** Fingerprint a thrown value as `${type}: ${first 200 of message}`. */
export function healSignature(err: unknown): string {
  let type: string;
  let message: string;

  if (err instanceof Error) {
    type = err.name || "Error";
    message = err.message != null ? String(err.message) : String(err);
  } else if (err !== null && typeof err === "object") {
    const o = err as { name?: unknown; message?: unknown };
    type = typeof o.name === "string" && o.name.length > 0 ? o.name : "Object";
    message = o.message != null ? String(o.message) : String(err);
  } else {
    type = typeof err;
    message = String(err);
  }

  const trimmed = message.trim();
  const head = trimmed.slice(0, 200);
  return `${type}: ${head}`;
}

export class SelfHealTracker {
  private readonly counts: Map<string, number>;
  private statePath: string | undefined;

  constructor(initial?: Record<string, number>, statePath?: string) {
    this.counts = new Map();
    if (initial) {
      for (const [sig, n] of Object.entries(initial)) {
        const count = Number(n);
        if (Number.isFinite(count) && count > 0) {
          this.counts.set(sig, Math.floor(count));
        }
      }
    }
    this.statePath = statePath;
  }

  /** Increment the signature's failure count and return the new count. */
  record(sig: string): number {
    const next = (this.counts.get(sig) ?? 0) + 1;
    this.counts.set(sig, next);
    return next;
  }

  /**
   * Decide whether to attempt a heal for this signature.
   *
   * - never recorded (unknown) → "observe"
   * - 1 .. N-1                 → "heal"
   * - N or more                → "give_up"
   */
  shouldHeal(sig: string): HealDecision {
    const count = this.counts.get(sig) ?? 0;
    if (count <= 0) return "observe";
    if (count < SELF_HEAL_GIVEUP_N) return "heal";
    return "give_up";
  }

  /** Clear one signature, or every signature when called with no argument. */
  reset(sig?: string): void {
    if (sig === undefined) {
      this.counts.clear();
    } else {
      this.counts.delete(sig);
    }
  }

  /** Persist state as JSON `{ "<sig>": count }`. */
  save(targetPath: string): void {
    const state: Record<string, number> = {};
    for (const [sig, count] of this.counts) {
      state[sig] = count;
    }
    const dir = path.dirname(targetPath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(targetPath, JSON.stringify(state, null, 2), "utf8");
    this.statePath = targetPath;
  }

  /** Restore a tracker from a JSON state file. Missing file → empty tracker. */
  static load(sourcePath: string): SelfHealTracker {
    let raw: string;
    try {
      raw = fs.readFileSync(sourcePath, "utf8");
    } catch {
      return new SelfHealTracker(undefined, sourcePath);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return new SelfHealTracker(undefined, sourcePath);
    }
    const state =
      parsed !== null && typeof parsed === "object"
        ? (parsed as Record<string, unknown>)
        : {};
    const initial: Record<string, number> = {};
    for (const [sig, value] of Object.entries(state)) {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) initial[sig] = n;
    }
    return new SelfHealTracker(initial, sourcePath);
  }

  /** Path last used with save/load, if any. */
  get path(): string | undefined {
    return this.statePath;
  }
}

let singleton: SelfHealTracker | undefined;

/**
 * Process-wide tracker. When `statePath` is given and the file exists, the
 * singleton is seeded from it (so a restart resumes the give-up gate).
 */
export function getSelfHealTracker(statePath?: string): SelfHealTracker {
  if (singleton === undefined) {
    if (statePath !== undefined && fs.existsSync(statePath)) {
      singleton = SelfHealTracker.load(statePath);
    } else {
      singleton = new SelfHealTracker(undefined, statePath);
    }
  }
  return singleton;
}

/** Drop the singleton so the next getSelfHealTracker call builds a fresh one. */
export function resetSelfHealTrackerForTests(): void {
  singleton = undefined;
}
