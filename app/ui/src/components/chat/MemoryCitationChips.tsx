import { useState } from 'react'
import { BookOpen, ChevronDown, ChevronUp } from 'lucide-react'
import { cn } from '@lib/utils'

export interface UiMemCitation {
  file: string
  lineStart: number
  lineEnd: number
  note: string
}

const CITATION_BLOCK_RE = /<(?:oai-)?mem-citation>([\s\S]*?)<\/(?:oai-)?mem-citation>/g
const ENTRY_LINE_RE = /^([^:\n]+):(\d+)(?:-(\d+))?\|note=\[([^\]]*)\]$/

export function extractMemCitationsFromText(raw: string): {
  cleanText: string
  citations: UiMemCitation[]
} {
  const src = String(raw || '')
  if (!src.includes('mem-citation>')) {
    return { cleanText: src, citations: [] }
  }
  const citations: UiMemCitation[] = []
  CITATION_BLOCK_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = CITATION_BLOCK_RE.exec(src)) !== null) {
    const inner = m[1] || ''
    const ce = /<citation_entries>([\s\S]*?)<\/citation_entries>/.exec(inner)
    if (!ce) continue
    for (const rawLine of ce[1]!.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      const parsed = ENTRY_LINE_RE.exec(line)
      if (!parsed) continue
      const lineStart = Number(parsed[2])
      const lineEnd = parsed[3] ? Number(parsed[3]) : lineStart
      if (lineStart >= 1 && lineEnd >= lineStart) {
        citations.push({
          file: parsed[1]!.trim(),
          lineStart,
          lineEnd,
          note: parsed[4]!.trim(),
        })
      }
    }
  }
  const cleanText = src.replace(CITATION_BLOCK_RE, '').trimEnd()
  return { cleanText, citations }
}

export function MemoryCitationChips({ citations }: { citations: UiMemCitation[] }) {
  const [expanded, setExpanded] = useState(false)
  if (!citations || citations.length === 0) return null

  return (
    <div
      data-testid="memory-citation-chips"
      className="mt-2 pt-1.5 border-t border-border/30 space-y-1.5 text-[11px]"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className={cn(
            'inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-medium',
            'bg-primary/8 text-primary border border-primary/20 hover:bg-primary/15 transition-colors',
          )}
        >
          <BookOpen size={10} />
          <span>引用了 {citations.length} 条长期记忆</span>
          {expanded ? <ChevronUp size={10} /> : <ChevronDown size={10} />}
        </button>
        {!expanded &&
          citations.slice(0, 3).map((c, idx) => (
            <span
              key={`${c.file}-${c.lineStart}-${idx}`}
              title={c.note || `${c.file}:${c.lineStart}-${c.lineEnd}`}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md font-mono text-[10px] bg-muted/60 text-muted-foreground border border-border/40"
            >
              {c.file}:{c.lineStart}
              {c.lineEnd > c.lineStart ? `-${c.lineEnd}` : ''}
            </span>
          ))}
      </div>
      {expanded && (
        <ul className="space-y-1 pl-1">
          {citations.map((c, idx) => (
            <li
              key={`${c.file}-${c.lineStart}-${idx}`}
              className="flex items-baseline gap-2 text-[11px] text-muted-foreground"
            >
              <code className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-muted/70 text-foreground shrink-0">
                {c.file}:{c.lineStart}
                {c.lineEnd > c.lineStart ? `-${c.lineEnd}` : ''}
              </code>
              <span className="truncate">{c.note || '已核验记忆引用'}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
