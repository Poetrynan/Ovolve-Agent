import { create } from 'zustand'
import type {
  AgentEvent,
  Message,
  ReasoningBlock,
  ToolCall,
  ToolCallPreview,
  ToolCallStatus,
  TurnStatus,
} from '@apptypes/index'
import { WS_URL, withTokenQuery } from '@lib/api'
import { endReasoningPhase } from '@lib/toolTrace'
import { useSessionConfigStore } from '@store/sessionConfigStore'
import {
  useSidePanelStore,
  sideChatSessionId,
  type SidePanelTabId,
} from '@store/sidePanelStore'
import type { ContextRef } from '@store/composerContextStore'
import { isCotContentLeak } from '@store/agentStore'
import i18n from '@/i18n'

const TOOL_OUTPUT_CAP = 64_000

function t(key: string, fallback: string, vars?: Record<string, unknown>): string {
  try {
    return i18n.t(key, { defaultValue: fallback, ...(vars || {}) }) || fallback
  } catch {
    return fallback
  }
}

function toStatus(payload: any): ToolCallStatus {
  const raw = payload?.status
  if (raw === 'denied' || raw === 'needs_confirmation' || raw === 'needs_input') return raw
  return payload?.ok === false ? 'failed' : 'completed'
}

function hasMeaningfulAssistantContent(text: string): boolean {
  return !isCotContentLeak(text)
}

let msgCounter = 0
function newMsgId(): string {
  msgCounter = (msgCounter + 1) % 1_000_000
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `side-${crypto.randomUUID()}-${msgCounter}`
  }
  return `side-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${msgCounter}`
}

export interface SideChatTabState {
  tabId: string
  sessionId: string
  hasMaterialized: boolean
  connected: boolean
  connecting: boolean
  isWorking: boolean
  turnStatus: TurnStatus
  turnStartedAt: number | null
  streamingMessageId: string | null
  currentPhase: {
    phase: string
    step?: number
    steps?: number
    tool?: string
    at: number
  } | null
  messages: Message[]
  toolCalls: ToolCall[]
  toolPreviews: ToolCallPreview[]
  reasoning: ReasoningBlock[]
  turnMonologues: Record<number, string>
  draft: string
  quotedText: string | null
  createdAt: number
}

function createInitialTabState(tabId: string, customSessionId?: string): SideChatTabState {
  return {
    tabId,
    sessionId: customSessionId || sideChatSessionId(tabId),
    hasMaterialized: false,
    connected: false,
    connecting: false,
    isWorking: false,
    turnStatus: 'idle',
    turnStartedAt: null,
    streamingMessageId: null,
    currentPhase: null,
    messages: [],
    toolCalls: [],
    toolPreviews: [],
    reasoning: [],
    turnMonologues: {},
    draft: '',
    quotedText: null,
    createdAt: Date.now(),
  }
}

function settleSideTabActivity(
  tab: Pick<SideChatTabState, 'toolCalls' | 'reasoning'>,
) {
  const nowSec = Date.now() / 1000
  return {
    toolCalls: tab.toolCalls.map((tc) =>
      tc.status === 'running' || tc.status === 'pending'
        ? { ...tc, status: 'interrupted' as const, completedAt: nowSec }
        : tc,
    ),
    reasoning: endReasoningPhase(tab.reasoning, nowSec),
    toolPreviews: [] as ToolCallPreview[],
    currentPhase: null,
  }
}

// Module-level socket map so WebSocket instances don't clutter Zustand snapshots
const socketsByTab = new Map<string, WebSocket>()
const pendingFramesByTab = new Map<string, string[]>()

export interface SideChatStoreState {
  tabs: Record<string, SideChatTabState>
  ensureTab: (tabId: string) => SideChatTabState
  setDraft: (tabId: string, draft: string) => void
  setQuotedText: (tabId: string, quotedText: string | null) => void
  sendMessage: (tabId: string, message: string, contextRefs?: ContextRef[]) => void
  stop: (tabId: string) => void
  clearTab: (tabId: string) => void
  destroyTab: (tabId: string) => void
  respondPermission: (
    tabId: string,
    callId: string,
    decision: 'allow_once' | 'allow_session' | 'allow_always' | 'deny',
  ) => boolean
  respondQuestion: (
    tabId: string,
    callId: string,
    answers: Record<string, string>,
    skipped?: boolean,
  ) => boolean
  cancelTool: (tabId: string, callId: string) => boolean
  /**
   * High-level entry point used by:
   *  - `/side <question>` and `/btw <question>` slash commands
   *  - Text selection quick action ("在侧边聊天中提问")
   *  - Header button / keyboard shortcut
   */
  askInSideChat: (opts?: {
    prompt?: string
    quoteText?: string
    autoSend?: boolean
    forceNewTab?: boolean
  }) => SidePanelTabId
}

export const useSideChatStore = create<SideChatStoreState>((set, get) => {
  const updateTab = (
    tabId: string,
    updater: (prev: SideChatTabState) => Partial<SideChatTabState>,
  ) => {
    set((state) => {
      const current = state.tabs[tabId] ?? createInitialTabState(tabId)
      const patch = updater(current)
      return {
        tabs: {
          ...state.tabs,
          [tabId]: { ...current, ...patch },
        },
      }
    })
  }

  const sendFrame = (tabId: string, type: string, payload: Record<string, unknown> = {}): boolean => {
    const tab = get().ensureTab(tabId)
    const frame = JSON.stringify({
      type,
      sessionId: tab.sessionId,
      payload: {
        sessionId: tab.sessionId,
        ...payload,
      },
      timestamp: Date.now(),
    })
    const ws = socketsByTab.get(tabId)
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(frame)
        return true
      } catch {
        return false
      }
    }
    // Lazy materialization: queue the frame and open the dedicated side-chat socket now
    const q = pendingFramesByTab.get(tabId) ?? []
    q.push(frame)
    pendingFramesByTab.set(tabId, q)
    connectSocket(tabId)
    return true
  }

  const connectSocket = (tabId: string) => {
    const existing = socketsByTab.get(tabId)
    if (
      existing &&
      (existing.readyState === WebSocket.OPEN || existing.readyState === WebSocket.CONNECTING)
    ) {
      return existing
    }

    const tab = get().ensureTab(tabId)
    updateTab(tabId, () => ({ connecting: true, hasMaterialized: true }))

    const sep = WS_URL.includes('?') ? '&' : '?'
    const url = withTokenQuery(`${WS_URL}${sep}sideSessionId=${encodeURIComponent(tab.sessionId)}`)
    const ws = new WebSocket(url)
    socketsByTab.set(tabId, ws)

    ws.onopen = () => {
      if (socketsByTab.get(tabId) !== ws) return
      updateTab(tabId, () => ({ connected: true, connecting: false }))
      const queued = pendingFramesByTab.get(tabId)
      if (queued && queued.length > 0) {
        pendingFramesByTab.delete(tabId)
        for (const frame of queued) {
          try {
            ws.send(frame)
          } catch {}
        }
      }
    }

    ws.onmessage = (event) => {
      if (socketsByTab.get(tabId) !== ws) return
      try {
        const data: AgentEvent = JSON.parse(event.data)
        const p = (data.payload || {}) as Record<string, any>
        const currentTab = get().tabs[tabId]
        if (!currentTab) return

        // Ignore events explicitly addressed to another session
        const eventSid =
          data.sessionId || (data as any).session_id || p.sessionId || p.session_id || ''
        if (eventSid && eventSid !== currentTab.sessionId) {
          return
        }

        if (data.type === 'session_switched') {
          const history: Message[] = (p.messages ?? []).map((m: any) => ({
            id: m.id || `side-hist-${Math.random().toString(36).slice(2)}`,
            role: m.role,
            content: m.content ?? '',
            timestamp: m.timestamp ?? Date.now() / 1000,
            kind: m.kind,
            fold: m.fold,
            images: m.images,
            toolCalls: m.toolCalls,
            reasoning: m.reasoning,
            turnSteps: m.turnSteps,
            turnMonologues: m.turnMonologues,
          }))
          updateTab(tabId, (prev) => ({
            // Keep optimistic messages if history is still empty on a freshly created session
            messages: history.length > 0 ? history : prev.messages,
            isWorking: Boolean(p.turnRunning) || prev.isWorking,
          }))
          return
        }

        if (data.type === 'agent_phase') {
          const phase = String(p.phase || '')
          if (phase) {
            updateTab(tabId, () => ({
              currentPhase: {
                phase,
                step: p.step,
                steps: p.steps,
                tool: p.tool || (Array.isArray(p.tools) ? p.tools.join('、') : undefined),
                at: data.timestamp,
              },
            }))
          }
          return
        }

        if (data.type === 'reasoning_delta') {
          const piece = p.text ?? ''
          if (!piece) return
          const step = p.step ?? 0
          updateTab(tabId, (prev) => {
            const idx = prev.reasoning.findIndex((r) => r.step === step && r.streaming)
            if (idx >= 0) {
              const next = [...prev.reasoning]
              next[idx] = { ...next[idx], text: next[idx].text + piece }
              return { reasoning: next }
            }
            return {
              reasoning: [
                ...prev.reasoning,
                {
                  id: `sr-${step}-${data.timestamp}`,
                  step,
                  text: piece,
                  final: false,
                  timestamp: data.timestamp,
                  streaming: true,
                  startedAt: data.timestamp,
                },
              ],
            }
          })
          return
        }

        if (data.type === 'reasoning') {
          const step = p.step ?? 0
          const full = p.text ?? ''
          updateTab(tabId, (prev) => {
            let idx = -1
            for (let i = prev.reasoning.length - 1; i >= 0; i--) {
              if (prev.reasoning[i].step === step) {
                idx = i
                break
              }
            }
            if (idx >= 0) {
              const next = [...prev.reasoning]
              next[idx] = {
                ...next[idx],
                text: full || next[idx].text,
                final: Boolean(p.final),
                streaming: false,
                endedAt: next[idx].endedAt ?? data.timestamp,
              }
              return { reasoning: next }
            }
            return {
              reasoning: [
                ...prev.reasoning,
                {
                  id: `sr-${step}-${data.timestamp}`,
                  step,
                  text: full,
                  final: Boolean(p.final),
                  timestamp: data.timestamp,
                  streaming: false,
                },
              ],
            }
          })
          return
        }

        if (data.type === 'agent_delta') {
          let piece = String(p.text ?? '')
          if (!piece) return
          const step = typeof p.step === 'number' ? p.step : (currentTab.currentPhase?.step ?? 0)
          if (isCotContentLeak(piece) && !currentTab.streamingMessageId) return

          updateTab(tabId, (prev) => {
            const currentSid = prev.streamingMessageId
            let existing = ''
            if (currentSid) {
              const idx = prev.messages.findIndex((m) => m.id === currentSid)
              if (idx >= 0) existing = prev.messages[idx].content
            }
            if (!hasMeaningfulAssistantContent(existing)) {
              if (isCotContentLeak(piece)) return {}
              const cleaned = piece.replace(/^[0-9\s，。、！？.,!?:;；：]+/, '')
              if (!cleaned || isCotContentLeak(cleaned)) return {}
              piece = cleaned
              existing = ''
            }
            const nextMonologues = {
              ...prev.turnMonologues,
              [step]: (prev.turnMonologues[step] || '') + piece,
            }
            if (currentSid) {
              const idx = prev.messages.findIndex((m) => m.id === currentSid)
              if (idx >= 0) {
                const next = [...prev.messages]
                next[idx] = {
                  ...next[idx],
                  content: existing + piece,
                  turnMonologues: nextMonologues,
                }
                return {
                  messages: next,
                  turnMonologues: nextMonologues,
                  isWorking: true,
                  reasoning: endReasoningPhase(prev.reasoning, data.timestamp),
                }
              }
            }
            const id = `side-stream-${Date.now()}`
            return {
              messages: [
                ...prev.messages,
                {
                  id,
                  role: 'assistant' as const,
                  content: existing + piece,
                  turnMonologues: nextMonologues,
                  timestamp: data.timestamp,
                },
              ],
              turnMonologues: nextMonologues,
              streamingMessageId: id,
              isWorking: true,
              reasoning: endReasoningPhase(prev.reasoning, data.timestamp),
            }
          })
          return
        }

        if (data.type === 'tool_call_delta') {
          const idx = typeof p.index === 'number' ? p.index : 0
          updateTab(tabId, (prev) => {
            const sid = prev.streamingMessageId
            const nextMessages = sid
              ? prev.messages.filter((m) => m.id !== sid || (m.content && m.content.trim().length > 0))
              : prev.messages
            const next = [...prev.toolPreviews]
            const at = next.findIndex((tp) => tp.index === idx)
            const entry: ToolCallPreview = {
              index: idx,
              callId: p.callId || (at >= 0 ? next[at].callId : ''),
              toolName: p.toolName || (at >= 0 ? next[at].toolName : ''),
              argsText: typeof p.argsText === 'string' ? p.argsText : (at >= 0 ? next[at].argsText : ''),
              step: typeof p.step === 'number' ? p.step : (prev.currentPhase?.step ?? 0),
              final: Boolean(p.final),
              timestamp: data.timestamp,
            }
            if (at >= 0) next[at] = entry
            else next.push(entry)
            return {
              messages: nextMessages,
              streamingMessageId: null,
              toolPreviews: next,
              reasoning: endReasoningPhase(prev.reasoning, data.timestamp),
            }
          })
          return
        }

        if (data.type === 'tool_call') {
          updateTab(tabId, (prev) => {
            const sid = prev.streamingMessageId
            const nextMessages = sid
              ? prev.messages.filter((m) => m.id !== sid || (m.content && m.content.trim().length > 0))
              : prev.messages
            return {
              messages: nextMessages,
              streamingMessageId: null,
              reasoning: endReasoningPhase(prev.reasoning, data.timestamp),
              toolPreviews: prev.toolPreviews.filter((tp) => {
                const id = p.toolCallId
                if (id && tp.callId) return tp.callId !== id
                return tp.toolName !== p.toolName
              }),
              toolCalls: [
                ...prev.toolCalls,
                {
                  id: p.toolCallId || `${p.toolName}-${data.timestamp}`,
                  toolName: p.toolName,
                  args: p.args,
                  status: 'running',
                  step: typeof p.step === 'number' ? p.step : (prev.currentPhase?.step ?? 0),
                  timestamp: data.timestamp,
                  riskLevel: p.riskLevel,
                  reversible: p.reversible,
                  cwd: p.cwd,
                  workspaceRoot: p.workspaceRoot,
                  permission: p.permission,
                  commandGuard: p.commandGuard,
                },
              ],
            }
          })
          return
        }

        if (data.type === 'tool_output_delta') {
          const chunk = String(p.chunk ?? '')
          if (!chunk) return
          updateTab(tabId, (prev) => {
            const idx = prev.toolCalls.findIndex((tc) => tc.id === p.toolCallId)
            if (idx < 0) return {}
            let output = (prev.toolCalls[idx].output || '') + chunk
            let outputTruncated = prev.toolCalls[idx].outputTruncated
            if (output.length > TOOL_OUTPUT_CAP) {
              output = output.slice(output.length - TOOL_OUTPUT_CAP)
              outputTruncated = true
            }
            const next = [...prev.toolCalls]
            next[idx] = { ...next[idx], output, outputTruncated }
            return { toolCalls: next }
          })
          return
        }

        if (data.type === 'tool_result') {
          updateTab(tabId, (prev) => {
            const byId = p.toolCallId
              ? prev.toolCalls.findIndex((tc) => tc.id === p.toolCallId)
              : -1
            const idx =
              byId >= 0
                ? byId
                : prev.toolCalls.reduce<number>(
                    (found, tc, i) =>
                      tc.toolName === p.toolName && tc.status === 'running' ? i : found,
                    -1,
                  )
            if (idx < 0) return {}
            const next = [...prev.toolCalls]
            next[idx] = {
              ...next[idx],
              result: p.preview,
              status: toStatus(p),
              completedAt: data.timestamp,
              exitCode: p.exitCode,
              timedOut: p.timedOut,
              askHeader: p.askHeader ?? next[idx].askHeader,
              askQuestions: p.askQuestions ?? next[idx].askQuestions,
              askAutoResolved: p.askAutoResolved || next[idx].askAutoResolved,
              reversible: p.reversible ?? next[idx].reversible,
              snapshot: p.snapshot ?? next[idx].snapshot,
              confirmReason: p.confirmReason ?? next[idx].confirmReason,
              scenarioTags: p.scenarioTags ?? next[idx].scenarioTags,
              confirmationClass: p.confirmationClass ?? next[idx].confirmationClass,
              allowAlways: p.allowAlways ?? next[idx].allowAlways,
              handoff: p.handoff ?? next[idx].handoff,
            }
            return { toolCalls: next }
          })
          return
        }

        if (data.type === 'agent_response') {
          const finalText = String(p.message ?? '')
          const finalImages = Array.isArray(p.images) ? p.images : undefined
          const hasImages = Boolean(finalImages && finalImages.length)
          updateTab(tabId, (prev) => {
            const reasoning = endReasoningPhase(prev.reasoning, data.timestamp)
            const turnMonologues =
              p.turnMonologues ||
              (Object.keys(prev.turnMonologues).length ? prev.turnMonologues : undefined)
            let turnSteps = p.turnSteps
            if (
              !turnSteps &&
              (prev.toolCalls.length > 0 || (turnMonologues && Object.keys(turnMonologues).length > 0))
            ) {
              const stepMap = new Map<
                number,
                { monologue?: string; toolCalls: ToolCall[]; reasoning: ReasoningBlock[] }
              >()
              for (const tc of prev.toolCalls) {
                const s = tc.step ?? 0
                if (!stepMap.has(s)) stepMap.set(s, { toolCalls: [], reasoning: [] })
                stepMap.get(s)!.toolCalls.push(tc)
              }
              if (turnMonologues) {
                for (const [stepStr, mono] of Object.entries(turnMonologues)) {
                  const s = Number(stepStr)
                  if (!stepMap.has(s)) stepMap.set(s, { toolCalls: [], reasoning: [] })
                  stepMap.get(s)!.monologue = String(mono ?? '')
                }
              }
              if (reasoning.length > 0) {
                for (const r of reasoning) {
                  const s = (r as any).step ?? 0
                  if (!stepMap.has(s)) stepMap.set(s, { toolCalls: [], reasoning: [] })
                  stepMap.get(s)!.reasoning.push(r)
                }
              }
              turnSteps = Array.from(stepMap.entries())
                .sort(([a], [b]) => a - b)
                .map(([step, val]) => ({
                  step,
                  monologue: val.monologue,
                  toolCalls: val.toolCalls.length ? val.toolCalls : undefined,
                  reasoning: val.reasoning.length ? val.reasoning : undefined,
                }))
            }
            const sealed = {
              toolCalls: prev.toolCalls.length ? [...prev.toolCalls] : undefined,
              reasoning: reasoning.length ? reasoning : undefined,
              turnMonologues,
              turnSteps,
              ...(hasImages ? { images: finalImages } : {}),
            }
            const sid = prev.streamingMessageId
            if (sid) {
              const idx = prev.messages.findIndex((m) => m.id === sid)
              if (idx >= 0) {
                let resolved = finalText || prev.messages[idx].content
                if (prev.reasoning.length && isCotContentLeak(resolved)) {
                  resolved = ''
                }
                if (!resolved.trim() && !hasImages) {
                  return {
                    messages: prev.messages.filter((_, i) => i !== idx),
                    reasoning,
                    streamingMessageId: null,
                    isWorking: false,
                  }
                }
                const next = [...prev.messages]
                next[idx] = {
                  ...next[idx],
                  content: resolved,
                  timestamp: data.timestamp,
                  ...sealed,
                }
                return {
                  messages: next,
                  reasoning,
                  streamingMessageId: null,
                  isWorking: false,
                }
              }
            }
            if (!finalText.trim() && !hasImages) {
              return { reasoning, streamingMessageId: null, isWorking: false }
            }
            return {
              messages: [
                ...prev.messages,
                {
                  id: `side-msg-${Date.now()}`,
                  role: 'assistant' as const,
                  content: finalText,
                  timestamp: data.timestamp,
                  ...sealed,
                },
              ],
              reasoning,
              streamingMessageId: null,
              isWorking: false,
            }
          })
          return
        }

        if (data.type === 'completed' || data.type === 'idle' || data.type === 'waiting') {
          updateTab(tabId, (prev) => {
            const sid = prev.streamingMessageId
            const idx = sid ? prev.messages.findIndex((m) => m.id === sid) : -1
            const stale = idx >= 0 && !prev.messages[idx].content.trim()
            let messages = stale ? prev.messages.filter((_, i) => i !== idx) : prev.messages
            if (data.type === 'completed') {
              const u = p.usage || {}
              const startedAt = prev.turnStartedAt
              const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant')
              if (lastAssistant && !lastAssistant.turnStats) {
                const stats: Message['turnStats'] = {
                  durationMs: startedAt ? Math.max(0, Date.now() - startedAt) : 0,
                  tokens: typeof u.tokens === 'number' ? u.tokens : undefined,
                  costMicros: typeof u.cost_micros === 'number' ? u.cost_micros : undefined,
                  costSource: typeof u.cost_source === 'string' ? u.cost_source : undefined,
                }
                messages = messages.map((m) =>
                  m.id === lastAssistant.id ? { ...m, turnStats: stats } : m,
                )
              }
            }
            return {
              isWorking: false,
              turnStartedAt: null,
              streamingMessageId: null,
              messages,
              ...settleSideTabActivity(prev),
            }
          })
          return
        }

        if (data.type === 'error') {
          const errMain = String(p.message || t('store.error.incomplete', '这次请求没有完成')).trim()
          const errHint = String(p.hint || '').trim()
          const errText = errHint ? `${errMain}（${errHint}）` : errMain
          updateTab(tabId, (prev) => {
            const sid = prev.streamingMessageId
            const idx = sid ? prev.messages.findIndex((m) => m.id === sid) : -1
            const kept =
              idx >= 0 && !prev.messages[idx].content.trim()
                ? prev.messages.filter((_, i) => i !== idx)
                : prev.messages
            return {
              messages: [
                ...kept,
                {
                  id: `side-err-${Date.now()}`,
                  role: 'system' as const,
                  content: errText,
                  timestamp: data.timestamp,
                },
              ],
              isWorking: false,
              streamingMessageId: null,
              ...settleSideTabActivity(prev),
            }
          })
          return
        }

        if (data.type === 'turn_state') {
          const status = String(p.status || '')
          if (status) {
            updateTab(tabId, () => ({
              turnStatus: status as TurnStatus,
              isWorking: status === 'running',
              ...(status === 'running' ? {} : { currentPhase: null }),
            }))
          }
          return
        }
      } catch (e) {
        console.error('[SideChat] Failed to parse event:', e)
      }
    }

    ws.onclose = () => {
      if (socketsByTab.get(tabId) !== ws) return
      socketsByTab.delete(tabId)
      updateTab(tabId, (prev) => {
        const sid = prev.streamingMessageId
        const idx = sid ? prev.messages.findIndex((m) => m.id === sid) : -1
        const stale = idx >= 0 && !prev.messages[idx].content.trim()
        return {
          connected: false,
          connecting: false,
          isWorking: false,
          streamingMessageId: null,
          messages: stale ? prev.messages.filter((_, i) => i !== idx) : prev.messages,
          ...settleSideTabActivity(prev),
        }
      })
    }

    ws.onerror = () => {
      if (socketsByTab.get(tabId) !== ws) return
      updateTab(tabId, (prev) => ({
        connected: false,
        connecting: false,
        isWorking: false,
        ...settleSideTabActivity(prev),
      }))
    }

    return ws
  }

  return {
    tabs: {},

    ensureTab: (tabId: string) => {
      const existing = get().tabs[tabId]
      if (existing) return existing
      const created = createInitialTabState(tabId)
      set((state) => ({
        tabs: {
          ...state.tabs,
          [tabId]: created,
        },
      }))
      return created
    },

    setDraft: (tabId: string, draft: string) => {
      updateTab(tabId, () => ({ draft }))
    },

    setQuotedText: (tabId: string, quotedText: string | null) => {
      updateTab(tabId, () => ({ quotedText }))
    },

    sendMessage: (tabId: string, rawMessage: string, contextRefs: ContextRef[] = []) => {
      const tab = get().ensureTab(tabId)
      const trimmed = rawMessage.trim()
      if (!trimmed && !tab.quotedText) return

      // Combine quoted text from main conversation if present
      const composedMessage = tab.quotedText
        ? `> ${tab.quotedText.trim().split('\n').join('\n> ')}\n\n${trimmed}`
        : trimmed

      // Auto-title the side chat tab on first user message
      const isFirstMessage = tab.messages.filter((m) => m.role === 'user').length === 0
      if (isFirstMessage && trimmed) {
        const firstLine = trimmed.split('\n')[0].slice(0, 18)
        if (firstLine) {
          useSidePanelStore.getState().renameSideChatTab(tabId, firstLine)
        }
      }

      updateTab(tabId, (prev) => ({
        hasMaterialized: true,
        draft: '',
        quotedText: null,
        messages: [
          ...prev.messages,
          {
            id: `side-user-${Date.now()}`,
            role: 'user' as const,
            content: composedMessage,
            timestamp: Date.now() / 1000,
          },
        ],
        isWorking: true,
        turnStartedAt: Date.now(),
        streamingMessageId: null,
        toolCalls: [],
        toolPreviews: [],
        reasoning: [],
        turnMonologues: {},
        currentPhase: null,
      }))

      const permission = useSessionConfigStore.getState().permission
      const model = useSessionConfigStore.getState().activeModel
      const thoughtLevel = useSessionConfigStore.getState().thoughtLevel
      const msgId = newMsgId()

      sendFrame(tabId, 'user_prompt', {
        message: composedMessage,
        permission,
        model,
        thoughtLevel,
        msgId,
        ...(contextRefs.length > 0 ? { contextRefs } : {}),
      })
    },

    stop: (tabId: string) => {
      const tab = get().tabs[tabId]
      if (!tab) return
      sendFrame(tabId, 'interrupt', { sessionId: tab.sessionId })
      updateTab(tabId, (prev) => {
        const sid = prev.streamingMessageId
        const idx = sid ? prev.messages.findIndex((m) => m.id === sid) : -1
        const stale = idx >= 0 && !prev.messages[idx].content.trim()
        return {
          isWorking: false,
          turnStatus: 'paused',
          streamingMessageId: null,
          messages: stale ? prev.messages.filter((_, i) => i !== idx) : prev.messages,
          ...settleSideTabActivity(prev),
        }
      })
    },

    clearTab: (tabId: string) => {
      const ws = socketsByTab.get(tabId)
      if (ws) {
        socketsByTab.delete(tabId)
        try {
          ws.close()
        } catch {}
      }
      pendingFramesByTab.delete(tabId)
      const freshSessionId = `sidechat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
      set((state) => ({
        tabs: {
          ...state.tabs,
          [tabId]: createInitialTabState(tabId, freshSessionId),
        },
      }))
      useSidePanelStore.getState().renameSideChatTab(tabId, t('sidePanel.tabs.sidechat', '侧边聊天'))
    },

    destroyTab: (tabId: string) => {
      const ws = socketsByTab.get(tabId)
      if (ws) {
        socketsByTab.delete(tabId)
        try {
          ws.close()
        } catch {}
      }
      pendingFramesByTab.delete(tabId)
      set((state) => {
        const next = { ...state.tabs }
        delete next[tabId]
        return { tabs: next }
      })
    },

    respondPermission: (tabId, callId, decision) => {
      const permission = useSessionConfigStore.getState().permission
      const model = useSessionConfigStore.getState().activeModel
      const thoughtLevel = useSessionConfigStore.getState().thoughtLevel
      const ok = sendFrame(tabId, 'respond_permission', {
        callId,
        decision,
        permission,
        model,
        thoughtLevel,
      })
      if (!ok) return false
      updateTab(tabId, (prev) => ({
        toolCalls: prev.toolCalls.map((tc) =>
          tc.id === callId ? { ...tc, status: decision === 'deny' ? 'denied' : 'running' } : tc,
        ),
      }))
      return true
    },

    respondQuestion: (tabId, callId, answers, skipped = false) => {
      const ok = sendFrame(tabId, 'respond_question', { callId, answers, skipped })
      if (!ok) return false
      updateTab(tabId, (prev) => ({
        toolCalls: prev.toolCalls.map((tc) =>
          tc.id === callId ? { ...tc, status: 'completed' } : tc,
        ),
      }))
      return true
    },

    cancelTool: (tabId, callId) => {
      if (!callId) return false
      return sendFrame(tabId, 'cancel_tool', { toolCallId: callId })
    },

    askInSideChat: (opts = {}) => {
      const tabId = useSidePanelStore.getState().openSideChatTab({
        reuseExisting: !opts.forceNewTab,
      })
      get().ensureTab(tabId)
      if (opts.quoteText !== undefined) {
        get().setQuotedText(tabId, opts.quoteText || null)
      }
      const prompt = (opts.prompt || '').trim()
      if (prompt) {
        if (opts.autoSend) {
          get().sendMessage(tabId, prompt)
        } else {
          get().setDraft(tabId, prompt)
        }
      }
      return tabId
    },
  }
})
