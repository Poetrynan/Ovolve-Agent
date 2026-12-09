/**
 * EvolutionPage — 极简、克制的「AI 习惯本」（面向日常用户）。
 *
 * 设计原则：
 * - 仅保留两个主视图：「待确认」与「已记住」，10 秒内看懂并做决定。
 * - 顶栏仅放 3 档灵敏度（关闭 / 谨慎 / 积极）与轻量「立即整理」按钮。
 * - 后台拦截的无效/高风险草稿静默过滤，绝不把工程或学术术语暴露给用户。
 * - 定时整理、完成前复核与趋势图收纳至「设置 → 个性化」折叠区。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import {
  AlertCircle,
  ArrowLeft,
  BookOpen,
  Check,
  CheckCircle2,
  Dna,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  Sparkles,
  X,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { Badge } from '@components/ui/badge'
import { Button } from '@components/ui/button'
import { SegmentedControl, type Segment } from '@components/ui/SegmentedControl'
import { HabitProposalCard, inferFriendlyMeta } from '@components/evolution/HabitProposalCard'
import { groupPendingProposals, plainHealthLabel } from '@components/evolution/habitHelpers'
import { useEvolutionStore, type EvolutionMode } from '@store/evolutionStore'
import { useApprovalsStore, type ApprovalSkillCandidate } from '@store/approvalsStore'
import { useSkillStore } from '@store/skillStore'
import { useSessionListStore } from '@store/sessionListStore'
import { API_BASE, apiFetch } from '@lib/api'

interface Notice {
  tone: 'ok' | 'warn' | 'muted'
  text: string
}

type HabitTab = 'pending' | 'remembered'

export default function EvolutionPage() {
  const { t, i18n } = useTranslation()
  const lang = i18n.language || 'zh'
  const isEn = lang.startsWith('en')
  const navigate = useNavigate()
  const location = useLocation()
  const fromSettings = Boolean((location.state as { fromSettings?: boolean } | null)?.fromSettings)

  const [activeTab, setActiveTab] = useState<HabitTab>('pending')
  const [searchQuery, setSearchQuery] = useState('')
  const [notice, setNotice] = useState<Notice | null>(null)
  const [busyCandidate, setBusyCandidate] = useState('')
  const [forgettingId, setForgettingId] = useState<string | null>(null)
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const {
    mode,
    policy,
    pending,
    history,
    overview,
    loading,
    loaded,
    refreshing,
    mining,
    errors,
    busyIds,
    lastDecision,
    fetchPending,
    fetchMode,
    fetchHistory,
    fetchOverview,
    setMode,
    decideGroup,
    mine,
    undoProposal,
    revokeSourceSession,
    clearError,
    dismissDecision,
  } = useEvolutionStore()

  const { data: approvalsData, fetchApprovals } = useApprovalsStore()
  const activeWorkspace = useSessionListStore((s) => s.activeWorkspace)

  const flash = (n: Notice) => {
    setNotice(n)
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
    noticeTimer.current = setTimeout(() => setNotice(null), 5000)
  }

  useEffect(() => {
    void fetchMode()
    void fetchPending()
    void fetchHistory()
    void fetchOverview()
    void fetchApprovals()
  }, [fetchMode, fetchPending, fetchHistory, fetchOverview, fetchApprovals, activeWorkspace])

  useEffect(() => () => {
    if (noticeTimer.current) clearTimeout(noticeTimer.current)
  }, [])

  useEffect(() => {
    if (!lastDecision) return
    if (lastDecision.status === 'rejected') {
      flash({
        tone: 'muted',
        text: isEn
          ? `Ignored (${policy.rejectCooldownDays || 7}d cooldown)`
          : `已忽略这条建议（${policy.rejectCooldownDays || 7} 天内不再提醒）`,
      })
    } else if (lastDecision.status === 'misevolution_blocked') {
      // Silently guard unsafe drafts without showing technical jargon
      flash({
        tone: 'warn',
        text: isEn
          ? 'This draft was skipped by the safety check.'
          : '该建议未通过安全检查，已自动跳过。',
      })
    } else if (lastDecision.applied) {
      flash({
        tone: 'ok',
        text: isEn ? 'Remembered for future tasks' : '已记住，后续协作会自动遵守',
      })
    } else {
      flash({
        tone: 'warn',
        text: isEn
          ? `Could not save: ${lastDecision.error || 'unknown'}`
          : `保存失败：${lastDecision.error || '请稍后重试'}`,
      })
    }
    dismissDecision()
  }, [lastDecision, policy.rejectCooldownDays, dismissDecision, isEn])

  const skillCandidates: ApprovalSkillCandidate[] = approvalsData.skillCandidates || []

  const groupedPending = useMemo(() => groupPendingProposals(pending), [pending])
  const pendingCount = groupedPending.length + skillCandidates.length

  const acceptedProposals = useMemo(
    () => history.filter((p) => p.status === 'accepted'),
    [history],
  )

  const activeHabits = useMemo(() => overview?.habits || [], [overview])
  const verifiedRepairs = useMemo(() => overview?.repairs || [], [overview])

  const rememberedTotal = useMemo(() => {
    // Count accepted guidance rules plus any verified repairs/habits not already duplicated
    return acceptedProposals.length + verifiedRepairs.length + (acceptedProposals.length === 0 ? activeHabits.length : 0)
  }, [acceptedProposals.length, verifiedRepairs.length, activeHabits.length])

  const filteredAccepted = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return acceptedProposals
    return acceptedProposals.filter((p) => {
      const m = inferFriendlyMeta(p, lang)
      return (
        m.title.toLowerCase().includes(q) ||
        m.advice.toLowerCase().includes(q) ||
        (p.draft || '').toLowerCase().includes(q)
      )
    })
  }, [acceptedProposals, searchQuery, lang])

  const filteredHabits = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return activeHabits
    return activeHabits.filter(
      (h) =>
        h.content.toLowerCase().includes(q) ||
        h.whenText.toLowerCase().includes(q) ||
        h.sectionLabel.toLowerCase().includes(q),
    )
  }, [activeHabits, searchQuery])

  const filteredRepairs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return verifiedRepairs
    return verifiedRepairs.filter(
      (r) =>
        r.title.toLowerCase().includes(q) ||
        r.description.toLowerCase().includes(q),
    )
  }, [verifiedRepairs, searchQuery])

  const handleOrganizeNow = async () => {
    const created = await mine()
    await Promise.all([fetchApprovals(), fetchOverview()])
    flash(
      created > 0
        ? {
            tone: 'ok',
            text: isEn
              ? `Found ${created} new habit suggestion(s)`
              : `整理完成，发现 ${created} 条新的好习惯建议`,
          }
        : {
            tone: 'muted',
            text: isEn
              ? 'Everything looks tidy — no new suggestions right now.'
              : '刚整理完，目前没有新的高频建议。',
          },
    )
  }

  const handleSkillAction = async (id: string, action: 'approve' | 'reject') => {
    setBusyCandidate(id + action)
    try {
      await apiFetch(`${API_BASE}/api/skills/candidates/${id}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      if (action === 'approve') {
        await useSkillStore.getState().fetchSkills()
        flash({ tone: 'ok', text: isEn ? 'Skill enabled' : '已启用该技能' })
      } else {
        flash({ tone: 'muted', text: isEn ? 'Skill suggestion ignored' : '已忽略该技能建议' })
      }
    } finally {
      setBusyCandidate('')
      await fetchApprovals()
    }
  }

  const handleForgetProposal = async (id: string) => {
    if (forgettingId) return
    if (!window.confirm(isEn ? 'Forget this remembered habit?' : '确定要让 AI 忘记这条习惯吗？')) return
    setForgettingId(id)
    try {
      const res = await undoProposal(id)
      await fetchOverview()
      if (res.ok) {
        flash({ tone: 'ok', text: isEn ? 'Habit forgotten' : '已忘记该习惯并恢复原状' })
      } else {
        flash({ tone: 'warn', text: res.error || (isEn ? 'Failed to forget' : '忘记失败') })
      }
    } finally {
      setForgettingId(null)
    }
  }

  const handleForgetHabitSource = async (habitId: string, sourceSessionId: string) => {
    if (forgettingId) return
    if (!window.confirm(isEn ? 'Forget this workspace habit?' : '确定忘记这条工作区习惯吗？')) return
    setForgettingId(habitId)
    try {
      const res = await revokeSourceSession(sourceSessionId || habitId)
      if (res.ok) {
        flash({ tone: 'ok', text: isEn ? 'Habit forgotten' : '已忘记这条习惯' })
      } else {
        flash({ tone: 'warn', text: res.error || (isEn ? 'Failed to forget' : '忘记失败') })
      }
    } finally {
      setForgettingId(null)
    }
  }

  const modeSegments: Array<Segment<EvolutionMode>> = [
    { id: 'off', label: t('evolutionPage.mode.off', '关闭') },
    { id: 'cautious', label: t('evolutionPage.mode.cautious', '谨慎') },
    { id: 'active', label: t('evolutionPage.mode.active', '积极') },
  ]

  const tabSegments: Array<Segment<HabitTab>> = [
    {
      id: 'pending',
      label: pendingCount > 0
        ? (isEn ? `To Review (${pendingCount})` : `待确认 (${pendingCount})`)
        : (isEn ? 'To Review' : '待确认'),
    },
    {
      id: 'remembered',
      label: rememberedTotal > 0
        ? (isEn ? `Remembered (${rememberedTotal})` : `已记住 (${rememberedTotal})`)
        : (isEn ? 'Remembered' : '已记住'),
    },
  ]

  const errorRows = (Object.keys(errors) as Array<keyof typeof errors>)
    .filter((k) => errors[k])
    .map((k) => ({ key: k, text: errors[k] as string }))

  return (
    <div className="container mx-auto py-6 px-4 max-w-4xl space-y-5 animate-fade-in select-none">
      {/* Calm Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-border/50">
        <div>
          <div className="flex items-center gap-2.5">
            <div className="p-1.5 rounded-lg bg-primary/10 text-primary border border-primary/20">
              <Dna size={18} className="stroke-[2.2]" />
            </div>
            <h1 className="text-xl font-bold tracking-tight text-foreground">
              {isEn ? 'AI Habit Book' : 'AI 习惯本'}
            </h1>
            {pendingCount > 0 && (
              <Badge
                variant="outline"
                className="rounded-md text-[11px] bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-500/30 font-semibold px-2 py-0.5"
              >
                {pendingCount}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground mt-1">
            {isEn
              ? 'Learns your preferences and avoids repeated pitfalls. Every habit needs your confirmation.'
              : '从日常协作中记住你的偏好与避坑经验，每一条都经你确认后生效。'}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <SegmentedControl
            layoutId="evolution-mode-toggle"
            segments={modeSegments}
            value={mode}
            onChange={(m) => void setMode(m)}
            className="w-40"
          />
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleOrganizeNow()}
            disabled={mining || mode === 'off'}
            className="rounded-lg h-8 px-3 text-xs gap-1.5"
          >
            <RefreshCw className={cn('w-3.5 h-3.5', (mining || refreshing) && 'animate-spin')} />
            <span>{mining ? (isEn ? 'Organizing...' : '整理中...') : (isEn ? 'Organize Now' : '立即整理')}</span>
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => navigate('/settings/personalization')}
            className="rounded-lg h-8 px-2.5 text-xs text-muted-foreground hover:text-foreground gap-1"
            title={isEn ? 'Advanced settings' : '后台整理设置'}
          >
            {fromSettings ? <ArrowLeft className="w-3.5 h-3.5" /> : <Settings2 className="w-3.5 h-3.5" />}
            <span>{fromSettings ? t('settingsPage.backToSettings', '返回设置') : (isEn ? 'Settings' : '设置')}</span>
          </Button>
        </div>
      </div>

      {/* Notices & Errors */}
      {notice && (
        <div
          className={cn(
            'flex items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs',
            notice.tone === 'ok' && 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
            notice.tone === 'warn' && 'border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300',
            notice.tone === 'muted' && 'border-border/60 bg-muted/40 text-muted-foreground',
          )}
        >
          <span className="flex items-center gap-2">
            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
            <span>{notice.text}</span>
          </span>
          <button type="button" onClick={() => setNotice(null)} className="opacity-70 hover:opacity-100 cursor-pointer">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {errorRows.map((err) => (
        <div
          key={err.key}
          className="flex items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
        >
          <span className="flex items-center gap-2">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span>{err.text}</span>
          </span>
          <button
            type="button"
            onClick={() => clearError(err.key)}
            className="opacity-70 hover:opacity-100 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}

      {/* Gentle banner when turned off */}
      {mode === 'off' && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/35 px-4 py-3 text-xs">
          <span className="text-muted-foreground">
            {isEn
              ? 'Habit learning is currently off. Turn on Cautious mode to let the agent remember helpful habits.'
              : '习惯学习当前已关闭。开启「谨慎」档后，AI 会在重复遇到同类问题时向你提出习惯建议。'}
          </span>
          <Button size="sm" onClick={() => void setMode('cautious')} className="h-7 px-3 text-xs shrink-0">
            {isEn ? 'Enable Cautious' : '开启谨慎模式'}
          </Button>
        </div>
      )}

      {/* 2-Tab Switcher */}
      <div className="flex items-center justify-between gap-3">
        <SegmentedControl
          layoutId="evolution-main-tabs"
          segments={tabSegments}
          value={activeTab}
          onChange={setActiveTab}
          className="w-72"
        />
        {overview && overview.summary.verifiedRepairs > 0 && (
          <span className="hidden sm:inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Sparkles className="w-3 h-3 text-primary" />
            <span>
              {isEn
                ? `${overview.summary.verifiedRepairs} verified fix experience(s) ready`
                : `已沉淀 ${overview.summary.verifiedRepairs} 条实测修复经验`}
            </span>
          </span>
        )}
      </div>

      {/* Tab 1: Pending Confirmation */}
      {activeTab === 'pending' && (
        <div className="space-y-4">
          {loading && !loaded ? (
            <div className="py-12 text-center text-xs text-muted-foreground">
              {isEn ? 'Loading suggestions...' : '正在加载待确认建议...'}
            </div>
          ) : pendingCount === 0 ? (
            <div className="rounded-2xl border border-dashed border-border/70 bg-card/40 py-14 px-6 text-center space-y-2">
              <div className="w-10 h-10 rounded-full bg-primary/10 text-primary mx-auto flex items-center justify-center">
                <Sparkles className="w-4 h-4" />
              </div>
              <p className="text-sm font-medium text-foreground">
                {isEn ? 'All caught up' : '暂时没有待确认的新习惯'}
              </p>
              <p className="text-xs text-muted-foreground max-w-md mx-auto">
                {isEn
                  ? 'When you correct the agent or run into a recurring pattern, a clean one-click habit card will appear here.'
                  : '当你在对话中纠正 AI 或重复遇到同一类问题时，系统会先做安全检查，再把值得记住的习惯整理成卡片放到这里。'}
              </p>
            </div>
          ) : (
            <>
              {/* Pending Habit Cards */}
              {groupedPending.length > 0 && (
                <div className="space-y-3">
                  {groupedPending.map(({ representative, groupedIds, totalHits }) => {
                    const isBusy = groupedIds.some((id) => busyIds.has(id))
                    return (
                      <HabitProposalCard
                        key={representative.id}
                        proposal={{
                          ...representative,
                          hits: totalHits,
                          verificationBadge: isEn ? 'Safety checked' : '已验证安全',
                        }}
                        busy={isBusy}
                        cooldownDays={policy.rejectCooldownDays}
                        onAccept={(draft) => {
                          void decideGroup(groupedIds, true, draft).then(() => fetchApprovals())
                        }}
                        onReject={() => {
                          void decideGroup(groupedIds, false).then(() => fetchApprovals())
                        }}
                      />
                    )
                  })}
                </div>
              )}

              {/* Pending Skill Candidates (Simplified Plain-Language Cards) */}
              {skillCandidates.length > 0 && (
                <div className="space-y-2.5 pt-2">
                  <h2 className="text-xs font-semibold text-muted-foreground">
                    {isEn ? 'Suggested Reusable Skills' : '可复用新技能建议'}
                  </h2>
                  {skillCandidates.map((cand) => {
                    const approving = busyCandidate === `${cand.id}approve`
                    const rejecting = busyCandidate === `${cand.id}reject`
                    return (
                      <div
                        key={cand.id}
                        className="p-4 rounded-xl border border-border/80 bg-card/90 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                      >
                        <div className="space-y-1 min-w-0">
                          <div className="flex items-center gap-2">
                            <Badge variant="outline" className="text-[11px] bg-primary/10 text-primary border-primary/20">
                              {isEn ? 'New Skill' : '新技能'}
                            </Badge>
                            <span className="text-xs font-semibold text-foreground truncate">{cand.name}</span>
                          </div>
                          <p className="text-xs text-muted-foreground leading-relaxed">
                            {cand.description || (isEn ? 'Reusable workflow distilled from recent tasks.' : '从近期成功任务中整理出的可复用技能。')}
                          </p>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={approving || rejecting}
                            onClick={() => void handleSkillAction(cand.id, 'reject')}
                            className="h-7 px-2.5 text-xs text-muted-foreground hover:text-destructive"
                          >
                            {isEn ? 'Ignore' : '忽略'}
                          </Button>
                          <Button
                            size="sm"
                            disabled={approving || rejecting}
                            onClick={() => void handleSkillAction(cand.id, 'approve')}
                            className="h-7 px-3 text-xs gap-1"
                          >
                            <Check className="w-3.5 h-3.5" />
                            <span>{isEn ? 'Enable Skill' : '启用技能'}</span>
                          </Button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Tab 2: Remembered Habits & Verified Repairs */}
      {activeTab === 'remembered' && (
        <div className="space-y-4">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={isEn ? 'Search remembered habits...' : '搜索已记住的习惯或经验...'}
              className="w-full h-9 pl-9 pr-3 rounded-xl border border-border/70 bg-card/80 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary/40"
            />
          </div>

          {filteredAccepted.length === 0 && filteredHabits.length === 0 && filteredRepairs.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-border/70 bg-card/40 py-14 px-6 text-center space-y-2">
              <div className="w-10 h-10 rounded-full bg-muted text-muted-foreground mx-auto flex items-center justify-center">
                <BookOpen className="w-4 h-4" />
              </div>
              <p className="text-sm font-medium text-foreground">
                {searchQuery
                  ? (isEn ? 'No matching habits found' : '没有找到匹配的习惯')
                  : (isEn ? 'No remembered habits yet' : '还没有记住任何习惯')}
              </p>
              <p className="text-xs text-muted-foreground">
                {isEn
                  ? 'Approved habits from "To Review" will stay here, and you can forget any of them in one click.'
                  : '你在「待确认」中点过「记住」的习惯会展示在这里，随时可以一键忘记。'}
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {/* Confirmed Guidance Rules */}
              {filteredAccepted.map((p) => {
                const meta = inferFriendlyMeta(p, lang)
                const health = plainHealthLabel(p.effect, lang)
                return (
                  <div
                    key={p.id}
                    className="p-4 rounded-xl border border-border/75 bg-card/90 flex items-start justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-semibold text-foreground">{meta.title}</span>
                        <Badge
                          variant="outline"
                          className={cn(
                            'text-[10px] px-1.5 py-0 border',
                            health.tone === 'effective' && 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
                            health.tone === 'review_needed' && 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25',
                            health.tone === 'observing' && 'bg-muted/60 text-muted-foreground border-border/60',
                          )}
                        >
                          {health.label}
                        </Badge>
                      </div>
                      <p className="text-xs text-foreground/85 leading-relaxed">{meta.advice}</p>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={forgettingId === p.id}
                      onClick={() => void handleForgetProposal(p.id)}
                      className="h-7 px-2.5 text-xs text-muted-foreground hover:text-destructive shrink-0 gap-1"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>{isEn ? 'Forget' : '忘记'}</span>
                    </Button>
                  </div>
                )
              })}

              {/* Scoped Active Workspace Habits (when not already shown above) */}
              {acceptedProposals.length === 0 &&
                filteredHabits.map((h) => (
                  <div
                    key={h.id}
                    className="p-4 rounded-xl border border-border/75 bg-card/90 flex items-start justify-between gap-3"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-[11px] font-medium text-muted-foreground">{h.sectionLabel}</span>
                        <Badge
                          variant="outline"
                          className={cn(
                            'text-[10px] px-1.5 py-0 border',
                            h.healthTone === 'effective' && 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25',
                            h.healthTone === 'review_needed' && 'bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25',
                            h.healthTone === 'observing' && 'bg-muted/60 text-muted-foreground border-border/60',
                          )}
                        >
                          {h.healthLabel}
                        </Badge>
                      </div>
                      <p className="text-xs text-foreground/90 leading-relaxed">{h.content}</p>
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={forgettingId === h.id}
                      onClick={() => void handleForgetHabitSource(h.id, h.sourceSessionId)}
                      className="h-7 px-2.5 text-xs text-muted-foreground hover:text-destructive shrink-0 gap-1"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>{isEn ? 'Forget' : '忘记'}</span>
                    </Button>
                  </div>
                ))}

              {/* Auto-captured Verified Repair Experiences */}
              {filteredRepairs.length > 0 && (
                <div className="space-y-2 pt-2">
                  <h2 className="text-xs font-semibold text-muted-foreground">
                    {isEn ? 'Verified Fix Experiences' : '自动沉淀的实测修复经验'}
                  </h2>
                  {filteredRepairs.map((r) => (
                    <div
                      key={r.id}
                      className="p-3.5 rounded-xl border border-border/70 bg-card/70 space-y-1"
                    >
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-semibold text-foreground">{r.title}</span>
                        <Badge
                          variant="outline"
                          className="text-[10px] px-1.5 py-0 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25"
                        >
                          {r.healthLabel}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground leading-relaxed">{r.description}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
