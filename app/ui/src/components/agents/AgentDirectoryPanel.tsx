import { useEffect, useMemo, useState } from 'react'
import {
  CheckCircle2,
  ChevronRight,
  GitBranch,
  GitFork,
  GitMerge,
  ListTodo,
  X,
  Bot,
  Upload,
  Network,
} from 'lucide-react'
import { OvolveLoader } from '@/components/ui/OvolveLoader'
import { useTranslation } from 'react-i18next'
import { useAgentStore } from '@store/agentStore'
import { useGitStore, watchGit } from '@store/gitStore'
import { SUBAGENT_METADATA } from '@lib/toolAgentMap'
import { BranchPicker } from '@components/git/BranchPicker'
import type { SubagentInfo, ToolCall } from '@apptypes/index'
import { cn } from '@lib/utils'
import { PanelHeader } from '@components/workspace/PanelHeader'

interface AgentDirectoryPanelProps {
  open: boolean
  onToggle: () => void
}

const STAGE_ZH: Record<string, string> = {
  queued: '排队中',
  preparing: '准备中',
  thinking: '思考中',
  using_tool: '使用工具',
  waiting_confirmation: '等待确认',
  background: '后台执行中',
  stopping: '正在停止',
  completed: '已完成',
  failed: '失败',
  stopped: '已停止',
}

const SOURCE_LABEL: Record<string, string> = {
  builtin: '内置',
  'user-global': '全局定义',
  'user-project': '项目定义',
  'imported-claude': 'from .claude/agents',
  'imported-codex': 'from .codex/agents',
}

function ProcessRow({ tc }: { tc: ToolCall }) {
  const running = tc.status === 'running' || tc.status === 'pending'
  const done = tc.status === 'completed'
  return (
    <div className="flex items-start gap-2 py-1.5">
      {running ? (
        <span className="h-3.5 w-3.5 mt-0.5 shrink-0 inline-flex items-center justify-center">
          <OvolveLoader size={14} strokeWidth={24} />
        </span>
      ) : done ? (
        <CheckCircle2 className="h-3.5 w-3.5 mt-0.5 text-success shrink-0" />
      ) : (
        <CheckCircle2 className="h-3.5 w-3.5 mt-0.5 text-muted-foreground/50 shrink-0" />
      )}
      <div className="min-w-0 flex-1">
        <p
          className={cn(
            'text-xs leading-snug truncate',
            done && 'text-muted-foreground line-through decoration-muted-foreground/50',
            !done && !running && 'text-muted-foreground',
            running && 'text-foreground/90',
          )}
        >
          {tc.toolName}
        </p>
        {tc.args && Object.keys(tc.args).length > 0 && (
          <p className="text-[10px] text-muted-foreground/70 truncate font-mono mt-0.5">
            {Object.entries(tc.args).slice(0, 2).map(([k, v]) =>
              `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`,
            ).join(' · ')}
          </p>
        )}
      </div>
    </div>
  )
}

function SubagentCard({ info }: { info: SubagentInfo }) {
  const meta = SUBAGENT_METADATA[info.subagentType] || {
    label: info.subagentType,
    desc: info.label || '任务子代理',
    color: '#3B82F6',
  }
  const running = info.status === 'running' || info.status === 'spawning'
  const done = info.status === 'completed'
  const failed = info.status === 'error' || info.status === 'killed' || info.status === 'timeout'

  return (
    <div className="rounded-md px-2 py-2 space-y-1 transition-colors hover:bg-card/50">
      <div className="flex items-center gap-2">
        <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: meta.color }} />
        <div className="flex-1 min-w-0">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold truncate text-foreground">{meta.label}</span>
            {info.stage && STAGE_ZH[info.stage] && (
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-primary/10 text-primary shrink-0">
                {STAGE_ZH[info.stage]}
              </span>
            )}
            {info.source && info.source !== 'builtin' && (
              <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground shrink-0" title={info.source}>
                {SOURCE_LABEL[info.source] ?? info.source}
              </span>
            )}
            {running && (
              <span className="text-[10px] text-foreground flex items-center gap-1.5 font-medium">
                <OvolveLoader size={12} strokeWidth={24} />
                运行中
              </span>
            )}
            {done && (
              <span className="text-[10px] text-success flex items-center gap-1 font-medium">
                <CheckCircle2 className="h-3 w-3" />
                已完成
              </span>
            )}
            {failed && (
              <span className="text-[10px] text-destructive flex items-center gap-1 font-medium">
                异常
              </span>
            )}
          </div>
          <p className="text-[10px] text-muted-foreground truncate mt-0.5">{info.label || meta.desc}</p>
        </div>
      </div>
      {info.elapsedMs > 0 && (
        <div className="text-[10px] text-muted-foreground/70 pl-4 font-mono">
          耗时 {(info.elapsedMs / 1000).toFixed(1)}s · 产物 {info.resultChars} 字符
        </div>
      )}
    </div>
  )
}

/**
 * IDE-shaped right rail: Git 工具 (changes / branch / commit) → 进程 → 子智能体.
 */
export function AgentDirectoryPanel({ open, onToggle: _onToggle }: AgentDirectoryPanelProps) {
  const { t } = useTranslation()
  const { toolCalls: liveToolCalls, isWorking, messages, sendMessage, subagents = [] } = useAgentStore()
  const { status, refresh, worktree, mergeWorktreeInto, disposeWorktree } = useGitStore()
  const [processExpanded, setProcessExpanded] = useState(true)
  const [delegatedExpanded, setDelegatedExpanded] = useState(true)
  const [worktreeBusy, setWorktreeBusy] = useState<'merge' | 'remove' | null>(null)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [worktreeMsg, setWorktreeMsg] = useState<{
    kind: 'ok' | 'err'
    text: string
    files?: string[]
  } | null>(null)

  useEffect(() => {
    void refresh()
    return watchGit()
  }, [refresh])

  const latestAssistantWithActivity = useMemo(() => {
    return [...messages].reverse().find(
      (m) => m.role === 'assistant' && (Boolean(m.toolCalls?.length) || Boolean(m.reasoning?.length)),
    )
  }, [messages])

  const toolCalls = useMemo(() => {
    if (isWorking || liveToolCalls.length > 0) return liveToolCalls
    return latestAssistantWithActivity?.toolCalls || []
  }, [isWorking, liveToolCalls, latestAssistantWithActivity])

  const completedCount = toolCalls.filter(t => t.status === 'completed').length
  const totalCount = toolCalls.length
  const changeCount = status?.changes?.length ?? 0
  const additions = status?.additions ?? 0
  const deletions = status?.deletions ?? 0
  const dirty = status?.isGitRepository && status.status === 'dirty' && changeCount > 0

  const onCommitPush = () => {
    sendMessage('请帮我把当前的 所有工作区改动提交并推送到远端仓库。')
  }

  // Isolation only exists while the conversation's own working tree exists; a
  // directory removed outside the app must not leave a live "merge back" button
  // pointing at a branch nobody can see any more.
  const isolated = Boolean(worktree?.isWorktree && worktree.exists !== false)
  const isolatedDirty = worktree?.dirtyCount ?? 0
  const isolatedAhead = worktree?.ahead ?? 0
  const isolatedBehind = worktree?.behind ?? 0

  const mergeHint = !isolated || isolatedAhead === 0
    ? ''
    : worktree?.inProgress
      ? t('agentDir.mergeRepoBusy', '主项目里有一次未完成的{{operation}}，处理完它才能合并', {
          operation: worktree.operation || '操作',
        })
      : worktree?.baseIsBranch && worktree.repoBranch !== worktree.base
        ? t('agentDir.mergeNeedBase', '主项目当前在 {{current}}，切回 {{base}} 后即可合并', {
            current: worktree.repoBranch || '游离 HEAD',
            base: worktree.base || '',
          })
        : worktree?.repoDirty
          ? t('agentDir.mergeRepoDirty', '主项目有未提交改动，先提交或撤销后即可合并')
          : ''

  const onMergeWorktree = async () => {
    setWorktreeBusy('merge')
    setWorktreeMsg(null)
    try {
      await mergeWorktreeInto()
      setWorktreeMsg({
        kind: 'ok',
        text: t('agentDir.mergedOk', '已合并回 {{base}}', { base: worktree?.base || '' }),
      })
    } catch (e: any) {
      setWorktreeMsg({
        kind: 'err',
        text: e?.message || t('agentDir.mergeFailed', '合并失败'),
        files: e?.conflictFiles,
      })
    } finally {
      setWorktreeBusy(null)
    }
  }

  const onDisposeWorktree = async () => {
    setWorktreeBusy('remove')
    setWorktreeMsg(null)
    try {
      const { keptBranch } = await disposeWorktree()
      setConfirmRemove(false)
      setWorktreeMsg({
        kind: 'ok',
        text: keptBranch
          ? t('agentDir.removedKeptBranch', '隔离工作区已移除，未合并的分支保留为 {{branch}}', {
              branch: worktree?.branch || '',
            })
          : t('agentDir.removedClean', '隔离工作区已移除，改动已合入项目'),
      })
    } catch (e: any) {
      setWorktreeMsg({ kind: 'err', text: e?.message || t('agentDir.removeFailed', '移除失败') })
    } finally {
      setWorktreeBusy(null)
    }
  }

  if (!open) return null

  return (
    <>
      <aside
        className={cn(
          "w-full h-full bg-sidebar/50 backdrop-blur-xl flex flex-col shrink-0",
        )}
      >
        <PanelHeader icon={Bot} title="控制中心">
          {dirty && (
            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-warning/15 text-warning border border-warning/20">
              有未提交改动
            </span>
          )}
        </PanelHeader>

        {/* Reserving the gutter keeps the content width constant: without it,
            expanding any section makes the panel overflow and the appearing
            scrollbar narrows every row, so the whole rail visually jumps. */}
        <div className="flex-1 overflow-y-auto overflow-x-hidden p-3 space-y-4 [scrollbar-gutter:stable]">
          <section className="rounded-xl border border-border/30 bg-card/40 p-3 space-y-2.5">
            <div className="flex h-[18px] min-w-0 items-center gap-2 pl-1.5">
              <GitBranch className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <span className="text-xs font-medium min-w-0 flex-1 truncate">{t('agentDir.gitTools', 'Git 工具')}</span>
              {worktree?.isWorktree ? null : <BranchPicker compact />}
            </div>

            {worktree?.isWorktree && (
              <div className="rounded-lg border border-primary/25 bg-primary/[0.05] p-2 space-y-1.5">
                <div className="flex items-center gap-1.5 min-w-0">
                  <GitFork className="h-3 w-3 text-primary shrink-0" />
                  <span className="text-[11px] font-medium shrink-0">
                    {t('agentDir.isolatedWorktree', '隔离工作区')}
                  </span>
                  <span
                    className="text-[11px] font-mono text-muted-foreground min-w-0 truncate"
                    title={worktree.path}
                  >
                    {worktree.branch}
                  </span>
                  {isolated && (isolatedAhead > 0 || isolatedBehind > 0) && (
                    <span className="ml-auto text-[10px] font-mono tabular-nums text-muted-foreground shrink-0">
                      {isolatedAhead > 0 && <span className="text-success">↑{isolatedAhead}</span>}
                      {isolatedBehind > 0 && <span className="ml-1 text-warning">↓{isolatedBehind}</span>}
                    </span>
                  )}
                </div>

                {isolated ? (
                  <>
                    <p className="text-[10px] text-muted-foreground leading-snug">
                      {t('agentDir.isolatedBase', '基线')}{' '}
                      <span className="font-mono">{worktree.baseIsBranch ? worktree.base : (worktree.base || '').slice(0, 8)}</span>
                      {isolatedDirty > 0 ? (
                        <span className="text-warning">
                          {' · '}{t('agentDir.isolatedUncommitted', '未提交改动')} {isolatedDirty}
                        </span>
                      ) : null}
                    </p>
                    {mergeHint && (
                      <p className="text-[10px] text-warning/90 leading-snug">{mergeHint}</p>
                    )}
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => { void onMergeWorktree() }}
                        disabled={isolatedAhead === 0 || mergeHint !== '' || worktreeBusy !== null}
                        className={cn(
                          'text-[11px] px-2 py-1 rounded-md transition-colors flex items-center gap-1 min-w-0',
                          isolatedAhead > 0 && mergeHint === '' && worktreeBusy === null
                            ? 'bg-primary text-primary-foreground hover:bg-primary/90 shadow-xs cursor-pointer'
                            : 'bg-muted text-muted-foreground cursor-not-allowed opacity-50',
                        )}
                      >
                        <GitMerge className="h-3 w-3 shrink-0" />
                        <span className="truncate">
                          {isolatedAhead > 0
                            ? t('agentDir.mergeBack', '合并回 {{base}}', { base: worktree.base || '' })
                            : t('agentDir.alreadyMerged', '已与基线一致')}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => { if (confirmRemove) void onDisposeWorktree(); else setConfirmRemove(true) }}
                        onBlur={() => setConfirmRemove(false)}
                        disabled={worktreeBusy !== null}
                        className={cn(
                          'text-[11px] px-2 py-1 rounded-md transition-colors flex items-center gap-1 shrink-0',
                          confirmRemove
                            ? 'bg-destructive text-destructive-foreground hover:bg-destructive/90 cursor-pointer'
                            : 'bg-muted text-muted-foreground hover:bg-muted/70 cursor-pointer',
                          worktreeBusy !== null && 'opacity-50 cursor-not-allowed',
                        )}
                      >
                        <X className="h-3 w-3" />
                        {confirmRemove
                          ? t('agentDir.confirmRemove', '确认移除')
                          : t('agentDir.removeIsolation', '移除隔离')}
                      </button>
                    </div>
                  </>
                ) : (
                  <>
                    <p className="text-[10px] text-muted-foreground leading-snug">
                      {t('agentDir.worktreeGone', '隔离目录已不存在，改动仍保存在分支上。')}
                    </p>
                    <button
                      type="button"
                      onClick={() => { void onDisposeWorktree() }}
                      disabled={worktreeBusy !== null}
                      className="text-[11px] px-2 py-1 rounded-md bg-muted text-muted-foreground hover:bg-muted/70 transition-colors flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    >
                      <X className="h-3 w-3" />
                      {t('agentDir.backToProject', '回到项目目录')}
                    </button>
                  </>
                )}

                {worktreeMsg && (
                  <div
                    className={cn(
                      'text-[10px] rounded p-1.5 leading-snug',
                      worktreeMsg.kind === 'ok' ? 'bg-success/15 text-success' : 'bg-destructive/15 text-destructive',
                    )}
                  >
                    <p>{worktreeMsg.text}</p>
                    {worktreeMsg.files && worktreeMsg.files.length > 0 && (
                      <ul className="mt-1 list-disc list-inside font-mono text-[9px]">
                        {worktreeMsg.files.map((f: string) => (
                          <li key={f}>{f}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="flex items-center justify-between text-xs pt-1 border-t border-border/20">
              <div className="flex items-center gap-2">
                <span className="text-muted-foreground">{t('agentDir.changes', '更改')}:</span>
                <span className="font-mono tabular-nums">{changeCount}</span>
                {changeCount > 0 && (
                  <span className="text-[10px] font-mono text-muted-foreground tabular-nums">
                    (<span className="text-success">+{additions}</span> / <span className="text-destructive">-{deletions}</span>)
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={onCommitPush}
                disabled={!dirty}
                className={cn(
                  "text-[11px] px-2 py-1 rounded-md transition-colors flex items-center gap-1 cursor-pointer",
                  dirty
                    ? "bg-primary text-primary-foreground hover:bg-primary/90 shadow-xs"
                    : "bg-muted text-muted-foreground cursor-not-allowed opacity-50"
                )}
              >
                <Upload className="h-3 w-3" />
                {t('agentDir.commitAndPush', '提交 / 推送')}
              </button>
            </div>
          </section>

          <section className="rounded-xl border border-border/30 bg-card/40 p-3 space-y-2">
            <div
              className="flex h-[18px] min-w-0 items-center gap-2 pl-1.5 cursor-pointer select-none"
              onClick={() => setProcessExpanded(!processExpanded)}
            >
              <ChevronRight
                className={cn(
                  "h-3 w-3 text-muted-foreground transition-transform duration-200 shrink-0",
                  processExpanded && "rotate-90 text-foreground"
                )}
              />
              <ListTodo className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <span className="text-xs font-medium min-w-0 flex-1 truncate">{t('agentDir.process', '进程')}</span>
              <span className="text-[11px] text-muted-foreground tabular-nums shrink-0">
                {completedCount}/{totalCount}
              </span>
            </div>

            {processExpanded && (
              toolCalls.length === 0 ? (
                <p className="text-[11px] text-muted-foreground/60 py-1">{t('agentDir.noRunningTasks', '暂无运行中的任务')}</p>
              ) : (
                <div className="space-y-0.5 max-h-48 overflow-y-auto divide-y divide-border/10 pr-1">
                  {toolCalls.map(tc => (
                    <ProcessRow key={tc.id} tc={tc} />
                  ))}
                </div>
              )
            )}
          </section>

          <section>
            <div
              className="flex h-[18px] min-w-0 items-center gap-2 pl-1.5 mb-2 cursor-pointer select-none"
              onClick={() => setDelegatedExpanded(!delegatedExpanded)}
            >
              <ChevronRight className={cn('h-3 w-3 text-muted-foreground transition-transform duration-200 shrink-0', delegatedExpanded && 'rotate-90')} />
              <Network className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
              <span className="text-xs font-medium min-w-0 flex-1 truncate">子智能体</span>
              <span className="ml-auto text-[11px] text-muted-foreground tabular-nums shrink-0">
                {subagents.length > 0 ? `${subagents.length} 个` : ''}
              </span>
            </div>
            {delegatedExpanded && subagents.length > 0 ? (
              <div className="space-y-1">
                {subagents.map((sub) => (
                  <SubagentCard key={sub.subagentId} info={sub} />
                ))}
              </div>
            ) : delegatedExpanded ? (
              <p className="text-[11px] text-muted-foreground/60 px-1.5 py-1">
                暂无子智能体，需要时会自动派发
              </p>
            ) : null}
          </section>
        </div>
      </aside>
    </>
  )
}
