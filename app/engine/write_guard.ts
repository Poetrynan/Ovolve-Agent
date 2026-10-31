/**
 * write_guard.ts — the guard on the agent's own guiding files.
 *
 * AGENTS.md, MEMORY.md, TOOLS.md, SOUL.md and managed_skills shape how the
 * agent behaves from one turn to the next. Letting a turn rewrite them directly
 * would let the model change its own instructions mid-flight, so those writes
 * have to go through the user-approved evolution flow instead.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  isGermlinePath,
  GERMLINE_REFUSAL_MESSAGE,
  recordGermlineTamperAttempt,
} from "./germline_shield.js";

export const PROTECTED_FILES: ReadonlySet<string> = new Set([
  "memory.md",
  "agents.md",
  "tools.md",
  "soul.md",
  "managed_skills",
]);

export const BLOCK_REASON = "受保护的核心文件仅能通过自进化审批卡片修改";

export function is_protected_target(targetPath: string): boolean {
  if (!targetPath || typeof targetPath !== "string") {
    return false;
  }
  const norm = path.normalize(targetPath).replace(/\\/g, "/").toLowerCase();
  const base = path.basename(norm);
  if (PROTECTED_FILES.has(base)) {
    return true;
  }
  const parts = norm.split("/");
  if (parts.includes("managed_skills")) {
    return true;
  }
  return false;
}

/**
 * Can this write proceed? Returns `[allowed, reason]`.
 *
 * The kernel check comes first and nothing overrides it; the guiding-file check
 * lets the evolution flow (and only it) through.
 */
export function check_write_permission(
  target_path: string,
  context?: Record<string, unknown> | null,
): [boolean, string] {
  const ctx = context ?? {};
  const wsRoot = (ctx["workspaceRoot"] as string) || undefined;

  if (isGermlinePath(target_path, wsRoot)) {
    recordGermlineTamperAttempt({
      targetPath: target_path,
      source: "tool_write",
      reason: GERMLINE_REFUSAL_MESSAGE,
      attemptedBy: (ctx["requester"] as string) || "agent",
    });
    return [false, GERMLINE_REFUSAL_MESSAGE];
  }

  if (!is_protected_target(target_path)) {
    return [true, ""];
  }

  if (ctx["evolution_authorized"] || ctx["allow_guiding_write"]) {
    return [true, ""];
  }

  return [false, `Refused: \`${path.basename(target_path)}\` ${BLOCK_REASON}。`];
}

export interface EvolutionWriteResult {
  ok: boolean;
  target_path?: string;
  backup_path?: string;
  content_hash?: string;
  error?: string;
}

/**
 * The only path that may rewrite a guiding file: hash-checked, snapshotted,
 * then swapped in atomically.
 */
export function apply_evolution_write(
  target_path: string,
  new_content: string,
  expected_content_hash?: string | null,
): EvolutionWriteResult {
  if (isGermlinePath(target_path)) {
    recordGermlineTamperAttempt({
      targetPath: target_path,
      source: "evolution_proposal",
      reason: "apply_evolution_write called on germline path",
    });
    return { ok: false, error: GERMLINE_REFUSAL_MESSAGE };
  }

  const computed_hash = crypto.createHash("sha256").update(new_content, "utf8").digest("hex");

  if (
    expected_content_hash &&
    expected_content_hash.trim().toLowerCase() !== computed_hash.toLowerCase()
  ) {
    return {
      ok: false,
      error: `Hash mismatch: expected ${expected_content_hash}, calculated ${computed_hash}`,
    };
  }

  const abs_target = path.resolve(target_path);
  const target_dir = path.dirname(abs_target);
  fs.mkdirSync(target_dir, { recursive: true });

  const snapshot_dir = path.join(target_dir, ".ovolve", "snapshots");
  fs.mkdirSync(snapshot_dir, { recursive: true });
  const base_name = path.basename(abs_target);
  const ts = Math.floor(Date.now() / 1000);
  const backup_path = path.join(snapshot_dir, `${base_name}.${ts}.bak`);

  if (fs.existsSync(abs_target)) {
    try {
      fs.copyFileSync(abs_target, backup_path);
    } catch (err: unknown) {
      return {
        ok: false,
        error: `Failed to create backup snapshot: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  } else {
    try {
      fs.writeFileSync(backup_path, "", "utf8");
    } catch (err: unknown) {
      return {
        ok: false,
        error: `Failed to create empty backup: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const tmp_path = path.join(
    target_dir,
    `${base_name}.${ts}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    const fd = fs.openSync(tmp_path, "w");
    fs.writeSync(fd, new_content, 0, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(tmp_path, abs_target);
  } catch (err: unknown) {
    if (fs.existsSync(tmp_path)) {
      try {
        fs.unlinkSync(tmp_path);
      } catch {
        // the temp file may already be gone
      }
    }
    return {
      ok: false,
      error: `Atomic write failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  return {
    ok: true,
    target_path: abs_target,
    backup_path,
    content_hash: computed_hash,
  };
}
