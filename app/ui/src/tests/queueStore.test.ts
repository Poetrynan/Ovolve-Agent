// src/tests/queueStore.test.ts
// The queue store is a MIRROR of the backend queue — these tests cover snapshot
// application, the pure reorder the drag handle / arrow keys drive, and the
// 插话 delivery contract. The queue's real ordering / pause / take-next logic
// lives in TypeScript (app/engine/messaging.ts) and is tested there.
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  useQueueStore,
  reorderQueued,
  QUEUE_STEER_OPTIONS,
  attachmentCountOf,
  readQueueExpanded,
  writeQueueExpanded,
  type QueuedPrompt,
} from '@store/queueStore'
import { useAgentStore } from '@store/agentStore'

const act = useQueueStore.getState

function reset() {
  useQueueStore.setState({
    items: [],
    paused: false,
    pauseReason: null,
  })
}

/** Build a backend-shaped snapshot payload (queuedAt is epoch SECONDS). */
function snap(texts: string[], opts: { paused?: boolean; reason?: string | null } = {}) {
  return {
    items: texts.map((text, i) => ({
      id: `srv-${i}`,
      text,
      delivery: 'queue',
      queuedAt: 1_700_000_000 + i,
    })),
    paused: opts.paused ?? false,
    pauseReason: opts.reason ?? null,
  }
}

describe('queueStore (backend mirror)', () => {
  beforeEach(reset)

  it('applySnapshot replaces items in server order', () => {
    act().applySnapshot(snap(['a', 'b', 'c']))
    expect(act().items.map((i) => i.text)).toEqual(['a', 'b', 'c'])
  })

  it('converts backend epoch-seconds to millis', () => {
    act().applySnapshot(snap(['a']))
    expect(act().items[0].queuedAt).toBe(1_700_000_000 * 1000)
  })

  it('maps the steer delivery flag', () => {
    act().applySnapshot({
      items: [{ id: 'x', text: 'urgent', delivery: 'steer', queuedAt: 1 }],
      paused: false,
      pauseReason: null,
    })
    expect(act().items[0].delivery).toBe('steer')
  })

  it('defaults unknown delivery to queue', () => {
    act().applySnapshot({
      items: [{ id: 'x', text: 'plain', delivery: 'whatever', queuedAt: 1 }],
      paused: false,
      pauseReason: null,
    })
    expect(act().items[0].delivery).toBe('queue')
  })

  it('carries paused + reason through', () => {
    act().applySnapshot(snap(['a'], { paused: true, reason: 'interrupted' }))
    expect(act().paused).toBe(true)
    expect(act().pauseReason).toBe('interrupted')
  })

  it('an empty snapshot clears the queue', () => {
    act().applySnapshot(snap(['a', 'b']))
    act().applySnapshot(snap([]))
    expect(act().items).toHaveLength(0)
  })

  it('depth reports the number of pending items', () => {
    act().applySnapshot(snap(['a', 'b', 'c']))
    expect(act().depth()).toBe(3)
  })

  it('tolerates a malformed payload without throwing', () => {
    act().applySnapshot({ items: undefined as any, paused: false, pauseReason: null })
    expect(act().items).toEqual([])
  })
})

// ── 排序 ──
describe('reorderQueued', () => {
  const mk = (ids: string[]): QueuedPrompt[] =>
    ids.map((id, i) => ({ id, text: id, delivery: 'queue', queuedAt: i, contextRefs: [] }))
  const ids = (rows: QueuedPrompt[]) => rows.map((r) => r.id)

  it('moves a prompt one slot down', () => {
    expect(ids(reorderQueued(mk(['a', 'b', 'c']), 'a', 'b'))).toEqual(['b', 'a', 'c'])
  })

  it('moves a prompt one slot up', () => {
    expect(ids(reorderQueued(mk(['a', 'b', 'c']), 'c', 'b'))).toEqual(['a', 'c', 'b'])
  })

  it('jumps a prompt to the far end, matching a drag onto the last row', () => {
    expect(ids(reorderQueued(mk(['a', 'b', 'c']), 'a', 'c'))).toEqual(['b', 'c', 'a'])
  })

  it('returns the SAME array for a no-op, so callers skip the round-trip', () => {
    const items = mk(['a', 'b'])
    expect(reorderQueued(items, 'a', 'a')).toBe(items)
  })

  it('returns the SAME array for an unknown id', () => {
    const items = mk(['a', 'b'])
    expect(reorderQueued(items, 'zz', 'a')).toBe(items)
  })

  it('does not mutate its input', () => {
    const items = mk(['a', 'b', 'c'])
    reorderQueued(items, 'a', 'c')
    expect(ids(items)).toEqual(['a', 'b', 'c'])
  })
})

// ── 插话的交付契约 ──
describe('QUEUE_STEER_OPTIONS', () => {
  it('steer() with no options hard-preempts the running turn', () => {
    const sent: any[] = []
    useAgentStore.setState({
      _ws: { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) },
    } as any)

    expect(useAgentStore.getState().steer('go')).toBe(true)
    expect(sent[0].type).toBe('steer')
    expect(sent[0].payload.immediate).toBe(true)
    expect(sent[0].payload.urgent_interrupt).toBe(true)
  })

  it('steer() with QUEUE_STEER_OPTIONS injects at the next safe boundary', () => {
    const sent: any[] = []
    useAgentStore.setState({
      _ws: { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) },
    } as any)

    expect(useAgentStore.getState().steer('go', QUEUE_STEER_OPTIONS)).toBe(true)
    expect(sent[0].payload.immediate).toBe(false)
    expect(sent[0].payload.urgent_interrupt).toBe(false)
  })

  it('steer() refuses empty text without touching the socket', () => {
    const sent: any[] = []
    useAgentStore.setState({
      _ws: { readyState: 1, send: (s: string) => sent.push(JSON.parse(s)) },
    } as any)

    expect(useAgentStore.getState().steer('   ')).toBe(false)
    expect(sent).toHaveLength(0)
  })

  afterEach(() => {
    useAgentStore.setState({ _ws: null } as any)
  })
})

// ── 附件随行 ──
describe('queued context refs', () => {
  beforeEach(reset)

  const withRefs = (refs: any[]) => ({
    items: [{ id: 'x', text: 'look', delivery: 'queue', queuedAt: 1, contextRefs: refs }],
    paused: false,
    pauseReason: null,
  })

  it('keeps the refs the backend stored on the item', () => {
    act().applySnapshot(withRefs([
      { kind: 'image', ref: 'data:image/png;base64,AA', label: 'shot.png' },
      { kind: 'file', ref: 'D:/w/src/a.ts', label: 'a.ts' },
    ]))
    expect(act().items[0].contextRefs).toEqual([
      { kind: 'image', ref: 'data:image/png;base64,AA', label: 'shot.png' },
      { kind: 'file', ref: 'D:/w/src/a.ts', label: 'a.ts' },
    ])
  })

  it('drops malformed refs instead of rendering an empty chip', () => {
    act().applySnapshot(withRefs([
      { kind: 'file', ref: 'ok.ts', label: 'ok.ts' },
      { kind: 42, ref: 'bad.ts' },
      { ref: 'no-kind.ts' },
      null,
    ]))
    expect(act().items[0].contextRefs).toEqual([{ kind: 'file', ref: 'ok.ts', label: 'ok.ts' }])
  })

  it('defaults to no refs when the item carries none', () => {
    act().applySnapshot(snap(['plain']))
    expect(act().items[0].contextRefs).toEqual([])
  })

  it('counts only the refs that are attachments, not mentions', () => {
    expect(attachmentCountOf([
      { kind: 'file', ref: 'a.ts', label: 'a.ts' },
      { kind: 'image', ref: 'b.png', label: 'b.png' },
      { kind: 'dir', ref: 'src', label: 'src' },
      { kind: 'git_diff', ref: '', label: 'diff' },
    ])).toBe(2)
    expect(attachmentCountOf([])).toBe(0)
  })
})

// ── 队列在脚下变化的守卫 ──
describe('snapshotRev', () => {
  beforeEach(reset)

  it('bumps on every applied snapshot and nowhere else', () => {
    const start = act().snapshotRev
    act().applySnapshot(snap(['a']))
    expect(act().snapshotRev).toBe(start + 1)
    act().applySnapshot(snap(['a']))
    expect(act().snapshotRev).toBe(start + 2)
    useQueueStore.setState({ items: [] })
    expect(act().snapshotRev).toBe(start + 2)
  })
})

// ── 折叠记忆 ──
describe('queue collapse memory', () => {
  const store = new Map<string, string>()
  const fakeStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => { store.set(k, v) },
  }

  afterEach(() => {
    store.clear()
    delete (globalThis as any).localStorage
  })

  it('is expanded when nothing was ever stored', () => {
    expect(readQueueExpanded('s1')).toBe(true)
  })

  it('round-trips a collapse and is scoped per session', () => {
    ;(globalThis as any).localStorage = fakeStorage
    writeQueueExpanded('s1', false)
    expect(readQueueExpanded('s1')).toBe(false)
    expect(readQueueExpanded('s2')).toBe(true)
    writeQueueExpanded('s1', true)
    expect(readQueueExpanded('s1')).toBe(true)
  })

  it('does not throw when storage is unavailable', () => {
    expect(() => writeQueueExpanded('s1', false)).not.toThrow()
  })
})
