// src/lib/toolTrace.ts
// The tool-trace state and presentation layer.
// Encapsulates run state, tool normalization, duration formatting, and semantic action labeling.

import type { ReasoningBlock, ToolCall } from '@apptypes/index'

export type ToolStatus =
  | 'pending'
  | 'running'
  | 'needs_confirmation'
  | 'needs_input'
  | 'completed'
  | 'failed'
  | 'denied'
  | 'interrupted'

const TOOL_STATUSES: readonly ToolStatus[] = [
  'pending',
  'running',
  'needs_confirmation',
  'needs_input',
  'completed',
  'failed',
  'denied',
  'interrupted',
]

const STATUS_ALIASES: Record<string, ToolStatus> = {
  queued: 'pending',
  waiting: 'pending',
  started: 'running',
  executing: 'running',
  in_progress: 'running',
  'in-progress': 'running',
  running_tool: 'running',
  awaiting_confirmation: 'needs_confirmation',
  confirm: 'needs_confirmation',
  waiting_input: 'needs_input',
  ask_user: 'needs_input',
  awaiting_input: 'needs_input',
  success: 'completed',
  succeeded: 'completed',
  done: 'completed',
  ok: 'completed',
  finished: 'completed',
  complete: 'completed',
  error: 'failed',
  errored: 'failed',
  failure: 'failed',
  rejected: 'denied',
  refused: 'denied',
  cancelled: 'interrupted',
  canceled: 'interrupted',
  aborted: 'interrupted',
  timeout: 'interrupted',
  stopped: 'interrupted',
}

/** Normalize raw status string into standard ToolStatus. */
export function normalizeToolStatus(raw: unknown): ToolStatus {
  if (typeof raw !== 'string') return 'running'
  const key = raw.trim().toLowerCase().replace(/\s+/g, '_')
  if ((TOOL_STATUSES as readonly string[]).includes(key)) return key as ToolStatus
  return STATUS_ALIASES[key] ?? 'running'
}

export const STATUS_WEIGHT: Record<ToolStatus, number> = {
  pending: 1,
  needs_input: 2,
  needs_confirmation: 3,
  running: 10,
  interrupted: 15,
  denied: 20,
  failed: 21,
  completed: 22,
}

/** Fold two observed states of the same call into one, newest-but-settled wins. */
export function advanceStatus(current: unknown, incoming: unknown): ToolStatus {
  const a = normalizeToolStatus(current)
  const b = normalizeToolStatus(incoming)
  return STATUS_WEIGHT[b] >= STATUS_WEIGHT[a] ? b : a
}

const IN_FLIGHT: readonly ToolStatus[] = ['pending', 'running', 'needs_confirmation', 'needs_input']

/** Check whether a tool call is currently running/live. */
export function isLiveCall(call: ToolCall, working: boolean): boolean {
  if (call.completedAt) return false
  if (!working) return false
  return IN_FLIGHT.includes(normalizeToolStatus(call.status))
}

/** Determine if a call has failed. */
export function isFailedCall(call: ToolCall): boolean {
  const st = normalizeToolStatus(call.status)
  if (st === 'failed') return true
  return typeof call.exitCode === 'number' && call.exitCode !== 0
}

/** Milliseconds to human-readable duration string. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s'
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`
  const s = ms / 1000
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`
  const m = Math.floor(s / 60)
  const rem = Math.round(s - m * 60)
  return rem > 0 ? `${m}m ${rem}s` : `${m}m`
}

/** Whole-second duration string for turn header. */
export function formatTurnDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return ''
  const total = Math.max(1, Math.round(ms / 1000))
  if (total < 60) return `${total}s`
  const m = Math.floor(total / 60)
  const s = total % 60
  return s ? `${m}m ${s}s` : `${m}m`
}

/** Extract basename of path (handles both forward and backward slashes). */
export function extractFilename(pathStr: string): string {
  if (!pathStr) return ''
  const parts = String(pathStr).replace(/\\/g, '/').split('/')
  return parts[parts.length - 1] || parts[parts.length - 2] || ''
}

/** Parse any raw timestamp (seconds or ms, string or number) to epoch milliseconds. */
export function toEpochMs(val: unknown): number | null {
  if (typeof val === 'string') {
    const num = Number(val)
    if (!isNaN(num) && num > 0) return num < 100_000_000_000 ? num * 1000 : num
    const parsed = Date.parse(val)
    if (!isNaN(parsed) && parsed > 0) return parsed
    return null
  }
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return null
  return val < 100_000_000_000 ? val * 1000 : val
}

/** Wall-clock duration of a tool call. */
export function durationOf(call: ToolCall): number | null {
  const start = toEpochMs(call.timestamp)
  const end = toEpochMs(call.completedAt)
  if (!start || !end || end < start) return null
  return end - start
}

export interface DiffStat {
  added: number
  removed: number
}

/** Count added/removed lines in unified diff text. */
export function diffStat(patchOrContent: string): DiffStat {
  if (!patchOrContent) return { added: 0, removed: 0 }
  let added = 0
  let removed = 0
  for (const line of patchOrContent.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++
    else if (line.startsWith('-') && !line.startsWith('---')) removed++
  }
  return { added, removed }
}

/** Mark streaming reasoning blocks as complete once content or tools arrive. */
export function endReasoningPhase(
  reasoning: ReasoningBlock[],
  endedAtSec: number,
): ReasoningBlock[] {
  if (!reasoning.some((r) => r.streaming)) return reasoning
  return reasoning.map((r) =>
    r.streaming ? { ...r, streaming: false, endedAt: r.endedAt ?? endedAtSec } : r,
  )
}

/** Extract structured file edit diff parameters from a ToolCall. */
export function editDiffOf(call: ToolCall) {
  const args = (call.args || {}) as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' && v ? v : '')
  const path =
    str(args.TargetFile) ||
    str(args.path) ||
    str(args.file_path) ||
    str(args.filePath) ||
    str(args.target)
  const target =
    str(args.TargetContent) ||
    str(args.target_content) ||
    str(args.targetContent) ||
    str(args.old_content) ||
    str(args.oldContent)
  const replacement =
    str(args.ReplacementContent) ||
    str(args.replacement_content) ||
    str(args.replacementContent) ||
    str(args.CodeContent) ||
    str(args.code_content) ||
    str(args.codeContent) ||
    str(args.content) ||
    str(args.code) ||
    str(args.text) ||
    str(args.new_content) ||
    str(args.newContent)
  const startLineRaw = args.StartLine ?? args.start_line ?? args.startLine
  const startLine =
    typeof startLineRaw === 'number'
      ? startLineRaw
      : typeof startLineRaw === 'string' && /^\d+$/.test(startLineRaw)
        ? Number(startLineRaw)
        : 1

  const fromResult = diffStat(String(call.result ?? ''))
  let added = fromResult.added
  let removed = fromResult.removed
  if (added === 0 && removed === 0) {
    if (replacement) added = replacement.split('\n').length
    if (target) removed = target.split('\n').length
  }
  if (added === 0 && removed === 0) added = 1

  return {
    path,
    filename: extractFilename(path),
    target,
    replacement,
    startLine,
    added,
    removed,
    created: /write_to_file|write_file|create/i.test(call.toolName || ''),
  }
}

export interface TurnSummary {
  steps: number
  needsAttention: number
  failed: number
}

/** Summarize tool calls in a turn. */
export function summarizeTurn(toolCalls: ToolCall[]): TurnSummary {
  let needsAttention = 0
  let failed = 0

  for (const c of toolCalls) {
    const st = normalizeToolStatus(c.status)
    if (st === 'needs_confirmation' || st === 'needs_input') needsAttention++
    if (isFailedCall(c)) failed++
  }

  return { steps: toolCalls.length, needsAttention, failed }
}

/** Translate raw tool name into a semantic, user-facing action verb. */
export function getToolActionLabel(toolName?: string, t?: any): string {
  if (!toolName) return t ? t('activityFeed.toolLabel', '执行工具') : '执行工具'
  const name = toolName.toLowerCase()
  if (
    name.includes('read_file') ||
    name.includes('readfile') ||
    name.includes('view_file') ||
    name.includes('read_text')
  ) {
    return t ? t('activityFeed.actionReading', '读取文件') : '读取文件'
  }
  if (
    name.includes('write_to_file') ||
    name.includes('writefile') ||
    name.includes('create_file') ||
    name.includes('replace_file') ||
    name.includes('edit_file') ||
    name.includes('file_write') ||
    name.includes('edit')
  ) {
    return t ? t('activityFeed.actionEditing', '写入文件') : '写入文件'
  }
  if (
    name.includes('find_by_name') ||
    name.includes('find_file') ||
    name.includes('findfile') ||
    name.includes('glob')
  ) {
    return t ? t('activityFeed.actionFinding', '查找文件') : '查找文件'
  }
  if (
    name.includes('grep_search') ||
    name.includes('search_content') ||
    name.includes('grep') ||
    name.includes('search_code')
  ) {
    return t ? t('activityFeed.actionSearching', '搜索内容') : '搜索内容'
  }
  if (
    name.includes('run_command') ||
    name.includes('shell_executor') ||
    name.includes('terminal') ||
    name.includes('exec') ||
    name.includes('bash') ||
    name.includes('powershell')
  ) {
    return t ? t('activityFeed.actionExecuting', '执行命令') : '执行命令'
  }
  if (name.includes('ask_user') || name.includes('ask_question')) {
    return t ? t('activityFeed.actionAsking', '询问用户') : '询问用户'
  }
  if (name.includes('web_search') || name.includes('search_web')) {
    return t ? t('activityFeed.actionWebSearch', '全网检索') : '全网检索'
  }
  if (name.includes('read_url') || name.includes('read_browser') || name.includes('fetch')) {
    return t ? t('activityFeed.actionWebFetch', '读取网页') : '读取网页'
  }
  return toolName
}

/** Extract prominent detail (target file, pattern, or command line) for tool row display. */
export function resolveToolDetail(call: ToolCall): { type: 'chip' | 'inline'; text: string } {
  const args = (call.args || {}) as Record<string, unknown>
  const name = (call.toolName || '').toLowerCase()

  // Read or view file
  if (name.includes('read') || name.includes('view_file')) {
    const rawPath = args.AbsolutePath ?? args.targetFile ?? args.path ?? args.file ?? args.filePath ?? ''
    const fn = extractFilename(String(rawPath))
    if (fn) return { type: 'chip', text: fn }
    if (rawPath) {
      const s = String(rawPath)
      return { type: 'chip', text: s.length > 35 ? '…' + s.slice(-32) : s }
    }
  }

  // Write or edit file
  if (name.includes('write') || name.includes('replace_file') || name.includes('edit')) {
    const rawPath = args.TargetFile ?? args.targetFile ?? args.path ?? args.file ?? args.filePath ?? ''
    const fn = extractFilename(String(rawPath))
    if (fn) return { type: 'chip', text: fn }
    if (rawPath) {
      const s = String(rawPath)
      return { type: 'chip', text: s.length > 35 ? '…' + s.slice(-32) : s }
    }
  }

  // Find by name
  if (name.includes('find_by_name') || name.includes('find_file') || name.includes('findfile')) {
    const pattern = args.Pattern ?? args.pattern ?? ''
    const dir = args.SearchDirectory ?? args.dir ?? args.path ?? ''
    const parts = [pattern, dir].filter(Boolean)
    return { type: 'inline', text: parts.length > 0 ? `· ${parts.join(' · ')}` : '' }
  }

  // Grep search
  if (name.includes('grep') || name.includes('search_content') || name.includes('search_code')) {
    const query = args.Query ?? args.query ?? args.pattern ?? ''
    const dir = args.SearchPath ?? args.path ?? ''
    const parts = [query ? `"${query}"` : '', dir].filter(Boolean)
    return { type: 'inline', text: parts.length > 0 ? `· ${parts.join(' · ')}` : '' }
  }

  // Command execution
  if (
    name.includes('command') ||
    name.includes('shell') ||
    name.includes('exec') ||
    name.includes('terminal')
  ) {
    const cmd = args.CommandLine ?? args.command ?? args.cmd ?? ''
    const firstLine = String(cmd).trim().split('\n')[0]
    return { type: 'chip', text: firstLine.length > 40 ? firstLine.slice(0, 40) + '…' : firstLine }
  }

  // Generic summary or role
  const summary = args.toolSummary ?? args.Role ?? args.Prompt ?? args.query ?? args.url ?? ''
  if (summary) {
    const s = String(summary).trim()
    return { type: 'inline', text: `· ${s.length > 40 ? s.slice(0, 40) + '…' : s}` }
  }

  return { type: 'inline', text: '' }
}

/** Last non-empty line of the reasoning text — live preview beside 正在思考. */
export function lastReasoningLine(text?: string): string {
  if (!text) return ''
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (line) return line
  }
  return ''
}

/**
 * How long reasoning took, in whole seconds floored at 1.
 * Returns null if start timestamp was never recorded.
 */
export function reasoningSeconds(
  startedAt?: number,
  endedAt?: number,
  isLive?: boolean,
  now = Date.now(),
): number | null {
  if (startedAt == null) return null
  const end = endedAt ?? (isLive ? now : null)
  if (end == null) return null
  return Math.max(1, Math.round((end - startedAt) / 1000))
}

/** Format duration into 0.1s precision string ("1 分 23.9 秒" or "0.8 秒"). */
export function formatWorkingDuration(ms: number, t: any): string {
  const secs = Math.max(0.1, Math.round(ms / 100) / 10)
  const whole = Math.floor(secs)
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor((whole % 3600) / 60)
  const seconds = secs - hours * 3600 - minutes * 60
  const parts: string[] = []
  if (hours > 0) parts.push(t('activityFeed.durationHour', '{{n}} 时', { n: hours }))
  if (hours > 0 || minutes > 0) {
    parts.push(t('activityFeed.durationMinute', '{{n}} 分', { n: minutes }))
  }
  parts.push(t('activityFeed.durationSecond', '{{n}} 秒', { n: seconds.toFixed(1) }))
  return parts.join(' ')
}
