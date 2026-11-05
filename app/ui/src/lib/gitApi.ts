import { API_BASE, apiFetch } from '@lib/api'
import type { GitCommitRow, GitStatus } from '@apptypes/index'
import { useAgentStore } from '@store/agentStore'

/**
 * Session-scoped git queries: every git API call carries the current sessionId
 * so the backend resolves the correct Router (→ workspace). This is what makes
 * multi-window work: window A's panel queries A's workspace, not the primary.
 */
function sessionParam(): string {
  const sid = useAgentStore.getState().sessionId
  return sid ? `session_id=${encodeURIComponent(sid)}` : ''
}

export async function fetchGitStatus(): Promise<GitStatus> {
  const sp = sessionParam()
  const res = await apiFetch(`${API_BASE}/api/git/status${sp ? `?${sp}` : ''}`)
  if (!res.ok) throw new Error(`git status ${res.status}`)
  return res.json()
}

export async function fetchGitBranches(): Promise<{ current: string; branches: string[] }> {
  const sp = sessionParam()
  const res = await apiFetch(`${API_BASE}/api/git/branches${sp ? `?${sp}` : ''}`)
  if (!res.ok) throw new Error(`git branches ${res.status}`)
  const data = await res.json()
  return {
    current: data.current || '',
    branches: data.branches || [],
  }
}

export async function fetchGitLog(limit = 40): Promise<{
  branch: string
  commits: GitCommitRow[]
}> {
  const sp = sessionParam()
  const sep = sp ? `&${sp}` : ''
  const res = await apiFetch(`${API_BASE}/api/git/log?limit=${limit}${sep}`)
  if (!res.ok) throw new Error(`git log ${res.status}`)
  const data = await res.json()
  return {
    branch: data.branch || '',
    commits: data.commits || [],
  }
}

export async function restoreGitChanges(paths?: string[]): Promise<void> {
  const sid = useAgentStore.getState().sessionId
  const res = await apiFetch(`${API_BASE}/api/git/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirmed: true, paths: paths || [], session_id: sid }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error || `restore failed (${res.status})`)
  }
}

/** Why a switch was refused, with the files that caused it — the picker can
 *  only offer "commit these" or "drop these" if it knows which. */
export class CheckoutRefusal extends Error {
  constructor(
    message: string,
    readonly code = '',
    readonly files: string[] = [],
  ) {
    super(message)
    this.name = 'CheckoutRefusal'
  }
}

export async function checkoutBranch(branch: string): Promise<void> {
  const sid = useAgentStore.getState().sessionId
  const res = await apiFetch(`${API_BASE}/api/git/checkout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ branch, session_id: sid }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    if (Array.isArray(err?.files)) {
      throw new CheckoutRefusal(
        err.error || `checkout failed (${res.status})`,
        String(err.code ?? ''),
        err.files.map(String),
      )
    }
    throw new Error(err.error || `checkout failed (${res.status})`)
  }
}

/** Create from current HEAD and switch (first-version semantics). */
export async function createAndCheckoutBranch(name: string): Promise<void> {
  const sid = useAgentStore.getState().sessionId
  const res = await apiFetch(`${API_BASE}/api/git/branch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, checkout: true, session_id: sid }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error || `create branch failed (${res.status})`)
  }
}

/**
 * Ask the backend to draft a Conventional Commits message.
 * @param includeUnstaged describe all dirty changes, not just the index —
 *        mirrors the commit panel's "包含未暂存的更改" box.
 * @param model the composer's "providerId:modelId" pick, so the draft comes
 *        from the same model the user is chatting with (there is no separate
 *        cheap commit model in an open-source build).
 * Returns the message string on success.
 */
export async function fetchCommitMessage(includeUnstaged = false, model = ''): Promise<string> {
  const sp = sessionParam()
  const parts = [sp, includeUnstaged ? 'unstaged=1' : '',
    model ? `model=${encodeURIComponent(model)}` : ''].filter(Boolean)
  const qs = parts.length ? `?${parts.join('&')}` : ''
  const res = await apiFetch(`${API_BASE}/api/git/commit-message${qs}`)
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error || `commit-message failed (${res.status})`)
  }
  const data = await res.json()
  // The backend returns either {message: "..."} or the whole object with title/body.
  return data.message || data.title || JSON.stringify(data)
}

export interface CommitResult {
  ok: boolean
  hash: string
  message: string
  generatedBy?: string | null
  pushed: boolean
  pushError?: string | null
}

/**
 * Commit (and optionally push) directly from the commit panel.
 * Empty `message` → backend auto-generates. Reversible via a later reset; the
 * user's explicit 提交 click is the consent, matching every git GUI.
 */
export async function commitChanges(opts: {
  message: string
  includeUnstaged: boolean
  push: boolean
  model?: string
}): Promise<CommitResult> {
  const sid = useAgentStore.getState().sessionId
  const res = await apiFetch(`${API_BASE}/api/git/commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...opts, session_id: sid }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error || `commit failed (${res.status})`)
  }
  return res.json()
}

/** Push the current branch (the panel's standalone 推送 action). */
export async function pushBranch(): Promise<void> {
  const sid = useAgentStore.getState().sessionId
  const res = await apiFetch(`${API_BASE}/api/git/push`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: sid }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error || `push failed (${res.status})`)
  }
}

export interface GitFileDiffResult {
  ok: boolean
  path: string
  diff: string
  targetContent: string
  replacementContent: string
  additions: number
  deletions: number
  isUntracked: boolean
}

/** Fetch detailed diff and before/after content for a file. */
export async function fetchGitDiff(path?: string): Promise<GitFileDiffResult> {
  const sp = sessionParam()
  const params = [sp, path ? `path=${encodeURIComponent(path)}` : ''].filter(Boolean)
  const qs = params.length ? `?${params.join('&')}` : ''
  const res = await apiFetch(`${API_BASE}/api/git/diff${qs}`)
  if (!res.ok) throw new Error(`git diff ${res.status}`)
  return res.json()
}
/** One conversation's isolated working tree, as the right rail renders it. */
export interface WorktreeStatusPayload {
  isWorktree: boolean
  exists?: boolean
  repo?: string
  path?: string
  branch?: string
  base?: string
  baseIsBranch?: boolean
  currentBranch?: string
  dirty?: boolean
  dirtyCount?: number
  ahead?: number
  behind?: number
  merged?: boolean
  repoBranch?: string
  repoDirty?: boolean
  /** The project folder is mid-merge / mid-rebase, so nothing can land there. */
  inProgress?: boolean
  operation?: string
  branches?: string[]
}

/** Never throws: a missing binding and an unreachable backend both just mean
 *  "this conversation is not isolated", which is the common case. */
export async function fetchWorktreeStatus(): Promise<WorktreeStatusPayload> {
  try {
    const sp = sessionParam()
    const res = await apiFetch(`${API_BASE}/api/worktree/status${sp ? `?${sp}` : ''}`)
    if (!res.ok) return { isWorktree: false }
    return await res.json()
  } catch {
    return { isWorktree: false }
  }
}

export class WorktreeMergeError extends Error {
  /** Why it failed and, for a clash, which files — the panel renders these
   *  instead of the prose so the user can see exactly what to open. */
  constructor(
    message: string,
    readonly code = '',
    readonly conflictFiles: string[] = [],
  ) {
    super(message)
    this.name = 'WorktreeMergeError'
  }
}

export async function mergeWorktree(target?: string): Promise<void> {
  const sid = useAgentStore.getState().sessionId
  const res = await apiFetch(`${API_BASE}/api/worktree/merge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: sid, target: target || '' }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new WorktreeMergeError(
      err.error || `merge failed (${res.status})`,
      String(err.code ?? ''),
      Array.isArray(err.conflictFiles) ? err.conflictFiles.map(String) : [],
    )
  }
}

/** Tear the isolated tree down. Returns whether the branch survived. */
export async function removeWorktree(deleteBranch?: boolean): Promise<{ keptBranch: boolean }> {
  const sid = useAgentStore.getState().sessionId
  const res = await apiFetch(`${API_BASE}/api/worktree/remove`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(
      deleteBranch === undefined ? { session_id: sid } : { session_id: sid, deleteBranch },
    ),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error || `remove worktree failed (${res.status})`)
  }
  return res.json()
}

export interface WorktreeOverviewEntry {
  sessionId: string
  title: string
  path: string
  branch: string
  base: string
  exists: boolean
  ahead: number
  dirtyCount: number
  /** Git still registers this tree but no conversation owns it. */
  orphan: boolean
  /** When this checkout appeared on disk — what "the oldest" is measured by. */
  createdAtMs: number
}

export interface WorktreeOverviewGroup {
  repo: string
  root: string
  repoBranch: string
  repoDirty: boolean
  operation: string
  entries: WorktreeOverviewEntry[]
}

/** Every isolation across every project — the janitor's view of the feature.
 *  @param strict the settings panel has to tell "nothing to clean up" apart from
 *         "can't reach the backend", so it asks for the failure instead of []. */
export async function fetchWorktreeOverview(strict = false): Promise<WorktreeOverviewGroup[]> {
  try {
    const res = await apiFetch(`${API_BASE}/api/worktree/overview`)
    if (!res.ok) {
      if (strict) throw new Error(`worktree overview ${res.status}`)
      return []
    }
    const data = await res.json()
    return Array.isArray(data?.groups) ? data.groups : []
  } catch (e) {
    if (strict) throw e
    return []
  }
}

/** Release one isolation by path, including leftovers no conversation points at. */
export async function releaseWorktree(
  path: string,
  repo: string,
): Promise<{ keptBranch: boolean }> {
  const res = await apiFetch(`${API_BASE}/api/worktree/release`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path, repo }),
  })
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error || `release worktree failed (${res.status})`)
  }
  return res.json()
}
