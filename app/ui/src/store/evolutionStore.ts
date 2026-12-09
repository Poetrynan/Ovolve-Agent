/**
 * evolutionStore — self-improvement proposals awaiting the user's verdict.
 *
 * Source of truth is `app/backend/evolution.py` (its own SQLite at
 * ~/.ovolve/db/evolution.db), surfaced through `/api/evolution/*`.
 *
 * Why this needs a UI at all: accepting a proposal APPENDS A RULE TO AGENTS.md
 * or MEMORY.md on disk, permanently, and `decide()` is the only code path that
 * writes. Nothing is auto-applied — `cautious` and `active` differ only in how
 * many repeats count as "sure enough", never in whether consent is required.
 * So without this page the whole subsystem is inert: mode defaults to `off`, and
 * even when switched on, proposals pile up invisibly until `max_open` (2 or 5)
 * is reached, at which point mining silently stops for good.
 *
 * Not persisted: proposals are backend state, and a stale localStorage copy
 * claiming a rule is pending would be worse than one fetch.
 */
import { create } from 'zustand'
import { fetchJson, sendJson, apiFetch, API_BASE } from '@lib/api'
import { to_points, type MciPoint } from '@lib/mciSeries'
import type { IntervalSkipReason } from '@lib/loopStatus'

/** `off` short-circuits everything; the other two only shift the thresholds. */
export type EvolutionMode = 'off' | 'cautious' | 'active'

/** Only `tool_failure` and `tool_denied` have producers today; the other two
 *  are mapped in the backend's KIND_TARGET but nothing emits them yet.
 *  `learned_fact` / `fact_conflict` / `extracted_context` come from the
 *  observation layer — `fact_conflict` means the draft REPLACES an existing
 *  line (see `Proposal.supersedes`) rather than being appended. */
export type ProposalKind =
  | 'tool_failure' | 'tool_denied' | 'interrupted' | 'user_correction'
  | 'learned_fact' | 'fact_conflict' | 'extracted_context'

export type ProposalStatus = 'pending' | 'accepted' | 'rejected'

export interface Proposal {
  id: string
  /** sha256[:16] of the normalized signal — what dedupes repeats. */
  signature: string
  kind: ProposalKind | string
  toolName: string
  /** 'AGENTS.md' | 'MEMORY.md' — the file that gets appended to on accept. */
  targetFile: string
  /** The literal markdown line to be written. Show this verbatim: it is the
   *  thing the user is consenting to put on disk. */
  draft: string
  rationale: string
  /** How many times the underlying signal repeated. */
  hits: number
  status: ProposalStatus | string
  createdAt: number
  /** 0 while pending. */
  decidedAt: number
  /** True only if the append actually landed on disk. */
  applied: boolean
  /** 被这条提案取代的旧行原文。非空 = 批准即**替换**那一行，而不是追加；
   *  UI 必须把它显示出来，用户裁决的正是"留哪一条"。 */
  supersedes?: string
  /** 效果回访三态：effective / improving / ineffective。空 = 未到回访年龄
   *  （生效未满 7 天），UI 不显示徽标。 */
  effect?: string
  effectReviewedAt?: number
  /** 生效前 14 天基线窗口的复发次数——徽标悬停里的"基线 N 次"数字。 */
  effectBaseline?: number
  userTitle?: string
  userAdvice?: string
  userReason?: string
  category?: string
}


/** Verbatim passthrough of the backend's `decide()` return value. */
export interface DecideResult {
  ok: boolean
  status: string
  applied: boolean
  error: string
}

export interface Observation {
  id: string
  decision: string
  goalId?: string
  sessionId?: string
  reason: string
  usedSkills?: string[]
  validatedSkills?: string[]
  createdAt?: number
}

/** The live thresholds for the current mode, straight from `MODE_POLICIES`.
 *  Empty object when mode is `off` — off has no policy row, and inventing one
 *  would put fake numbers in front of the user. */
export interface EvolutionPolicy {
  minHits?: number
  maxOpen?: number
  rejectCooldownDays?: number
}

/** Lifetime status totals straight from a `GROUP BY status` in the backend.
 *  Deliberately NOT derived from `history`: that list is capped by `limit`, so
 *  counting it under-reports the moment the trail grows past the cap. */
export interface ProposalCounts {
  pending: number
  accepted: number
  rejected: number
  total: number
}

/** Which operation an error came from. One slot per source, because a single
 *  shared `error` string let ~10 writers clobber each other — a background
 *  history refetch failing would erase the decide() failure the user needs to
 *  read, and vice versa. */
export type ErrorSource = 'load' | 'mode' | 'history' | 'decide' | 'mine' | 'loops'

export type EvolutionErrors = Partial<Record<ErrorSource, string>>

export type CriticMode = 'off' | 'shadow' | 'enforce'

export interface LoopBlock {
  auto: boolean
  interval_days: number
}

/** Dream / Distill auto schedules + Critic mode (server `/api/evolution/loops`). */
export interface CriticLogEntry {
  at: number
  goalId: string
  verdict: string
  mode: string
  confidence: number
  issues: string[]
}

export interface LoopScheduleView {
  run: boolean
  reason: IntervalSkipReason | string
  nextDueAt: number
}

export interface LoopRunLogEntry {
  at: number
  kind: 'dream' | 'distill'
  trigger: 'auto' | 'manual'
  title: string
  status: 'ok' | 'skipped' | 'failed'
  reason: string
  created?: number
  summary: string
}

export interface RunLoopOutcome {
  ok: boolean
  skipped?: boolean
  reason?: IntervalSkipReason | string
  created?: number
  reconciled?: {
    expiredSwept?: number
    conflicts?: number
    duplicates?: number
    pendingMerges?: number
  }
  error?: string
}

export interface HumanHabitSummary {
  id: string
  content: string
  whenText: string
  sectionLabel: string
  healthTone: 'effective' | 'observing' | 'review_needed' | 'paused'
  healthLabel: string
  sourceSessionId: string
  updatedAt: number
}

export interface HumanRepairSummary {
  id: string
  title: string
  description: string
  kindLabel: string
  healthTone: 'effective' | 'observing' | 'review_needed' | 'paused'
  healthLabel: string
  updatedAt: number
}

export interface EvoOverviewData {
  summary: {
    rememberedHabits: number
    verifiedRepairs: number
    autoFilteredCount: number
    activePlaybookMode: 'normal' | 'minimal'
    criticCalibrated: boolean
  }
  habits: HumanHabitSummary[]
  repairs: HumanRepairSummary[]
}

export interface EvolutionLoops {
  dream: LoopBlock
  distill: LoopBlock
  critic: { mode: CriticMode }
  writeEnabled: boolean
  lastDreamAt: number
  lastDistillAt: number
  projectStartAt: number
  dreamStatus: LoopScheduleView
  distillStatus: LoopScheduleView
  runLog: LoopRunLogEntry[]
  criticLog: CriticLogEntry[]
}

interface EvolutionState {
  mode: EvolutionMode
  /** The last mode the SERVER confirmed. `mode` may be an unconfirmed optimistic
   *  value mid-flight, so rollback must target this instead — rolling back to
   *  `mode` would restore a value the server never had. */
  confirmedMode: EvolutionMode
  /** Monotonic ticket for mode PUTs. A late response or rejection from a
   *  superseded request must not overwrite newer intent. */
  modeSeq: number
  validModes: EvolutionMode[]
  /** Real thresholds for `mode`. Never hardcode these in copy. */
  policy: EvolutionPolicy
  loops: EvolutionLoops
  loopsSaving: boolean
  loopRunning: 'dream' | 'distill' | null
  /** status === 'pending', ordered hits DESC — the review queue. */
  pending: Proposal[]
  /** How many proposals await review. Tracked separately from `pending.length`
   *  because the sidebar badge must be right even when the page was never
   *  opened — the WS event carries this count, no fetch required. */
  openCount: number
  /** Every proposal including decided ones, created DESC — the audit trail.
   *  Capped by `historyLimit`; use `counts` for totals, never `history.length`. */
  history: Proposal[]
  /** The cap `history` was fetched with, so the UI can say "most recent N". */
  historyLimit: number
  counts: ProposalCounts
  loading: boolean
  loaded: boolean
  /** A refresh in flight (mode change, mine). Distinct from `loading`: a refresh
   *  keeps the existing content on screen and shows a small spinner; it never
   *  swaps in the full-page skeleton, which would read as a flash. */
  refreshing: boolean
  mining: boolean
  errors: EvolutionErrors
  /** Proposal ids with an accept/reject in flight, for per-row disabling. */
  busyIds: Set<string>
  /** Last decide() outcome, so the page can distinguish
   *  "accepted and written" from "accepted but the write failed". */
  lastDecision: (DecideResult & { id: string }) | null
  /** Step C 观察台账：任务终态看到了什么证据、四路决策是什么。 */
  observations: Observation[]
  observationsLoaded: boolean

  /** MCI 两条曲线的点集，已排序、已剔除半成品点。
   *  **两条口径不能合并**：goal 来自真实任务终态，probe 来自固定题库自检，
   *  样本语义不同，合并成一条线会让"任务难度波动"被读成"能力变化"。 */
  mciGoal: MciPoint[]
  mciProbe: MciPoint[]
  mciLoading: boolean
  mciLoaded: boolean
  /** 单条口径失败时的错误。一条挂掉不影响另一条照常显示。 */
  mciErrors: Partial<Record<'goal' | 'probe', string>>
  overview: EvoOverviewData | null

  fetchMciHistory: () => Promise<void>
  fetchOverview: () => Promise<void>
  revokeSourceSession: (sourceKey: string) => Promise<{ ok: boolean; revokedTotal: number; error?: string }>
  decideGroup: (ids: string[], accept: boolean, draft?: string) => Promise<void>

  fetchObservations: () => Promise<void>

  fetchPending: () => Promise<void>
  fetchMode: () => Promise<void>
  fetchLoops: () => Promise<void>
  setLoops: (patch: {
    dream?: Partial<LoopBlock>
    distill?: Partial<LoopBlock>
    critic?: { mode: CriticMode }
  }) => Promise<void>
  runLoop: (kind: 'dream' | 'distill') => Promise<RunLoopOutcome>
  fetchHistory: (limit?: number) => Promise<void>
  setMode: (mode: EvolutionMode) => Promise<void>
  /** `draft` overrides the machine-composed text when the user edited it. */
  decide: (id: string, accept: boolean, draft?: string) => Promise<void>
  mine: () => Promise<number>
  undoProposal: (id: string) => Promise<{ ok: boolean; error?: string }>
  /** Called from the WS bridge when the backend mined something new. */
  onProposalEvent: (openCount: number) => void
  clearError: (source?: ErrorSource) => void
  dismissDecision: () => void
}

/** Normalise at the trust boundary: a missing key from an older backend must
 *  cost one card, not the whole page. */
function toProposal(p: any): Proposal {
  return {
    id: String(p?.id ?? ''),
    signature: String(p?.signature ?? ''),
    kind: String(p?.kind ?? ''),
    toolName: String(p?.toolName ?? ''),
    targetFile: String(p?.targetFile ?? ''),
    draft: String(p?.draft ?? ''),
    rationale: String(p?.rationale ?? ''),
    hits: Number(p?.hits ?? 0),
    status: String(p?.status ?? 'pending'),
    createdAt: Number(p?.createdAt ?? 0),
    decidedAt: Number(p?.decidedAt ?? 0),
    applied: Boolean(p?.applied),
    supersedes: p?.supersedes ? String(p.supersedes) : undefined,
    effect: p?.effect ? String(p.effect) : undefined,
    effectReviewedAt: Number(p?.effectReviewedAt ?? 0) || undefined,
    effectBaseline: Number(p?.effectBaseline ?? 0) || undefined,
    userTitle: p?.userTitle ? String(p.userTitle) : undefined,
    userAdvice: p?.userAdvice ? String(p.userAdvice) : undefined,
    userReason: p?.userReason ? String(p.userReason) : undefined,
    category: p?.category ? String(p.category) : undefined,
  }
}

function msg(e: any): string {
  return e?.message || String(e)
}

function toCounts(c: any): ProposalCounts {
  return {
    pending: Number(c?.pending ?? 0),
    accepted: Number(c?.accepted ?? 0),
    rejected: Number(c?.rejected ?? 0),
    total: Number(c?.total ?? 0),
  }
}

/** Write one source's error without touching the others. */
function withError(prev: EvolutionErrors, source: ErrorSource, text: string): EvolutionErrors {
  return { ...prev, [source]: text }
}

/** Clear one source's error without touching the others. */
function withoutError(prev: EvolutionErrors, source: ErrorSource): EvolutionErrors {
  if (!prev[source]) return prev
  const next = { ...prev }
  delete next[source]
  return next
}

export const useEvolutionStore = create<EvolutionState>((set, get) => ({
  mode: 'off',
  confirmedMode: 'off',
  modeSeq: 0,
  validModes: ['off', 'cautious', 'active'],
  policy: {},
  loops: {
    dream: { auto: false, interval_days: 7 },
    distill: { auto: false, interval_days: 30 },
    critic: { mode: 'shadow' },
    writeEnabled: true,
    lastDreamAt: 0,
    lastDistillAt: 0,
    projectStartAt: 0,
    dreamStatus: { run: false, reason: 'disabled', nextDueAt: 0 },
    distillStatus: { run: false, reason: 'disabled', nextDueAt: 0 },
    runLog: [],
    criticLog: [],
  },
  loopsSaving: false,
  loopRunning: null,
  pending: [],
  openCount: 0,
  history: [],
  historyLimit: 50,
  counts: { pending: 0, accepted: 0, rejected: 0, total: 0 },
  loading: false,
  loaded: false,
  refreshing: false,
  mining: false,
  errors: {},
  busyIds: new Set(),
  lastDecision: null,
  observations: [],
  observationsLoaded: false,

  mciGoal: [],
  mciProbe: [],
  mciLoading: false,
  mciLoaded: false,
  mciErrors: {},
  overview: null,

  /**
   * 拉 MCI 双曲线。
   *
   * 用 allSettled 而不是 all：goal 口径依赖真实任务跑过终态，新装环境通常为空；
   * 若 goal 的 404/空响应把整个 all 拒掉，probe 那条本可以显示的曲线也会一起消失，
   * 用户看到的会是"完全没数据"—— 一个错误的观察。
   */
  fetchMciHistory: async () => {
    set({ mciLoading: true })
    const one = async (source: 'goal' | 'probe') => {
      const d = await fetchJson<{ ok?: boolean; history?: any[] }>(
        `${API_BASE}/api/metrics/mci/history?source=${source}`,
      )
      return to_points(d?.history)
    }
    const [goalR, probeR] = await Promise.allSettled([one('goal'), one('probe')])

    const errors: Partial<Record<'goal' | 'probe', string>> = {}
    if (goalR.status === 'rejected') errors.goal = msg(goalR.reason)
    if (probeR.status === 'rejected') errors.probe = msg(probeR.reason)

    set({
      mciGoal: goalR.status === 'fulfilled' ? goalR.value : get().mciGoal,
      mciProbe: probeR.status === 'fulfilled' ? probeR.value : get().mciProbe,
      mciErrors: errors,
      mciLoading: false,
      mciLoaded: true,
    })
  },

  fetchObservations: async () => {
    try {
      const data = await fetchJson<{ observations: Observation[] }>(
        `${API_BASE}/api/evolution/observations?limit=50`
      )
      set({ observations: Array.isArray(data?.observations) ? data.observations : [],
             observationsLoaded: true })
    } catch {
      // 拉取失败不阻塞页面其余部分；留空，下次进入重试。
      set({ observationsLoaded: true })
    }
  },

  // No argument clears everything (the banner's dismiss button); a source clears
  // just that row, so dismissing a stale history error can't hide a live one.
  clearError: (source?: ErrorSource) =>
    set((s) => ({ errors: source ? withoutError(s.errors, source) : {} })),
  dismissDecision: () => set({ lastDecision: null }),

  // `/proposals` returns mode alongside the queue, so one call seeds both and
  // the mode selector can't disagree with what produced the list.
  fetchPending: async () => {
    set({ loading: true })
    try {
      const d = await fetchJson<{ mode: string; proposals: any[] }>(
        `${API_BASE}/api/evolution/proposals`,
      )
      const proposals = (d.proposals || []).map(toProposal)
      const mode = (d.mode || 'off') as EvolutionMode
      set((s) => ({
        mode, confirmedMode: mode,
        pending: proposals,
        openCount: proposals.length,
        loading: false, loaded: true,
        errors: withoutError(s.errors, 'load'),
      }))
    } catch (e: any) {
      set((s) => ({
        loading: false, loaded: true, errors: withError(s.errors, 'load', msg(e)),
      }))
    }
  },

  // The mode endpoint is the only source of the live policy thresholds. Fetch
  // it on mount so the mode hints show real numbers, not hardcoded ones.
  fetchMode: async () => {
    try {
      const d = await fetchJson<{ mode: string; validModes: string[]; policy: any }>(
        `${API_BASE}/api/evolution/mode`,
      )
      const mode = (d.mode || 'off') as EvolutionMode
      set((s) => ({
        mode, confirmedMode: mode,
        validModes: (d.validModes || ['off', 'cautious', 'active']) as EvolutionMode[],
        policy: d.policy || {},
        errors: withoutError(s.errors, 'mode'),
      }))
    } catch (e: any) {
      set((s) => ({ errors: withError(s.errors, 'mode', msg(e)) }))
    }
  },

  fetchLoops: async () => {
    try {
      const d = await fetchJson<Partial<EvolutionLoops>>(`${API_BASE}/api/evolution/loops`)
      set((s) => ({
        loops: {
          dream: {
            auto: Boolean(d?.dream?.auto),
            interval_days: Number(d?.dream?.interval_days ?? 7) || 7,
          },
          distill: {
            auto: Boolean(d?.distill?.auto),
            interval_days: Number(d?.distill?.interval_days ?? 30) || 30,
          },
          critic: {
            mode: (['off', 'shadow', 'enforce'].includes(String(d?.critic?.mode))
              ? d!.critic!.mode
              : 'shadow') as CriticMode,
          },
          writeEnabled: d?.writeEnabled !== false,
          lastDreamAt: Number(d?.lastDreamAt ?? 0) || 0,
          lastDistillAt: Number(d?.lastDistillAt ?? 0) || 0,
          projectStartAt: Number(d?.projectStartAt ?? 0) || 0,
          dreamStatus: {
            run: Boolean(d?.dreamStatus?.run),
            reason: String(d?.dreamStatus?.reason || (d?.writeEnabled === false ? 'write_gate' : d?.dream?.auto ? 'due' : 'disabled')),
            nextDueAt: Number(d?.dreamStatus?.nextDueAt ?? 0) || 0,
          },
          distillStatus: {
            run: Boolean(d?.distillStatus?.run),
            reason: String(d?.distillStatus?.reason || (d?.writeEnabled === false ? 'write_gate' : d?.distill?.auto ? 'due' : 'disabled')),
            nextDueAt: Number(d?.distillStatus?.nextDueAt ?? 0) || 0,
          },
          runLog: Array.isArray(d?.runLog)
            ? d.runLog.map((e: any) => ({
                at: Number(e?.at ?? 0) || 0,
                kind: (e?.kind === 'distill' ? 'distill' : 'dream') as 'dream' | 'distill',
                trigger: (e?.trigger === 'auto' ? 'auto' : 'manual') as 'auto' | 'manual',
                title: String(e?.title ?? ''),
                status: (['ok', 'skipped', 'failed'].includes(String(e?.status)) ? e.status : 'ok') as 'ok' | 'skipped' | 'failed',
                reason: String(e?.reason ?? ''),
                created: typeof e?.created === 'number' ? e.created : undefined,
                summary: String(e?.summary ?? ''),
              }))
            : [],
          criticLog: Array.isArray(d?.criticLog)
            ? d.criticLog.map((e: any) => ({
                at: Number(e?.at ?? 0) || 0,
                goalId: String(e?.goalId ?? ''),
                verdict: String(e?.verdict ?? ''),
                mode: String(e?.mode ?? ''),
                confidence: Number(e?.confidence ?? 0) || 0,
                issues: Array.isArray(e?.issues) ? e.issues.map(String) : [],
              }))
            : [],
        },
        errors: withoutError(s.errors, 'loops'),
      }))
    } catch (e: any) {
      set((s) => ({ errors: withError(s.errors, 'loops', msg(e)) }))
    }
  },

  setLoops: async (patch) => {
    set({ loopsSaving: true })
    try {
      const d = await sendJson<Partial<EvolutionLoops>>(
        `${API_BASE}/api/evolution/loops`,
        'PUT',
        patch,
      )
      set((s) => ({
        loops: {
          ...s.loops,
          dream: {
            auto: Boolean(d?.dream?.auto ?? s.loops.dream.auto),
            interval_days: Number(d?.dream?.interval_days ?? s.loops.dream.interval_days) || 7,
          },
          distill: {
            auto: Boolean(d?.distill?.auto ?? s.loops.distill.auto),
            interval_days: Number(d?.distill?.interval_days ?? s.loops.distill.interval_days) || 30,
          },
          critic: {
            mode: (['off', 'shadow', 'enforce'].includes(String(d?.critic?.mode ?? s.loops.critic.mode))
              ? (d?.critic?.mode ?? s.loops.critic.mode)
              : s.loops.critic.mode) as CriticMode,
          },
        },
        loopsSaving: false,
        errors: withoutError(s.errors, 'loops'),
      }))
      await get().fetchLoops()
    } catch (e: any) {
      set((s) => ({
        loopsSaving: false,
        errors: withError(s.errors, 'loops', msg(e)),
      }))
    }
  },

  runLoop: async (kind) => {
    set({ loopRunning: kind })
    try {
      const res = await apiFetch(`${API_BASE}/api/evolution/run-loop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind }),
      })
      const d = await res.json().catch(() => ({}))
      await get().fetchLoops()
      if (res.ok && kind === 'distill') {
        await get().fetchPending()
        await get().fetchHistory()
      }
      set({ loopRunning: null, errors: withoutError(get().errors, 'loops') })
      if (!res.ok || d?.skipped || d?.error) {
        return {
          ok: false,
          skipped: Boolean(d?.skipped || res.status === 409),
          reason: d?.reason ? String(d.reason) : (res.status === 409 ? 'write_gate' : undefined),
          error: String(d?.error || `HTTP ${res.status}`),
        }
      }
      return {
        ok: true,
        created: Number(d?.created ?? 0) || 0,
        reconciled: d?.reconciled,
      }
    } catch (e: any) {
      set((s) => ({
        loopRunning: null,
        errors: withError(s.errors, 'loops', msg(e)),
      }))
      return { ok: false, error: msg(e) }
    }
  },

  fetchHistory: async (limit = 50) => {
    try {
      // NOTE: `/proposals/all` deliberately has no `mode` key — don't read one.
      // `counts` IS separate from `proposals`: the list is capped by `limit`,
      // the counts are a full GROUP BY. Never derive totals from the list.
      const d = await fetchJson<{ proposals: any[]; counts?: any; limit?: number }>(
        `${API_BASE}/api/evolution/proposals/all?limit=${limit}`,
      )
      set((s) => ({
        history: (d.proposals || []).map(toProposal),
        historyLimit: Number(d.limit ?? limit),
        counts: toCounts(d.counts),
        errors: withoutError(s.errors, 'history'),
      }))
    } catch (e: any) {
      set((s) => ({ errors: withError(s.errors, 'history', msg(e)) }))
    }
  },

  setMode: async (mode: EvolutionMode) => {
    // Ticket this request. A second click supersedes the first, and the loser's
    // response — success OR failure — must be dropped rather than applied on
    // top of newer intent.
    const seq = get().modeSeq + 1
    set((s) => ({ mode, modeSeq: seq, errors: withoutError(s.errors, 'mode') }))
    try {
      const d = await sendJson<{ mode: string }>(
        `${API_BASE}/api/evolution/mode`, 'PUT', { mode },
      )
      if (get().modeSeq !== seq) return
      const confirmed = (d.mode || mode) as EvolutionMode
      set({ mode: confirmed, confirmedMode: confirmed })
      // Pull the fresh policy for the new mode, then reveal any queue that was
      // already there. `refreshing` (not `loading`) keeps the existing content
      // on screen — swapping in the full skeleton would flash the interface.
      set({ refreshing: true })
      try {
        await get().fetchMode()
        await get().fetchPending()
      } finally {
        set({ refreshing: false })
      }
    } catch (e: any) {
      if (get().modeSeq !== seq) return
      // Roll back to the last SERVER-CONFIRMED mode, not to whatever `mode` held
      // when this call started — that may itself have been an unconfirmed
      // optimistic value from a previous click, i.e. a state the server never had.
      set((s) => ({ mode: s.confirmedMode, errors: withError(s.errors, 'mode', msg(e)) }))
    }
  },

  decide: async (id: string, accept: boolean, draft?: string) => {
    const busy = new Set(get().busyIds)
    busy.add(id)
    // Optimistically drop the card so the queue feels responsive — the button
    // shouldn't sit disabled while the round-trip and refetch complete. If the
    // call fails, fetchPending() in `finally` puts it back.
    set((s) => ({
      busyIds: busy,
      errors: withoutError(s.errors, 'decide'),
      pending: s.pending.filter((p) => p.id !== id),
    }))
    try {
      const verb = accept ? 'accept' : 'reject'
      const d = await sendJson<DecideResult>(
        `${API_BASE}/api/evolution/proposals/${encodeURIComponent(id)}/${verb}`,
        'POST',
        accept && draft ? { draft } : undefined,
      )
      // `applied` is the honest on-disk result. An accept whose write failed
      // must NOT read as success, so it is surfaced rather than swallowed.
      set({ lastDecision: { ...d, id } })
      if (!d.ok && d.error) set((s) => ({ errors: withError(s.errors, 'decide', d.error) }))
    } catch (e: any) {
      set((s) => ({ errors: withError(s.errors, 'decide', msg(e)) }))
    } finally {
      const next = new Set(get().busyIds)
      next.delete(id)
      set({ busyIds: next })
      await get().fetchPending()
      // The trail is refetched unconditionally: it also carries `counts`, and
      // the accepted/rejected tiles are wrong until those are re-read.
      await get().fetchHistory(get().historyLimit)
      void get().fetchOverview()
    }
  },

  /** Decide a deduplicated group of proposal IDs together so rejected duplicates don't resurface. */
  decideGroup: async (ids: string[], accept: boolean, draft?: string) => {
    const unique = Array.from(new Set(ids.filter(Boolean)))
    if (unique.length === 0) return
    // Accept the representative with edited draft, and silently reject any duplicate siblings
    // so the rule is written to disk once rather than duplicated N times.
    await get().decide(unique[0], accept, draft)
    for (const dupId of unique.slice(1)) {
      try {
        await sendJson<DecideResult>(
          `${API_BASE}/api/evolution/proposals/${encodeURIComponent(dupId)}/reject`,
          'POST',
        )
      } catch {
        // fail-open on sibling cleanup
      }
    }
    if (unique.length > 1) {
      await get().fetchPending()
      await get().fetchHistory(get().historyLimit)
    }
  },

  fetchOverview: async () => {
    try {
      const d = await fetchJson<{ ok?: boolean } & Partial<EvoOverviewData>>(
        `${API_BASE}/api/evolution/overview`,
      )
      if (d && d.summary) {
        set({
          overview: {
            summary: d.summary,
            habits: Array.isArray(d.habits) ? d.habits : [],
            repairs: Array.isArray(d.repairs) ? d.repairs : [],
          },
        })
      }
    } catch {
      // fail-open: older backend or offline
    }
  },

  revokeSourceSession: async (sourceKey: string) => {
    try {
      const res = await sendJson<{ ok?: boolean; report?: { counts?: { total?: number } }; error?: string }>(
        `${API_BASE}/api/evolution/revoke-session`,
        'POST',
        { sourceKey, reason: 'forgotten_by_user' },
      )
      if (res?.ok) {
        await get().fetchOverview()
        return { ok: true, revokedTotal: Number(res.report?.counts?.total ?? 0) }
      }
      return { ok: false, revokedTotal: 0, error: res?.error || '忘记失败' }
    } catch (e: any) {
      return { ok: false, revokedTotal: 0, error: msg(e) }
    }
  },

  /** Manual mine. Returns how many proposals appeared — 0 is the common,
   *  correct answer (throttle window, hits below threshold, or max_open full). */
  mine: async () => {
    set((s) => ({ mining: true, errors: withoutError(s.errors, 'mine') }))
    try {
      const d = await sendJson<{ created: any[] }>(
        `${API_BASE}/api/evolution/mine`, 'POST',
      )
      const created = (d.created || []).length
      await get().fetchPending()
      return created
    } catch (e: any) {
      set((s) => ({ errors: withError(s.errors, 'mine', msg(e)) }))
      return 0
    } finally {
      set({ mining: false })
    }
  },

  undoProposal: async (id: string) => {
    try {
      const res = await sendJson<{ ok: boolean; error?: string; data?: any }>(
        `${API_BASE}/api/evolution/undo`,
        'POST',
        { proposal_id: id },
      )
      if (res && res.ok) {
        await get().fetchHistory(get().historyLimit)
        await get().fetchPending()
        return { ok: true }
      }
      return { ok: false, error: res?.error || '撤销失败' }
    } catch (e: any) {
      return { ok: false, error: msg(e) }
    }
  },

  // WS told us the backend mined something during a conversation. The count
  // lands immediately so the sidebar badge is right even if this page has never
  // been opened; the full list is only refetched when the page is mounted.
  onProposalEvent: (openCount: number) => {
    set({ openCount: Number.isFinite(openCount) ? openCount : get().openCount })
    if (get().loaded) void get().fetchPending()
  },
}))
