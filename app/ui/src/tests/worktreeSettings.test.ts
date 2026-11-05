import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  WorktreeMergeError,
  fetchWorktreeStatus,
  fetchWorktreeOverview,
} from '../lib/gitApi'

describe('Worktree Git API & Utilities', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('WorktreeMergeError retains error message, error code, and conflict file paths', () => {
    const err = new WorktreeMergeError('Conflict detected', 'CONFLICT', ['src/index.ts', 'src/app.tsx'])
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('WorktreeMergeError')
    expect(err.message).toBe('Conflict detected')
    expect(err.code).toBe('CONFLICT')
    expect(err.conflictFiles).toEqual(['src/index.ts', 'src/app.tsx'])
  })

  it('fetchWorktreeStatus falls back safely to { isWorktree: false } when fetch fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network error')))
    const status = await fetchWorktreeStatus()
    expect(status).toEqual({ isWorktree: false })
  })

  it('fetchWorktreeOverview safely returns an empty array on non-strict failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Internal server error' }),
    }))
    const overview = await fetchWorktreeOverview(false)
    expect(overview).toEqual([])
  })

  it('fetchWorktreeOverview throws on strict failure so the settings UI knows to show retry', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => ({ error: 'Bad Gateway' }),
    }))
    await expect(fetchWorktreeOverview(true)).rejects.toThrow('worktree overview 502')
  })

  it('fetchWorktreeOverview parses groups on success', async () => {
    const mockGroups = [
      {
        repo: 'D:/Ovolve Agent',
        root: 'D:/Ovolve Agent/.agents/worktrees',
        repoBranch: 'main',
        repoDirty: false,
        operation: '',
        entries: [
          {
            sessionId: 's-123',
            title: 'Refactor feature',
            path: 'D:/Ovolve Agent/.agents/worktrees/chat-123',
            branch: 'ovolve/refactor-feature',
            base: 'main',
            exists: true,
            ahead: 2,
            dirtyCount: 0,
            orphan: false,
            createdAtMs: Date.now(),
          },
        ],
      },
    ]

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ groups: mockGroups }),
    }))

    const groups = await fetchWorktreeOverview()
    expect(groups).toHaveLength(1)
    expect(groups[0]?.repo).toBe('D:/Ovolve Agent')
    expect(groups[0]?.entries[0]?.branch).toBe('ovolve/refactor-feature')
  })
})
