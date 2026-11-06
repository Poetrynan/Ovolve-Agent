// src/components/chat/SciWidgetBlock.tsx
// Renders embedded in-conversation interactive widgets (Gen UI / Sci-Widget) in Ovolve chat.

import React, { useEffect, useRef, useState, useMemo, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import {
  Maximize2,
  RefreshCw,
  Copy,
  Check,
  AlertCircle,
  Sparkles,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { useThemeStore } from '@/store/themeStore'
import { useWidgetStateStore } from '@/store/widgetStateStore'
import { buildWidgetHtml } from '@/lib/widgetBridge'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { apiFetch } from '@/lib/api'

export interface SciWidgetProps {
  rawJson: string
  className?: string
}

interface WidgetConfig {
  path?: string
  title?: string
  mode?: 'inline' | 'wide'
  html?: string
}

export const SciWidgetBlock: React.FC<SciWidgetProps> = ({ rawJson, className }) => {
  const { t } = useTranslation()
  const { resolvedTheme } = useThemeStore()
  const { setWidgetState, getWidgetState } = useWidgetStateStore()

  const [copied, setCopied] = useState(false)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [iframeHeight, setIframeHeight] = useState<number>(360)
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [fragmentHtml, setFragmentHtml] = useState<string>('')
  const [reloadKey, setReloadKey] = useState(0)

  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const fullscreenIframeRef = useRef<HTMLIFrameElement | null>(null)
  const channelRef = useRef<MessageChannel | null>(null)

  // Parse directive configuration safely
  const config = useMemo<WidgetConfig>(() => {
    try {
      const parsed = JSON.parse(rawJson)
      return typeof parsed === 'object' && parsed !== null ? parsed : {}
    } catch {
      return {}
    }
  }, [rawJson])

  const widgetKey = config.path || config.title || rawJson
  const widgetTitle = config.title || t('widget.defaultTitle', '交互式组件')
  const isWide = config.mode === 'wide'

  // Load fragment content from path or inline HTML
  const loadFragment = useCallback(async () => {
    setIsLoading(true)
    setError(null)
    try {
      if (config.html) {
        setFragmentHtml(config.html)
        setIsLoading(false)
        return
      }

      if (!config.path) {
        throw new Error(t('widget.errorNoPath', '未提供可视化组件文件路径'))
      }

      if (window.electronAPI?.invoke) {
        const content = await window.electronAPI.invoke('file:readText', config.path)
        if (typeof content !== 'string') {
          throw new Error(t('widget.errorInvalidContent', '无法读取组件文件内容'))
        }
        setFragmentHtml(content)
      } else {
        // Fallback for web preview: try fetching path if relative or local
        const res = await apiFetch(config.path)
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const text = await res.text()
        setFragmentHtml(text)
      }
    } catch (err: any) {
      console.error('[SciWidgetBlock] Error loading widget fragment:', err)
      setError(err?.message || t('widget.errorLoadFailed', '加载交互组件失败'))
    } finally {
      setIsLoading(false)
    }
  }, [config.html, config.path, t])

  useEffect(() => {
    loadFragment()
  }, [loadFragment, reloadKey])

  // Assemble full sandboxed HTML document
  const packagedHtml = useMemo(() => {
    if (!fragmentHtml) return ''
    const savedState = getWidgetState(widgetKey)
    return buildWidgetHtml({
      fragment: fragmentHtml,
      title: widgetTitle,
      theme: resolvedTheme,
      initialState: savedState ? { ...savedState.modelContent, ...savedState.privateContent } : null,
    })
  }, [fragmentHtml, widgetTitle, resolvedTheme, getWidgetState, widgetKey])

  // Establish MessageChannel bridge when iframe loads
  const setupBridge = useCallback(
    (iframe: HTMLIFrameElement | null) => {
      if (!iframe || !iframe.contentWindow) return

      channelRef.current?.port1.close()
      const channel = new MessageChannel()
      channelRef.current = channel

      channel.port1.onmessage = (event) => {
        const data = event.data
        if (!data || typeof data !== 'object') return

        if (data.type === 'height' && typeof data.height === 'number') {
          const clamped = Math.max(220, Math.min(1000, data.height))
          setIframeHeight(clamped)
        } else if (data.type === 'widget-state-write') {
          const ok = setWidgetState(widgetKey, data.state)
          channel.port1.postMessage({
            type: 'widget-state-ack',
            id: data.id,
            ok,
          })
        } else if (data.type === 'open-external' && typeof data.href === 'string') {
          if (window.electronAPI?.invoke) {
            window.electronAPI.invoke('system:openExternal', data.href)
          } else {
            window.open(data.href, '_blank', 'noopener,noreferrer')
          }
        }
      }

      channel.port1.start()
      iframe.contentWindow.postMessage(
        { type: 'ovolve-widget-initialize' },
        '*',
        [channel.port2]
      )
    },
    [setWidgetState, widgetKey]
  )

  const handleCopyCode = async () => {
    if (!fragmentHtml) return
    try {
      await navigator.clipboard.writeText(fragmentHtml)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {}
  }

  const handleReload = () => {
    setReloadKey((prev) => prev + 1)
  }

  return (
    <div
      className={cn(
        'group relative my-3 w-full rounded-2xl border border-border/70 bg-card/45 backdrop-blur-xl shadow-xs transition-all duration-200 overflow-hidden text-foreground',
        isWide ? 'max-w-5xl' : 'max-w-3xl',
        className
      )}
    >
      {/* ── Header Toolbar ── */}
      <div className="flex h-10 items-center justify-between border-b border-border/50 bg-muted/20 px-3.5 py-1 text-xs">
        <div className="flex items-center gap-2 font-medium">
          <span className="flex h-5 w-5 items-center justify-center rounded-md bg-primary/15 text-primary">
            <Sparkles className="h-3.5 w-3.5" />
          </span>
          <span className="truncate font-semibold tracking-tight text-foreground/90">
            {widgetTitle}
          </span>
          <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold tracking-wide text-emerald-600 dark:text-emerald-400 border border-emerald-500/20">
            {t('widget.badgeInteractive', 'INTERACTIVE')}
          </span>
        </div>

        {/* Action Buttons */}
        <div className="flex items-center gap-1 opacity-80 group-hover:opacity-100 transition-opacity">
          <TooltipProvider delayDuration={200}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={handleReload}
                  className="flex h-7 w-7 items-center justify-center rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                  aria-label={t('common.refresh', '刷新')}
                >
                  <RefreshCw className={cn('h-3.5 w-3.5', isLoading && 'animate-spin')} />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">{t('common.refresh', '重新加载')}</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={handleCopyCode}
                  className="flex h-7 w-7 items-center justify-center rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                  aria-label={t('common.copy', '复制代码')}
                >
                  {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">{copied ? t('common.copied', '已复制') : t('widget.copyHtml', '复制源码')}</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  onClick={() => setIsFullscreen(true)}
                  className="flex h-7 w-7 items-center justify-center rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                  aria-label={t('widget.expand', '全屏查看')}
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">{t('widget.expand', '全屏查看')}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </div>

      {/* ── Content Viewport ── */}
      <div className="relative w-full overflow-hidden transition-all duration-200">
        {isLoading && (
          <div className="flex h-48 w-full items-center justify-center gap-2 text-xs text-muted-foreground">
            <RefreshCw className="h-4 w-4 animate-spin text-primary" />
            <span>{t('widget.loading', '正在初始化交互视图...')}</span>
          </div>
        )}

        {error && (
          <div className="flex h-40 w-full flex-col items-center justify-center gap-2 p-4 text-center text-xs text-destructive">
            <AlertCircle className="h-5 w-5" />
            <p className="font-medium">{error}</p>
            <button
              type="button"
              onClick={handleReload}
              className="mt-2 rounded-md bg-muted px-3 py-1 font-sans text-xs text-foreground hover:bg-muted/80 transition-colors cursor-pointer"
            >
              {t('common.retry', '重试')}
            </button>
          </div>
        )}

        {!isLoading && !error && packagedHtml && (
          <iframe
            ref={iframeRef}
            srcDoc={packagedHtml}
            sandbox="allow-scripts"
            referrerPolicy="no-referrer"
            title={widgetTitle}
            onLoad={() => setupBridge(iframeRef.current)}
            style={{ height: `${iframeHeight}px` }}
            className="w-full border-0 bg-transparent transition-all duration-200 display-block"
          />
        )}
      </div>

      {/* ── Fullscreen Dialog ── */}
      <Dialog open={isFullscreen} onOpenChange={setIsFullscreen}>
        <DialogContent className="max-w-[94vw] w-[1200px] h-[88vh] p-0 flex flex-col overflow-hidden bg-background/95 backdrop-blur-2xl border border-border/70 rounded-2xl shadow-2xl">
          <div className="flex h-12 items-center justify-between border-b border-border/50 px-4 bg-muted/20 shrink-0">
            <DialogTitle className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <Sparkles className="h-4 w-4 text-primary" />
              <span>{widgetTitle}</span>
              <span className="rounded-full bg-primary/10 px-2 py-0.5 text-[10px] text-primary">
                {t('widget.fullscreenMode', '全屏沉浸模式')}
              </span>
            </DialogTitle>
          </div>

          <div className="flex-1 w-full h-full p-2 overflow-hidden bg-transparent">
            {packagedHtml && (
              <iframe
                ref={fullscreenIframeRef}
                srcDoc={packagedHtml}
                sandbox="allow-scripts"
                referrerPolicy="no-referrer"
                title={`${widgetTitle} (Fullscreen)`}
                onLoad={() => setupBridge(fullscreenIframeRef.current)}
                className="w-full h-full border-0 bg-transparent rounded-xl"
              />
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
