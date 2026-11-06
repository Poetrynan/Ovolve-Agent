import { create } from 'zustand'

export interface WidgetStateEntry {
  modelContent: Record<string, unknown> | null
  privateContent: Record<string, unknown> | null
  updatedAt: number
}

interface WidgetStoreState {
  widgetStates: Record<string, WidgetStateEntry>
  activeWidgetKey: string | null
  fullscreenWidgetKey: string | null

  setWidgetState: (
    key: string,
    state: {
      modelContent?: Record<string, unknown> | null
      privateContent?: Record<string, unknown> | null
    }
  ) => boolean

  getWidgetState: (key: string) => WidgetStateEntry | undefined
  getLatestModelContent: () => Record<string, unknown> | null
  clearActiveModelContent: () => void
  setFullscreenWidget: (key: string | null) => void
}

const MAX_STATE_BYTES = 16 * 1024 // 16 KiB standard limit

export const useWidgetStateStore = create<WidgetStoreState>((set, get) => ({
  widgetStates: {},
  activeWidgetKey: null,
  fullscreenWidgetKey: null,

  setWidgetState: (key, incoming) => {
    try {
      const existing = get().widgetStates[key]
      const modelContent =
        incoming.modelContent !== undefined
          ? incoming.modelContent
          : existing?.modelContent ?? null
      const privateContent =
        incoming.privateContent !== undefined
          ? incoming.privateContent
          : existing?.privateContent ?? null

      const stateSnapshot = {
        modelContent,
        privateContent,
        updatedAt: Date.now(),
      }

      const serialized = JSON.stringify(stateSnapshot)
      const byteLen = new TextEncoder().encode(serialized).length
      if (byteLen > MAX_STATE_BYTES) {
        console.warn(`[widgetStateStore] State for ${key} exceeds 16 KiB limit (${byteLen} bytes)`)
        return false
      }

      set((prev) => ({
        widgetStates: {
          ...prev.widgetStates,
          [key]: stateSnapshot,
        },
        activeWidgetKey: modelContent ? key : prev.activeWidgetKey,
      }))
      return true
    } catch (e) {
      console.error(`[widgetStateStore] Failed to update state for ${key}`, e)
      return false
    }
  },

  getWidgetState: (key) => get().widgetStates[key],

  getLatestModelContent: () => {
    const { activeWidgetKey, widgetStates } = get()
    if (!activeWidgetKey) return null
    return widgetStates[activeWidgetKey]?.modelContent ?? null
  },

  clearActiveModelContent: () => {
    set({ activeWidgetKey: null })
  },

  setFullscreenWidget: (key) => {
    set({ fullscreenWidgetKey: key })
  },
}))
