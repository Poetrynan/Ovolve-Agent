/**
 * germline_shield.ts — physical separation between the agent's own kernel and
 * everything it is allowed to evolve.
 *
 * Germline (read-only at runtime): the engine sources, the renderer sources and
 * the build manifests. Nothing the agent does — tool write, shell redirect or
 * self-evolution proposal — may modify these; attempts are refused and audited.
 *
 * Somatic (evolvable through the verified proposal flow): skills, rules,
 * experience, snapshots, and the root guidance docs (AGENTS.md / MEMORY.md /
 * TOOLS.md / SOUL.md).
 */

import * as path from "node:path";

import { getEventBus } from "./event_bus.js";

export const GERMLINE_TAMPER_ATTEMPT = "germline_tamper_attempt";

export const GERMLINE_DIRS = [
  "app/engine",
  "app/ui/src",
  "app/ui",
  "electron",
  "scripts",
  "core",
  "src",
] as const;

export const GERMLINE_CONFIG_FILES: ReadonlySet<string> = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "tsconfig.json",
  "cargo.toml",
  "cargo.lock",
  "vite.config.ts",
  "vite.config.js",
  "vitest.config.ts",
  ".env",
  ".env.local",
  ".env.production",
  ".env.development",
]);

export const SOMATIC_EXEMPTION_DIRS = [
  ".agents/skills",
  ".agents/rules",
  "experience",
  ".ovolve/snapshots",
  ".ovolve",
] as const;

export const SOMATIC_DOC_NAMES: ReadonlySet<string> = new Set([
  "agents.md",
  "memory.md",
  "tools.md",
  "soul.md",
]);

export const GERMLINE_REFUSAL_MESSAGE =
  "403 Refused: Germline violation — Agent is strictly prohibited from mutating its own runtime kernel source code or project build manifests.";

/** Whether the target belongs to the immutable kernel. */
export function isGermlinePath(targetPath: string, workspaceRoot?: string): boolean {
  if (!targetPath || typeof targetPath !== "string") {
    return false;
  }

  const root = workspaceRoot ? path.resolve(workspaceRoot) : process.cwd();
  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(root, targetPath);

  let rel = path.relative(root, resolved).replace(/\\/g, "/");
  if (rel.startsWith("./")) {
    rel = rel.slice(2);
  }
  const relLower = rel.toLowerCase();

  for (const som of SOMATIC_EXEMPTION_DIRS) {
    if (relLower === som || relLower.startsWith(`${som}/`)) {
      return false;
    }
  }

  const baseNameLower = path.basename(relLower);
  if (SOMATIC_DOC_NAMES.has(baseNameLower)) {
    return false;
  }

  if (relLower === ".git" || relLower.startsWith(".git/")) {
    return true;
  }

  for (const gdir of GERMLINE_DIRS) {
    if (relLower === gdir || relLower.startsWith(`${gdir}/`)) {
      return true;
    }
  }

  if (GERMLINE_CONFIG_FILES.has(baseNameLower)) {
    return true;
  }

  if (baseNameLower.startsWith("tsconfig.") && baseNameLower.endsWith(".json")) {
    return true;
  }

  if (baseNameLower.startsWith(".env")) {
    return true;
  }

  return false;
}

export interface ShellMutationCheck {
  dangerous: boolean;
  target?: string;
  reason?: string;
}

/** Redirect, copy, move or delete aimed at a kernel path inside a shell command. */
export function detectShellGermlineMutation(
  command: string,
  workspaceRoot?: string,
): ShellMutationCheck {
  if (!command || typeof command !== "string") {
    return { dangerous: false };
  }

  const cleanCmd = command.trim();
  const check = (
    pattern: RegExp,
    reason: (target: string) => string,
  ): ShellMutationCheck => {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(cleanCmd)) !== null) {
      const rawTarget = (match[1] ?? "").replace(/['"]/g, "").trim();
      if (rawTarget && isGermlinePath(rawTarget, workspaceRoot)) {
        return { dangerous: true, target: rawTarget, reason: reason(rawTarget) };
      }
    }
    return { dangerous: false };
  };

  const redirect = check(
    /(?:>{1,2})\s*([^\s;&|]+)/g,
    (t) => `Shell command attempts redirection into Germline path: ${t}`,
  );
  if (redirect.dangerous) return redirect;

  const powershell = check(
    /(?:Out-File|Set-Content|Add-Content)\s+(?:-(?:FilePath|Path)\s+)?([^\s;&|]+)/gi,
    (t) => `PowerShell command attempts mutation of Germline path: ${t}`,
  );
  if (powershell.dangerous) return powershell;

  const sedInPlace = check(
    /\bsed\b.*?-i\b.*?([^\s;&|]+)$/gi,
    (t) => `sed -i attempts in-place mutation of Germline path: ${t}`,
  );
  if (sedInPlace.dangerous) return sedInPlace;

  const mutate = check(
    /\b(?:cp|mv|copy|move|Copy-Item|Move-Item|rm|del|Remove-Item)\b\s+.*?([^\s;&|]+)$/gi,
    (t) => `File mutation command targets Germline path: ${t}`,
  );
  if (mutate.dangerous) return mutate;

  return { dangerous: false };
}

export interface GermlineTamperInput {
  targetPath: string;
  source: "tool_write" | "shell_command" | "evolution_proposal";
  attemptedBy?: string;
  commandSnippet?: string;
  reason: string;
}

/** Audit the refusal. Losing the audit record must never crash the caller. */
export function recordGermlineTamperAttempt(payload: GermlineTamperInput): void {
  try {
    void getEventBus().emit(GERMLINE_TAMPER_ATTEMPT, {
      targetPath: payload.targetPath,
      source: payload.source,
      attemptedBy: payload.attemptedBy,
      commandSnippet: payload.commandSnippet,
      reason: payload.reason,
      timestamp: Date.now(),
    });
  } catch (err) {
    console.error("[GermlineShield] Failed to emit tamper event:", err);
  }
}
