// src/components/chat/SessionTripartiteCapsule.tsx
// Scope chips for Project selection ("进入项目工作" / "不使用项目") + Git branch selector.
// Supports Dual-Posture:
// - 'hero': Bottom scope tray below the Composer in empty/home view (Xiaomi MiMo AI style)
// - 'header': Compact header pill in active conversation view
import { useEffect, useMemo, useState, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import {
  GitBranch, ChevronDown, ChevronRight, Search, Check, Plus, GitGraph, ArrowRight, Folder, X,
} from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@lib/utils'
import { useGitStore } from '@store/gitStore'
import { useSidePanelStore } from '@store/sidePanelStore'
import { useSessionListStore } from '@store/sessionListStore'
import { Tooltip, TooltipContent, TooltipTrigger } from '@components/ui/tooltip'
import { Popover, PopoverContent, PopoverTrigger } from '@components/ui/popover'

interface SessionTripartiteCapsuleProps {
  variant?: 'hero' | 'header'
  className?: string
}

export function SessionTripartiteCapsule({
  variant = 'header',
  className,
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
  const openTab = useSidePanelStore((s) => s.openTab)

  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [workspaceSearchQuery, setWorkspaceSearchQuery] = useState('')
  const [gitOpen, setGitOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [isCreating, setIsCreating] = useState(false)
  const [newBranchInput, setNewBranchInput] = useState('')
  const [switching, setSwitching] = useState(false)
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

  const isHero = variant === 'hero'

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
    try {
      await checkoutBranch(targetBranch)
      setGitOpen(false)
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
          : 'gap-0.5 p-0.5 rounded-full bg-muted/60 dark:bg-card/60 border border-border/80 dark:border-white/15 shadow-2xs backdrop-blur-xl',
        className,
      )}
    >
      {/* 1. Project Picker Chip (Interactive Popover) */}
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

      {/* 2. Git Branch Chip (Only shown when a Project with a Git repo is active) */}
      {showGitBranch && (
        <>
          {!isHero && <div className="w-[1px] h-3 bg-border/80 shrink-0" />}
          <Popover
            open={gitOpen}
            onOpenChange={(v) => {
              setGitOpen(v)
              if (v) {
                void refreshGit()
                setIsCreating(false)
                setSearchQuery('')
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
                    : 'h-6 px-2.5 rounded-full text-xs text-ink-1 hover:text-foreground hover:bg-background/80',
                )}
                title={`Git 分支: ${branchName}`}
              >
                <GitBranch size={isHero ? 13 : 11} className="text-muted-foreground group-hover:text-foreground shrink-0" />
                <span className="truncate max-w-[130px]">{branchName}</span>
                {changedCount > 0 && (
                  <span
                    className="px-1 py-0.1 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/30 shrink-0"
                    title={`${changedCount} 项未提交变更`}
                  >
                    +{changedCount}
                  </span>
                )}
                <ChevronDown size={isHero ? 12 : 10} className="opacity-55 group-hover:opacity-100 shrink-0" />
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
              </div>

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
                  <span>创建并检出新分支…</span>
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
    </div>
  )
}
