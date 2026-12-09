/**
 * critic_review.ts — model-side critic before physical verification.
 *
 * Modes (config `critic.mode`, overridable by OVOLVE_CRITIC_MODE):
 *   off     — no LLM call
 *   shadow  — record the verdict on the goal trajectory; do not change the outcome
 *   enforce — REVISE joins the repair loop; REJECT stops the goal
 *
 * Default is shadow. Any missing model, timeout, or unparseable reply returns null.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const CRITIC_MODES = ["off", "shadow", "enforce"] as const;
export type CriticMode = (typeof CRITIC_MODES)[number];

export const CRITIC_MODE_ENV = "OVOLVE_CRITIC_MODE";
export const CRITIC_TIMEOUT_MS_DEFAULT = 60_000;
export const CRITIC_MAX_OUTPUT_TOKENS_DEFAULT = 2048;
export const CRITIC_MAX_ISSUES = 8;
export const CRITIC_MAX_ENTRY_CHARS = 400;

export interface CriticInput {
  goal_id: string;
  description: string;
  iteration: number;
  max_iterations: number;
  model_claim: Record<string, unknown> | null;
  evidence_snippet?: string;
}

export interface CriticVerdict {
  verdict: "SHIP" | "REVISE" | "REJECT";
  issues: string[];
  evidence: string[];
  confidence: number;
  model_id: string;
  elapsed_ms: number;
  raw: string;
  mode: CriticMode;
}

export interface CriticConfig {
  mode: CriticMode;
  timeout_ms: number;
  max_output_tokens: number;
  /** Optional storage handle for loading active RVD Critic calibration (arXiv:2612.12902). */
  storage?: unknown;
}

export const CRITIC_SYSTEM_PROMPT = [
  "You are an independent verification critic for an autonomous coding agent.",
  "You review ONLY the material in the user message. You have no conversation history,",
  "repository access, or tools. If evidence is missing, treat the point as unknown.",
  "",
  "Judge whether the claimed completion satisfies the goal:",
  "- Does the claim match the goal description?",
  "- Holes: missing artifacts, contradictions, skipped verification, self-asserted success.",
  "",
  "Reply with ONE JSON object and nothing else:",
  '{"verdict":"SHIP|REVISE|REJECT","issues":["..."],"evidence":["..."],"confidence":0.0}',
  "- SHIP: nothing in the material contradicts the claim.",
  "- REVISE: concrete fixable problems; each issue must be actionable.",
  "- REJECT: the claim is unsound.",
  `At most ${CRITIC_MAX_ISSUES} entries per array. confidence is 0.0-1.0.`,
].join("\n");

export function critic_config_from_config_file(): CriticConfig {
  let cfg: Record<string, unknown> = {};
  try {
    const cfgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "config.json");
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { critic?: Record<string, unknown> };
    cfg = raw?.critic && typeof raw.critic === "object" ? raw.critic : {};
  } catch {
    cfg = {};
  }
  let mode: CriticMode = "shadow";
  const envMode = String(process.env[CRITIC_MODE_ENV] || "").trim().toLowerCase();
  const cfgMode = String(cfg["mode"] || "").trim().toLowerCase();
  if ((CRITIC_MODES as readonly string[]).includes(envMode)) mode = envMode as CriticMode;
  else if ((CRITIC_MODES as readonly string[]).includes(cfgMode)) mode = cfgMode as CriticMode;
  const timeout_ms = Math.max(5_000, Math.trunc(Number(cfg["timeout_ms"]) || 0) || CRITIC_TIMEOUT_MS_DEFAULT);
  const max_output_tokens = Math.max(
    256,
    Math.trunc(Number(cfg["max_output_tokens"]) || 0) || CRITIC_MAX_OUTPUT_TOKENS_DEFAULT,
  );
  return { mode, timeout_ms, max_output_tokens };
}

export function build_critic_prompt(input: CriticInput): string {
  const claim = input.model_claim ? JSON.stringify(input.model_claim).slice(0, 2000) : "(none)";
  const evidence = (input.evidence_snippet || "").slice(0, 2000) || "(none)";
  return [
    "[Goal]",
    `id: ${input.goal_id}`,
    `description: ${(input.description || "").slice(0, 2000) || "(none)"}`,
    `iteration: ${input.iteration} / max ${input.max_iterations}`,
    "",
    "[Agent's completion claim]",
    claim,
    "",
    "[Final-round evidence text]",
    evidence,
    "",
    "Review the claim against the goal description and reply with the JSON verdict.",
  ].join("\n");
}

function _coerce_entries(v: unknown): string[] {
  const src = Array.isArray(v) ? v : [];
  return src
    .map((x) => String(x ?? "").trim().slice(0, CRITIC_MAX_ENTRY_CHARS))
    .filter(Boolean)
    .slice(0, CRITIC_MAX_ISSUES);
}

export function parse_critic_json(text: string): Omit<CriticVerdict, "model_id" | "elapsed_ms" | "raw" | "mode"> | null {
  const raw = String(text || "").trim();
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let end = -1;
  let inStr = false;
  let esc = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === "\\") {
      esc = true;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
      continue;
    }
    if (inStr) continue;
    if (ch === "{") depth += 1;
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) return null;
  let obj: Record<string, unknown> | null = null;
  try {
    obj = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const verdict = String(obj["verdict"] || "").trim().toUpperCase();
  if (verdict !== "SHIP" && verdict !== "REVISE" && verdict !== "REJECT") return null;
  let confidence = Number(obj["confidence"]);
  if (!Number.isFinite(confidence)) confidence = 0.5;
  confidence = Math.max(0, Math.min(1, confidence));
  const issues = _coerce_entries(obj["issues"]);
  const evidence = _coerce_entries(obj["evidence"]);
  if (verdict !== "SHIP" && issues.length === 0) return null;
  return { verdict: verdict as CriticVerdict["verdict"], issues, evidence, confidence };
}

function _text_from_chat(r: unknown): string | null {
  if (r == null) return null;
  if (typeof r === "string") return r;
  if (typeof r !== "object") return null;
  const rec = r as { ok?: boolean; value?: { content?: unknown }; content?: unknown; error?: unknown };
  if (rec.ok === false) return null;
  const content = rec.value?.content ?? rec.content;
  if (content == null) return null;
  return String(content);
}

export async function run_critic_review(
  llm: { chat?: Function; bind_scene?: Function; model_id?: string } | null,
  input: CriticInput,
  cfg: CriticConfig,
): Promise<CriticVerdict | null> {
  try {
    if (!llm || typeof llm.chat !== "function") return null;
    if (cfg.mode === "off") return null;
    const client = typeof llm.bind_scene === "function" ? llm.bind_scene("critic_review") || llm : llm;
    if (!client || typeof client.chat !== "function") return null;
    const t0 = Date.now();
    let systemPrompt = CRITIC_SYSTEM_PROMPT;
    let calibratedFloor: number | null = null;
    try {
      if (cfg.storage) {
        const calMod = await import("./evo_critic_calibrator.js");
        const activeCal = calMod.getActiveCriticCalibration(cfg.storage);
        if (activeCal?.active) {
          systemPrompt = calMod.applyCalibrationToCriticPrompt(CRITIC_SYSTEM_PROMPT, activeCal);
          calibratedFloor = activeCal.confidenceFloor;
        }
      }
    } catch {
      // fail-open
    }
    const pending = client.chat(
      [{ role: "user", content: build_critic_prompt(input) }],
      cfg.max_output_tokens,
      0,
      systemPrompt,
    );
    const r = await Promise.race([
      Promise.resolve(pending),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), cfg.timeout_ms)),
    ]);
    const text = _text_from_chat(r);
    if (!text) return null;
    const parsed = parse_critic_json(text);
    if (!parsed) return null;
    let finalVerdict = parsed.verdict;
    const finalIssues = [...parsed.issues];
    if (
      calibratedFloor !== null &&
      finalVerdict === "SHIP" &&
      parsed.confidence < calibratedFloor
    ) {
      finalVerdict = "REVISE";
      finalIssues.push(
        `Calibrated confidence (${parsed.confidence.toFixed(2)}) below verified floor (${calibratedFloor.toFixed(2)}); attach stronger verification evidence.`,
      );
    }
    return {
      ...parsed,
      verdict: finalVerdict,
      issues: finalIssues,
      model_id: String((r as { value?: { model?: string } })?.value?.model || client.model_id || ""),
      elapsed_ms: Date.now() - t0,
      raw: text.slice(0, 4000),
      mode: cfg.mode,
    };
  } catch {
    return null;
  }
}
