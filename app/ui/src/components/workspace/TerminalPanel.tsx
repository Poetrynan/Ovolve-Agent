// src/components/workspace/TerminalPanel.tsx
// Interactive terminal drawer matching Xiaomi MiMo Code (Tabs, Mismatch Banner, auto PTY).
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { TerminalSquare, Plus, X } from 'lucide-react'
import { Terminal, type ITheme } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import { cn } from '@/lib/utils'
import { useSessionListStore } from '@store/sessionListStore'
import { useTerminalStore } from '@store/terminalStore'

/**
 * Read terminal theme tokens from CSS variables.
 */
function readTerminalTheme(el: Element | null): ITheme {
  const css = getComputedStyle(el ?? document.body)
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback
  const bg = v('--background', '220 18% 6%')
  const fg = v('--foreground', '0 0% 98%')
  const primary = v('--primary', '222 47% 11%')
  return {
    background: `hsl(${bg})`,
    foreground: `hsl(${fg})`,
    cursor: `hsl(${fg})`,
    cursorAccent: `hsl(${bg})`,
    selectionBackground: `hsl(${primary} / 0.30)`,
  }
}

interface TerminalTabItem {
  id: string
  title: string
  cwd: string
  dismissedMismatch?: boolean
}

/**
 * Individual terminal tab session view (xterm + PTY bridge).
 */
function TerminalSessionView({
  sessionId,
  initialCwd,
  active,
  onCwdResolved,
}: {
  sessionId: string
  initialCwd?: string
  active: boolean
  onCwdResolved: (cwd: string) => void
}) {
  const { t } = useTranslation()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [everActive, setEverActive] = useState(active)
  const onCwdResolvedRef = useRef(onCwdResolved)
  onCwdResolvedRef.current = onCwdResolved
  const initialCwdRef = useRef(initialCwd)
  initialCwdRef.current = initialCwd

  useEffect(() => {
    if (active) setEverActive(true)
  }, [active])

  useEffect(() => {
    const api = window.electronAPI
    if (!api?.isElectron || !everActive || !containerRef.current) return

    let disposed = false

    const term = new Terminal({
      cursorBlink: true,
      fontSize: 12,
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      theme: readTerminalTheme(containerRef.current),
      scrollback: 5000,
      convertEol: true,
    })
    term.onBell(() => { /* mute */ })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(containerRef.current)
    fit.fit()
    termRef.current = term
    fitRef.current = fit

    const onData = (data: string) => {
      void api.invoke('terminal:write', sessionId, data)
    }
    term.onData(onData)

    const unsub = api.on('terminal:data', (payload: { sessionId?: string; data?: string }) => {
      if (disposed || payload?.sessionId !== sessionId || !payload.data) return
      term.write(payload.data)
    })

    const ro = new ResizeObserver(() => {
      if (disposed) return
      try {
        fit.fit()
        const dims = fit.proposeDimensions()
        if (dims && dims.cols > 0 && dims.rows > 0) {
          void api.invoke('terminal:resize', sessionId, dims.cols, dims.rows)
        }
      } catch { /* ignore */ }
    })
    ro.observe(containerRef.current)

    // Boot terminal session
    const cwd = (initialCwdRef.current || '').trim()
    void api.invoke('terminal:create', cwd, sessionId).then((created: any) => {
      if (disposed) return
      if (!created?.ok) {
        setError(created?.error || t('terminal.spawnFailed', '终端启动失败'))
        return
      }
      if (created.history) {
        term.write(created.history)
      }
      if (created.cwd) {
        onCwdResolvedRef.current(created.cwd)
        useTerminalStore.getState().setWorkspaceCwd(created.cwd)
      }
      setError(null)
      requestAnimationFrame(() => {
        try {
          fit.fit()
          term.focus()
        } catch { /* ignore */ }
      })
    })

    return () => {
      disposed = true
      unsub()
      ro.disconnect()
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [sessionId, everActive, t])

  // Resize and refocus when becoming active
  useEffect(() => {
    if (!active) return
    const id = window.setTimeout(() => {
      try {
        const term = termRef.current
        if (term) {
          term.options.theme = readTerminalTheme(containerRef.current)
          fitRef.current?.fit()
          term.refresh(0, Math.max(0, term.rows - 1))
        }
        termRef.current?.focus()
      } catch { /* not mounted yet */ }
    }, 50)
    return () => window.clearTimeout(id)
  }, [active])

  return (
    <div className="relative h-full w-full flex flex-col">
      {error && (
        <div className="shrink-0 border-b border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}
      <div ref={containerRef} className="min-h-0 flex-1 overflow-hidden p-1" />
    </div>
  )
}

export function TerminalPanel({
  sessionId: initialSessionId,
  active = true,
  onClose,
}: {
  sessionId?: string
  active?: boolean
  onClose?: () => void
}) {
  const { t } = useTranslation()
  const workspaceRoot = useSessionListStore((s) => s.activeWorkspace)

  const [tabs, setTabs] = useState<TerminalTabItem[]>(() => [
    {
      id: initialSessionId || 'ovolve-terminal-1',
      title: '终端',
      cwd: workspaceRoot || '',
      dismissedMismatch: false,
    },
  ])
  const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0].id)

  const addTab = useCallback((targetCwd?: string) => {
    const newId = `ovolve-term-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const nextNum = tabs.length + 1
    const newTab: TerminalTabItem = {
      id: newId,
      title: tabs.length === 0 ? '终端' : `终端 ${nextNum}`,
      cwd: (targetCwd || workspaceRoot || '').trim(),
      dismissedMismatch: false,
    }
    setTabs((prev) => [...prev, newTab])
    setActiveTabId(newId)
  }, [tabs.length, workspaceRoot])

  const closeTab = useCallback((tabId: string) => {
    void window.electronAPI?.invoke('terminal:destroy', tabId)
    setTabs((prev) => {
      const next = prev.filter((t) => t.id !== tabId)
      if (next.length === 0) {
        if (onClose) onClose()
        return [
          {
            id: `ovolve-terminal-${Date.now()}`,
            title: '终端',
            cwd: workspaceRoot || '',
            dismissedMismatch: false,
          },
        ]
      }
      return next
    })
    if (activeTabId === tabId) {
      const idx = tabs.findIndex((t) => t.id === tabId)
      const nextTab = tabs[idx + 1] || tabs[idx - 1]
      if (nextTab) {
        setActiveTabId(nextTab.id)
      }
    }
  }, [activeTabId, onClose, tabs, workspaceRoot])

  const dismissMismatch = useCallback((tabId: string) => {
    setTabs((prev) =>
      prev.map((t) => (t.id === tabId ? { ...t, dismissedMismatch: true } : t))
    )
  }, [])

  const updateTabCwd = useCallback((tabId: string, resolvedCwd: string) => {
    setTabs((prev) =>
      prev.map((t) => (t.id === tabId ? { ...t, cwd: resolvedCwd } : t))
    )
  }, [])

  const activeTab = tabs.find((t) => t.id === activeTabId) || tabs[0]

  // Path normalization for comparison
  const norm = (p?: string | null) => (p || '').trim().replace(/[\\/]+$/, '').toLowerCase()
  const isMismatch = Boolean(
    workspaceRoot &&
    activeTab?.cwd &&
    !activeTab.dismissedMismatch &&
    norm(activeTab.cwd) !== norm(workspaceRoot)
  )

  if (!window.electronAPI?.isElectron) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-sm text-muted-foreground">
        <TerminalSquare className="h-8 w-8 opacity-40" />
        <p>{t('terminal.webOnly', '终端仅在客户端中可用')}</p>
      </div>
    )
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Top Header Bar: MiMo Code Tab Bar */}
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-border/40 px-3 bg-muted/15 select-none">
        <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar py-1">
          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId
            return (
              <div
                key={tab.id}
                onClick={() => setActiveTabId(tab.id)}
                className={cn(
                  'group flex h-7 items-center gap-2 rounded-xl px-2.5 text-xs font-medium cursor-pointer transition-all border select-none',
                  isActive
                    ? 'bg-card text-foreground border-border/70 shadow-2xs'
                    : 'border-transparent text-muted-foreground hover:text-foreground hover:bg-muted/40'
                )}
              >
                <span>{tab.title}</span>
                <button
                  type="button"
                  title="关闭终端"
                  onClick={(e) => {
                    e.stopPropagation()
                    closeTab(tab.id)
                  }}
                  className="rounded p-0.5 text-muted-foreground/60 hover:bg-foreground/10 hover:text-foreground transition-colors"
                >
                  <X size={12} />
                </button>
              </div>
            )
          })}
          <button
            type="button"
            title="新建终端"
            onClick={() => addTab()}
            className="flex size-7 items-center justify-center rounded-xl text-muted-foreground hover:bg-muted/40 hover:text-foreground transition-colors"
          >
            <Plus size={14} />
          </button>
        </div>

        {/* Right close panel button */}
        <div className="flex items-center gap-1">
          {onClose && (
            <button
              type="button"
              title={t('common.close', '关闭')}
              onClick={onClose}
              className="flex size-7 items-center justify-center rounded-xl text-muted-foreground hover:bg-muted/40 hover:text-foreground transition-colors"
            >
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      {/* Workspace Mismatch Notification Banner (MiMo Code replica) */}
      {isMismatch && (
        <div className="mx-3 mt-2 mb-1 flex items-center justify-between rounded-xl border border-border/60 bg-muted/30 px-3.5 py-2 text-xs text-foreground/90 backdrop-blur-md shadow-2xs shrink-0 animate-in fade-in duration-200">
          <span>该终端的工作目录与当前会话的工作区不一致</span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => dismissMismatch(activeTab.id)}
              className="px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
            >
              忽略
            </button>
            <button
              type="button"
              onClick={() => addTab(workspaceRoot)}
              className="rounded-lg bg-foreground px-3 py-1 text-xs font-semibold text-background transition-colors hover:bg-foreground/90 shadow-xs"
            >
              新建终端
            </button>
          </div>
        </div>
      )}

      {/* Terminal Viewport */}
      <div className="relative flex-1 min-h-0 overflow-hidden">
        {tabs.map((tab) => (
          <div
            key={tab.id}
            className="h-full w-full"
            style={{ display: activeTabId === tab.id ? 'block' : 'none' }}
          >
            <TerminalSessionView
              sessionId={tab.id}
              initialCwd={tab.cwd}
              active={active && activeTabId === tab.id}
              onCwdResolved={(resolvedCwd) => updateTabCwd(tab.id, resolvedCwd)}
            />
          </div>
        ))}
      </div>
    </div>
  )
}
