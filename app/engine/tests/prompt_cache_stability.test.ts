import { describe, it, expect } from "vitest";
import {
  SessionPrefixSnapshot,
  parse_catalog_entries,
  build_skill_reminder,
  build_memory_reminder,
  attach_memory_reminder,
  SKILL_CATALOG_PLACEHOLDER,
} from "../prompt_cache_stability.js";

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
