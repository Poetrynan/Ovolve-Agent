import { describe, it, expect } from "vitest";
import * as path from "node:path";
import {
  SessionPrefixSnapshot,
  parse_catalog_entries,
  build_skill_reminder,
  build_memory_reminder,
  attach_memory_reminder,
  sanitize_prompt_paths,
  build_files_touched_manifest,
  SKILL_CATALOG_PLACEHOLDER,
  MEMORY_PATH_PLACEHOLDER,
} from "../prompt_cache_stability.js";
import { ContextCompactor, COMPACTOR_SEAMS } from "../context_compactor.js";
import { RouterPromptMixin } from "../router_modules/prompt.js";

describe("parse_catalog_entries", () => {
  it("parses dash name lines", () => {
    const m = parse_catalog_entries("- pdf: make PDFs\n- arxiv: search papers");
    expect(m.get("pdf")).toContain("pdf");
    expect(m.get("arxiv")).toContain("arxiv");
  });
});

describe("SessionPrefixSnapshot", () => {
  it("injects entry reminder on first apply and stays quiet when unchanged", () => {
    const snap = new SessionPrefixSnapshot();
    const catalog = new Map<string, string>([["pdf", "- pdf: make PDFs"]]);
    const messages: Array<Record<string, unknown>> = [
      { role: "user", content: "hello" },
    ];
    const first = snap.apply(messages, catalog);
    expect(first).toContain("<system-reminder>");
    expect(String(messages[0].content)).toContain("pdf");

    const messages2: Array<Record<string, unknown>> = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "again" },
    ];
    // Replay onto the same first-user carrier key, then delta only for new skills
    const second = snap.apply(messages2, catalog);
    expect(second).toBe("");
  });

  it("emits delta when a skill is added", () => {
    const snap = new SessionPrefixSnapshot();
    const catalog1 = new Map<string, string>([["pdf", "- pdf: make PDFs"]]);
    const msgs1: Array<Record<string, unknown>> = [{ role: "user", content: "a" }];
    snap.apply(msgs1, catalog1);

    const catalog2 = new Map<string, string>([
      ["pdf", "- pdf: make PDFs"],
      ["arxiv", "- arxiv: search"],
    ]);
    const msgs2: Array<Record<string, unknown>> = [
      { role: "user", content: "a" },
      { role: "user", content: "b" },
    ];
    const delta = snap.apply(msgs2, catalog2);
    expect(delta).toContain("arxiv");
    expect(build_skill_reminder([["arxiv", "- arxiv: search"]])).toContain("arxiv");
  });

  it("exports a stable TOOLS placeholder", () => {
    expect(SKILL_CATALOG_PLACEHOLDER).toContain("技能目录");
  });
});

describe("memory reminder", () => {
  it("attaches a dated reminder to the last user message", () => {
    const msgs: Array<Record<string, unknown>> = [
      { role: "user", content: "q1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "q2" },
    ];
    const rem = build_memory_reminder(["fact: prefers Chinese"]);
    expect(rem).toContain("按需召回");
    expect(attach_memory_reminder(msgs, rem)).toBe(true);
    expect(String(msgs[2].content)).toContain("prefers Chinese");
    expect(String(msgs[0].content)).toBe("q1");
  });
});

describe("prompt path sanitization and compaction cache hygiene", () => {
  it("normalizes absolute workspace and home paths into stable placeholders", () => {
    const home = path.resolve("/users/alice");
    const ws = path.resolve("/users/alice/projects/ovolve");
    const raw = `Read ${ws}/src/app.ts and ${home}/.ovolve/USER.md`;
    const out = sanitize_prompt_paths(raw, { workspace: ws, homeDir: home });
    expect(out).toContain("<workspace>/src/app.ts");
    expect(out).toContain("~/.ovolve/USER.md");
    expect(out).not.toContain("/users/alice");
  });

  it("prunes dropped carriers after compaction and re-emits skills on next turn", () => {
    const snap = new SessionPrefixSnapshot();
    const catalog = new Map<string, string>([["pdf", "- pdf: make PDFs"]]);
    snap.apply([{ role: "user", content: "old turn 1" }], catalog);
    expect(snap.size).toBe(1);

    // Partial compaction leaves only a newer turn
    const dropped = snap.pruneAfterCompaction([{ role: "user", content: "recent turn 2" }]);
    expect(dropped).toBe(1);
    expect(snap.size).toBe(0);

    // Self-heals on next turn without needing to mutate system prompt
    const nextMsgs: Array<Record<string, unknown>> = [{ role: "user", content: "recent turn 2" }];
    const reemitted = snap.apply(nextMsgs, catalog);
    expect(reemitted).toContain("pdf");
    expect(snap.size).toBe(1);

    // Full clear variant
    expect(snap.pruneAfterCompaction()).toBe(1);
    expect(snap.size).toBe(0);
  });

  it("builds relative XML-safe <files-touched> manifests and embeds them on fold", async () => {
    const ws = path.resolve("/repo/demo");
    const manifest = build_files_touched_manifest(
      [path.join(ws, "src", "a.ts"), path.join(ws, "src", "b.ts")],
      [path.join(ws, "src", "a.ts")],
      { workspace: ws },
    );
    expect(manifest).toContain("<files-touched>");
    expect(manifest).toContain("src/a.ts (read, then edited)");
    expect(manifest).toContain("src/b.ts (read)");
    expect(manifest).not.toContain(ws);

    const prevStorage = COMPACTOR_SEAMS.get_storage;
    COMPACTOR_SEAMS.get_storage = () => ({
      last_turn_context_tokens: () => 0,
      add_compaction: () => undefined,
    });
    try {
      const comp = new ContextCompactor();
      comp.workspace = ws;
      comp.track_read_file(path.join(ws, "src", "index.ts"));
      comp.track_modified_file(path.join(ws, "src", "index.ts"));
      const r = await comp.fold(
        "s1",
        [
          { role: "user", content: "Please inspect src/index.ts and update it." },
          { role: "assistant", content: "Updated src/index.ts." },
          { role: "user", content: "Summarize progress." },
        ],
        true,
      );
      expect(r.ok).toBe(true);
      const val = r.value as Record<string, unknown>;
      expect(val.filesTouched).toBe(1);
      expect(String(val.summary)).toContain("<files-touched>");
      expect(String(val.summary)).toContain("src/index.ts (read, then edited)");
    } finally {
      COMPACTOR_SEAMS.get_storage = prevStorage;
    }
  });

  it("omits per-turn memory from system prompt when delivered via reminder", () => {
    const mixin = new RouterPromptMixin();
    mixin.workspace = "";
    mixin.session_id = "s-cache";
    const spReminder = mixin.get_system_prompt({
      _memory_via_reminder: true,
      memory_inject: "curated-secret-tier",
      injected_memories: ["ephemeral-recall-fact"],
    });
    expect(spReminder).toContain(MEMORY_PATH_PLACEHOLDER);
    expect(spReminder).not.toContain("curated-secret-tier");
    expect(spReminder).not.toContain("ephemeral-recall-fact");

    const spInline = mixin.get_system_prompt({
      memory_inject: "curated-secret-tier",
      injected_memories: ["ephemeral-recall-fact"],
    });
    expect(spInline).toContain("curated-secret-tier");
    expect(spInline).toContain("ephemeral-recall-fact");
  });
});
