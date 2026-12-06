/**
 * prompt_cache_stability.ts — System Prompt cache stability and incremental reminders.
 *
 *   1. Skill catalog outside System Prompt: TOOLS keeps a static placeholder; deltas are
 *      delivered as `<system-reminder>` on the latest user message and tracked per carrier
 *      message hash (`SessionPrefixSnapshot`) so historical prefixes stay byte-identical
 *      and self-heal after compaction drops old carriers.
 *   2. Static memory path convention: System Prompt carries only static path placeholders
 *      (with host absolute paths normalized); per-turn recalled memories ride on the latest
 *      user message as a dated `<system-reminder>`.
 */
import * as crypto from "node:crypto";
import * as os from "node:os";
import * as path from "node:path";

export const REMINDER_OPEN = "<system-reminder>";
export const REMINDER_CLOSE = "</system-reminder>";

export const SKILL_CATALOG_PLACEHOLDER =
  "## 技能目录\n" +
  "可用技能目录不内联在系统提示中：会话内以 <system-reminder> 增量下发（新安装/启用或首次匹配时），只含元数据。" +
  "当某个技能与用户任务相关时，用 `skill_load` 加载它的完整说明后再执行——不要凭一行描述就动手。";

export const MEMORY_PATH_PLACEHOLDER =
  "## 记忆位置（静态约定）\n" +
  "- 工作区记忆：<workspace>/.ovolve/memory/ 与 MEMORY.md\n" +
  "- 用户画像：~/.ovolve/USER.md\n" +
  "本轮按需召回的记忆条目会带时间戳出现在最新用户消息之后的 <system-reminder> 中；以其为准，过期内容以当前代码为准。";

export const SKILL_CATALOG_REMINDER_ENV = "OVOLVE_SKILL_CATALOG_REMINDER";

/** Default ON. Set env to 0/false/off to keep the full skill catalogue inline in TOOLS. */
export function skill_catalog_reminder_enabled(): boolean {
  const v = String(process.env[SKILL_CATALOG_REMINDER_ENV] ?? "1").trim().toLowerCase();
  return !(v === "0" || v === "false" || v === "off" || v === "no");
}

function _hash(s: string): string {
  return crypto.createHash("sha256").update(s, "utf-8").digest("hex").slice(0, 20);
}

/** 从 render_available_skills_prompt 的输出里拆出逐技能条目（`- name: desc` / `- **name**` 等）。 */
export function parse_catalog_entries(block: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!block) return out;
  const lines = block.split(/\r?\n/);
  let current: string | null = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    const m = /^\s*[-*]\s+(?:\*\*|`)?([A-Za-z0-9_.:\-一-龥/]+)(?:\*\*|`)?\s*[:：—-]?/.exec(line);
    if (m && /^\s*[-*]\s/.test(line)) {
      current = m[1].replace(/[:：]+$/, "");
      out.set(current, line.trim());
    } else if (current && /^\s{2,}\S/.test(line)) {
      out.set(current, `${out.get(current)}\n${line}`);
    } else if (!line.trim()) {
      current = null;
    }
  }
  return out;
}

export function build_skill_reminder(
  added: Array<[string, string]>,
  removed: string[] = [],
  guidance = "",
): string {
  const parts: string[] = [];
  if (added.length) {
    parts.push("可用技能目录更新（新增/变更）：\n" + added.map(([, line]) => line).join("\n"));
  }
  if (removed.length) {
    parts.push(`以下技能已停用，不要再调用：${removed.join("、")}`);
  }
  if (guidance) parts.push(guidance.trim());
  if (!parts.length) return "";
  return `${REMINDER_OPEN}\n${parts.join("\n\n")}\n${REMINDER_CLOSE}`;
}

export function build_memory_reminder(sections: string[], at: Date = new Date()): string {
  const body = sections.map((s) => s.trim()).filter(Boolean);
  if (!body.length) return "";
  return `${REMINDER_OPEN}\n[按需召回 @ ${at.toISOString()}]\n\n${body.join("\n\n")}\n${REMINDER_CLOSE}`;
}

function _escape_regex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function _replace_path_prefix(text: string, absRoot: string, placeholder: string): string {
  const trimmed = absRoot.trim().replace(/[\\/]+$/, "");
  if (!trimmed || trimmed === "/" || /^[A-Za-z]:$/.test(trimmed)) return text;
  const variants = new Set<string>([
    trimmed,
    trimmed.replace(/\\/g, "/"),
    trimmed.replace(/\//g, "\\"),
  ]);
  const isWin = process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(trimmed);
  let out = text;
  for (const v of variants) {
    if (!v) continue;
    const re = new RegExp(_escape_regex(v) + "(?=$|[\\\\/\\s\"'`\\)\\],:;])", isWin ? "gi" : "g");
    out = out.replace(re, placeholder);
  }
  return out;
}

/**
 * Normalize machine-specific absolute workspace and home directory paths into
 * cache-stable placeholders (`<workspace>` and `~`) so cached prompt prefixes
 * do not drift across worktrees or user profiles.
 */
export function sanitize_prompt_paths(
  text: string,
  opts: { workspace?: string | null; homeDir?: string | null } = {},
): string {
  if (!text) return text;
  let out = text;
  const ws = opts.workspace ? path.resolve(opts.workspace) : "";
  const home = opts.homeDir !== undefined ? (opts.homeDir || "") : os.homedir();
  // Replace the longer/more specific prefix first (workspace is often inside home).
  const pairs: Array<[string, string]> = [];
  if (ws) pairs.push([ws, "<workspace>"]);
  if (home) pairs.push([path.resolve(home), "~"]);
  pairs.sort((a, b) => b[0].length - a[0].length);
  for (const [root, placeholder] of pairs) {
    out = _replace_path_prefix(out, root, placeholder);
  }
  return out;
}

function _xml_escape(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function _relative_posix(filePath: string, workspace?: string | null): string {
  const raw = String(filePath || "").trim();
  if (!raw) return "";
  if (workspace) {
    const ws = path.resolve(workspace);
    const abs = path.isAbsolute(raw) ? raw : path.resolve(ws, raw);
    const rel = path.relative(ws, abs);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.replaceAll("\\", "/");
    }
  }
  return sanitize_prompt_paths(raw, { workspace }).replaceAll("\\", "/");
}

/**
 * Build a compact `<files-touched>` manifest for post-compaction summaries so
 * subsequent turns know which files were read or modified without leaking raw paths.
 */
export function build_files_touched_manifest(
  readFiles: Iterable<string>,
  modifiedFiles: Iterable<string>,
  opts: { workspace?: string | null; limit?: number } = {},
): string {
  const limit = Math.max(1, opts.limit ?? 10);
  const touched = new Map<string, string[]>();
  const add = (file: string, action: string) => {
    const rel = _relative_posix(file, opts.workspace);
    if (!rel) return;
    const events = touched.get(rel) ?? [];
    if (events[events.length - 1] !== action) events.push(action);
    touched.delete(rel);
    touched.set(rel, events);
  };
  for (const f of readFiles) add(f, "read");
  for (const f of modifiedFiles) add(f, "edited");
  const items = Array.from(touched.entries()).slice(-limit);
  if (!items.length) return "";
  return [
    "<files-touched>",
    "These files were read or edited earlier in this session; re-read before editing if needed.",
    ...items.map(([file, events]) => `- ${_xml_escape(file)} (${events.join(", then ")})`),
    "</files-touched>",
  ].join("\n");
}

function _content_text(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const texts = content.filter((p: any) => p && p.type === "text").map((p: any) => String(p.text ?? ""));
    return texts.join("\n");
  }
  return null;
}

function _append(msg: Record<string, any>, text: string): void {
  if (typeof msg.content === "string") {
    msg.content = `${msg.content}\n\n${text}`;
  } else if (Array.isArray(msg.content)) {
    msg.content = [...msg.content, { type: "text", text }];
  } else {
    msg.content = text;
  }
}

interface Carrier {
  text: string;
  entries: Map<string, string>; // name -> entry line hash
}

/**
 * 每个会话一份：记录哪些技能条目已经通过哪条用户消息下发。
 */
export class SessionPrefixSnapshot {
  private carriers = new Map<string, Carrier>();

  get size(): number {
    return this.carriers.size;
  }

  /**
   * Drop carriers whose user messages were removed during compaction (or clear
   * all carriers when `survivingMessages` is omitted) so the next turn re-emits
   * the current catalog cleanly without stale prefix assumptions.
   */
  pruneAfterCompaction(survivingMessages?: Array<Record<string, any>>): number {
    if (!survivingMessages) {
      const removed = this.carriers.size;
      this.carriers.clear();
      return removed;
    }
    const present = new Set<string>();
    for (const m of survivingMessages) {
      if (m?.role !== "user") continue;
      const text = _content_text(m.content);
      if (text === null) continue;
      present.add(_hash(this._strip(text)));
    }
    let dropped = 0;
    for (const k of [...this.carriers.keys()]) {
      if (!present.has(k)) {
        this.carriers.delete(k);
        dropped += 1;
      }
    }
    return dropped;
  }

  /**
   * 在本轮消息上：① 原样重放历史载体上的提醒；② 计算目录增量并附到最后一条用户消息。
   * 返回本轮新注入的提醒文本（无增量时为 ""）。
   */
  apply(messages: Array<Record<string, any>>, catalog: Map<string, string>, guidance = ""): string {
    const present = new Set<string>();
    let lastUserIdx = -1;
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (m?.role !== "user") continue;
      lastUserIdx = i;
      const text = _content_text(m.content);
      if (text === null) continue;
      // 已经带着提醒（同一轮内重复调用）→ 用剥离后的原文算键
      const key = _hash(this._strip(text));
      const carrier = this.carriers.get(key);
      if (carrier) {
        present.add(key);
        if (!text.includes(carrier.text)) _append(m, carrier.text);
      }
    }
    // 载体已被压缩/截断掉的提醒：作废，让对应条目下一次重新下发
    for (const k of [...this.carriers.keys()]) {
      if (!present.has(k)) this.carriers.delete(k);
    }

    const announced = new Map<string, string>();
    for (const c of this.carriers.values()) for (const [n, h] of c.entries) announced.set(n, h);

    const added: Array<[string, string]> = [];
    const entries = new Map<string, string>();
    for (const [name, line] of catalog) {
      const h = _hash(line);
      if (announced.get(name) !== h) {
        added.push([name, line]);
      }
      entries.set(name, h);
    }
    const removed = [...announced.keys()].filter((n) => !catalog.has(n));
    const reminder = build_skill_reminder(added, removed, guidance);
    if (!reminder || lastUserIdx < 0) return "";

    const last = messages[lastUserIdx];
    const original = _content_text(last.content);
    if (original === null) return "";
    const key = _hash(this._strip(original));
    // 本载体只记录本次真正下发的条目（含移除标记：从 announced 里删掉）
    const carried = new Map<string, string>();
    for (const [name] of added) carried.set(name, entries.get(name)!);
    for (const n of removed) {
      for (const c of this.carriers.values()) c.entries.delete(n);
    }
    const prev = this.carriers.get(key);
    const text = prev ? `${prev.text}\n${reminder}` : reminder;
    this.carriers.set(key, { text, entries: new Map([...(prev?.entries ?? []), ...carried]) });
    _append(last, reminder);
    return reminder;
  }

  private _strip(text: string): string {
    // 去掉所有已附加的提醒块，得到载体原文
    const idx = text.indexOf(`\n\n${REMINDER_OPEN}`);
    return idx >= 0 ? text.slice(0, idx) : text;
  }
}

/** 记忆提醒只附在本次请求的最后一条用户消息上（请求副本语义，不入历史）。 */
export function attach_memory_reminder(messages: Array<Record<string, any>>, reminder: string): boolean {
  if (!reminder) return false;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      _append(messages[i], reminder);
      return true;
    }
  }
  return false;
}
