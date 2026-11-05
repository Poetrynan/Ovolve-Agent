// src/components/workspace/SideChatPanel.tsx
// Parallel Side Chat Panel (侧边聊天 / 独立并行会话)
// Synthesized from reverse-engineering Xiaomi MiMo AI, Qoder, Trae, ZCode, AutoClaw2 & Comate.
import { useEffect, useRef, useState, useCallback, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import {
  MessagesSquare,
  Sparkles,
  ArrowUp,
  Square,
  RotateCcw,
  Quote,
  X,
  Code2,
  HelpCircle,
  FileSearch,
  CheckCircle2,
  Copy,
  Check,
} from 'lucide-react'
import { useSideChatStore } from '@store/sideChatStore'
import { useSidePanelStore } from '@store/sidePanelStore'
import { PermissionSelector } from '@components/chat/PermissionSelector'
import { ModelSelector } from '@components/chat/ModelSelector'
import { ActivityFeed } from '@components/chat/ActivityFeed'
import { MarkdownContent } from '@components/ui/chat/MarkdownContent'
import { Tooltip, TooltipContent, TooltipTrigger } from '@components/ui/tooltip'
import { cn } from '@lib/utils'

export interface SideChatPanelProps {
  tabId: string
  active?: boolean
}

const QUICK_PROMPTS = [
  { icon: HelpCircle, label: '解释这段代码逻辑', prompt: '请帮我详细解释一下这段代码的设计与执行逻辑：\n' },
  { icon: Code2, label: '生成配套单元测试', prompt: '请为这段代码生成完整的单元测试用例（覆盖正常与异常边界条件）：\n' },
  { icon: FileSearch, label: '检查潜在 Bug 与缺陷', prompt: '请审查这段代码，找出潜在的并发竞争、内存或边界 Bug：\n' },
]

export function SideChatPanel({ tabId, active = true }: SideChatPanelProps) {
  const { t } = useTranslation()
  const ensureTab = useSideChatStore((s) => s.ensureTab)
  const sendMessage = useSideChatStore((s) => s.sendMessage)
  const stop = useSideChatStore((s) => s.stop)
  const clearTab = useSideChatStore((s) => s.clearTab)
  const setDraft = useSideChatStore((s) => s.setDraft)
  const setQuotedText = useSideChatStore((s) => s.setQuotedText)

  // Subscribe to this tab's state
  const tab = useSideChatStore((s) => s.tabs[tabId])
  const renameTab = useSidePanelStore((s) => s.renameSideChatTab)

  const messages = tab?.messages ?? []
  const isWorking = tab?.isWorking ?? false
  const draft = tab?.draft ?? ''
  const quotedText = tab?.quotedText ?? null

  const scrollRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  // Ensure tab exists on mount
  useEffect(() => {
    ensureTab(tabId)
  }, [tabId, ensureTab])

  // Focus textarea when tab becomes active
  useEffect(() => {
    if (active) {
      setTimeout(() => textareaRef.current?.focus(), 50)
    }
  }, [active])

  // Auto-scroll to bottom on incoming messages or streaming updates
  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current
    if (!el) return
    if (smooth) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    } else {
      el.scrollTop = el.scrollHeight
    }
  }, [])

  useEffect(() => {
    scrollToBottom()
  }, [messages, tab?.streamingMessageId, isWorking, scrollToBottom])

  // Textarea auto-resize
  useEffect(() => {
    const ta = textareaRef.current
    if (!ta) return
    ta.style.height = 'auto'
    const newH = Math.min(Math.max(ta.scrollHeight, 38), 130)
    ta.style.height = `${newH}px`
  }, [draft])

  const handleSend = () => {
    if (isWorking) return
    if (!draft.trim() && !quotedText) return
    sendMessage(tabId, draft)
    setDraft(tabId, '')
    setQuotedText(tabId, null)
    if (textareaRef.current) {
      textareaRef.current.style.height = '38px'
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSend()
    }
  }

  const handleCopy = (id: string, text: string) => {
    navigator.clipboard.writeText(text).then(() => {
      setCopiedId(id)
      setTimeout(() => setCopiedId(null), 1500)
    }).catch(() => {})
  }

  return (
    <div className="flex flex-col h-full bg-background/50 backdrop-blur-md select-none text-[13px] relative overflow-hidden">
      {/* ── Sub-header: Parallel badge & controls ── */}
      <div className="h-8 px-3 border-b border-border/50 flex items-center justify-between shrink-0 bg-muted/10">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="relative flex h-2 w-2">
            {isWorking && (
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-primary opacity-75" />
            )}
            <span
              className={cn(
                'relative inline-flex rounded-full h-2 w-2',
                isWorking ? 'bg-primary' : 'bg-muted-foreground/40',
              )}
            />
          </span>
          <span className="text-[11px] font-medium text-muted-foreground truncate">
            {isWorking ? t('sideChat.statusWorking', '正在并行生成...') : t('sideChat.statusParallel', '与主对话并行')}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                onClick={() => clearTab(tabId)}
                className="grid place-items-center size-6 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted/50 transition-colors cursor-pointer"
                aria-label={t('sideChat.clear', '清空当前侧边对话')}
              >
                <RotateCcw size={12} />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom" className="text-xs">
              {t('sideChat.clear', '清空当前侧边对话')}
            </TooltipContent>
          </Tooltip>
        </div>
      </div>

      {/* ── Main Message Scroll Area ── */}
      <div
        ref={scrollRef}
        className="flex-1 overflow-y-auto px-3 py-3 space-y-4 select-text [scrollbar-width:thin]"
      >
        {messages.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center px-4 py-8 select-none">
            <div className="w-12 h-12 rounded-2xl bg-primary/10 border border-primary/20 flex items-center justify-center text-primary shadow-sm mb-3">
              <MessagesSquare size={24} strokeWidth={1.75} />
            </div>
            <h3 className="text-sm font-semibold text-foreground/90">
              {t('sideChat.emptyTitle', '与主对话并行的独立侧边对话')}
            </h3>
            <p className="mt-1 text-[12px] text-muted-foreground max-w-[260px] leading-relaxed">
              {t('sideChat.emptyDesc', '随时向 AI 询问代码片段、查阅文档或临时解惑，完全不打断主窗口正在执行的任务。')}
            </p>

            <div className="mt-6 flex flex-col gap-2 w-full max-w-[280px]">
              {QUICK_PROMPTS.map((qp, idx) => {
                const Icon = qp.icon
                return (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => {
                      setDraft(tabId, qp.prompt)
                      textareaRef.current?.focus()
                    }}
                    className="flex items-center gap-2 p-2 rounded-xl border border-border/50 bg-card/40 hover:bg-card/90 hover:border-border text-left text-[12px] text-foreground/80 hover:text-foreground transition-all duration-150 cursor-pointer shadow-2xs"
                  >
                    <Icon size={14} className="text-primary/70 shrink-0" />
                    <span className="truncate">{qp.label}</span>
                  </button>
                )
              })}
            </div>
          </div>
        ) : (
          messages.map((m, idx) => {
            if (m.role === 'user') {
              return (
                <div key={m.id || idx} className="flex flex-col items-end gap-1">
                  <div className="max-w-[88%] rounded-2xl rounded-tr-sm bg-primary text-primary-foreground px-3.5 py-2 text-[13px] shadow-xs leading-relaxed break-words whitespace-pre-wrap">
                    {m.content}
                  </div>
                </div>
              )
            }

            if (m.role === 'assistant') {
              const isLast = idx === messages.length - 1
              const liveTurn = isLast && isWorking
              const turnToolCalls = liveTurn ? tab?.toolCalls || [] : m.toolCalls || []
              const turnReasoning = liveTurn ? tab?.reasoning || [] : m.reasoning || []
              const turnMonologues = liveTurn ? tab?.turnMonologues : m.turnMonologues
              const turnSteps = m.turnSteps

              return (
                <div key={m.id || idx} className="flex flex-col gap-1 items-start max-w-[96%]">
                  <div className="w-full rounded-2xl rounded-tl-sm border border-border/50 bg-card/60 p-3 shadow-2xs">
                    {turnToolCalls.length > 0 || turnReasoning.length > 0 || liveTurn ? (
                      <div className="space-y-2">
                        <ActivityFeed
                          reasoning={turnReasoning}
                          toolCalls={turnToolCalls}
                          toolPreviews={liveTurn ? tab?.toolPreviews || [] : []}
                          working={liveTurn}
                          withAvatar={false}
                        />
                        {m.content && <MarkdownContent content={m.content} />}
                      </div>
                    ) : (
                      <MarkdownContent content={m.content} />
                    )}

                    {!liveTurn && m.content && (
                      <div className="mt-2 pt-1 border-t border-border/30 flex items-center justify-between text-muted-foreground text-[11px] select-none">
                        <span>{new Date((m.timestamp || Date.now()) * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                        <button
                          type="button"
                          onClick={() => handleCopy(m.id, m.content)}
                          className="flex items-center gap-1 hover:text-foreground transition-colors cursor-pointer"
                        >
                          {copiedId === m.id ? (
                            <>
                              <Check size={11} className="text-emerald-500" />
                              <span className="text-emerald-500">{t('common.copied', '已复制')}</span>
                            </>
                          ) : (
                            <>
                              <Copy size={11} />
                              <span>{t('common.copy', '复制')}</span>
                            </>
                          )}
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              )
            }

            if (m.role === 'system') {
              return (
                <div key={m.id || idx} className="flex justify-center my-1 select-none">
                  <div className="max-w-[85%] rounded-xl px-2.5 py-1.5 text-[11px] text-muted-foreground bg-muted/40 border border-border/40 text-center">
                    {m.content}
                  </div>
                </div>
              )
            }

            return null
          })
        )}
      </div>

      {/* ── Compact Bottom Composer ── */}
      <div className="p-2 border-t border-border/60 bg-card/40 shrink-0">
        {/* Quoted Text Preview Pill */}
        {quotedText && (
          <div className="mb-2 flex items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-xl bg-primary/10 border border-primary/25 text-[11px] text-primary">
            <div className="flex items-center gap-1.5 min-w-0">
              <Quote size={12} className="shrink-0" />
              <span className="font-medium shrink-0">{t('sideChat.quotedSnippet', '引用片段')}:</span>
              <span className="truncate opacity-90 max-w-[190px] font-mono text-[10.5px]">
                {quotedText.replace(/\n+/g, ' ')}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setQuotedText(tabId, null)}
              className="grid place-items-center size-4 rounded hover:bg-primary/20 text-primary transition-colors cursor-pointer shrink-0"
            >
              <X size={11} />
            </button>
          </div>
        )}

        <div className="rounded-2xl border border-border/60 bg-background/80 shadow-2xs focus-within:border-primary/50 focus-within:ring-1 focus-within:ring-primary/20 transition-all p-2 flex flex-col gap-1.5">
          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(e) => setDraft(tabId, e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={quotedText ? t('sideChat.placeholderWithQuote', '围绕引用提问...') : t('sideChat.placeholder', '向侧边助手提问，Enter 发送...')}
            rows={1}
            className="w-full resize-none bg-transparent px-1 py-0.5 text-[13px] text-foreground placeholder:text-muted-foreground/60 focus:outline-none [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          />

          <div className="flex items-center justify-between pt-1 select-none">
            <div className="flex items-center gap-1.5 min-w-0 scale-90 origin-left">
              <PermissionSelector />
              <ModelSelector />
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {isWorking ? (
                <button
                  type="button"
                  onClick={() => stop(tabId)}
                  className="grid place-items-center size-7 rounded-xl bg-destructive text-destructive-foreground hover:bg-destructive/90 transition-colors cursor-pointer shadow-xs"
                  title={t('chat.stop', '停止生成')}
                >
                  <Square size={12} fill="currentColor" />
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!draft.trim() && !quotedText}
                  onClick={handleSend}
                  className={cn(
                    'grid place-items-center size-7 rounded-xl transition-all duration-150 cursor-pointer shadow-xs',
                    draft.trim() || quotedText
                      ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                      : 'bg-muted text-muted-foreground/40 cursor-not-allowed',
                  )}
                  title={t('chat.send', '发送')}
                >
                  <ArrowUp size={14} strokeWidth={2.25} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
