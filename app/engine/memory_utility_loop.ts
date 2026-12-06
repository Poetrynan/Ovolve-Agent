/**
 * memory_utility_loop.ts — M1 memory attribution: injected-session tracking,
 * turn outcome attribution, failure quarantine (fail-open).
 */

export const QUARANTINE_FAIL_THRESHOLD = 3;
export const QUARANTINE_SECONDS = 7 * 86400;

const _injectedBySession = new Map<string, Set<string>>();

const TRANSIENT_OUTCOMES = new Set([
  "cancelled",
  "waiting_user",
  "incomplete",
  "unknown",
]);

const CORRECTION_PATTERNS = [
  /\b(not\s+what\s+i\s+(asked|wanted|meant))\b/i,
  /\b(that'?s?\s+wrong|incorrect)\b/i,
  /不对|错了|不是这样|应该用|别用|不要用|纠正|更正/i,
];

export function reset_memory_utility_loop_for_tests(): void {
  _injectedBySession.clear();
}

export function note_injected(session_id: string | null | undefined, ids: Iterable<string>): void {
  const sid = String(session_id ?? "").trim();
  if (!sid) return;
  let set = _injectedBySession.get(sid);
  if (!set) {
    set = new Set<string>();
    _injectedBySession.set(sid, set);
  }
  for (const raw of ids) {
    const id = String(raw ?? "").trim();
    if (id) set.add(id);
  }
}

export function take_injected(session_id: string): string[] {
  const sid = String(session_id ?? "").trim();
  if (!sid) return [];
  const set = _injectedBySession.get(sid);
  if (!set || set.size === 0) return [];
  const out = Array.from(set);
  _injectedBySession.delete(sid);
  return out;
}

function _is_transient_outcome(outcome: string): boolean {
  return TRANSIENT_OUTCOMES.has(String(outcome ?? "").trim());
}

function _storageDb(storage: unknown, name: string): { execute: (sql: string, params?: unknown[]) => { fetchone: () => Record<string, unknown> | null }; commit: () => void } | null {
  try {
    const dbFn = (storage as { _db?: (n: string) => unknown })?._db;
    if (typeof dbFn !== "function") return null;
    return dbFn.call(storage, name) as ReturnType<typeof _storageDb>;
  } catch {
    return null;
  }
}

function _increment_failure(storage: unknown, memory_id: string, n = 1): number {
  const inc = (storage as { increment_memory_failure?: (id: string, delta?: number) => number })
    .increment_memory_failure;
  if (typeof inc === "function") {
    try {
      return inc.call(storage, memory_id, n);
    } catch {
      return -1;
    }
  }
  try {
    const c = _storageDb(storage, "memory");
    if (!c) return -1;
    const row = c.execute("SELECT failure_count FROM memory_entries WHERE id=?", [memory_id]).fetchone();
    if (!row) return -1;
    const cur = Math.trunc(Number(row["failure_count"] ?? 0) || 0);
    const neo = cur + Math.trunc(n);
    const now = Date.now() / 1000;
    c.execute("UPDATE memory_entries SET failure_count=?, updated_at=? WHERE id=?", [neo, now, memory_id]);
    c.commit();
    return neo;
  } catch {
    return -1;
  }
}

function _increment_success(storage: unknown, memory_id: string, n = 1): number {
  const inc = (storage as { increment_memory_success?: (id: string, delta?: number) => number })
    .increment_memory_success;
  if (typeof inc === "function") {
    try {
      return inc.call(storage, memory_id, n);
    } catch {
      return -1;
    }
  }
  try {
    const c = _storageDb(storage, "memory");
    if (!c) return -1;
    const row = c.execute("SELECT success_count FROM memory_entries WHERE id=?", [memory_id]).fetchone();
    if (!row) return -1;
    const cur = Math.trunc(Number(row["success_count"] ?? 0) || 0);
    const neo = cur + Math.trunc(n);
    const now = Date.now() / 1000;
    c.execute("UPDATE memory_entries SET success_count=?, updated_at=? WHERE id=?", [neo, now, memory_id]);
    c.commit();
    return neo;
  } catch {
    return -1;
  }
}

function _get_counts(storage: unknown, memory_id: string): [number, number] {
  const get = (storage as { get_memory_counts?: (id: string) => [number, number] }).get_memory_counts;
  if (typeof get === "function") {
    try {
      return get.call(storage, memory_id);
    } catch {
      return [-1, -1];
    }
  }
  try {
    const c = _storageDb(storage, "memory");
    if (!c) return [-1, -1];
    const row = c.execute("SELECT failure_count, success_count FROM memory_entries WHERE id=?", [memory_id])
      .fetchone();
    if (!row) return [-1, -1];
    return [
      Math.trunc(Number(row["failure_count"] ?? 0) || 0),
      Math.trunc(Number(row["success_count"] ?? 0) || 0),
    ];
  } catch {
    return [-1, -1];
  }
}

function _set_quarantine(storage: unknown, memory_id: string, until_ts: number): boolean {
  const setQ = (storage as { set_memory_quarantine?: (id: string, until: number) => boolean }).set_memory_quarantine;
  if (typeof setQ === "function") {
    try {
      return setQ.call(storage, memory_id, until_ts);
    } catch {
      return false;
    }
  }
  try {
    const c = _storageDb(storage, "memory");
    if (!c) return false;
    const row = c.execute("SELECT id FROM memory_entries WHERE id=?", [memory_id]).fetchone();
    if (!row) return false;
    const now = Date.now() / 1000;
    c.execute("UPDATE memory_entries SET quarantine_until=?, updated_at=? WHERE id=?", [
      Number(until_ts),
      now,
      memory_id,
    ]);
    c.commit();
    return true;
  } catch {
    return false;
  }
}

function attribute_success(storage: unknown, memory_id: string): void {
  try {
    _increment_success(storage, memory_id, 1);
  } catch {
    // fail-open
  }
}

function attribute_failure(storage: unknown, memory_id: string): void {
  try {
    const fails = _increment_failure(storage, memory_id, 1);
    if (fails < 0) return;
    if (fails >= QUARANTINE_FAIL_THRESHOLD) {
      const [fc] = _get_counts(storage, memory_id);
      if (fc >= QUARANTINE_FAIL_THRESHOLD) {
        const until = Date.now() / 1000 + QUARANTINE_SECONDS;
        _set_quarantine(storage, memory_id, until);
      }
    }
  } catch {
    // fail-open
  }
}

function _outcome_success(outcome: string): boolean {
  const o = String(outcome ?? "").trim();
  if (!o || _is_transient_outcome(o)) return false;
  if (o === "completed" || o === "partial") return true;
  return false;
}

function _outcome_failure(outcome: string): boolean {
  const o = String(outcome ?? "").trim();
  if (!o || _is_transient_outcome(o)) return false;
  return o === "failed";
}

/** Attribute last injected memories for this session to turn success/failure (fail-open). */
export function attribute_turn_outcome(
  storage: unknown,
  session_id: string,
  outcome: string,
): void {
  try {
    const sid = String(session_id ?? "").trim();
    if (!sid || !storage) return;
    if (_is_transient_outcome(outcome)) return;
    const ids = take_injected(sid);
    if (!ids.length) return;
    const success = _outcome_success(outcome);
    const failure = _outcome_failure(outcome);
    if (!success && !failure) return;
    for (const mid of ids) {
      if (success) attribute_success(storage, mid);
      else if (failure) attribute_failure(storage, mid);
    }
  } catch {
    // fail-open
  }
}

/** Simplified correction path: user pushback counts against injected memories. */
export function apply_evidence_or_correction(
  storage: unknown,
  session_id: string,
  user_text: string,
): void {
  try {
    const sid = String(session_id ?? "").trim();
    const text = String(user_text ?? "").trim();
    if (!sid || !text || !storage) return;
    if (!CORRECTION_PATTERNS.some((re) => re.test(text))) return;
    const ids = take_injected(sid);
    if (!ids.length) {
      const pending = _injectedBySession.get(sid);
      if (pending && pending.size) {
        for (const mid of pending) attribute_failure(storage, mid);
        _injectedBySession.delete(sid);
      }
      return;
    }
    for (const mid of ids) attribute_failure(storage, mid);
  } catch {
    // fail-open
  }
}