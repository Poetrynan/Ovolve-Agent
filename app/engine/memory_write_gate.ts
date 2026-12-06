/**
 * memory_write_gate.ts — M4：记忆写入防并发只读锁（`memory.disable_write`，对齐 MiMo-Code write-gate.ts）。
 *
 * 多分支 / Subagent 并行评估、只读审计模式或用户显式锁定记忆库时下发运行时只读开关。
 * 开启后，memory_condenser 与记忆抽取管线返回「可审计的只读跳过状态」而不是抛异常，
 * 防止竞态写坏主记忆库。
 *
 * 生效来源（任一为真即锁定）：
 *   - 运行时 set_memory_write_disabled(true, reason)（可叠加多个持有者，按 holder 计数）
 *   - 环境变量 OVOLVE_MEMORY_DISABLE_WRITE=1
 *   - config.json `memory.disable_write: true`（由 http_server 启动/设置热更新时注入）
 */

export const MEMORY_DISABLE_WRITE_ENV = "OVOLVE_MEMORY_DISABLE_WRITE";

const _holders = new Map<string, string>();
let _config_locked = false;
const _audit: Array<{ at: number; op: string; reason: string }> = [];
const AUDIT_CAP = 200;

export interface WriteGateSkip {
  status: "skipped";
  skipped: true;
  reason: "memory.disable_write";
  detail: string;
  op: string;
}

function _env_locked(): boolean {
  const v = String(process.env[MEMORY_DISABLE_WRITE_ENV] ?? "").trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

/** holder 用于并行持锁（如每个评估分支一把），全部释放才解锁。 */
export function set_memory_write_disabled(disabled: boolean, holder = "runtime", reason = ""): void {
  if (disabled) _holders.set(holder, reason || holder);
  else _holders.delete(holder);
}

export function set_memory_write_disabled_from_config(cfg: unknown): void {
  const mem = cfg && typeof cfg === "object" ? (cfg as Record<string, any>)["memory"] : null;
  _config_locked = Boolean(mem && typeof mem === "object" && mem["disable_write"]);
}

export function is_memory_write_disabled(): boolean {
  return _config_locked || _env_locked() || _holders.size > 0;
}

/** Positive accessor — business code should prefer this over the double-negative config field. */
export function is_memory_write_enabled(): boolean {
  return !is_memory_write_disabled();
}

export function lock_reasons(): string[] {
  const out: string[] = [];
  if (_config_locked) out.push("config:memory.disable_write");
  if (_env_locked()) out.push(`env:${MEMORY_DISABLE_WRITE_ENV}`);
  for (const [h, r] of _holders) out.push(`${h}:${r}`);
  return out;
}

/** 写前检查：锁定时返回可审计跳过状态并记一笔，否则 null。 */
export function check_memory_write(op: string): WriteGateSkip | null {
  if (!is_memory_write_disabled()) return null;
  const detail = lock_reasons().join(", ") || "memory.disable_write";
  _audit.push({ at: Date.now() / 1000, op, reason: detail });
  if (_audit.length > AUDIT_CAP) _audit.splice(0, _audit.length - AUDIT_CAP);
  return { status: "skipped", skipped: true, reason: "memory.disable_write", detail, op };
}

export function write_gate_audit(): ReadonlyArray<{ at: number; op: string; reason: string }> {
  return _audit.slice();
}

/** 在只读锁下运行一段并行工作（例如多分支评估），结束自动释放。 */
export async function with_memory_read_only<T>(holder: string, fn: () => Promise<T>, reason = "parallel_eval"): Promise<T> {
  set_memory_write_disabled(true, holder, reason);
  try {
    return await fn();
  } finally {
    set_memory_write_disabled(false, holder);
  }
}

export function _reset_write_gate(): void {
  _holders.clear();
  _config_locked = false;
  _audit.length = 0;
}
