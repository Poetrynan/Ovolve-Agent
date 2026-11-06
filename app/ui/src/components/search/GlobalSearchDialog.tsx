// src/components/search/GlobalSearchDialog.tsx
// Multi-dimensional global search dialog (MiMo & ZCode reverse-engineered standard):
// Indexes Conversations, Skills & Tools, Evolution & Memories, Workspaces, and Quick Actions.
import { useEffect, useState, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  MessageSquare, Sparkles, FolderTree, Zap, Boxes, Bot,
  Settings, TerminalSquare, Moon, Sun, FolderOpen, BarChart2,
  Plus, Check, ArrowRight
} from 'lucide-react'
import {
  CommandDialog, CommandInput, CommandList, CommandEmpty,
  CommandGroup, CommandItem, CommandSeparator
} from '@/components/ui/command'
import { useGlobalSearchStore } from '@store/globalSearchStore'
import { useSessionListStore } from '@store/sessionListStore'
import { useSkillStore } from '@store/skillStore'
import { useEvolutionStore } from '@store/evolutionStore'
import { useThemeStore } from '@store/themeStore'
import { useSidePanelStore } from '@store/sidePanelStore'
import { cn } from '@/lib/utils'

export function GlobalSearchDialog() {
  const navigate = useNavigate()
  const { isOpen, close } = useGlobalSearchStore()
  const [activeCategory, setActiveCategory] = useState<'all' | 'sessions' | 'skills' | 'evolution' | 'actions'>('all')

  const sessions = useSessionListStore((s) => s.sessions)
  const workspaces = useSessionListStore((s) => s.workspaces)
  const switchTo = useSessionListStore((s) => s.switchTo)
  const switchWorkspace = useSessionListStore((s) => s.switchWorkspace)
  const newSession = useSessionListStore((s) => s.newSession)

  const skills = useSkillStore((s) => s.skills)
  const fetchSkills = useSkillStore((s) => s.fetchSkills)

  const pendingProposals = useEvolutionStore((s) => s.pending)
  const fetchPending = useEvolutionStore((s) => s.fetchPending)

  const { resolvedTheme, setTheme } = useThemeStore()

  // Preload skills and evolution on first open
  useEffect(() => {
    if (isOpen) {
      if (skills.length === 0) void fetchSkills()
      if (pendingProposals.length === 0) void fetchPending()
    }
  }, [isOpen, skills.length, pendingProposals.length, fetchSkills, fetchPending])

  const openFolderPicker = async () => {
    close()
    const api = (window as any).electronAPI
    if (api?.invoke) {
      try {
        const path = await api.invoke('file:pickDirectory')
        if (path) {
          await switchWorkspace(path)
          navigate('/chat')
        }
      } catch { /* ignore */ }
    } else {
      const path = window.prompt('请输入文件夹绝对路径:')
      if (path) {
        await switchWorkspace(path)
        navigate('/chat')
      }
    }
  }

  // Categories filter tabs
  const categories = [
    { id: 'all', label: '全部' },
    { id: 'sessions', label: '对话' },
    { id: 'skills', label: '能力' },
    { id: 'evolution', label: '习惯/记忆' },
    { id: 'actions', label: '快捷命令' },
  ] as const

  return (
    <CommandDialog open={isOpen} onOpenChange={(open) => !open && close()}>
      <div className="flex flex-col">
        <CommandInput placeholder="搜索对话、技能、文件、习惯、快捷命令... (Esc 关闭)" />

        {/* Category Pills */}
        <div className="flex items-center gap-1.5 px-3 py-2 border-b border-border/40 bg-muted/15 overflow-x-auto no-scrollbar">
          {categories.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => setActiveCategory(c.id)}
              className={cn(
                'px-2.5 py-1 rounded-lg text-xs font-medium transition-colors select-none',
                activeCategory === c.id
                  ? 'bg-foreground text-background shadow-2xs font-semibold'
                  : 'text-muted-foreground hover:bg-muted/50 hover:text-foreground'
              )}
            >
              {c.label}
            </button>
          ))}
        </div>

        <CommandList className="max-h-[380px] p-2 overflow-y-auto">
          <CommandEmpty className="py-8 text-center text-xs text-muted-foreground">
            未找到相关内容，请尝试其他关键词
          </CommandEmpty>

          {/* Group 1: 快捷操作 (Actions) */}
          {(activeCategory === 'all' || activeCategory === 'actions') && (
            <CommandGroup heading="快捷命令与导航">
              <CommandItem
                onSelect={() => {
                  newSession()
                  navigate('/chat')
                  close()
                }}
                className="gap-2.5 rounded-xl cursor-pointer py-2"
              >
                <div className="flex size-6 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-500">
                  <Plus size={14} />
                </div>
                <div className="flex flex-1 items-center justify-between">
                  <span className="font-medium text-xs">新建对话</span>
                  <span className="text-[10px] font-mono text-muted-foreground/60">Ctrl+N</span>
                </div>
              </CommandItem>

              <CommandItem
                onSelect={() => {
                  useSidePanelStore.getState().toggleBottomTerminal()
                  close()
                }}
                className="gap-2.5 rounded-xl cursor-pointer py-2"
              >
                <div className="flex size-6 items-center justify-center rounded-lg bg-lime-500/10 text-lime-500">
                  <TerminalSquare size={14} />
                </div>
                <div className="flex flex-1 items-center justify-between">
                  <span className="font-medium text-xs">打开 / 切换底部终端</span>
                  <span className="text-[10px] font-mono text-muted-foreground/60">Ctrl+J</span>
                </div>
              </CommandItem>

              <CommandItem
                onSelect={() => { void openFolderPicker() }}
                className="gap-2.5 rounded-xl cursor-pointer py-2"
              >
                <div className="flex size-6 items-center justify-center rounded-lg bg-sky-500/10 text-sky-500">
                  <FolderOpen size={14} />
                </div>
                <div className="flex flex-1 items-center justify-between">
                  <span className="font-medium text-xs">打开项目文件夹...</span>
                  <span className="text-[10px] text-muted-foreground/60">切换工作区</span>
                </div>
              </CommandItem>

              <CommandItem
                onSelect={() => {
                  setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')
                  close()
                }}
                className="gap-2.5 rounded-xl cursor-pointer py-2"
              >
                <div className="flex size-6 items-center justify-center rounded-lg bg-amber-500/10 text-amber-500">
                  {resolvedTheme === 'dark' ? <Sun size={14} /> : <Moon size={14} />}
                </div>
                <div className="flex flex-1 items-center justify-between">
                  <span className="font-medium text-xs">
                    切换到{resolvedTheme === 'dark' ? '浅色主题' : '深色主题'}
                  </span>
                  <span className="text-[10px] text-muted-foreground/60">主题</span>
                </div>
              </CommandItem>

              <CommandItem
                onSelect={() => {
                  navigate('/automation')
                  close()
                }}
                className="gap-2.5 rounded-xl cursor-pointer py-2"
              >
                <div className="flex size-6 items-center justify-center rounded-lg bg-purple-500/10 text-purple-500">
                  <Zap size={14} />
                </div>
                <div className="flex flex-1 items-center justify-between">
                  <span className="font-medium text-xs">自动化 (目标与定时任务)</span>
                  <span className="text-[10px] text-muted-foreground/60">自动化</span>
                </div>
              </CommandItem>

              <CommandItem
                onSelect={() => {
                  navigate('/settings')
                  close()
                }}
                className="gap-2.5 rounded-xl cursor-pointer py-2"
              >
                <div className="flex size-6 items-center justify-center rounded-lg bg-zinc-500/10 text-muted-foreground">
                  <Settings size={14} />
                </div>
                <div className="flex flex-1 items-center justify-between">
                  <span className="font-medium text-xs">系统设置</span>
                  <span className="text-[10px] text-muted-foreground/60">设置</span>
                </div>
              </CommandItem>

              <CommandItem
                onSelect={() => {
                  navigate('/settings/usage')
                  close()
                }}
                className="gap-2.5 rounded-xl cursor-pointer py-2"
              >
                <div className="flex size-6 items-center justify-center rounded-lg bg-indigo-500/10 text-indigo-500">
                  <BarChart2 size={14} />
                </div>
                <div className="flex flex-1 items-center justify-between">
                  <span className="font-medium text-xs">用量与消耗统计</span>
                  <span className="text-[10px] text-muted-foreground/60">Token 统计</span>
                </div>
              </CommandItem>
            </CommandGroup>
          )}

          <CommandSeparator className="my-1.5" />

          {/* Group 2: 对话会话 (Sessions) */}
          {(activeCategory === 'all' || activeCategory === 'sessions') && sessions.length > 0 && (
            <CommandGroup heading="历史会话与对话">
              {sessions.slice(0, 15).map((s) => (
                <CommandItem
                  key={s.id}
                  value={`对话 ${s.title} ${s.workspace || ''}`}
                  onSelect={() => {
                    switchTo(s.id)
                    navigate('/chat')
                    close()
                  }}
                  className="gap-2.5 rounded-xl cursor-pointer py-2"
                >
                  <div className="flex size-6 items-center justify-center rounded-lg bg-blue-500/10 text-blue-500">
                    <MessageSquare size={14} />
                  </div>
                  <div className="flex flex-1 min-w-0 items-center justify-between gap-2">
                    <span className="truncate text-xs font-medium text-foreground">{s.title}</span>
                    {s.workspace && (
                      <span className="shrink-0 max-w-[120px] truncate rounded bg-muted/50 px-1.5 py-0.5 text-[10px] text-muted-foreground font-mono">
                        {s.workspace.replace(/[\\/]+$/, '').split(/[\\/]/).pop()}
                      </span>
                    )}
                  </div>
                </CommandItem>
              ))}
            </CommandGroup>
          )}

          <CommandSeparator className="my-1.5" />

          {/* Group 3: 技能与能力 (Skills) */}
          {(activeCategory === 'all' || activeCategory === 'skills') && skills.length > 0 && (
            <CommandGroup heading="Agent 技能与能力">
              {skills.map((skill) => (
                <CommandItem
                  key={skill.name}
                  value={`技能 ${skill.title || skill.name} ${skill.description || ''} ${skill.category || ''}`}
                  onSelect={() => {
                    navigate('/capabilities/skills')
                    close()
                  }}
                  className="gap-2.5 rounded-xl cursor-pointer py-2"
                >
                  <div className="flex size-6 items-center justify-center rounded-lg bg-amber-500/10 text-amber-500">
                    <Boxes size={14} />
                  </div>
                  <div className="flex flex-1 min-w-0 flex-col">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-semibold text-foreground">
                        {skill.title || skill.name}
                      </span>
                      {skill.category && (
                        <span className="rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 px-1 py-0.2 text-[9px]">
                          {skill.category}
                        </span>
                      )}
                    </div>
                    {skill.description && (
                      <span className="truncate text-[11px] text-muted-foreground/75 leading-tight mt-0.5">
                        {skill.description}
                      </span>
                    )}
                  </div>
                </CommandItem>
              ))}
            </CommandGroup>
          )}

          <CommandSeparator className="my-1.5" />

          {/* Group 4: 自进化经验与习惯 (Evolution / Memories) */}
          {(activeCategory === 'all' || activeCategory === 'evolution') && pendingProposals.length > 0 && (
            <CommandGroup heading="自进化经验与习惯">
              {pendingProposals.slice(0, 10).map((p) => (
                <CommandItem
                  key={p.id}
                  value={`习惯 记忆 ${p.draft} ${p.rationale || ''}`}
                  onSelect={() => {
                    navigate('/evolution')
                    close()
                  }}
                  className="gap-2.5 rounded-xl cursor-pointer py-2"
                >
                  <div className="flex size-6 items-center justify-center rounded-lg bg-rose-500/10 text-rose-500">
                    <Sparkles size={14} />
                  </div>
                  <div className="flex flex-1 min-w-0 flex-col">
                    <span className="truncate text-xs font-medium text-foreground">{p.draft}</span>
                    <span className="truncate text-[10px] text-muted-foreground/75 font-mono">
                      {p.targetFile} · {p.hits} 次触发
                    </span>
                  </div>
                </CommandItem>
              ))}
            </CommandGroup>
          )}

          {/* Group 5: 项目工作区 (Workspaces) */}
          {(activeCategory === 'all' || activeCategory === 'sessions') && workspaces.length > 0 && (
            <CommandGroup heading="工作区与项目">
              {workspaces.map((ws) => (
                <CommandItem
                  key={ws.path}
                  value={`工作区 项目 ${ws.display_name} ${ws.path}`}
                  onSelect={async () => {
                    await switchWorkspace(ws.path)
                    navigate('/chat')
                    close()
                  }}
                  className="gap-2.5 rounded-xl cursor-pointer py-2"
                >
                  <div className="flex size-6 items-center justify-center rounded-lg bg-sky-500/10 text-sky-500">
                    <FolderTree size={14} />
                  </div>
                  <div className="flex flex-1 min-w-0 items-center justify-between gap-2">
                    <span className="truncate text-xs font-medium text-foreground">{ws.display_name}</span>
                    <span className="shrink-0 max-w-[150px] truncate text-[10px] text-muted-foreground font-mono">
                      {ws.path}
                    </span>
                  </div>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
        </CommandList>
      </div>
    </CommandDialog>
  )
}
