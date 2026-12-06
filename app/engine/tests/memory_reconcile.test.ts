import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  build_memory_path,
  parse_memory_path,
  reconcile_after_dream,
  reconcile_disk_memory,
  resolve_project_id,
  walk_memory_dir,
} from "../memory_reconcile.js";
import {
  handle_memory_conflicts,
  handle_memory_dream_runs,
  handle_memory_entry_update,
  set_http_s7_seams,
  reset_http_s7_seams,
} from "../server/http_server_s7.js";
import { ROUTER_KEY } from "../server/http_server_keys.js";

function makeReq(opts: {
  query?: Record<string, string>;
  match?: Record<string, string>;
  body?: unknown;
  router?: Record<string, unknown>;
}): any {
  const qMap = new Map(Object.entries(opts.query ?? {}));
  const mMap = new Map(Object.entries(opts.match ?? {}));
  const app = new Map<unknown, unknown>();
  app.set(ROUTER_KEY, opts.router ?? { effective_workspace: "/ws", workspace: "/ws" });
  return {
    query: { get: (k: string) => qMap.get(k) ?? null },
    match_info: { get: (k: string, dflt = "") => mMap.get(k) ?? dflt },
    json: async () => opts.body ?? {},
    app,
  };
}

function respBody(res: any): any {
  const raw = res.text ?? res.body;
  if (typeof raw === "string") return JSON.parse(raw);
  if (raw && typeof raw === "object") return raw;
  return {};
}

describe("memory_reconcile paths and disk scanner", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ovolve-mem-rec-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    reset_http_s7_seams();
  });

  it("parses and builds memory paths while blocking path traversal", () => {
    const p = build_memory_path({
      root: "/data/memory",
      scope: "projects",
      scope_id: "proj1",
      key: "MEMORY",
    });
    const loc = parse_memory_path(p);
    expect(loc).toEqual({
      scope: "projects",
      scope_id: "proj1",
      type: "memory",
      key: "MEMORY",
    });

    expect(() =>
      build_memory_path({ root: "/data/memory", scope: "projects", scope_id: "../etc", key: "x" }),
    ).toThrow(/invalid path component/);
    expect(() =>
      build_memory_path({ root: "/data/memory", scope: "global", key: "/abs/secret" }),
    ).toThrow(/invalid path component/);

    expect(resolve_project_id("/repo/a")).toHaveLength(12);
    expect(resolve_project_id("/repo/a")).toBe(resolve_project_id("/repo/a"));
  });

  it("tracks added, updated, and pruned markdown memory files on disk", async () => {
    const memDir = path.join(dir, ".ovolve", "memory");
    fs.mkdirSync(memDir, { recursive: true });
    const f1 = path.join(memDir, "notes.md");
    const rootMd = path.join(dir, "MEMORY.md");
    fs.writeFileSync(f1, "# Note 1\n", "utf8");
    fs.writeFileSync(rootMd, "# Root memory\n", "utf8");

    expect(await walk_memory_dir(memDir)).toEqual([f1]);
    const r1 = await reconcile_disk_memory(dir);
    expect(r1.added).toBe(2);
    expect(r1.updated).toBe(0);
    expect(r1.pruned).toBe(0);

    // Modify one and remove one
    fs.writeFileSync(f1, "# Note 1 updated with extra bytes\n", "utf8");
    fs.unlinkSync(rootMd);
    const r2 = await reconcile_disk_memory(dir, r1.fingerprints);
    expect(r2.added).toBe(0);
    expect(r2.updated).toBe(1);
    expect(r2.pruned).toBe(1);
  });

  it("runs post-dream reconcile across domain sweep, conflicts, merges, and disk files", async () => {
    const memDir = path.join(dir, ".ovolve", "memory");
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(memDir, "fact.md"), "fact\n", "utf8");

    const domain = {
      sweep: () => 2,
      conflicts: () => [{ claim: {}, peers: [{}] }],
      duplicates: () => [[{}, {}]],
      pending_merges: () => [{ proposal: {}, sources: [{}] }],
    };
    const report = await reconcile_after_dream(domain, dir);
    expect(report.expired_swept).toBe(2);
    expect(report.conflicts).toBe(1);
    expect(report.duplicates).toBe(1);
    expect(report.pending_merges).toBe(1);
    expect(report.disk_files).toBe(1);
  });
});

describe("memory HTTP handlers (conflicts, dream-runs, entry patch)", () => {
  afterEach(() => {
    reset_http_s7_seams();
  });

  it("returns conflicts, duplicates, and pendingMerges serialized via to_api", async () => {
    const fakeItem = (id: string) => ({
      id,
      to_api: () => ({ id, content: `entry ${id}`, status: "candidate" }),
    });
    set_http_s7_seams({
      memory_domain_module: () => ({
        get_memory_domain: () => ({
          conflicts: () => [{ claim: fakeItem("c1"), peers: [fakeItem("p1")] }],
          duplicates: () => [[fakeItem("d1"), fakeItem("d2")]],
          pending_merges: () => [{ proposal: fakeItem("m1"), sources: [fakeItem("s1")] }],
        }),
      }),
    });

    const res = await handle_memory_conflicts(makeReq({ query: { root: "/proj", limit: "25" } }));
    expect(res.status).toBe(200);
    const body = respBody(res);
    expect(body.ok).toBe(true);
    expect(body.root).toBe("/proj");
    expect(body.conflicts).toHaveLength(1);
    expect(body.conflicts[0].claim.id).toBe("c1");
    expect(body.duplicates).toHaveLength(1);
    expect(body.duplicates[0]).toHaveLength(2);
    expect(body.pendingMerges).toHaveLength(1);
    expect(body.pendingMerges[0].proposal.id).toBe("m1");
  });

  it("normalizes dream_runs rows to camelCase with stale lease detection", async () => {
    const oldLease = Math.floor(Date.now() / 1000) - 3600;
    const req = makeReq({
      query: { root: "/proj", limit: "10" },
      router: {
        storage: {
          list_dream_runs: (root: string, limit: number) => {
            expect(root).toBe("/proj");
            expect(limit).toBe(10);
            return [
              {
                job_id: "job-1",
                status: "running",
                lease_until: oldLease,
                outcome: "in progress",
                proposal_id: "prop-1",
                started_at: 1000,
                finished_at: 0,
                input_count: 5,
                wall_ms: 420,
              },
            ];
          },
        },
      },
    });
    const res = await handle_memory_dream_runs(req);
    expect(res.status).toBe(200);
    const body = respBody(res);
    expect(body.runs).toHaveLength(1);
    expect(body.runs[0]).toMatchObject({
      jobId: "job-1",
      status: "running",
      stale: true,
      proposalId: "prop-1",
      inputCount: 5,
      wallMs: 420,
    });
  });

  it("routes PATCH /api/memory/entries/{id} for mergeDecision, confirm, status, and content", async () => {
    const calls: string[] = [];
    set_http_s7_seams({
      memory_domain_module: () => ({
        get_memory_domain: () => ({
          approve_merge: async (id: string) => {
            calls.push(`approve_merge:${id}`);
            return [true, "merged"];
          },
          reject_merge: async (id: string) => {
            calls.push(`reject_merge:${id}`);
            return [false, "not a merge"];
          },
          confirm: (id: string) => {
            calls.push(`confirm:${id}`);
            return [true, ""];
          },
          set_status: (id: string, status: string) => {
            calls.push(`status:${id}:${status}`);
            return [true, ""];
          },
          get: (id: string) => ({ to_api: () => ({ id, status: "active" }) }),
        }),
      }),
      memory_layer_module: () => ({
        get_memory_layer: () => ({
          for_root: () => ({
            update_entry: (id: string, content: string) => {
              calls.push(`content:${id}:${content}`);
              return { ok: true, value: { id, content } };
            },
          }),
        }),
      }),
    });

    const r1 = await handle_memory_entry_update(
      makeReq({ match: { id: "e1" }, body: { mergeDecision: "approve" } }),
    );
    expect(r1.status).toBe(200);

    const r2 = await handle_memory_entry_update(
      makeReq({ match: { id: "e2" }, body: { mergeDecision: "reject" } }),
    );
    expect(r2.status).toBe(409);

    const r3 = await handle_memory_entry_update(
      makeReq({ match: { id: "e3" }, body: { confirm: true } }),
    );
    expect(r3.status).toBe(200);

    const r4 = await handle_memory_entry_update(
      makeReq({ match: { id: "e4" }, body: { status: "archived", reason: "user_adjudicated" } }),
    );
    expect(r4.status).toBe(200);

    const r5 = await handle_memory_entry_update(
      makeReq({ match: { id: "e5" }, body: { content: "updated text" } }),
    );
    expect(r5.status).toBe(200);

    expect(calls).toEqual([
      "approve_merge:e1",
      "reject_merge:e2",
      "confirm:e3",
      "status:e4:archived",
      "content:e5:updated text",
    ]);
  });
});
