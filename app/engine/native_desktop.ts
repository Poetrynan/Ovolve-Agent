/**
 * native_desktop.ts — the Windows desktop engine behind the computer-use tools.
 *
 * The work happens in `native/win_uia_runtime.ps1`: one process per operation,
 * one JSON request in, one JSON reply out. That keeps the interface
 * synchronous (the tools expect a call to have finished when it returns) and
 * makes every action individually bounded — a wedged UI call costs one killed
 * process, not a stuck session.
 *
 * Everything the model can reach goes through here, so this layer owns the
 * limits: timeouts, output caps, screenshot size, and an audit line per action.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { getEventBus } from "./event_bus.js";

export const DESKTOP_ACTION_EVENT = "desktop_action";

/** Per-operation wall clock. Screenshots and app launches get more room. */
const OP_TIMEOUT_MS: Record<string, number> = {
  handshake: 15000,
  list_apps: 20000,
  list_windows: 15000,
  snapshot: 30000,
  screenshot: 30000,
  launch: 45000,
  close: 15000,
  wait: 35000,
};
const DEFAULT_TIMEOUT_MS = 20000;

/** A reply larger than this is a runtime bug, not a payload. */
const MAX_REPLY_BYTES = 24 * 1024 * 1024;
const MAX_CAPTURE_CHARS = 12 * 1024 * 1024;

export interface CaptureImage {
  save(target: string): void;
}

export interface CaptureResult {
  image: CaptureImage;
  width: number;
  height: number;
  scale_factor: number;
  data_uri: string;
}

export interface DesktopMetrics {
  width: number;
  height: number;
  scale_factor: number;
  monitors: unknown[];
}

export class DesktopError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "DesktopError";
  }
}

function scriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "native", "win_uia_runtime.ps1");
}

function toolTempDir(): string {
  const dir = path.join(os.tmpdir(), "ovolve-desktop");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function powershell(): string {
  return process.env["OVOLVE_POWERSHELL"] || "powershell.exe";
}

function audit(op: string, ok: boolean, detail: Record<string, unknown>): void {
  try {
    void getEventBus().emit(DESKTOP_ACTION_EVENT, { op, ok, ...detail, timestamp: Date.now() });
  } catch {
    // the audit trail is not worth failing an action over
  }
}

function runOp(request: Record<string, unknown>): Record<string, any> {
  if (process.platform !== "win32") {
    throw new DesktopError("unsupported_platform", "desktop control is only available on Windows");
  }
  const script = scriptPath();
  if (!fs.existsSync(script)) {
    throw new DesktopError("runtime_missing", `desktop runtime not found at ${script}`);
  }

  const dir = toolTempDir();
  const stamp = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const reqPath = path.join(dir, `op-${stamp}.json`);
  const resPath = path.join(dir, `res-${stamp}.json`);
  fs.writeFileSync(reqPath, JSON.stringify(request), "utf8");

  const op = String(request["op"] ?? "");
  const timeout = OP_TIMEOUT_MS[op] ?? DEFAULT_TIMEOUT_MS;
  const proc = spawnSync(
    powershell(),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, reqPath, resPath],
    { timeout, windowsHide: true, maxBuffer: MAX_REPLY_BYTES, encoding: "utf8" },
  );

  try {
    if (proc.error) {
      const code = (proc.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? "timeout" : "spawn_failed";
      throw new DesktopError(code, `desktop runtime did not answer (${op}): ${proc.error.message}`);
    }
    if (!fs.existsSync(resPath)) {
      const tail = String(proc.stderr || "").trim().slice(-600);
      throw new DesktopError(
        "no_reply",
        `desktop runtime produced no reply (${op}, exit=${proc.status})${tail ? `: ${tail}` : ""}`,
      );
    }
    const raw = fs.readFileSync(resPath, "utf8");
    if (raw.length > MAX_REPLY_BYTES) {
      throw new DesktopError("reply_too_large", `desktop reply exceeded ${MAX_REPLY_BYTES} bytes`);
    }
    let payload: Record<string, any>;
    try {
      payload = JSON.parse(raw);
    } catch (err) {
      throw new DesktopError("bad_reply", `desktop reply was not JSON: ${String(err)}`);
    }
    if (!payload["ok"]) {
      const info = payload["error"] ?? {};
      throw new DesktopError(String(info["code"] || "action_failed"), String(info["message"] || "desktop action failed"));
    }
    return payload;
  } finally {
    for (const p of [reqPath, resPath]) {
      try { fs.unlinkSync(p); } catch { /* already gone */ }
    }
  }
}

function readCapture(payload: Record<string, any>): CaptureResult {
  const pngPath = String(payload["path"] || "");
  if (!pngPath || !fs.existsSync(pngPath)) {
    throw new DesktopError("capture_missing", "desktop runtime reported a capture but wrote no image");
  }
  const bytes = fs.readFileSync(pngPath);
  try { fs.unlinkSync(pngPath); } catch { /* best effort */ }
  const dataUri = `data:image/png;base64,${bytes.toString("base64")}`;
  if (dataUri.length > MAX_CAPTURE_CHARS) {
    throw new DesktopError("capture_too_large", `screenshot exceeded ${MAX_CAPTURE_CHARS} characters`);
  }
  const width = Number(payload["width"] || 0);
  const height = Number(payload["height"] || 0);
  const scale = Number(payload["dpi_scale"] || 1);
  return {
    image: {
      save(target: string): void {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes);
      },
    },
    width,
    height,
    scale_factor: scale,
    data_uri: dataUri,
  };
}

// ── operations the tools call ────────────────────────────────────────────────

export function handshake(): Record<string, any> {
  const reply = runOp({ op: "handshake" });
  audit("handshake", true, { runtime: reply["runtime"] });
  return reply;
}

export function list_apps(): Array<Record<string, unknown>> {
  const reply = runOp({ op: "list_apps" });
  audit("list_apps", true, { count: (reply["apps"] || []).length });
  return reply["apps"] || [];
}

export function list_windows(app: string): Array<Record<string, unknown>> {
  const reply = runOp({ op: "list_windows", app });
  audit("list_windows", true, { app, count: (reply["windows"] || []).length });
  return reply["windows"] || [];
}

export function snapshot(app: string, opts: { window?: unknown; includeScreenshot?: boolean } = {}): Record<string, any> {
  const reply = runOp({
    op: "snapshot",
    app,
    window: opts.window ?? null,
    includeScreenshot: Boolean(opts.includeScreenshot),
  });
  audit("snapshot", true, { app, nodes: reply["nodes"], truncated: reply["truncated"] });
  return reply;
}

export function element_action(app: string, element: string, action: string, opts: { window?: unknown } = {}): void {
  runOp({ op: "element_action", app, element, action, window: opts.window ?? null });
  audit("element_action", true, { app, element, action });
}

export function set_value(app: string, element: string, value: string, opts: { window?: unknown } = {}): void {
  runOp({ op: "set_value", app, element, value, window: opts.window ?? null });
  audit("set_value", true, { app, element, chars: value.length });
}

export function launch(target: string, opts: { args?: string; timeoutMs?: number } = {}): Record<string, any> {
  const reply = runOp({
    op: "launch",
    path: target,
    args: opts.args ?? "",
    timeout_ms: opts.timeoutMs ?? 15000,
  });
  audit("launch", true, { target, pid: reply["pid"] });
  return reply;
}

export function closeApp(app: string, opts: { force?: boolean } = {}): void {
  runOp({ op: "close", app, force: Boolean(opts.force) });
  audit("close", true, { app, force: Boolean(opts.force) });
}

export function focusWindow(app: string, opts: { window?: unknown } = {}): Record<string, any> {
  const reply = runOp({ op: "focus", app, window: opts.window ?? null });
  audit("focus", true, { app });
  return reply;
}

export function wait(ms: number): void {
  const clamped = Math.max(0, Math.min(30000, Math.trunc(ms)));
  runOp({ op: "wait", ms: clamped });
}

// ── the synchronous surface the computer-use tools bind to ───────────────────

export function capture_screen(opts: { roi: [number, number, number, number] | null; quality: number }): CaptureResult {
  const reply = runOp({ op: "screenshot", roi: opts.roi ?? null, quality: opts.quality });
  const capture = readCapture(reply);
  audit("screenshot", true, { width: capture.width, height: capture.height });
  return capture;
}

export function click(opts: { x: number; y: number; button: string; clicks: number }): void {
  runOp({ op: "click", x: opts.x, y: opts.y, button: opts.button, clicks: opts.clicks });
  audit("click", true, { x: opts.x, y: opts.y, button: opts.button, clicks: opts.clicks });
}

export function move_cursor(opts: { x: number; y: number; smooth: boolean }): void {
  runOp({ op: "move", x: opts.x, y: opts.y, smooth: opts.smooth });
  audit("move", true, { x: opts.x, y: opts.y });
}

export function type_unicode(text: string, opts: { delay_per_char: number }): void {
  runOp({ op: "type", text, delay_per_char: opts.delay_per_char });
  audit("type", true, { chars: text.length });
}

export function press_key(key: string): void {
  runOp({ op: "press_key", key });
  audit("press_key", true, { key });
}

export function drag(
  sx: number,
  sy: number,
  ex: number,
  ey: number,
  opts: { duration: number },
): void {
  runOp({ op: "drag", start_x: sx, start_y: sy, end_x: ex, end_y: ey, duration: opts.duration });
  audit("drag", true, { from: [sx, sy], to: [ex, ey] });
}

export function scroll(clicks: number, opts: { x: number | null; y: number | null }): void {
  runOp({ op: "scroll", clicks, x: opts.x, y: opts.y });
  audit("scroll", true, { clicks });
}

export function get_metrics(): DesktopMetrics {
  const reply = handshake();
  const bounds = reply["bounds"] ?? {};
  return {
    width: Number(bounds["width"] || 0),
    height: Number(bounds["height"] || 0),
    scale_factor: Number(reply["dpi_scale"] || 1),
    monitors: [],
  };
}

/** Everything the host can bind, in one object. */
export const native_desktop = {
  capture_screen,
  click,
  move_cursor,
  type_unicode,
  press_key,
  drag,
  scroll,
  get_metrics,
};
