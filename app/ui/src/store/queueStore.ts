// src/store/queueStore.ts
// Prompt queue: UI mirror of the backend `MessageQueue.ui_*` layer.
//
// The backend is the single source of truth — all mutations go through WS events
// (queue_enqueue, queue_remove, queue_reorder, etc.) and the store only applies
// changes when the backend broadcasts a `queue_state` event back. This way:
//   1. The queue survives page-level "accidents" (F5 in dev mode).
//   2. Multiple windows (future) see the same queue.
//   3. Reconnect/refresh get the snapshot from the server immediately on connect.
//
// The local `items` array is a dumb projection — UI components read it for
// rendering the QueuePanel and drag-sort. Reordering is optimistic (the rows
// move on pointer-up) and the next `queue_state` confirms or corrects it.
import { create } from 'zustand'
import type { ContextRef } from '@store/composerContextStore'

/** How a queued prompt asked to be delivered. */
export type QueueDelivery = 'queue' | 'steer'

export interface QueuedPrompt {
  id: string
  /**
   * The prompt text. Non-resolvable mentions (@skill/@session/@subagent) are
   * already serialized into it by the composer; resolvable ones are NOT — they
   * ride on `contextRefs` and are resolved only when the prompt is taken.
   */
  text: string
  delivery: QueueDelivery
  /** When it was enqueued — used for the "等待 3 分钟" label. */
  queuedAt: number
  /**
   * Resolvable refs that rode along (@file/@dir/@git_diff/@image). Empty for a
   * text-only prompt. Restored into the composer when the item is withdrawn.
   */
  contextRefs: ContextRef[]
  /**
   * Why this ended up queued instead of doing what the user expected (2.4).
   * Empty when the outcome matched the request; a one-line explanation when it
   * didn't (e.g. "send" pressed mid-turn, or "steer" with nothing to steer).
   */
  fallbackReason?: string
}

/** Why the queue stopped draining on its own. */
export type PauseReason = 'interrupted' | 'error' | 'manual' | null

interface QueueState {
  items: QueuedPrompt[]
  paused: boolean
  pauseReason: PauseReason
  /**
   * Bumped ONLY by `applySnapshot` — it is the receipt for "the backend
   * answered". The panel records a mutation it has sent, and the next snapshot
   * is what confirms or refutes it. Our own optimistic writes deliberately do
   * NOT bump it, so a real snapshot is always distinguishable from our echo.
   */
  snapshotRev: number

  /** Apply a full snapshot from the backend `queue_state` event. */
  applySnapshot: (payload: { items: any[]; paused: boolean; pauseReason: string | null }) => void

  /** Number of items waiting. */
  depth: () => number
}

/**
 * Move `activeId` into `overId`'s slot — the same move a drag or an arrow-key
 * press makes. Pure and total: an unknown id or a no-op returns the input
 * UNCHANGED (same reference), so a caller can skip the round-trip.
 */
export function reorderQueued(
  items: QueuedPrompt[],
  activeId: string,
  overId: string,
): QueuedPrompt[] {
  const from = items.findIndex((i) => i.id === activeId)
  const to = items.findIndex((i) => i.id === overId)
  if (from < 0 || to < 0 || from === to) return items
  const next = [...items]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved!)
  return next
}

/**
 * The 插话 delivery contract — and the reason it is a named constant.
 *
 * The backend's steer handler treats `immediate` / `urgent_interrupt` as the
 * signal to hard-preempt the running turn. `agentStore.steer` defaults BOTH to
 * true, so a call that omits them stops the work in flight and reads as 打断 —
 * the opposite of what 插话 promises. Every 插话 entry point goes through here
 * so the panel button and the composer shortcut cannot drift apart.
 */
export const QUEUE_STEER_OPTIONS = { immediate: false, urgent_interrupt: false } as const

/**
 * Which refs count as ATTACHMENTS. The queue row only uses this to print a
 * count, and withdraw uses it again to route them back to the attachment tray —
 * one definition, so "what is an attachment" cannot drift between the two.
 */
export const ATTACHMENT_REF_KINDS: readonly string[] = ['file', 'image']

export function attachmentCountOf(refs: ContextRef[]): number {
  return refs.filter((r) => ATTACHMENT_REF_KINDS.includes(r.kind)).length
}

function toPrompt(raw: any): QueuedPrompt {
  const rawRefs = Array.isArray(raw.contextRefs) ? raw.contextRefs : []
  return {
    id: raw.id ?? '',
    text: raw.text ?? '',
    delivery: raw.delivery === 'steer' ? 'steer' : 'queue',
    queuedAt: typeof raw.queuedAt === 'number' ? raw.queuedAt * 1000 : Date.now(),
    contextRefs: rawRefs
      .filter((r: any) => r && typeof r.kind === 'string' && typeof r.ref === 'string')
      .map((r: any) => ({
        kind: r.kind,
        ref: r.ref,
        label: typeof r.label === 'string' ? r.label : r.ref,
      })),
    fallbackReason: typeof raw.fallbackReason === 'string' ? raw.fallbackReason : '',
  }
}

export const useQueueStore = create<QueueState>((set, get) => ({
  items: [],
  paused: false,
  pauseReason: null,
  snapshotRev: 0,

  applySnapshot: (payload) => {
    set({
      items: (payload.items || []).map((raw: any) => toPrompt(raw)),
      paused: !!payload.paused,
      pauseReason: (payload.pauseReason as PauseReason) ?? null,
      snapshotRev: get().snapshotRev + 1,
    })
  },

  depth: () => get().items.length,
}))

// ── 折叠状态的记忆 ──────────────────────────────────────────────────────────
// 这只是偏好、不是队列事实，所以不进 items/paused 那一套：它跟着会话走，换会话
// 就该换一份。写不进去（隐私模式等）时静默降级为默认展开。

/** 折叠状态的记忆位置，按会话分开。 */
export function queueExpandedKey(sessionId: string): string {
  return `ovolve:queue-expanded:${sessionId || 'default'}`
}

export function readQueueExpanded(sessionId: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return true
    return localStorage.getItem(queueExpandedKey(sessionId)) !== '0'
  } catch {
    return true
  }
}

export function writeQueueExpanded(sessionId: string, expanded: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(queueExpandedKey(sessionId), expanded ? '1' : '0')
  } catch {
    // 折叠只是偏好，不值得因此打断操作。
  }
}
