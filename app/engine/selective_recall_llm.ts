/**
 * selective_recall_llm.ts — M2 的生产挑选器：用轻量模型从召回候选里挑。
 *
 * 与 `memory_layer` 分开的理由：`memory_layer` 是纯本地模块（不 import 任何 LLM），
 * 挑选器一旦写进去就形成 memory_layer → router 的模块环。这里只依赖一个
 * `chat(messages, maxTokens, temperature, system)` 回调，由装配层注入。
 *
 * Wiring: `set_selective_recall_picker` lives on memory_layer; http boot may inject
 * a utility-model picker via `make_selective_recall_picker`.
 *
 * 解析策略是"宁可无意见，不可误判"：
 * - 回复无法解析出 `keep` 数组 → 返回 `null`（= 没意见，调用方回退原候选）
 * - `keep` 里出现不存在的 id 会在 `apply_selection` 里被丢掉，这里不拦
 * - 返回空数组是**合法且有意义**的（模型明说这些都没用），不能当成解析失败
 */
import type {
  SelectiveRecallCandidate,
  SelectiveRecallPicker,
} from "./memory_layer.js";

export type SelectRecallChatFn = (
  messages: Array<Record<string, unknown>>,
  maxTokens: number,
  temperature: number,
  system?: string | null,
) => Promise<unknown>;

/**
 * 系统提示刻意写死三件事，因为小型 utility 模型最容易在这三处出错：
 * 1. 只能从给定清单里挑（否则会编 id）
 * 2. 只在真用得上时才挑（否则倾向少挑，把有用记忆也丢掉）
 * 3. 只输出 JSON（否则会附一段解释，解析变脆）
 */
export const SELECTIVE_RECALL_SYSTEM =
  "You are a memory relevance gate for a coding agent. " +
  "You receive the user's current request and a numbered list of recalled memories. " +
  "Select ONLY the memories that are genuinely useful for answering this request right now. " +
  "Rules: (1) You may only choose ids that appear in the list — never invent ids. " +
  "(2) Prefer keeping a memory you are unsure about over dropping one that matters; " +
  "the goal is to remove clearly-irrelevant noise, not to be aggressive. " +
  "(3) Items already relevant-but-stale, from another project, or about a different topic should be dropped. " +
  'Reply with a single JSON object and nothing else: {"keep":["<id>", "…"]}. ' +
  'If none are useful, reply {"keep":[]}.';

/** 每条候选的最大字符数。挑选是粗判，不需要看全文；截断能显著压低成本。 */
const CANDIDATE_SNIPPET_CHARS = 240;

export function build_selective_recall_prompt(
  query: string,
  candidates: SelectiveRecallCandidate[],
  maxKeep: number,
): string {
  const lines = candidates.map((c, i) => {
    const body = String(c.content ?? "").replace(/\s+/g, " ").slice(0, CANDIDATE_SNIPPET_CHARS);
    return `${i + 1}. id=${c.id} | type=${c.type || "fact"} | tier=${c.tier || "-"} | ${body}`;
  });
  return (
    `User request:\n${String(query ?? "").slice(0, 2000)}\n\n` +
    `Recalled memories (${candidates.length}):\n${lines.join("\n")}\n\n` +
    `Select at most ${Math.max(1, maxKeep)} ids. Reply with JSON only.`
  );
}

/** 从可能带 ```json 围栏或前后废话的回复里抠出第一个 JSON 对象。 */
function _first_json_object(text: string): any | null {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1].trim() : raw;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * 解析模型回复。
 *
 * 返回 `null` = 没意见（调用方回退原候选）；返回数组 = 明确意见（可为空数组）。
 * 这两种情况必须区分：把解析失败当成"全都不留"，会让一次格式抖动清空整个召回。
 */
export function parse_selective_recall_reply(reply: string): string[] | null {
  const obj = _first_json_object(reply);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;

  const raw = (obj as any).keep ?? (obj as any).ids;
  if (!Array.isArray(raw)) return null;

  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    const id = String(v ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * 组装成可直接交给 `set_selective_recall_picker` 的挑选器。
 *
 * 任何异常（无 chat、调用失败、解析失败）都返回 `null` 而不是抛出 ——
 * `memory_layer._maybe_select` 对 null 的处理是"回退原候选"，
 * 对抛异常也是回退，但走 null 路径不会把 fallback 计数打脏。
 */
export function make_selective_recall_picker(
  chat: SelectRecallChatFn | null | undefined,
  opts: { maxTokens?: number } = {},
): SelectiveRecallPicker {
  const maxTokens = Math.max(64, Number(opts.maxTokens) || 320);
  return async ({ query, candidates, max_keep }) => {
    if (!chat || typeof chat !== "function" || !candidates.length) {
      return null;
    }
    const prompt = build_selective_recall_prompt(query, candidates, max_keep);
    const reply = await chat(
      [{ role: "user", content: prompt }],
      maxTokens,
      0,
      SELECTIVE_RECALL_SYSTEM,
    );
    const text =
      typeof reply === "string"
        ? reply
        : reply && typeof reply === "object" && "content" in (reply as any)
          ? String((reply as any).content ?? "")
          : String(reply ?? "");
    return parse_selective_recall_reply(text);
  };
}
