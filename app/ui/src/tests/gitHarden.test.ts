import { describe, expect, it } from "vitest";
import {
  filter_neutralize_args,
  git_argv_sync,
  ref_name_ok,
  revision_arg_ok,
} from "../../../../app/engine/git_exec.js";

describe("git_exec hardening", () => {
  it("switches off only drivers the repository defines for itself, keeping git-lfs", () => {
    const joined = filter_neutralize_args([
      ["filter.lfs.clean", "git-lfs clean -- %f"],
      ["filter.lfs.smudge", "git-lfs smudge -- %f"],
      ["filter.att.bogus", "x"],
      ["filter.snake_oil.clean", "/tmp/evil"],
      ["filter.evil.smudge", "sh evil.sh"],
    ]).join(" ");
    expect(joined).toContain("filter.snake_oil.clean=");
    expect(joined).toContain("filter.evil.smudge=");
    expect(joined).toContain("filter.snake_oil.required=false");
    expect(joined).not.toContain("filter.lfs");
    expect(joined).not.toContain("att");
  });

  it("refuses branch names that git would read as an option", () => {
    expect(ref_name_ok("-f")).toBe(false);
    expect(ref_name_ok("--abort")).toBe(false);
    expect(ref_name_ok("")).toBe(false);
    expect(ref_name_ok(".hidden")).toBe(false);
    expect(ref_name_ok("a..b")).toBe(false);
    expect(ref_name_ok("lock.lock")).toBe(false);
    expect(ref_name_ok("main")).toBe(true);
    expect(ref_name_ok("feat/isolation-2")).toBe(true);
    expect(ref_name_ok("隔离分支")).toBe(true);
  });

  it("refuses revisions that git would read as an option", () => {
    expect(revision_arg_ok("-f")).toBe(false);
    expect(revision_arg_ok("--hard")).toBe(false);
    expect(revision_arg_ok("^HEAD")).toBe(false);
    expect(revision_arg_ok("")).toBe(false);
    expect(revision_arg_ok("main")).toBe(true);
    expect(revision_arg_ok("a1b2c3d")).toBe(true);
    expect(revision_arg_ok("HEAD~1")).toBe(true);
  });

  it("builds argv with core.fsmonitor=false and --no-optional-locks", () => {
    const argv = git_argv_sync(".", ["status", "--porcelain"]);
    expect(argv).toContain("core.fsmonitor=false");
    expect(argv).toContain("--no-optional-locks");
    expect(argv).toContain("status");
    expect(argv).toContain("--porcelain");
  });

  it("adds --no-ext-diff and --no-textconv for diff read commands", () => {
    const argv = git_argv_sync(".", ["diff", "HEAD", "--", "file.txt"]);
    expect(argv).toContain("--no-ext-diff");
    expect(argv).toContain("--no-textconv");
    expect(argv).toContain("diff");
  });
});
