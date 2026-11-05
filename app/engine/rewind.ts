/**
 * rewind.ts — undo ONE turn's file changes, with a pre-flight that tells the
 * truth about what it can and cannot put back.
 *
 * The three buckets are the whole design (and the reason this is safe):
 *
 *   · 可安全撤销 — the file on disk is still exactly what the turn left there,
 *     so putting the pre-image back cannot lose anyone's work.
 *   · 已忽略     — we never had the content (a file too large to snapshot, a
 *     directory). These are excluded and reported; they do NOT block the
 *     rewind, because refusing to undo twenty files over one 3 MiB binary
 *     would make the action useless.
 *   · 不能安全撤销 — we HAVE the pre-image, but the file changed after the turn.
 *     Writing over it would destroy an edit a human made. One of these blocks
 *     the whole operation: a half-reverted tree matches no state that ever
 *     existed, and is harder to recover from than no revert at all.
 *
 * Apply re-checks everything immediately before writing (the dialog can sit
 * open for a while), keeps a redo image of what it replaced, and puts the
 * already-written files back if a later write fails.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { get_event_store } from "./event_store.js";
import {
  get_snapshot_store,
  sha256_hex,
  to_buffer,
  type SnapshotStore,
} from "./snapshot_store.js";

export type RewindAction = "restore" | "delete" | "skip" | "unsafe" | "unchanged";

/** Why a file is not part of the rewrite. Rendered as a sentence by the UI. */
export type RewindReason =
  | "tooLarge"
  | "directory"
  | "noPostImage"
  | "externalModified"
  | "unreadable";

export interface RewindFile {
  path: string;
  action: RewindAction;
  reason?: RewindReason;
  existsNow: boolean;
  bytes?: number;
}

export interface RewindPlan {
  turnId: string;
  /** `turn` undoes one turn's files; `cascade` undoes that turn and every
   *  later one — the workspace half of "回到这里". */
  scope?: "turn" | "cascade";
  files: RewindFile[];
  summary: {
    restore: number;
    delete: number;
    skip: number;
    unsafe: number;
    unchanged: number;
  };
  /** False when any file landed in 不能安全撤销. Nothing may be written then. */
  canApply: boolean;
  /** Set when this turn was already rewound: the UI offers 重新应用 instead. */
  rewoundAt?: { rewindId: string; state: string; createdAt: number };
}

export interface RewindApplyResult {
  applied: boolean;
  reason?: "turnRunning" | "unsafe" | "writeFailed" | "nothingToDo";
  plan: RewindPlan;
  rewindId?: string;
  restored?: string[];
  deleted?: string[];
  skipped?: string[];
  errors?: Array<{ path: string; error: string }>;
}

export interface RewindReapplyResult {
  applied: boolean;
  reason?: "notFound" | "alreadyReapplied" | "externalModified" | "writeFailed";
  restored?: string[];
  deleted?: string[];
  conflicts?: string[];
  errors?: Array<{ path: string; error: string }>;
}

/** Current on-disk state of one path, without ever throwing. */
function _read_now(target: string): { exists: boolean; isFile: boolean; buf: Buffer | null; error: string } {
  try {
    if (!fs.existsSync(target)) return { exists: false, isFile: false, buf: null, error: "" };
    const st = fs.statSync(target);
    if (!st.isFile()) return { exists: true, isFile: false, buf: null, error: "" };
    return { exists: true, isFile: true, buf: fs.readFileSync(target), error: "" };
  } catch (e: any) {
    return { exists: true, isFile: false, buf: null, error: String(e?.message || e) };
  }
}

/** One row per path: the FIRST pre-image is the state to restore; the LAST
 *  turn's post-image is what the file must currently equal. Splitting those two
 *  is what makes a multi-turn restore safe — a file the agent itself changed in
 *  a later turn is not "externally modified". */
function _first_rows(rows: any[]): Map<string, any> {
  const first = new Map<string, any>();
  for (const r of rows) {
    const p = String(r.path || "");
    if (!p || first.has(p)) continue;
    first.set(p, r);
  }
  return first;
}

function _classify(
  first: Map<string, any>,
  postOf: (path: string, row: any) => string
): { files: RewindFile[]; summary: RewindPlan["summary"] } {
  const files: RewindFile[] = [];
  for (const [p, r] of first) {
    const kind = String(r.kind || "");
    const now = _read_now(p);
    const bytes = now.buf ? now.buf.length : undefined;

    if (kind === "skip") {
      files.push({ path: p, action: "skip", reason: "tooLarge", existsNow: now.exists, bytes });
      continue;
    }
    if (kind === "dir") {
      files.push({ path: p, action: "skip", reason: "directory", existsNow: now.exists });
      continue;
    }
    if (now.error) {
      files.push({ path: p, action: "unsafe", reason: "unreadable", existsNow: now.exists, bytes });
      continue;
    }

    const post = postOf(p, r);
    if (!post) {
      // Sealed before post-images existed, or the seal could not read the file:
      // we cannot prove the file is still the agent's, so we must not write.
      files.push({ path: p, action: "unsafe", reason: "noPostImage", existsNow: now.exists, bytes });
      continue;
    }

    const nowSha = now.isFile && now.buf ? sha256_hex(now.buf) : "absent";
    if (nowSha !== post) {
      files.push({ path: p, action: "unsafe", reason: "externalModified", existsNow: now.exists, bytes });
      continue;
    }

    if (kind === "missing") {
      files.push({ path: p, action: now.exists ? "delete" : "unchanged", existsNow: now.exists, bytes });
      continue;
    }

    const pre = to_buffer(r.content);
    if (!now.exists) {
      files.push({ path: p, action: "restore", existsNow: false, bytes });
      continue;
    }
    if (pre && now.buf && pre.equals(now.buf)) {
      files.push({ path: p, action: "unchanged", existsNow: true, bytes });
      continue;
    }
    files.push({ path: p, action: "restore", existsNow: true, bytes });
  }

  files.sort((a, b) => a.path.localeCompare(b.path));

  return {
    files,
    summary: {
      restore: files.filter((f) => f.action === "restore").length,
      delete: files.filter((f) => f.action === "delete").length,
      skip: files.filter((f) => f.action === "skip").length,
      unsafe: files.filter((f) => f.action === "unsafe").length,
      unchanged: files.filter((f) => f.action === "unchanged").length,
    },
  };
}

/** Turns in the range that have not finished. A cascade may not cross one: its
 *  files are still being written, so "the state before this turn" is undefined. */
export function turns_running_since(
  session_id: string,
  from_seq: number,
  store?: SnapshotStore
): string[] {
  const snap = store ?? get_snapshot_store();
  return snap.open_turns_since(session_id, from_seq);
}

/** Restore the workspace to the state before user turn `from_seq` — every turn
 *  from there on, not just one. Same three buckets as a single-turn undo; the
 *  conversation is truncated by the caller only after this passes. */
export function build_plan_from(
  session_id: string,
  from_seq: number,
  store?: SnapshotStore
): RewindPlan {
  const snap = store ?? get_snapshot_store();
  // By seq, not by turn id — an untagged early row must not slip through
  // unclassified into the write path.
  const rows = snap.rows_since(session_id, from_seq);
  const posts = new Map<string, string>();
  for (const r of rows) {
    posts.set(String(r.path || ""), String(r.post_sha256 || ""));
  }
  const { files, summary } = _classify(_first_rows(rows), (p) => posts.get(p) ?? "");
  return {
    turnId: `turn_${from_seq}`,
    scope: "cascade",
    files,
    summary,
    canApply: summary.unsafe === 0,
  };
}

export function build_plan(turn_id: string, store?: SnapshotStore): RewindPlan {
  const snap = store ?? get_snapshot_store();
  const first = _first_rows(snap.turn_rows(turn_id));

  const { files, summary } = _classify(first, (_p, r) => String(r.post_sha256 || ""));

  let rewoundAt: RewindPlan["rewoundAt"];
  try {
    const latest = snap.latest_rewind_for_turn(turn_id);
    // Only an undo that is still in effect counts. After 重新应用 the turn is
    // back to its finished state and can be undone again.
    if (latest && String(latest.row.state) === "applied") {
      rewoundAt = {
        rewindId: String(latest.row.rewind_id),
        state: String(latest.row.state || ""),
        createdAt: Number(latest.row.created_at || 0),
      };
    }
  } catch {
    // missing tables or read error: ignore, preview still renders
  }

  return {
    turnId: turn_id,
    scope: "turn",
    files,
    summary,
    canApply: summary.unsafe === 0,
    rewoundAt,
  };
}

/** Undo every write performed so far if a later file fails.
 *  Without this a disk-full on the tenth file leaves nine files rewritten
 *  and eleven untouched — an unrecoverable Frankenstein tree. */
function _undo_written(written: Array<{ path: string; kind: "file" | "missing"; content: Buffer | null }>) {
  for (let i = written.length - 1; i >= 0; i--) {
    const w = written[i];
    try {
      if (w.kind === "file") {
        fs.mkdirSync(path.dirname(w.path), { recursive: true });
        fs.writeFileSync(w.path, w.content || Buffer.alloc(0));
      } else if (fs.existsSync(w.path)) {
        fs.unlinkSync(w.path);
      }
    } catch {
      // rollback of a failed rollback is truly best-effort
    }
  }
}

export function apply_rewind(
  session_id: string,
  turn_id: string,
  store?: SnapshotStore
): RewindApplyResult {
  const snap = store ?? get_snapshot_store();

  if (snap.turn_is_open(turn_id)) {
    return { applied: false, reason: "turnRunning", plan: build_plan(turn_id, snap) };
  }

  // Pre-flight again immediately before touching disk: the user may have held
  // the dialog open while an external build/editor modified a file.
  const plan = build_plan(turn_id, snap);
  if (!plan.canApply) {
    return { applied: false, reason: "unsafe", plan };
  }

  const todo = plan.files.filter((f) => f.action === "restore" || f.action === "delete");
  const skipped = plan.files.filter((f) => f.action === "skip").map((f) => f.path);
  if (todo.length === 0) {
    return { applied: false, reason: "nothingToDo", plan };
  }

  const first = _first_rows(snap.turn_rows(turn_id));

  // Snapshot the CURRENT state so 重新应用 can put it back. Collected first:
  // if an unreadable file shows up here we abort BEFORE writing anything.
  const redo: Array<{ path: string; kind: string; content: Buffer | null; applied_sha: string }> = [];
  for (const f of todo) {
    const now = _read_now(f.path);
    if (now.error) {
      return {
        applied: false,
        reason: "writeFailed",
        plan,
        errors: [{ path: f.path, error: now.error }],
      };
    }
    redo.push({
      path: f.path,
      kind: now.isFile ? "file" : "missing",
      content: now.isFile ? now.buf : null,
      applied_sha: "",
    });
  }

  const written: Array<{ path: string; kind: "file" | "missing"; content: Buffer | null }> = [];
  const restored: string[] = [];
  const deleted: string[] = [];
  const errors: Array<{ path: string; error: string }> = [];

  for (const f of todo) {
    const row = first.get(f.path);
    try {
      if (f.action === "restore") {
        const pre = to_buffer(row?.content) || Buffer.alloc(0);
        const before = _read_now(f.path);
        written.push({ path: f.path, kind: before.isFile ? "file" : "missing", content: before.isFile ? before.buf : null });
        fs.mkdirSync(path.dirname(f.path), { recursive: true });
        fs.writeFileSync(f.path, pre);
        restored.push(f.path);
      } else {
        const before = _read_now(f.path);
        written.push({ path: f.path, kind: before.isFile ? "file" : "missing", content: before.isFile ? before.buf : null });
        if (fs.existsSync(f.path)) {
          const st = fs.statSync(f.path);
          if (st.isFile()) fs.unlinkSync(f.path);
          else fs.rmdirSync(f.path);
        }
        deleted.push(f.path);
      }
    } catch (e: any) {
      errors.push({ path: f.path, error: String(e?.message || e) });
      _undo_written(written);
      return { applied: false, reason: "writeFailed", plan, errors };
    }
  }

  // What each path looks like now — the precondition for 重新应用.
  const restoredSet = new Set(restored);
  for (const r of redo) {
    if (!restoredSet.has(r.path)) {
      r.applied_sha = "absent";
      continue;
    }
    const now = _read_now(r.path);
    r.applied_sha = now.isFile && now.buf ? sha256_hex(now.buf) : "absent";
  }

  const rewind_id = `${session_id}:${turn_id}:${Date.now().toString(36)}`;
  try {
    snap.record_rewind(rewind_id, session_id, turn_id, redo, {
      restored: restored.length,
      deleted: deleted.length,
      skipped: skipped.length,
    });
    snap.archive_turn(turn_id, rewind_id);
  } catch (e) {
    console.warn(`[rewind] could not record the rewind: ${e}`);
  }

  try {
    get_event_store().append(
      session_id,
      "turn.rewind",
      { turn_id, restored, deleted, skipped, rewind_id },
      { actor: "user" }
    );
  } catch {
    // Observability must never turn a completed rewind into a failure.
  }

  return { applied: true, plan, rewindId: rewind_id, restored, deleted, skipped };
}

export function reapply_rewind(
  session_id: string,
  rewind_id: string,
  store?: SnapshotStore
): RewindReapplyResult {
  const snap = store ?? get_snapshot_store();
  const rec = snap.get_rewind(rewind_id);
  if (!rec) return { applied: false, reason: "notFound" };
  if (String(rec.row.state) !== "applied") return { applied: false, reason: "alreadyReapplied" };

  const conflicts: string[] = [];
  for (const f of rec.files) {
    const p = String(f.path);
    const now = _read_now(p);
    const sha = now.isFile && now.buf ? sha256_hex(now.buf) : "absent";
    if (sha !== String(f.applied_sha || "")) conflicts.push(p);
  }
  if (conflicts.length > 0) {
    return { applied: false, reason: "externalModified", conflicts };
  }

  const written: Array<{ path: string; kind: "file" | "missing"; content: Buffer | null }> = [];
  const restored: string[] = [];
  const deleted: string[] = [];
  for (const f of rec.files) {
    const p = String(f.path);
    try {
      const before = _read_now(p);
      written.push({ path: p, kind: before.isFile ? "file" : "missing", content: before.isFile ? before.buf : null });
      if (String(f.kind) === "file") {
        const buf = to_buffer(f.content) || Buffer.alloc(0);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, buf);
        restored.push(p);
      } else if (fs.existsSync(p)) {
        const st = fs.statSync(p);
        if (st.isFile()) fs.unlinkSync(p);
        restored.push(p);
      } else {
        deleted.push(p);
      }
    } catch (e: any) {
      _undo_written(written);
      return {
        applied: false,
        reason: "writeFailed",
        errors: [{ path: p, error: String(e?.message || e) }],
      };
    }
  }

  try {
    snap.set_rewind_state(rewind_id, "reapplied");
    snap.unarchive_turn(String(rec.row.turn_id));
  } catch (e) {
    console.warn(`[rewind] could not mark the reapply: ${e}`);
  }
  try {
    get_event_store().append(
      session_id,
      "turn.rewind_reapplied",
      { rewind_id, turn_id: rec.row.turn_id, restored },
      { actor: "user" }
    );
  } catch {
    // same rule as above
  }

  return { applied: true, restored, deleted };
}
