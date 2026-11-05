import { create } from 'zustand'
import type { GitStatus } from '@apptypes/index'
import {
  checkoutBranch,
  commitChanges,
  createAndCheckoutBranch,
  fetchGitBranches,
  fetchGitStatus,
  fetchWorktreeStatus,
  mergeWorktree,
  pushBranch,
  removeWorktree,
  restoreGitChanges,
  type CommitResult,
  type WorktreeStatusPayload,
} from '@lib/gitApi'
import { useAgentStore } from '@store/agentStore'

/** Steady-state re-read interval shared by every git widget in the app. */
const GIT_POLL_MS = 10_000

let _inflight: Promise<void> | null = null
let _watchers = 0
let _timer: number | null = null

interface GitState {
  status: GitStatus | null
  branches: string[]
  /** Null until the first fetch; `isWorktree: false` for ordinary chats. */
  worktree: WorktreeStatusPayload | null
  loading: boolean
  error: string | null
  refresh: (opts?: { background?: boolean }) => Promise<void>
  restore: (paths?: string[]) => Promise<void>
  checkout: (branch: string) => Promise<void>
  createAndCheckout: (name: string) => Promise<void>
  /** Commit from the panel. Empty message → backend drafts one with `model`. */
  commit: (opts: { message: string; includeUnstaged: boolean; push: boolean; model?: string }) => Promise<CommitResult>
  push: () => Promise<void>
  mergeWorktreeInto: (target?: string) => Promise<void>
  disposeWorktree: (deleteBranch?: boolean) => Promise<{ keptBranch: boolean }>
}

export const useGitStore = create<GitState>((set, get) => ({
  status: null,
  branches: [],
  worktree: null,
  loading: false,
  error: null,

  refresh: (opts) => {
    const background = Boolean(opts?.background)
    if (_inflight) {
      return background ? _inflight : _inflight.then(() => get().refresh())
    }
    if (!background) set({ loading: true, error: null })
    _inflight = (async () => {
      try {
        const [status, branchInfo] = await Promise.all([
          fetchGitStatus(),
          fetchGitBranches().catch(() => ({ current: '', branches: [] as string[] })),
        ])
        set({
          status,
          branches: branchInfo.branches,
          loading: false,
          error: null,
        })
      } catch (e: any) {
        set({ loading: false, error: e?.message || '无法读取 Git 状态' })
      } finally {
        _inflight = null
      }
    })()
    return _inflight
  },

  restore: async (paths) => {
    await restoreGitChanges(paths)
    await get().refresh()
  },

  checkout: async (branch) => {
    await checkoutBranch(branch)
    await get().refresh()
  },

  createAndCheckout: async (name) => {
    await createAndCheckoutBranch(name)
    await get().refresh()
  },

  commit: async (opts) => {
    const result = await commitChanges(opts)
    // Refresh even when the push half failed — the commit landed, so the panel
    // must stop showing those files as uncommitted.
    await get().refresh()
    return result
  },

  push: async () => {
    await pushBranch()
    await get().refresh()
  },

  mergeWorktreeInto: async (target) => {
    try {
      await mergeWorktree(target)
    } finally {
      // A refusal is itself a state change to re-read: the main folder may have
      // moved off the base branch since the panel last polled.
      await get().refresh()
    }
  },

  disposeWorktree: async (deleteBranch) => {
    const result = await removeWorktree(deleteBranch)
    // The conversation now points at the project folder, so every panel above
    // this one is looking at a different repository state until we re-read it.
    await get().refresh()
    return result
  },
}))

// Re-fetch git state immediately whenever the visible session changes — in a
// multi-window setup each window has its own session/workspace, so the panel
// must swap in step with the switch instead of waiting for the 12s poll tick.
// Guard on actual value change to avoid a refresh loop while a `set` inside
// refresh() propagates.
//
// Deliberately NO eager `status: null` clear here. There used to be one, to
// avoid showing a stale branch/change count through the network round-trip, but
// sessions inside one window all share that window's workspace — so the git
// state is IDENTICAL before and after a session switch, and blanking it bought
// nothing. What it cost was a visible jerk in the right-hand panel on every
// switch and every new chat: `status: null` collapsed the change block to the
// 「非 Git 仓库」 placeholder and the branch chip to '…', then ~one round-trip
// later everything expanded back. Three renders (null → loading → resolved) for
// a value that never changed. Now `refresh()` swaps the new status in with a
// single update and the panel simply holds its last known state meanwhile.
let __lastSid = useAgentStore.getState().sessionId
useAgentStore.subscribe((state) => {
  if (state.sessionId !== __lastSid) {
    __lastSid = state.sessionId
    void useGitStore.getState().refresh()
  }
})

// ── one clock for every git widget ──────────────────────────────────────
function _tick() {
  if (typeof document !== 'undefined' && document.hidden) return
  void useGitStore.getState().refresh({ background: true })
}

function _onVisible() {
  if (typeof document === 'undefined' || !document.hidden) _tick()
}

/** Join the git clock; call the returned function to leave. */
export function watchGit(): () => void {
  _watchers += 1
  if (_watchers === 1 && typeof window !== 'undefined') {
    _timer = window.setInterval(_tick, GIT_POLL_MS)
    window.addEventListener('focus', _tick)
    document.addEventListener('visibilitychange', _onVisible)
  }
  return () => {
    _watchers = Math.max(0, _watchers - 1)
    if (_watchers === 0 && _timer !== null) {
      window.clearInterval(_timer)
      window.removeEventListener('focus', _tick)
      document.removeEventListener('visibilitychange', _onVisible)
      _timer = null
    }
  }
}
