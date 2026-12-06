/**
 * trajectory.ts — 统一运行轨迹（`ovolve-trajectory` v1）。
 *
 * 背景：一次 run 的"阶段耗时 / 每阶段 input+cacheRead / 压缩次数 / 门禁轮次"
 * 此前分散在四处——telemetry span（按天 JSONL）、token_analytics（进程内）、
 * transcript.jsonl（会话）、model_io.jsonl（审计）——没有一份文件能回答
 * "这个 goal 到底跑了什么、花了多少"。本模块把它们聚合成**按 run 一个 JSONL**：
 *
 *   <dir>/<run_id>.jsonl        每行一个事件，追加写，同步 fs（同 telemetry）
 *
 * 事件固定 8 类（事件名对齐 AutoClaw trajectory，语义通用）：
 *   run.started / trace.metadata / context.compiled / tool.call /
 *   model.completed / context.compacted / verify.gate / run.ended
 *
 * 纪律（继承 telemetry.ts）：
 *   · 本地优先、零上报：只落盘，不发网络。
 *   · fail-open：每个方法吞掉自己的异常——能打断回合的轨迹比没有轨迹更糟。
 *   · 脱敏：字符串值里形如 `token/key/secret/password/authorization=<值>` 的片段
 *     与 `Bearer xxx` 一律替换为 `<redacted>`；键名命中敏感词的字符串值整值脱敏；
 *     单值截断到 MAX_VALUE_CHARS，嵌套深度超过 MAX_DEPTH 的以 `[truncated]` 截断。
 *   · 有界：单文件 MAX_FILE_BYTES 封顶（超出只追加一条 `trajectory.truncated`
 *     标记后停止写入）；目录按 TRAJECTORY_RETENTION_DAYS 清理。
 *
 * 开关：`OVOLVE_TRAJECTORY_OFF=1` 关闭；`OVOLVE_TRAJECTORY_DIR` 覆盖目录；
 * `OVOLVE_GIT_SHA` 提供构建指纹（缺省 "unknown"，不调用 git）。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { homeDir } from "./user_dirs.js";

export const TRAJECTORY_SCHEMA = "ovolve-trajectory";
export const TRAJECTORY_SCHEMA_VERSION = 1;
export const TRAJECTORY_RETENTION_DAYS = 14;
export const TRAJECTORY_DIR_ENV = "OVOLVE_TRAJECTORY_DIR";
export const TRAJECTORY_OFF_ENV = "OVOLVE_TRAJECTORY_OFF";
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_VALUE_CHARS = 2000;
export const MAX_DEPTH = 4;
export const MAX_COLLECTION_ITEMS = 200;

export type RunKind = "goal" | "turn" | "probe" | "dream" | "distill" | "custom";

export type TrajectoryEventName =
  | "run.started"
  | "trace.metadata"
  | "context.compiled"
  | "tool.call"
  | "model.completed"
  | "context.compacted"
  | "memory.reconciled"
  | "verify.gate"
  | "critic.review"
  | "run.ended";

export const TRAJECTORY_EVENTS: readonly TrajectoryEventName[] = [
  "run.started",
  "trace.metadata",
  "context.compiled",
  "tool.call",
  "model.completed",
  "context.compacted",
  "memory.reconciled",
  "verify.gate",
  "critic.review",
  "run.ended",
];

export interface TrajectoryEvent {
  ts: string;
  seq: number;
  event: string;
  run_id: string;
  kind: RunKind;
  [key: string]: unknown;
}

export interface TrajectoryOpenOptions {
  run_id: string;
  kind: RunKind;
  session_id?: string;
  goal_id?: string;
  turn_id?: string | number;
  workspace?: string;
  /** Optional session/job title (e.g. "Auto Dream" / "Auto Distill"). */
  title?: string;
  /** Marks background maintenance sessions so distill/UI filters can distinguish them. */
  system_session?: boolean;
  /** 关键配置快照：步数上限 / 压缩阈值 / 并发上限等，写进 trace.metadata.harness.config。 */
  config?: Record<string, unknown>;
  /** 测试用：覆盖目录与单文件上限。 */
  directory?: string;
  max_file_bytes?: number;
}

function _env_flag(name: string): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === null) return false;
  const v = String(raw).trim().toLowerCase();
  return v !== "" && v !== "0" && v !== "false" && v !== "no" && v !== "off";
}

/** 默认目录：与 telemetry 同根（`<home>/trajectory`），环境变量可覆盖。 */
export function default_trajectory_dir(): string {
  const override = process.env[TRAJECTORY_DIR_ENV];
  if (override) {
    return override;
  }
  return path.join(homeDir(), "trajectory");
}

export function trajectory_enabled(): boolean {
  return !_env_flag(TRAJECTORY_OFF_ENV);
}

const _REDACT_RE =
  /\b(token|api[_-]?key|secret|password|passwd|authorization|cookie)\b(\s*["']?\s*[:=]\s*["']?)((?:Bearer\s+)?[^\s"',}\]\)]+)/gi;
const _BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/g;
/**
 * 敏感键名：只认**以** token（单数）/ api_key / secret / password / authorization /
 * cookie / credential 结尾的键。`tokens_used`、`input_tokens`、`token_count` 这类
 * 计量字段不以这些词结尾，必须放行——否则轨迹里的用量全是 <redacted>。
 */
const _SENSITIVE_KEY_RE = /(^|[_-])(api[_-]?key|secret|passw(?:or)?d|authorization|cookie|credential)$|(^|[_-])token$/i;

/** 单个字符串的脱敏：先 Bearer 形态，再键值对形态（值可含 `Bearer <redacted>` 整体）。 */
export function redact_text(text: string): string {
  if (typeof text !== "string" || text.length === 0) {
    return text;
  }
  let out = text.replace(_BEARER_RE, "Bearer <redacted>");
  out = out.replace(_REDACT_RE, (_m, key: string, sep: string) => `${key}${sep}<redacted>`);
  return out;
}

/**
 * Replace inline `data:` URLs with a compact summary tag, leaving file paths
 * and http(s) URLs untouched so inline media never explodes trajectory JSONL.
 */
export function summarize_data_url(url: string, mime?: string, filename?: string): string {
  if (typeof url !== "string" || !url.startsWith("data:")) {
    return url;
  }
  let resolvedMime = mime?.trim() || "";
  if (!resolvedMime) {
    const m = /^data:([^;,]+)/i.exec(url);
    resolvedMime = m ? m[1] : "application/octet-stream";
  }
  const suffix = filename ? `:${filename}` : "";
  return `[data-url:${resolvedMime}${suffix}]`;
}

/**
 * 递归清洗事件数据：脱敏 + 截断 + 去函数/循环。
 * 深度与集合长度都有上限，避免把整段对话或整棵 AST 写进轨迹。
 */
export function sanitize_value(value: unknown, depth: number = 0): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    if (value.startsWith("data:")) {
      return summarize_data_url(value);
    }
    const red = redact_text(value);
    return red.length > MAX_VALUE_CHARS ? `${red.slice(0, MAX_VALUE_CHARS)}…[truncated]` : red;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "bigint") {
    return Number(value);
  }
  if (typeof value === "function") {
    return "[function]";
  }
  if (depth >= MAX_DEPTH) {
    return "[truncated]";
  }
  if (Array.isArray(value)) {
    return value.slice(0, MAX_COLLECTION_ITEMS).map((item) => sanitize_value(item, depth + 1));
  }
  if (typeof value === "object") {
    if (value instanceof Error) {
      return { name: value.name, message: redact_text(String(value.message || "")).slice(0, MAX_VALUE_CHARS) };
    }
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>).slice(0, MAX_COLLECTION_ITEMS);
    for (const [k, v] of entries) {
      if (_SENSITIVE_KEY_RE.test(k) && (typeof v === "string" || typeof v === "number")) {
        out[k] = "<redacted>";
      } else {
        out[k] = sanitize_value(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

/** 文件名安全化：run_id 可能含 `:`（session:turn）与路径分隔符。 */
export function safe_run_id(run_id: string): string {
  const cleaned = String(run_id || "").replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 120);
  return cleaned || "run";
}

let _PKG_VERSION_CACHE = "";
function _package_version(): string {
  if (_PKG_VERSION_CACHE) {
    return _PKG_VERSION_CACHE;
  }
  try {
    const pkg = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");
    const parsed = JSON.parse(fs.readFileSync(pkg, "utf8"));
    _PKG_VERSION_CACHE = String((parsed as Record<string, unknown>).version || "unknown");
  } catch {
    _PKG_VERSION_CACHE = "unknown";
  }
  return _PKG_VERSION_CACHE;
}

/**
 * `trace.metadata.harness`：谁在跑、什么版本、什么配置。
 * 对齐 AutoClaw 的 harness 块（type/name/version/gitSha/os/runtime），
 * `invocation` 不记录（含端口/令牌），配置快照经 sanitize。
 */
export function harness_snapshot(config?: Record<string, unknown>): Record<string, unknown> {
  return {
    type: "ovolve",
    name: "Ovolve Agent",
    version: _package_version(),
    gitSha: process.env.OVOLVE_GIT_SHA || "unknown",
    os: { platform: process.platform, arch: process.arch, release: os.release() },
    runtime: { node: process.version },
    config: sanitize_value(config ?? {}),
  };
}

/** 按保留期清理轨迹目录；只删 `.jsonl`，每个异常自吞。 */
export function prune_trajectory_dir(directory: string, days: number = TRAJECTORY_RETENTION_DAYS): number {
  try {
    if (!fs.existsSync(directory)) {
      return 0;
    }
    const cutoff = Date.now() - Math.max(0, days) * 86400 * 1000;
    let removed = 0;
    for (const name of fs.readdirSync(directory).slice(0, 2000)) {
      if (!name.endsWith(".jsonl")) continue;
      const full = path.join(directory, name);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs < cutoff) {
          fs.unlinkSync(full);
          removed += 1;
        }
      } catch {
        // pass — 单个文件清不掉不影响其余
      }
    }
    return removed;
  } catch {
    return 0;
  }
}

export class TrajectoryWriter {
  readonly run_id: string;
  readonly kind: RunKind;
  readonly path: string;
  readonly session_id: string;
  readonly goal_id: string;
  private _seq: number = 0;
  private _bytes: number = 0;
  private _ended: boolean = false;
  private _truncated: boolean = false;
  private _started_ms: number = Date.now();
  private _max_file_bytes: number;

  constructor(opts: TrajectoryOpenOptions) {
    this.run_id = safe_run_id(opts.run_id);
    this.kind = opts.kind;
    this.session_id = String(opts.session_id ?? "");
    this.goal_id = String(opts.goal_id ?? "");
    this._max_file_bytes = opts.max_file_bytes != null && opts.max_file_bytes > 0 ? opts.max_file_bytes : MAX_FILE_BYTES;
    const dir = opts.directory ?? default_trajectory_dir();
    fs.mkdirSync(dir, { recursive: true });
    this.path = path.join(dir, `${this.run_id}.jsonl`);
    prune_trajectory_dir(dir);
    this.emit("run.started", {
      session_id: this.session_id || undefined,
      goal_id: this.goal_id || undefined,
      turn_id: opts.turn_id,
      workspace: opts.workspace,
      title: opts.title || undefined,
      system_session: opts.system_session === true ? true : undefined,
    });
    this.emit("trace.metadata", {
      schema: TRAJECTORY_SCHEMA,
      schemaVersion: TRAJECTORY_SCHEMA_VERSION,
      harness: harness_snapshot(opts.config),
    });
  }

  get ended(): boolean {
    return this._ended;
  }

  get count(): number {
    return this._seq;
  }

  /** 追加一个事件。`run.ended` 之后除它自身外的事件一律丢弃。 */
  emit(event: TrajectoryEventName | string, data: Record<string, unknown> = {}): void {
    if (this._ended && event !== "run.ended") {
      return;
    }
    try {
      const record: TrajectoryEvent = {
        ts: new Date().toISOString(),
        seq: this._seq++,
        event,
        run_id: this.run_id,
        kind: this.kind,
        ...(sanitize_value(data) as Record<string, unknown>),
      };
      const line = `${JSON.stringify(record)}\n`;
      const lineBytes = Buffer.byteLength(line);
      if (this._bytes + lineBytes > this._max_file_bytes) {
        if (!this._truncated) {
          this._truncated = true;
          const marker = `${JSON.stringify({
            ts: new Date().toISOString(),
            seq: this._seq++,
            event: "trajectory.truncated",
            run_id: this.run_id,
            kind: this.kind,
            reason: "max_file_bytes",
          })}\n`;
          fs.appendFileSync(this.path, marker);
          this._bytes += Buffer.byteLength(marker);
        }
        return;
      }
      fs.appendFileSync(this.path, line);
      this._bytes += lineBytes;
    } catch {
      // fail-open：轨迹写不进去不能影响回合
    }
  }

  /** 收尾：写一次 `run.ended`（含总耗时），之后的 end() 与 emit() 均为空操作。 */
  end(summary: Record<string, unknown> = {}): void {
    if (this._ended) {
      return;
    }
    this._ended = true;
    this.emit("run.ended", {
      duration_ms: Date.now() - this._started_ms,
      events: this._seq,
      ...summary,
    });
  }
}

/**
 * 打开一个 run 的轨迹。关闭态或任何异常都返回 null，调用方按"可空"处理，
 * 永远不因为轨迹失败影响主流程。
 */
export function open_trajectory(opts: TrajectoryOpenOptions): TrajectoryWriter | null {
  if (!trajectory_enabled()) {
    return null;
  }
  try {
    return new TrajectoryWriter(opts);
  } catch (exc: any) {
    console.log(`[trajectory] open failed: ${exc?.message ?? exc}`);
    return null;
  }
}

/** 读回一个 run 的全部事件（容错：跳过空行与坏行）。 */
export function read_trajectory(run_id: string, directory?: string): TrajectoryEvent[] {
  const dir = directory ?? default_trajectory_dir();
  const full = path.join(dir, `${safe_run_id(run_id)}.jsonl`);
  const out: TrajectoryEvent[] = [];
  try {
    if (!fs.existsSync(full)) {
      return out;
    }
    for (const line of fs.readFileSync(full, "utf8").split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        out.push(JSON.parse(trimmed) as TrajectoryEvent);
      } catch {
        // 坏行（如进程被杀时的半行）直接跳过
      }
    }
  } catch {
    return out;
  }
  return out;
}

/** 列出目录里的轨迹文件（按 mtime 倒序，最多 limit 条）。 */
export function list_trajectories(directory?: string, limit: number = 100): Array<{ run_id: string; path: string; size: number; mtime_ms: number }> {
  const dir = directory ?? default_trajectory_dir();
  const out: Array<{ run_id: string; path: string; size: number; mtime_ms: number }> = [];
  try {
    if (!fs.existsSync(dir)) {
      return out;
    }
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".jsonl")) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        out.push({ run_id: name.slice(0, -".jsonl".length), path: full, size: st.size, mtime_ms: st.mtimeMs });
      } catch {
        // pass
      }
    }
    out.sort((a, b) => b.mtime_ms - a.mtime_ms);
  } catch {
    return out;
  }
  return out.slice(0, Math.max(0, limit));
}

// ── Message & run-ledger serialization helpers (for Distill / Gates) ────────

/** Serialize a message part without mutating the original, summarizing inline `data:` URLs. */
export function serialize_trajectory_part(part: Record<string, unknown>): Record<string, unknown> {
  if (!part || typeof part !== "object") return {};
  if (part.type === "file" && typeof part.url === "string") {
    return {
      ...part,
      url: summarize_data_url(
        part.url,
        typeof part.mime === "string" ? part.mime : undefined,
        typeof part.filename === "string" ? part.filename : undefined,
      ),
    };
  }
  if (part.type === "tool" && part.state && typeof part.state === "object") {
    const state = part.state as Record<string, unknown>;
    if (Array.isArray(state.attachments) && state.attachments.length > 0) {
      return {
        ...part,
        state: {
          ...state,
          attachments: state.attachments.map((att) =>
            att && typeof att === "object" ? serialize_trajectory_part(att as Record<string, unknown>) : att,
          ),
        },
      };
    }
  }
  return { ...part };
}

/** Serialize session messages for wire/distill replay while preserving metadata fields. */
export function serialize_trajectory_messages(
  msgs: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return msgs.map((msg) => {
    const info =
      msg.info && typeof msg.info === "object" ? (msg.info as Record<string, unknown>) : msg;
    const rawParts = Array.isArray(msg.parts) ? msg.parts : [];
    const time = info.time && typeof info.time === "object" ? (info.time as Record<string, unknown>) : null;
    const created = time?.created ?? info.created ?? msg.created;
    const out: Record<string, unknown> = { ...info };
    if (created !== undefined) out.created = created;
    if (Array.isArray(msg.parts)) {
      out.parts = rawParts.map((p) =>
        p && typeof p === "object" ? serialize_trajectory_part(p as Record<string, unknown>) : p,
      );
    }
    return out;
  });
}

/** Stringify an assistant/session error blob into a readable ledger string. */
export function session_error_text(error: unknown): string | undefined {
  if (!error) return undefined;
  if (typeof error === "string") return redact_text(error);
  if (typeof error === "object" && "message" in error && typeof (error as { message?: unknown }).message === "string") {
    return redact_text((error as { message: string }).message);
  }
  try {
    return redact_text(JSON.stringify(error));
  } catch {
    return String(error);
  }
}

/** Concatenate non-synthetic, non-ignored user text parts. */
export function extract_visible_user_text(parts: Array<Record<string, unknown>>): string {
  return parts
    .filter((p) => p && p.type === "text" && !p.synthetic && !p.ignored && typeof p.text === "string")
    .map((p) => String(p.text))
    .join("\n");
}

/** Extract last non-synthetic assistant text, or stringified structured output if present. */
export function extract_assistant_final_text(
  message: Record<string, unknown>,
  parts: Array<Record<string, unknown>> = [],
): string | undefined {
  if (message.structured !== undefined) {
    return JSON.stringify(message.structured);
  }
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    if (p && p.type === "text" && !p.synthetic && typeof p.text === "string") {
      return p.text;
    }
  }
  return typeof message.content === "string" ? message.content : undefined;
}

export interface TrajectoryRunSummary {
  run_id: string;
  kind: string;
  title: string;
  system_session: boolean;
  session_id: string;
  goal_id: string;
  started_at: string;
  ended_at: string;
  duration_ms: number;
  tool_calls: number;
  failed_tools: string[];
  compactions: number;
  verify_gates: number;
  critic_verdicts: string[];
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  ok: boolean | null;
  error: string;
}

/** Fold raw JSONL trajectory events into a compact run ledger record for Distill & gates. */
export function summarize_trajectory_run(events: TrajectoryEvent[]): TrajectoryRunSummary {
  const first = events[0];
  const last = events[events.length - 1];
  const started = events.find((e) => e.event === "run.started");
  const ended = events.find((e) => e.event === "run.ended");

  let tool_calls = 0;
  const failed_tools: string[] = [];
  let compactions = 0;
  let verify_gates = 0;
  const critic_verdicts: string[] = [];
  let input_tokens = 0;
  let output_tokens = 0;
  let cache_read_tokens = 0;

  for (const ev of events) {
    if (ev.event === "tool.call") {
      tool_calls += 1;
      if (ev.ok === false) {
        const name = String(ev.name || ev.tool || "unknown");
        if (!failed_tools.includes(name)) failed_tools.push(name);
      }
    } else if (ev.event === "context.compacted") {
      compactions += 1;
    } else if (ev.event === "verify.gate") {
      verify_gates += 1;
    } else if (ev.event === "critic.review" && typeof ev.verdict === "string") {
      critic_verdicts.push(ev.verdict);
    } else if (ev.event === "model.completed") {
      input_tokens += Number(ev.input_tokens ?? ev.prompt_tokens ?? 0) || 0;
      output_tokens += Number(ev.output_tokens ?? ev.completion_tokens ?? 0) || 0;
      cache_read_tokens += Number(ev.cache_read_tokens ?? ev.cached_tokens ?? 0) || 0;
    }
  }

  return {
    run_id: String(first?.run_id ?? ""),
    kind: String(first?.kind ?? "custom"),
    title: String(started?.title ?? ""),
    system_session: Boolean(started?.system_session),
    session_id: String(started?.session_id ?? ""),
    goal_id: String(started?.goal_id ?? ""),
    started_at: String(started?.ts ?? first?.ts ?? ""),
    ended_at: String(ended?.ts ?? last?.ts ?? ""),
    duration_ms: Number(ended?.duration_ms ?? 0) || 0,
    tool_calls,
    failed_tools,
    compactions,
    verify_gates,
    critic_verdicts,
    input_tokens,
    output_tokens,
    cache_read_tokens,
    ok: typeof ended?.ok === "boolean" ? ended.ok : null,
    error: ended?.error ? (session_error_text(ended.error) ?? "") : "",
  };
}
