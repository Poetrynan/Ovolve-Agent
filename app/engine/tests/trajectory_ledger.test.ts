import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  open_trajectory,
  read_trajectory,
  summarize_data_url,
  serialize_trajectory_part,
  serialize_trajectory_messages,
  session_error_text,
  extract_visible_user_text,
  extract_assistant_final_text,
  summarize_trajectory_run,
} from "../trajectory.js";

describe("trajectory wire serialization & run ledger summary", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ovolve-traj-ledger-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("summarizes inline data URLs while preserving http/file URLs", () => {
    expect(summarize_data_url("data:image/png;base64,AAAA", "image/png", "shot.png")).toBe(
      "[data-url:image/png:shot.png]",
    );
    expect(summarize_data_url("data:application/pdf;base64,BBBB")).toBe(
      "[data-url:application/pdf]",
    );
    expect(summarize_data_url("https://example.com/a.png")).toBe("https://example.com/a.png");
    expect(summarize_data_url("file:///tmp/a.png")).toBe("file:///tmp/a.png");
  });

  it("sanitizes file parts and tool attachments without mutating originals", () => {
    const toolPart = {
      type: "tool",
      tool: "screenshot",
      state: {
        status: "completed",
        attachments: [
          { type: "file", mime: "image/png", filename: "ui.png", url: "data:image/png;base64,XYZ" },
        ],
      },
    };
    const out = serialize_trajectory_part(toolPart);
    expect((out.state as any).attachments[0].url).toBe("[data-url:image/png:ui.png]");
    expect(toolPart.state.attachments[0].url).toBe("data:image/png;base64,XYZ");

    const serialized = serialize_trajectory_messages([
      { info: { id: "m1", role: "user", time: { created: 123 } }, parts: [toolPart] },
    ]);
    expect(serialized[0].created).toBe(123);
    expect((serialized[0].parts as any)[0].state.attachments[0].url).toBe("[data-url:image/png:ui.png]");
  });

  it("extracts visible user text, final assistant text, and redacted errors", () => {
    const visible = extract_visible_user_text([
      { type: "text", text: "Fix tests" },
      { type: "text", text: "<system-reminder>hidden</system-reminder>", synthetic: true },
      { type: "text", text: "ignored", ignored: true },
    ]);
    expect(visible).toBe("Fix tests");

    expect(
      extract_assistant_final_text({ structured: { ok: true } }, []),
    ).toBe('{"ok":true}');
    expect(
      extract_assistant_final_text({}, [
        { type: "text", text: "draft" },
        { type: "text", text: "final answer" },
        { type: "text", text: "synthetic", synthetic: true },
      ]),
    ).toBe("final answer");

    expect(session_error_text(new Error("Bearer secretToken123 failed"))).toContain("<redacted>");
  });

  it("folds trajectory events including system_session, tokens, tools, and compactions", () => {
    const w = open_trajectory({
      run_id: "dream:100",
      kind: "dream",
      title: "Auto Dream",
      system_session: true,
      session_id: "sys-1",
      directory: dir,
    });
    expect(w).not.toBeNull();
    w!.emit("tool.call", {
      name: "read_file",
      ok: true,
      preview: "data:image/jpeg;base64,HUGEPAYLOAD",
    });
    w!.emit("tool.call", { name: "bash", ok: false });
    w!.emit("model.completed", { input_tokens: 1200, output_tokens: 300, cache_read_tokens: 900 });
    w!.emit("context.compacted", { tokens_before: 10000, tokens_after: 2000 });
    w!.emit("memory.reconciled", { expired_swept: 1, conflicts: 0 });
    w!.emit("critic.review", { verdict: "SHIP" });
    w!.end({ ok: true });

    const events = read_trajectory("dream:100", dir);
    const toolEv = events.find((e) => e.event === "tool.call" && e.name === "read_file");
    expect(toolEv?.preview).toBe("[data-url:image/jpeg]");

    const summary = summarize_trajectory_run(events);
    expect(summary.kind).toBe("dream");
    expect(summary.title).toBe("Auto Dream");
    expect(summary.system_session).toBe(true);
    expect(summary.tool_calls).toBe(2);
    expect(summary.failed_tools).toEqual(["bash"]);
    expect(summary.compactions).toBe(1);
    expect(summary.critic_verdicts).toEqual(["SHIP"]);
    expect(summary.input_tokens).toBe(1200);
    expect(summary.output_tokens).toBe(300);
    expect(summary.cache_read_tokens).toBe(900);
    expect(summary.ok).toBe(true);
  });
});
