import React, { memo } from 'react'
import { ExternalLink, Globe } from 'lucide-react'
import { useAgentStore } from '@/store/agentStore'
import { extractHits, SearchHit } from './toolRenderers'

export interface CitationPillProps {
  index: number
  href?: string
  title?: string
  snippet?: string
  className?: string
}

export function resolveSearchHit(toolCalls: any[], index: number): SearchHit | undefined {
  if (!toolCalls || toolCalls.length === 0) return undefined
  // 逆序查找最近的 web_search / academic_search / web_fetch
  for (let i = toolCalls.length - 1; i >= 0; i--) {
    const tc = toolCalls[i]
    if (!tc) continue
    const name = (tc.toolName || '').toLowerCase()
    if (name.includes('search') || name.includes('fetch')) {
      const hits = extractHits(tc.result)
      const hit = hits.find((h) => h.no === index) || hits[index - 1]
      if (hit) return hit
    }
  }
  return undefined
}

export const CitationPill = memo(function CitationPill({
  index,
  href,
  title,
  snippet,
  className = '',
}: CitationPillProps) {
  const toolCalls = useAgentStore((s) => s.toolCalls)
  const resolved = !href ? resolveSearchHit(toolCalls, index) : undefined

  const finalUrl = href || resolved?.url
  const finalTitle = title || resolved?.title || (finalUrl ? finalUrl : `Reference [${index}]`)
  const finalSnippet = snippet || resolved?.snippet
  const finalDomain = resolved?.domain || (finalUrl ? (() => {
    try { return new URL(finalUrl).hostname.replace(/^www\./, '') } catch { return '' }
  })() : '')

  const handleClick = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (!finalUrl) return
    if (window.electronAPI?.invoke) {
      void window.electronAPI.invoke('system:openExternal', finalUrl)
    } else {
      window.open(finalUrl, '_blank', 'noopener,noreferrer')
    }
  }

  return (
    <span className={`relative inline-block group align-baseline my-0 select-none ${className}`}>
      <button
        type="button"
        onClick={handleClick}
        disabled={!finalUrl}
        aria-label={`Citation [${index}]: ${finalTitle}`}
        className="inline-flex items-center justify-center font-mono text-[10px] font-semibold h-4 min-w-4 px-1 rounded bg-primary/10 hover:bg-primary/20 text-primary border border-primary/25 hover:border-primary/45 transition-colors cursor-pointer disabled:cursor-default mx-0.5 align-middle shadow-2xs"
      >
        {index}
      </button>

      {/* Floating HoverCard Preview */}
      {finalUrl ? (
        <span
          role="tooltip"
          className="pointer-events-none invisible group-hover:visible group-hover:pointer-events-auto opacity-0 group-hover:opacity-100 transition-all duration-150 ease-out absolute bottom-full left-1/2 -translate-x-1/2 mb-1.5 z-50 w-72 max-w-[85vw] p-2.5 rounded-lg border border-border/80 bg-popover text-popover-foreground shadow-lg text-left select-text"
        >
          <div className="flex items-center gap-1.5 text-2xs text-muted-foreground mb-1 pb-1 border-b border-border/40 min-w-0">
            <Globe className="h-3 w-3 shrink-0 text-primary" />
            <span className="font-mono truncate font-medium">{finalDomain || 'web'}</span>
            <span className="ml-auto font-mono text-primary font-semibold">[{index}]</span>
          </div>

          <div className="text-[11px] font-medium text-ink-1 line-clamp-2 leading-snug mb-1">
            {finalTitle}
          </div>

          {finalSnippet ? (
            <div className="text-2xs text-muted-foreground line-clamp-3 leading-relaxed bg-muted/40 p-1.5 rounded border border-border/30 mb-1.5 font-normal">
              {finalSnippet}
            </div>
          ) : null}

          <div className="flex items-center justify-between text-2xs text-primary pt-0.5">
            <span className="truncate text-muted-foreground text-[10px] max-w-[170px] font-mono">
              {finalUrl}
            </span>
            <span className="inline-flex items-center gap-0.5 shrink-0 font-medium hover:underline">
              打开链接 <ExternalLink className="h-2.5 w-2.5" />
            </span>
          </div>
        </span>
      ) : null}
    </span>
  )
})
