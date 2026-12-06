/**
 * prompt_cache_stability.ts — M4：System Prompt 零漂移（MiMo-Code PR #2840 / #2689 实证）。
 *
 *   1. Skill 目录迁出 System Prompt：TOOLS 层只放静态占位；目录以 `<system-reminder>`（skillReminder）
 *      增量下发 —— 只在新 Skill 安装/启用、或首次触发匹配时，附到「当轮」用户消息末尾。
 *      已下发的提醒按载体消息的原文哈希记账（SessionPrefixSnapshot），后续每轮在同一位置
 *      原样重放 → 历史前缀逐字节不变，Anthropic / DeepSeek / OpenAI 的 Cached Token 最大化命中。
 *      载体被压缩掉时自愈：对应条目视为未下发，下一轮重新提醒。
 *   2. Memory 静态路径占位：System Prompt 只放固定目录约定；按需召回的记忆带时间戳沉降到
 *      最新用户消息后的 `<system-reminder>`（仅作用于本次请求，不写历史）。
 */
import * as crypto from "node:crypto";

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
