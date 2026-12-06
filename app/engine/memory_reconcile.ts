/**
 * memory_reconcile.ts — Safe memory path helpers, disk markdown reconcile, and
 * post-dream reconciliation (expired sweep + unresolved conflict/merge summary).
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export type MemoryPathScope = "global" | "projects" | "sessions";
export type MemoryFileType = "memory" | "checkpoint" | "progress" | "notes" | "free";

export interface MemoryPathLocator {
  scope: MemoryPathScope;
  scope_id: string;
  type: MemoryFileType;
  key: string;
}

const TYPE_PATTERNS: Array<{ match: RegExp; type: MemoryFileType }> = [
  { match: /^memory$/i, type: "memory" },
  { match: /^memory-/i, type: "memory" },
  { match: /^checkpoint$/, type: "checkpoint" },
  { match: /^checkpoint-/, type: "checkpoint" },
  { match: /^tasks\/[^/]+\/progress$/, type: "progress" },
  { match: /^tasks\/[^/]+\/notes$/, type: "notes" },
];

function detect_type(key: string): MemoryFileType {
  for (const p of TYPE_PATTERNS) {
    if (p.match.test(key)) return p.type;
  }
  return "free";
}

function layout_path(absPath: string): string {
  if (process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(absPath) || absPath.startsWith("\\\\")) {
    return absPath.replaceAll("\\", "/");
  }
  return absPath;
}

export function parse_memory_path(absPath: string): MemoryPathLocator | null {
  const m = layout_path(absPath).match(/\/memory\/(global|projects|sessions)(?:\/([^/]+))?\/(.+)\.md$/);
  if (!m) return null;
  const [, scope, idMaybe, keyRaw] = m;
  const scope_id = scope === "global" ? "" : (idMaybe ?? "");
  return {
    scope: scope as MemoryPathScope,
    scope_id,
    type: detect_type(keyRaw),
    key: keyRaw,
  };
}

function assert_safe_component(value: string): void {
  const normalized = value.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`build_memory_path: invalid path component: ${value}`);
  }
  for (const seg of normalized.split("/")) {
    if (seg === "..") {
      throw new Error(`build_memory_path: invalid path component: ${value}`);
    }
  }
}

export function build_memory_path(input: {
  root: string;
  scope: MemoryPathScope;
  scope_id?: string;
  key: string;
}): string {
  if (input.scope_id !== undefined) assert_safe_component(input.scope_id);
  assert_safe_component(input.key);
  const parts = [input.root, input.scope];
  if (input.scope !== "global") parts.push(input.scope_id ?? "");
  parts.push(`${input.key}.md`);
  return path.join(...parts);
}

export function resolve_project_id(absRepoPath: string): string {
  return crypto.createHash("sha256").update(absRepoPath).digest("hex").slice(0, 12);
}

/** Recursively list `.md` files under a directory; returns [] on ENOENT. */
export async function walk_memory_dir(root: string): Promise<string[]> {
  const out: string[] = [];
  async function recurse(dir: string): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (e: any) {
      if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return;
      throw e;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await recurse(full);
      else if (entry.isFile() && full.endsWith(".md")) out.push(full);
    }
  }
  await recurse(root);
  out.sort();
  return out;
}

export interface DiskReconcileResult {
  files: string[];
  added: number;
  updated: number;
  pruned: number;
  fingerprints: Map<string, string>;
}

/**
 * Fingerprint-based disk reconcile over `<workspace>/.ovolve/memory/**\/*.md`
 * plus `<workspace>/MEMORY.md`. Safe to run fail-open after Dream or Compaction.
 */
export async function reconcile_disk_memory(
  workspaceRoot: string,
  prevFingerprints: ReadonlyMap<string, string> = new Map(),
): Promise<DiskReconcileResult> {
  const fingerprints = new Map<string, string>();
  if (!workspaceRoot) {
    return { files: [], added: 0, updated: 0, pruned: prevFingerprints.size, fingerprints };
  }
  const memDir = path.join(workspaceRoot, ".ovolve", "memory");
  const files = await walk_memory_dir(memDir);
  const rootMemoryMd = path.join(workspaceRoot, "MEMORY.md");
  try {
    const st = await fs.stat(rootMemoryMd);
    if (st.isFile()) files.push(rootMemoryMd);
  } catch {
    // optional file
  }

  const seen = new Set<string>();
  let added = 0;
  let updated = 0;
  for (const filePath of files) {
    try {
      const st = await fs.stat(filePath);
      if (!st.isFile()) continue;
      const fp = `${st.size}-${Math.trunc(st.mtimeMs)}`;
      seen.add(filePath);
      fingerprints.set(filePath, fp);
      const prev = prevFingerprints.get(filePath);
      if (prev === undefined) added += 1;
      else if (prev !== fp) updated += 1;
    } catch {
      // skip vanished files
    }
  }

  let pruned = 0;
  for (const prevPath of prevFingerprints.keys()) {
    if (!seen.has(prevPath)) pruned += 1;
  }

  return { files: [...seen], added, updated, pruned, fingerprints };
}

export interface MemoryDomainReconcileLike {
  sweep(root?: string | null): number;
  conflicts(root: string, limit?: number): unknown[];
  duplicates(root: string, opts?: { limit?: number }): unknown[];
  pending_merges(root: string, opts?: { limit?: number }): unknown[];
}

export interface PostDreamReconcileReport {
  root: string;
  expired_swept: number;
  conflicts: number;
  duplicates: number;
  pending_merges: number;
  disk_files: number;
  disk_updated: number;
  disk_pruned: number;
}

const _lastFingerprints = new Map<string, Map<string, string>>();

/**
 * Post-dream reconciliation pass:
 * 1. Sweep expired memories to `stale` so recall stays fresh.
 * 2. Reconcile workspace markdown memory files on disk via size/mtime fingerprints.
 * 3. Count unresolved conflicts, duplicates, and pending Dream merge proposals.
 */
export async function reconcile_after_dream(
  domain: MemoryDomainReconcileLike,
  root: string,
  opts: { prevFingerprints?: Map<string, string> } = {},
): Promise<PostDreamReconcileReport> {
  let expired_swept = 0;
  try {
    expired_swept = Number(domain.sweep(root)) || 0;
  } catch {
    expired_swept = 0;
  }

  let conflicts = 0;
  let duplicates = 0;
  let pending_merges = 0;
  try {
    conflicts = (domain.conflicts(root, 100) || []).length;
  } catch {
    conflicts = 0;
  }
  try {
    duplicates = (domain.duplicates(root, { limit: 100 }) || []).length;
  } catch {
    duplicates = 0;
  }
  try {
    pending_merges = (domain.pending_merges(root, { limit: 100 }) || []).length;
  } catch {
    pending_merges = 0;
  }

  let disk_files = 0;
  let disk_updated = 0;
  let disk_pruned = 0;
  if (root) {
    try {
      const prev = opts.prevFingerprints ?? _lastFingerprints.get(root) ?? new Map<string, string>();
      const disk = await reconcile_disk_memory(root, prev);
      _lastFingerprints.set(root, disk.fingerprints);
      disk_files = disk.files.length;
      disk_updated = disk.added + disk.updated;
      disk_pruned = disk.pruned;
    } catch {
      // fail-open when root is not a local directory
    }
  }

  return {
    root,
    expired_swept,
    conflicts,
    duplicates,
    pending_merges,
    disk_files,
    disk_updated,
    disk_pruned,
  };
}
