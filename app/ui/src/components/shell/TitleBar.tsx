// src/components/shell/TitleBar.tsx
// Custom frameless title bar — draggable region + window controls.
// macOS: native traffic lights are positioned by `titleBarStyle: 'hiddenInset'`
// so we only show our own buttons on Windows/Linux.
import { useEffect, useState } from 'react'
import { Minus, Square, X, Maximize2, PanelBottom, PanelRight } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@lib/utils'
import { useSidePanelStore } from '@store/sidePanelStore'
import { useSessionListStore } from '@store/sessionListStore'
import { Tooltip, TooltipContent, TooltipTrigger } from '@components/ui/tooltip'

const isMac = window.electronAPI?.platform === 'darwin'

export default function TitleBar() {
  const { t } = useTranslation()
  const [maximized, setMaximized] = useState(false)
  const isSidePanelOpen = useSidePanelStore((s) => s.isSidePanelOpen)
  const toggleSidePanel = useSidePanelStore((s) => s.toggleSidePanel)
  const isBottomTerminalOpen = useSidePanelStore((s) => s.isBottomTerminalOpen)
  const toggleBottomTerminal = useSidePanelStore((s) => s.toggleBottomTerminal)
  const activeWorkspace = useSessionListStore((s) => s.activeWorkspace)

  const workspaceBasename = activeWorkspace
    ? activeWorkspace.replace(/\\/g, '/').split('/').filter(Boolean).pop()
    : null

  useEffect(() => {
    const unsub = window.electronAPI?.on('window:state', (state: any) => {
      setMaximized(!!state?.maximized)
    })
    // Check initial state
    void window.electronAPI?.invoke('window:isMaximized').then((v) => setMaximized(!!v))
    return () => { unsub?.() }
  }, [])

  const handleMin = () => window.electronAPI?.invoke('window:minimize')
  const handleMax = () => window.electronAPI?.invoke('window:toggleMaximize')
  const handleClose = () => window.electronAPI?.invoke('window:close')

  return (
    <div
      className={cn(
        'flex items-center h-9 shrink-0 select-none border-b border-border/30',
        'bg-background/50 backdrop-blur-xl z-20',
        // Entire bar is draggable — buttons opt out via no-drag
        '[-webkit-app-region:drag]',
      )}
    >
      {/* macOS: leave space for native traffic lights (≈70px) */}
      {isMac && <div className="w-[70px] shrink-0" />}

      {/* Windows/Linux: App title without icon */}
      {!isMac && (
        <div className="flex items-center pl-3.5 shrink-0 gap-2">
          <span className="text-[11px] font-semibold text-foreground/70 tracking-tight">Ovolve</span>
          {workspaceBasename && (
            <div className="flex items-center gap-1.5 text-muted-foreground/60 text-[11px]">
              <span>/</span>
              <span className="font-medium text-foreground/75 truncate max-w-[180px]" title={activeWorkspace || ''}>
                {workspaceBasename}
              </span>
            </div>
          )}
        </div>
      )}

      {/* Draggable middle spacer */}
      <div className="flex-1 min-w-[20px]" />

      {/* Layout Controls Capsule (MiMo / ZCode style: [日] Bottom Terminal + [|]] Right Side Panel) */}
      <div className="flex items-center gap-1 mr-2 shrink-0 [-webkit-app-region:no-drag]">
        <div className="flex items-center h-6 p-0.5 rounded-lg border border-border/40 bg-muted/40 backdrop-blur-sm">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={toggleBottomTerminal}
                aria-label={t('layout.toggleBottomTerminal', '切换底部终端 (Ctrl+J)')}
                className={cn(
                  'flex items-center justify-center h-5 w-5 rounded-md transition-all duration-150 cursor-pointer',
                  isBottomTerminalOpen
                    ? 'bg-background text-foreground shadow-xs font-semibold'
                    : 'text-muted-foreground hover:text-foreground hover:bg-foreground/5'
                )}
              >
                <PanelBottom size={13} strokeWidth={1.75} />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>
              <p>{t('layout.toggleBottomTerminal', '切换底部终端 (Ctrl+J)')}</p>
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={toggleSidePanel}
                aria-label={t('layout.toggleSidePanel', '切换右侧栏')}
                className={cn(
                  'flex items-center justify-center h-5 w-5 rounded-md transition-all duration-150 cursor-pointer',
                  isSidePanelOpen
                    ? 'bg-background text-foreground shadow-xs font-semibold'
                    : 'text-muted-foreground hover:text-foreground hover:bg-foreground/5'
                )}
              >
                <PanelRight size={13} strokeWidth={1.75} />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>
              <p>{t('layout.toggleSidePanel', '切换右侧栏')}</p>
            </TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* Windows/Linux: custom window controls */}
      {!isMac && (
        <div className="flex items-center shrink-0 [-webkit-app-region:no-drag]">
          <button
            onClick={handleMin}
            className="inline-flex items-center justify-center w-11 h-9 text-muted-foreground hover:text-foreground hover:bg-foreground/5 transition-colors cursor-pointer"
            aria-label="最小化"
          >
            <Minus size={14} />
          </button>
          <button
            onClick={handleMax}
            className="inline-flex items-center justify-center w-11 h-9 text-muted-foreground hover:text-foreground hover:bg-foreground/5 transition-colors cursor-pointer"
            aria-label={maximized ? '还原' : '最大化'}
          >
            {maximized ? <Square size={12} /> : <Maximize2 size={13} />}
          </button>
          <button
            onClick={handleClose}
            className="inline-flex items-center justify-center w-11 h-9 text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors cursor-pointer"
            aria-label="关闭"
          >
            <X size={15} />
          </button>
        </div>
      )}
    </div>
  )
}
