// src/components/chat/SessionTripartiteCapsule.tsx
// Scope chips for Project selection ("进入项目工作" / "不使用项目") + Git branch selector.
// Supports Dual-Posture:
// - 'hero': Bottom scope tray below the Composer in empty/home view (Xiaomi MiMo AI style)
// - 'header': Compact header pill in active conversation view
import { useEffect, useMemo, useState, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import {
  GitBranch, ChevronDown, ChevronRight, Search, Check, Plus, GitGraph, ArrowRight, Folder, X, GitFork,
} from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@lib/utils'
import { useGitStore } from '@store/gitStore'
import { useSidePanelStore } from '@store/sidePanelStore'
import { useSessionListStore } from '@store/sessionListStore'
import { Tooltip, TooltipContent, TooltipTrigger } from '@components/ui/tooltip'
import { Popover, PopoverContent, PopoverTrigger } from '@components/ui/popover'

interface SessionTripartiteCapsuleProps {
  /**
   * 'composer' renders the branch chip alone, as one more pill in the input
   * row. The mainstream composers put the branch next to the model picker,
   * not in a corner of the window — a branch you have to look up is a branch
   * you stop noticing.
   */
  variant?: 'hero' | 'header' | 'composer'
  className?: string
  /**
   * The input row owns the branch chip, so the tray below it and the header
   * capsule drop theirs — the same branch must not sit on screen twice.
   */
  hideBranch?: boolean
}

export function SessionTripartiteCapsule({
  variant = 'header',
  className,
  hideBranch = false,
}: SessionTripartiteCapsuleProps) {
  const { t } = useTranslation()
  const activeWorkspace = useSessionListStore((s) => s.activeWorkspace)
  const workspaces = useSessionListStore((s) => s.workspaces)
  const switchWorkspace = useSessionListStore((s) => s.switchWorkspace)
  const sessionList = useSessionListStore((s) => s.sessions)

  const gitStatus = useGitStore((s) => s.status)
  const branches = useGitStore((s) => s.branches)
  const refreshGit = useGitStore((s) => s.refresh)
  const checkoutBranch = useGitStore((s) => s.checkout)
  const createAndCheckout = useGitStore((s) => s.createAndCheckout)
  const isolation = useGitStore((s) => s.worktree)
  const openTab = useSidePanelStore((s) => s.openTab)
  const newSession = useSessionListStore((s) => s.newSession)

  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [workspaceSearchQuery, setWorkspaceSearchQuery] = useState('')
  const [gitOpen, setGitOpen] = useState(false)
  const [modeOpen, setModeOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [isCreating, setIsCreating] = useState(false)
  const [newBranchInput, setNewBranchInput] = useState('')
  const [switching, setSwitching] = useState(false)
  const [switchBlocked, setSwitchBlocked] = useState<{ branch: string; files: string[] } | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (activeWorkspace) {
      void refreshGit()
    }
  }, [activeWorkspace, refreshGit])

  useEffect(() => {
    if (isCreating) {
      inputRef.current?.focus()
    }
  }, [isCreating])

  // Global shortcut Ctrl+; (or Cmd+;) to toggle workspace picker
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === ';') {
        e.preventDefault()
        setWorkspaceOpen((prev) => !prev)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const hasProject = Boolean(activeWorkspace)
  const projectName = hasProject
    ? (workspaces.find((w) => w.path === activeWorkspace)?.display_name ||
       activeWorkspace.split(/[\\/]/).pop() ||
       activeWorkspace)
    : '进入项目工作'

  const showGitBranch = hasProject && Boolean(gitStatus?.isGitRepository && gitStatus?.branch)
  const branchName = gitStatus?.branch || 'main'
  const changedCount = gitStatus?.changes?.length || 0
  const isRepo = Boolean(gitStatus?.isGitRepository)
  const isHero = variant === 'hero'
  /** The input-row copy: the branch chip only, no project tray, no mode chip. */
  const isComposer = variant === 'composer'
  /** This conversation works in its own copy of the project instead of the folder. */
  const inCopy = Boolean(isolation?.isWorktree)
  /** The branches a fresh isolated conversation can start from. */
  const baseChoices = useMemo(() => {
    const out: string[] = []
    for (const b of [branchName, ...branches]) {
      if (b && !out.includes(b)) out.push(b)
    }
    return out
  }, [branchName, branches])

  const activeSession = useSessionListStore((s) => s.sessions.find((x) => x.id === s.activeId) || null)
  /** A conversation that already answered cannot change where it edits. */
  const conversationStarted = (activeSession?.message_count ?? 0) > 0
  const modeLocked = conversationStarted || inCopy
  /** The mode is picked where a new conversation starts, and shown once it is one. */
  const showMode = hasProject && isRepo && !isComposer && (isHero || inCopy)

  const startIsolated = (base: string) => {
    setModeOpen(false)
    newSession({ worktree: true, startingPoint: base && base !== branchName ? base : '' })
  }

  // Gather unique project workspaces (excluding empty '' non-project)
  const allWorkspaces = useMemo(() => {
    const map = new Map<string, { path: string; name: string }>()
    workspaces.forEach((w) => {
      if (w.path) {
        const name = w.display_name || w.path.split(/[\\/]/).pop() || w.path
        map.set(w.path, { path: w.path, name })
      }
    })
    sessionList.forEach((s) => {
      if (s.workspace && !map.has(s.workspace)) {
        const name = s.workspace.split(/[\\/]/).pop() || s.workspace
        map.set(s.workspace, { path: s.workspace, name })
      }
    })
    if (activeWorkspace && !map.has(activeWorkspace)) {
      const name = activeWorkspace.split(/[\\/]/).pop() || activeWorkspace
      map.set(activeWorkspace, { path: activeWorkspace, name })
    }
    return Array.from(map.values())
  }, [workspaces, sessionList, activeWorkspace])

  const filteredWorkspaces = useMemo(() => {
    if (!workspaceSearchQuery.trim()) return allWorkspaces
    const q = workspaceSearchQuery.toLowerCase()
    return allWorkspaces.filter(
      (w) => w.name.toLowerCase().includes(q) || w.path.toLowerCase().includes(q),
    )
  }, [allWorkspaces, workspaceSearchQuery])

  const handleSelectWorkspace = (path: string) => {
    if (path !== activeWorkspace) {
      switchWorkspace(path)
      const picked = allWorkspaces.find((w) => w.path === path)
      toast.info(`已切换至项目：${picked?.name || path}`)
    }
    setWorkspaceOpen(false)
  }

  const handlePickFolder = async () => {
    try {
      let dir: string | null = null
      const api = (window as any).electronAPI
      if (api?.invoke) {
        dir = await api.invoke('file:pickDirectory')
      } else {
        dir = window.prompt(t('sidebar.enterFolderPath', '输入文件夹路径'))
      }
      if (dir) {
        switchWorkspace(dir)
        setWorkspaceOpen(false)
      }
    } catch (err) {
      console.error('Pick directory failed', err)
    }
  }

  const handleClearWorkspace = () => {
    if (activeWorkspace !== '') {
      switchWorkspace('')
    }
    setWorkspaceOpen(false)
    toast.info('已设为不使用项目')
  }

  // Filtered branches list
  const filteredBranches = useMemo(() => {
    const list = branches.length > 0 ? branches : [branchName]
    if (!searchQuery.trim()) return list
    return list.filter((b) => b.toLowerCase().includes(searchQuery.toLowerCase()))
  }, [branches, branchName, searchQuery])

  const handleCheckout = async (targetBranch: string) => {
    if (targetBranch === branchName || switching) return
    setSwitching(true)
    setSwitchBlocked(null)
    try {
      await checkoutBranch(targetBranch)
      setGitOpen(false)
    } catch (e: any) {
      // A refusal is the interesting outcome, and it arrives with names: the
      // files that would be overwritten. Silence here reads as "the click did
      // nothing".
      if (e?.name === 'CheckoutRefusal') {
        setSwitchBlocked({ branch: targetBranch, files: Array.isArray(e.files) ? e.files : [] })
      } else {
        toast.error(e?.message || '切换分支失败')
      }
    } finally {
      setSwitching(false)
    }
  }

  const handleCreateBranch = async () => {
    const name = newBranchInput.trim()
    if (!name || switching) return
    setSwitching(true)
    try {
      await createAndCheckout(name)
      setIsCreating(false)
      setNewBranchInput('')
      setGitOpen(false)
    } catch (e: any) {
      toast.error(e?.message || '创建分支失败')
    } finally {
      setSwitching(false)
    }
  }

  return (
    <div
      className={cn(
        'inline-flex items-center select-none transition-all duration-200',
        isHero
          ? 'gap-1'
          : isComposer
            ? 'gap-1 min-w-0'
            : 'gap-0.5 p-0.5 rounded-full bg-muted/60 dark:bg-card/60 border border-border/80 dark:border-white/15 shadow-2xs backdrop-blur-xl',
        className,
      )}
    >
      {/* 1. Project Picker Chip (Interactive Popover) */}
      {!isComposer && (
      <Popover
        open={workspaceOpen}
        onOpenChange={(v) => {
          setWorkspaceOpen(v)
          if (!v) setWorkspaceSearchQuery('')
        }}
      >
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <button
                type="button"
                data-proj-menu="true"
                className={cn(
                  'inline-flex items-center gap-1.5 font-medium transition-colors cursor-pointer group',
                  isHero
                    ? 'h-7 px-2.5 rounded-lg text-xs text-muted-foreground hover:text-foreground hover:bg-foreground/5'
                    : 'h-6 px-2.5 rounded-full text-xs text-ink-1 hover:text-foreground hover:bg-background/80',
                )}
              >
                {hasProject && (
                  <Folder size={isHero ? 14 : 12} className="text-muted-foreground group-hover:text-foreground shrink-0" />
                )}
                <span className="truncate max-w-[160px]">{projectName}</span>
                <ChevronDown size={isHero ? 12 : 10} className="opacity-55 group-hover:opacity-100 shrink-0" />
              </button>
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <div className="text-xs">
              <div className="font-semibold">{hasProject ? projectName : '不使用项目'}</div>
              <div className="text-[10px] text-muted-foreground font-mono mt-0.5">
                {activeWorkspace || '当前未关联特定项目目录（对话归入「最近」）'}
              </div>
              <div className="text-[10px] text-muted-foreground mt-1">切换项目 (Ctrl+;)</div>
            </div>
          </TooltipContent>
        </Tooltip>

        <PopoverContent
          align="start"
          side="bottom"
          sideOffset={6}
          className="w-[264px] p-1.5 shadow-xl rounded-2xl border border-border/80 bg-popover flex flex-col z-50 select-none"
        >
          {/* Search Input */}
          <div className="flex items-center gap-2 px-2.5 py-1.5 border-b border-border/50 mb-1">
            <Search size={13} className="text-muted-foreground/70 shrink-0" />
            <input
              type="text"
              autoFocus
              value={workspaceSearchQuery}
              onChange={(e) => setWorkspaceSearchQuery(e.target.value)}
              onKeyDown={(e) => e.stopPropagation()}
              placeholder="搜索项目"
              className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground/55 focus:outline-none"
            />
          </div>

          {/* Project List */}
          <div className="max-h-[160px] overflow-y-auto space-y-0.5 py-0.5">
            {filteredWorkspaces.map((w) => {
              const isCurrent = w.path === activeWorkspace
              return (
                <button
                  key={w.path}
                  type="button"
                  onClick={() => handleSelectWorkspace(w.path)}
                  className={cn(
                    'w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl text-left text-[13px] transition-colors cursor-pointer',
                    isCurrent
                      ? 'bg-accent/80 text-foreground font-medium'
                      : 'hover:bg-accent/60 text-foreground/90',
                  )}
                >
                  <Folder size={15} className="shrink-0 text-muted-foreground" />
                  <span className="truncate flex-1">{w.name}</span>
                  {isCurrent && <Check size={14} className="text-foreground shrink-0 ml-auto" />}
                </button>
              )
            })}
            {allWorkspaces.length > 0 && filteredWorkspaces.length === 0 && (
              <div className="px-2.5 py-2 text-xs text-muted-foreground/70">
                无匹配的项目
              </div>
            )}
            {allWorkspaces.length === 0 && (
              <div className="px-2.5 py-2 text-xs text-muted-foreground/70">
                暂无项目
              </div>
            )}
          </div>

          {/* Divider */}
          <div className="h-px bg-border/50 my-1 mx-1" />

          {/* Bottom Actions: 添加新项目 + 不使用项目 */}
          <div className="space-y-0.5">
            <button
              type="button"
              onClick={handlePickFolder}
              className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl text-[13px] text-foreground/90 hover:bg-accent/60 transition-colors cursor-pointer"
            >
              <Plus size={15} className="text-muted-foreground shrink-0" />
              <span className="flex-1 text-left">添加新项目</span>
              <ChevronRight size={13} className="text-muted-foreground/60 shrink-0" />
            </button>
            <button
              type="button"
              onClick={handleClearWorkspace}
              className={cn(
                'w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl text-[13px] transition-colors cursor-pointer',
                !hasProject
                  ? 'text-foreground font-medium bg-accent/50'
                  : 'text-foreground/90 hover:bg-accent/60',
              )}
            >
              <X size={15} className="text-muted-foreground shrink-0" />
              <span className="flex-1 text-left">不使用项目</span>
              {!hasProject && <Check size={14} className="text-foreground shrink-0 ml-auto" />}
            </button>
          </div>
        </PopoverContent>
      </Popover>
      )}

      {/* 2. Git Branch Chip (Only shown when a Project with a Git repo is active) */}
      {showGitBranch && !hideBranch && (
        <>
          {!isHero && !isComposer && <div className="w-[1px] h-3 bg-border/80 shrink-0" />}
          <Popover
            open={gitOpen}
            onOpenChange={(v) => {
              setGitOpen(v)
              if (v) {
                void refreshGit()
                setIsCreating(false)
                setSearchQuery('')
                setSwitchBlocked(null)
              }
            }}
          >
            <PopoverTrigger asChild>
              <button
                type="button"
                className={cn(
                  'inline-flex items-center gap-1.5 font-medium transition-colors cursor-pointer group',
                  isHero
                    ? 'h-7 px-2.5 rounded-lg text-xs text-muted-foreground hover:text-foreground hover:bg-foreground/5'
                    : isComposer
                      ? 'h-7 px-2.5 rounded-xl text-xs text-ink-1 hover:text-foreground hover:bg-foreground/5 min-w-0 shrink'
                      : 'h-6 px-2.5 rounded-full text-xs text-ink-1 hover:text-foreground hover:bg-background/80',
                )}
                title={inCopy
                  ? t('composer.isolateCopyHint', '这个对话在独立副本里，改动不落在项目目录')
                  : t('composer.branchTitle', '当前分支：{{branch}}', { branch: branchName })}
              >
                <GitBranch size={isHero || isComposer ? 13 : 11} className="text-muted-foreground group-hover:text-foreground shrink-0" />
                <span className={cn('truncate', isComposer ? 'max-w-[110px] min-w-0' : 'max-w-[130px]')}>{branchName}</span>
                {inCopy && (
                  <span
                    className="shrink-0 rounded-full border border-border/70 bg-muted/60 px-1.5 py-px text-[10px] text-muted-foreground"
                    title={t('composer.isolateCopyHint', '这个对话在独立副本里，改动不落在项目目录')}
                  >
                    {t('composer.isolateCopy', '副本')}
                  </span>
                )}
                {changedCount > 0 && (
                  <span
                    className="px-1 py-0.1 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 shrink-0"
                    title={`${changedCount} 项未提交变更`}
                  >
                    +{changedCount}
                  </span>
                )}
                <ChevronDown size={isHero ? 12 : isComposer ? 11 : 10} className="opacity-55 group-hover:opacity-100 shrink-0" />
              </button>
            </PopoverTrigger>

            <PopoverContent
              align="start"
              side="bottom"
              sideOffset={6}
              className="w-[264px] p-1.5 shadow-xl rounded-2xl border border-border/80 bg-popover max-h-[380px] flex flex-col z-50"
            >

              {/* Search Input */}
              <div className="flex items-center gap-2 px-2.5 py-1.5 border-b border-border/50 mb-1">
                <Search size={13} className="text-muted-foreground/70 shrink-0" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onKeyDown={(e) => e.stopPropagation()}
                  placeholder="搜索分支…"
                  className="w-full bg-transparent text-xs text-foreground placeholder:text-muted-foreground/55 focus:outline-none"
                />
              </div>

              {/* Branch List */}
              <div className="flex-1 overflow-y-auto space-y-0.5 py-0.5 max-h-[190px]">
                <div className="px-2.5 pt-0.5 pb-1 text-[10px] text-muted-foreground/70">
                  本地分支
                </div>
                {filteredBranches.map((b) => {
                  const isCurrent = b === branchName
                  return (
                    <button
                      key={b}
                      type="button"
                      onClick={() => handleCheckout(b)}
                      disabled={switching}
                      className={cn(
                        'w-full flex items-start gap-2.5 px-2.5 py-1.5 rounded-xl text-left transition-colors cursor-pointer',
                        isCurrent ? 'bg-accent/80 text-foreground font-medium' : 'hover:bg-accent/60 text-foreground/90',
                      )}
                    >
                      <GitBranch size={14} className="shrink-0 mt-0.5 text-muted-foreground" />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between">
                          <span className="text-[13px] truncate">{b}</span>
                          {isCurrent && <Check size={14} className="text-foreground shrink-0 ml-1" />}
                        </div>
                        {isCurrent && (
                          <div className="text-[10px] text-muted-foreground leading-tight mt-0.5">
                            {changedCount > 0 ? `未提交的更改: ${changedCount} 个文件` : '暂无改动'}
                          </div>
                        )}
                      </div>
                    </button>
                  )
                })}
                {filteredBranches.length === 0 && (
                  <div className="px-2.5 py-2 text-xs text-muted-foreground/70">
                    无匹配的分支
                  </div>
                )}
                {/* A repo always has at least its current branch, so an empty
                    list means the fetch failed, not that there is nothing to
                    switch to. Say so instead of showing a menu with one row. */}
                {branches.length === 0 && (
                  <button
                    type="button"
                    onClick={() => void refreshGit()}
                    className="w-full px-2.5 py-1.5 text-left text-[11px] text-muted-foreground/70 hover:text-foreground transition-colors cursor-pointer"
                  >
                    读不到分支列表 · 点这里重试
                  </button>
                )}
              </div>

              {switchBlocked && (
                <div className="mx-1.5 mt-1 rounded-xl border border-warning/40 bg-warning/10 px-2.5 py-2">
                  <div className="text-[11px] leading-snug text-foreground">
                    {switchBlocked.files.length > 0
                      ? `${switchBlocked.files.length} 个文件的改动会被「${switchBlocked.branch}」覆盖，先提交或撤销它们`
                      : `切到「${switchBlocked.branch}」会被当前改动挡住，先提交或撤销它们`}
                  </div>
                  {switchBlocked.files.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {switchBlocked.files.slice(0, 6).map((f) => (
                        <span
                          key={f}
                          className="max-w-full truncate rounded-md bg-background/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                          title={f}
                        >
                          {f}
                        </span>
                      ))}
                      {switchBlocked.files.length > 6 && (
                        <span className="px-1 py-0.5 text-[10px] text-muted-foreground">
                          +{switchBlocked.files.length - 6}
                        </span>
                      )}
                    </div>
                  )}
                  <div className="mt-1.5 flex items-center justify-end gap-1">
                    <button
                      type="button"
                      onClick={() => setSwitchBlocked(null)}
                      className="px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground cursor-pointer"
                    >
                      知道了
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setSwitchBlocked(null)
                        setGitOpen(false)
                        openTab('git')
                      }}
                      className="px-2 py-0.5 rounded-lg text-[11px] font-medium bg-foreground text-background hover:bg-foreground/90 cursor-pointer"
                    >
                      去改动里处理
                    </button>
                  </div>
                </div>
              )}

              {/* Bottom Actions Divider */}
              <div className="h-px bg-border/50 my-1 mx-1" />
              {/* Create Branch or Inline Input */}
              {isCreating ? (
                <div className="p-1 space-y-1.5 animate-in fade-in duration-150">
                  <input
                    ref={inputRef}
                    type="text"
                    value={newBranchInput}
                    onChange={(e) => setNewBranchInput(e.target.value)}
                    onKeyDown={(e) => {
                      e.stopPropagation()
                      if (e.key === 'Enter') void handleCreateBranch()
                      if (e.key === 'Escape') setIsCreating(false)
                    }}
                    placeholder="新分支名，回车创建"
                    className="w-full h-7 px-2 rounded-lg bg-muted/60 text-xs text-foreground placeholder:text-muted-foreground/60 border border-border/60 focus:outline-none focus:border-border"
                  />
                  <div className="flex items-center justify-end gap-1">
                    <button
                      type="button"
                      onClick={() => setIsCreating(false)}
                      className="px-2 py-0.5 text-[11px] text-muted-foreground hover:text-foreground"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleCreateBranch()}
                      disabled={!newBranchInput.trim() || switching}
                      className="px-2 py-0.5 rounded text-[11px] font-medium bg-foreground text-background hover:bg-foreground/90 disabled:opacity-50"
                    >
                      创建并检出
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setIsCreating(true)}
                  className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl text-[13px] text-foreground/90 hover:bg-accent/60 transition-colors cursor-pointer"
                >
                  <Plus size={15} className="text-muted-foreground shrink-0" />
                  <span>新建分支…</span>
                </button>
              )}

              {/* Open Git Panel */}
              <button
                type="button"
                onClick={() => {
                  setGitOpen(false)
                  openTab('git')
                }}
                className="w-full flex items-center justify-between px-2.5 py-1.5 rounded-xl text-[13px] text-muted-foreground hover:text-foreground hover:bg-accent/60 transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-2.5">
                  <GitGraph size={14} className="shrink-0" />
                  <span>Git 审阅面板与图谱</span>
                </div>
                <ArrowRight size={12} className="opacity-60" />
              </button>
            </PopoverContent>
          </Popover>
        </>
      )}

      {/* 3. Execution Mode: where this conversation edits */}
      {showMode && (
        <>
          {!isHero && <div className="w-[1px] h-3 bg-border/80 shrink-0" />}
          {modeLocked ? (
            <span
              className={cn(
                'inline-flex items-center gap-1.5 font-medium select-none text-muted-foreground',
                isHero ? 'h-7 px-2.5 rounded-lg text-xs' : 'h-6 px-2.5 rounded-full text-xs',
              )}
              title={
                inCopy
                  ? t('composer.modeCopyState', '这个对话在独立副本里，改动不落在项目目录')
                  : t('composer.modeLocalState', '这个对话直接改项目目录；要开独立副本，请新建一个对话')
              }
            >
              {inCopy ? (
                <GitFork size={isHero ? 13 : 11} className="shrink-0" />
              ) : (
                <Folder size={isHero ? 13 : 11} className="shrink-0" />
              )}
              <span>{inCopy ? t('composer.modeCopy', '独立副本') : t('composer.modeLocal', '当前项目')}</span>
            </span>
          ) : (
            <Popover
              open={modeOpen}
              onOpenChange={(v) => {
                setModeOpen(v)
                if (v) void refreshGit()
              }}
            >
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className={cn(
                    'inline-flex items-center gap-1.5 font-medium transition-colors cursor-pointer group',
                    isHero
                      ? 'h-7 px-2.5 rounded-lg text-xs text-muted-foreground hover:text-foreground hover:bg-foreground/5'
                      : 'h-6 px-2.5 rounded-full text-xs text-ink-1 hover:text-foreground hover:bg-background/80',
                  )}
                  title={t('composer.modePick', '选这个对话在哪里改')}
                >
                  <Folder size={isHero ? 13 : 11} className="text-muted-foreground group-hover:text-foreground shrink-0" />
                  <span>{t('composer.modeLocal', '当前项目')}</span>
                  <ChevronDown size={isHero ? 12 : 10} className="opacity-55 group-hover:opacity-100 shrink-0" />
                </button>
              </PopoverTrigger>
              <PopoverContent
                align="start"
                side="bottom"
                sideOffset={6}
                className="w-[264px] p-1.5 shadow-xl rounded-2xl border border-border/80 bg-popover z-50"
              >
                <div className="px-2.5 pb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/70">
                  {t('composer.modeWhere', '在哪里改')}
                </div>
                <div className="flex items-start gap-2.5 px-2.5 py-1.5 rounded-xl bg-accent/60">
                  <Folder size={14} className="mt-0.5 shrink-0 text-muted-foreground" />
                  <div className="min-w-0">
                    <div className="text-[13px] text-foreground">{t('composer.modeLocal', '当前项目')}</div>
                    <div className="text-[10px] leading-tight text-muted-foreground mt-0.5">
                      {t('composer.modeLocalHint', '改动直接落在项目目录里')}
                    </div>
                  </div>
                  <Check size={14} className="ml-auto shrink-0 text-foreground" />
                </div>
                <button
                  type="button"
                  onClick={() => startIsolated(baseChoices[0] || branchName)}
                  className="w-full flex items-start gap-2.5 px-2.5 py-1.5 rounded-xl text-left hover:bg-accent/60 transition-colors cursor-pointer"
                >
                  <GitFork size={14} className="mt-0.5 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] text-foreground/90">{t('composer.modeCopy', '独立副本')}</div>
                    <div className="text-[10px] leading-tight text-muted-foreground mt-0.5">
                      {t('composer.modeCopyHint', '独立分支 + 独立目录，多个任务并行互不打扰')}
                    </div>
                  </div>
                </button>
                <div className="h-px bg-border/50 my-1 mx-1" />
                <div className="px-2.5 pb-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground/70">
                  {t('composer.modeBase', '从哪个分支起')}
                </div>
                <div className="max-h-[140px] overflow-y-auto space-y-0.5">
                  {baseChoices.map((b) => (
                    <button
                      key={b}
                      type="button"
                      onClick={() => startIsolated(b)}
                      className="w-full flex items-center gap-2 px-2 py-1 rounded-lg text-[12px] text-foreground/90 hover:bg-accent/70 text-left cursor-pointer"
                    >
                      <GitBranch size={12} className="shrink-0 text-muted-foreground" />
                      <span className="truncate">{b}</span>
                      {b === branchName && (
                        <span className="ml-auto shrink-0 text-[10px] text-muted-foreground/70">
                          {t('composer.modeBaseNow', '当前')}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              </PopoverContent>
            </Popover>
          )}
        </>
      )}
    </div>
  )
}
