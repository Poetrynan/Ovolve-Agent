/**
 * activity_exec.ts — how a tool call is allowed to occupy the process.
 *
 * Three execution classes: `loop` (native coroutine, cancellable), `thread`
 * (sync callable on a worker, abandoned on timeout) and `subprocess` (sync
 * callable in a killable child, so a wedged tool cannot take the session with
 * it). The class decides what "stop" can honestly promise, so it is computed
 * from the tool rather than chosen per call.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { Result } from "./result.js";

export const EXEC_LOOP = "loop";
export const EXEC_THREAD = "thread";
export const EXEC_SUBPROCESS = "subprocess";

export const CANCEL_COOPERATIVE = "cooperative_cancel";
export const CANCEL_KILLABLE = "killable_subprocess";
export const CANCEL_ABANDONED_THREAD = "abandoned_thread";

/** Grace period between the deadline and the hard kill of a child tree. */
export const KILL_GRACE_SEC = 3.0;

export const MAX_OUTPUT_CAP_BYTES = 512 * 1024;
export const RESULT_SENTINEL = "@@ACTIVITY_RESULT@@";

export interface CallableRef {
  module: string;
  qualname: string;
}

export interface ExecPlan {
  class: string;
  contract: string;
  interruptible: boolean;
  ref: CallableRef | null;
  reason: string;
}

/**
 * Where the child process would find this function again.
 *
 * Resolution needs an explicit module tag; a bare JS function knows nothing
 * about the file it came from. Untagged callables therefore stay `null`, which
 * classifies them as worker-thread work instead of pretending a child could
 * re-import them.
 */
export function resolve_callable_ref(fn: any): CallableRef | null {
  if (typeof fn !== "function") {
    return null;
  }
  const moduleName = fn.__module__;
  const name = fn.__qualname__ ?? fn.name;
  if (!moduleName || !name || name === "anonymous" || name.includes("<") || name.includes("[")) {
    return null;
  }
  return { module: String(moduleName), qualname: String(name) };
}

/** JSON-safe copy: the value crosses a process boundary, so live objects must not. */
export function json_safe(value: any, depth = 0): any {
  if (depth > 8) {
    return String(value).slice(0, 200);
  }
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  ) {
    return value === undefined ? null : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 256).map((v) => json_safe(v, depth + 1));
  }
  if (value instanceof Set) {
    return Array.from(value).slice(0, 256).map((v) => json_safe(v, depth + 1));
  }
  if (isPlainObject(value)) {
    const res: Record<string, any> = {};
    for (const [k, v] of Object.entries(value).slice(0, 64)) {
      res[String(k)] = json_safe(v, depth + 1);
    }
    return res;
  }
  return String(value).slice(0, 200);
}

function isPlainObject(value: any): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function classify_execution(tool: any): ExecPlan {
  const explicit = String(tool?.execution_class || "").trim();
  const execFn = tool?.execute;
  const isAsync = typeof execFn === "function" && execFn.constructor?.name === "AsyncFunction";
  const ref = isAsync ? null : resolve_callable_ref(execFn);

  if (explicit === EXEC_LOOP || isAsync) {
    return {
      class: EXEC_LOOP,
      contract: CANCEL_COOPERATIVE,
      interruptible: true,
      ref: null,
      reason: explicit === EXEC_LOOP ? "explicit loop override" : "native coroutine",
    };
  }

  if (explicit === EXEC_THREAD) {
    const managesOwn = Boolean(tool?.manages_own_killable_child);
    return {
      class: EXEC_THREAD,
      contract: managesOwn ? CANCEL_KILLABLE : CANCEL_ABANDONED_THREAD,
      interruptible: managesOwn,
      ref: null,
      reason: "explicit thread execution class",
    };
  }

  if (tool?.manages_own_killable_child) {
    return {
      class: EXEC_THREAD,
      contract: CANCEL_KILLABLE,
      interruptible: true,
      ref: null,
      reason: "manages own killable child command",
    };
  }

  const risk = (tool?.risk_level === undefined ? "low" : String(tool.risk_level)).toLowerCase();
  const isPureComputation =
    Boolean(tool?.pure_computation) || (risk === "low" && !Boolean(tool?.has_side_effects));

  if (ref !== null && !isPureComputation) {
    return {
      class: EXEC_SUBPROCESS,
      contract: CANCEL_KILLABLE,
      interruptible: true,
      ref,
      reason: tool?.requires_subprocess
        ? "declared requires_subprocess"
        : "sync tool isolated in durable subprocess activity",
    };
  }

  if (ref === null && !isPureComputation) {
    return {
      class: EXEC_THREAD,
      contract: CANCEL_ABANDONED_THREAD,
      interruptible: false,
      ref: null,
      reason: "callable not resolvable in a fresh process",
    };
  }

  return {
    class: EXEC_THREAD,
    contract: CANCEL_ABANDONED_THREAD,
    interruptible: false,
    ref: null,
    reason: "pure computation or short sync callable on worker thread",
  };
}

/**
 * An unattended goal cannot stop a wedged in-process write, so it may not start
 * one. Interactive sessions keep full access: the user is present and watching.
 */
export function autonomous_goal_allows(
  tool: any,
  plan: { interruptible: boolean; reason: string },
): [boolean, string] {
  if (plan.interruptible) {
    return [true, ""];
  }
  const risk = tool?.risk_level === undefined ? "low" : String(tool.risk_level);
  if (!["medium", "high", "critical"].includes(risk)) {
    return [true, ""];
  }
  if (tool?.autonomous_write_safe) {
    return [true, ""];
  }
  return [
    false,
    `工具 \`${tool?.name || "unnamed"}\` 是不可中断的线程内写操作（${plan.reason}），` +
      "不允许在自主目标中执行：暂停无法保证它真的停下来。请改用可中断的" +
      "等价工具，或把这一步交给用户手动确认。",
  ];
}

export function _parse_result_line(stdout_text: string): Record<string, any> | null {
  if (!stdout_text) {
    return null;
  }
  const lines = stdout_text.split(/\r?\n/).reverse();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith(RESULT_SENTINEL)) {
      continue;
    }
    try {
      const parsed = JSON.parse(line.slice(RESULT_SENTINEL.length).trim());
      return parsed !== null && typeof parsed === "object" ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Run one resolved tool function in a child process that can be killed whole.
 *
 * The child prints a sentinel line with the result; no sentinel means the child
 * died before reporting, and the effect of whatever it did is `unknown` — never
 * invented as failure, because dead does not mean "didn't happen".
 */
export async function run_sync_in_subprocess(
  fn_ref: CallableRef,
  args: Record<string, any>,
  context: Record<string, any>,
  options: { timeout?: number; call_id?: string; cwd?: string | null } = {},
): Promise<Result> {
  const call_id = options.call_id ?? "";
  const cwdOpt = options.cwd;
  const budget = Math.max(1.0, Number(options.timeout) || 60);

  const spec = {
    module: fn_ref.module,
    qualname: fn_ref.qualname,
    args: json_safe({ ...(args || {}) }),
    context: json_safe({ ...(context || {}) }),
  };

  const specPath = path.join(
    os.tmpdir(),
    `activity-spec-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );
  try {
    fs.writeFileSync(specPath, JSON.stringify(spec), "utf-8");
  } catch (exc: any) {
    return Result.failure(`activity spec write failed: ${exc?.message ?? exc}`);
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const childScript = path.resolve(here, "_activity_child.js");
  const env: Record<string, any> = { ...process.env };
  let nodePath = here + path.delimiter + (env["NODE_PATH"] || "");
  while (nodePath.endsWith(path.delimiter)) {
    nodePath = nodePath.slice(0, -1);
  }
  env["NODE_PATH"] = nodePath;

  const spawnOpts: any = {
    cwd: pickCwd(cwdOpt, here),
    env,
    windowsHide: true,
    detached: process.platform !== "win32",
  };

  return new Promise<Result>((resolve) => {
    let stdoutData = "";
    let stderrData = "";
    let timedOut = false;
    let settled = false;

    let child: any;
    try {
      child = spawn(process.execPath, [childScript, specPath], spawnOpts);
    } catch (exc: any) {
      cleanup(specPath);
      resolve(Result.failure(`activity spawn failed: ${exc?.message ?? exc}`));
      return;
    }

    const settle = (result: Result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (stdoutData.length > MAX_OUTPUT_CAP_BYTES) {
        stdoutData = `${stdoutData.slice(0, MAX_OUTPUT_CAP_BYTES)}\n...[stdout truncated at output cap]...`;
      }
      if (stderrData.length > MAX_OUTPUT_CAP_BYTES) {
        stderrData = `${stderrData.slice(0, MAX_OUTPUT_CAP_BYTES)}\n...[stderr truncated at output cap]...`;
      }
      cleanup(specPath);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, budget * 1000);

    child.stdout?.on("data", (chunk: any) => {
      stdoutData += chunk.toString();
    });
    child.stderr?.on("data", (chunk: any) => {
      stderrData += chunk.toString();
    });

    child.on("error", (exc: any) => {
      if (!child.pid) {
        settle(Result.failure(`activity spawn failed: ${exc?.message ?? exc}`));
      } else {
        killTree(child);
        settle(
          Result.failure(`activity communicate failed: ${exc?.message ?? exc}`, {
            effect_status: "unknown",
            call_id,
          }),
        );
      }
    });

    child.once("close", (code: number | null) => {
      const payload = _parse_result_line(stdoutData);
      if (payload !== null) {
        const meta: Record<string, any> = call_id ? { call_id } : {};
        if (payload["ok"]) {
          settle(Result.success(payload["value"], meta));
        } else {
          settle(Result.failure(String(payload["error"] || "activity failed"), meta));
        }
        return;
      }

      if (timedOut) {
        settle(
          Result.failure(
            `工具在子进程中超过 ${Math.trunc(budget)} 秒未完成，进程树已被终止。` +
              "它可能已经完成了部分工作——继续之前请先核对实际状态。",
            { effect_status: "unknown", timed_out: true, call_id },
          ),
        );
        return;
      }

      // A signalled child reports code=null; fold it back to the negative
      // return code the model-facing message expects.
      const rc =
        code !== null ? code : child.signalCode === "SIGKILL" ? -9 : child.signalCode ? -1 : null;
      const stderrTail = (stderrData || "").trim().slice(-600);
      if (rc === 0) {
        settle(
          Result.failure(
            "子进程退出但没有回传结果（可能是 import 失败前的缓冲丢失）。" +
              `stderr 尾部：${stderrTail || "（空）"}`,
            { effect_status: "unknown", exit_code: rc, call_id },
          ),
        );
        return;
      }
      settle(
        Result.failure(
          `工具子进程异常退出（exit=${rc}）。stderr 尾部：${stderrTail || "（空）"}`,
          { effect_status: "unknown", exit_code: rc, call_id },
        ),
      );
    });
  });
}

function pickCwd(raw: unknown, fallback: string): string {
  if (typeof raw === "string") {
    const cleaned = raw.replace(/^[ "']+/, "").replace(/[ "']+$/, "");
    if (cleaned && isDirectory(cleaned)) return cleaned;
    if (cleaned && isFile(cleaned)) return path.dirname(cleaned);
  }
  try {
    const cur = process.cwd();
    if (cur && isDirectory(cur)) return cur;
  } catch {
    // fall through
  }
  return fallback;
}

function killTree(child: any): void {
  try {
    child.kill("SIGKILL");
  } catch {
    // the process may have just exited on its own
  }
}

function cleanup(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch {
    // already gone
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
