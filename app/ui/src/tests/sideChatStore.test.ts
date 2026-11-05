import { describe, it, expect, beforeEach } from 'vitest'
import {
  isSideChatTabId,
  sideChatSessionId,
  newSideChatTabId,
  useSidePanelStore,
} from '../store/sidePanelStore'
import { useSideChatStore } from '../store/sideChatStore'

describe('SideChatStore and SidePanelStore tab integration', () => {
  beforeEach(() => {
    // Reset stores
    useSidePanelStore.setState({
      openTabs: [],
      activeTab: null,
      terminalNames: {},
      sideChatNames: {},
      sessionPanels: {},
      activeEditor: null,
    })
  })

  it('correctly classifies sidechat tab IDs and derives session IDs', () => {
    expect(isSideChatTabId('sidechat')).toBe(true)
    expect(isSideChatTabId('sidechat:123')).toBe(true)
    expect(isSideChatTabId('terminal:1')).toBe(false)
    expect(isSideChatTabId('files')).toBe(false)

    expect(sideChatSessionId('sidechat')).toBe('sidechat-default')
    expect(sideChatSessionId('sidechat:abc-123')).toBe('sidechat-abc-123')

    const newId = newSideChatTabId()
    expect(newId.startsWith('sidechat:')).toBe(true)
  })

  it('allocates distinct tabs with ordinal naming and reuses tab when requested', () => {
    const tab1 = useSidePanelStore.getState().openSideChatTab()
    expect(isSideChatTabId(tab1)).toBe(true)
    expect(useSidePanelStore.getState().openTabs).toContain(tab1)
    expect(useSidePanelStore.getState().activeTab).toBe(tab1)
    expect(useSidePanelStore.getState().sideChatNames[tab1]).toBe('侧边聊天')

    const tab2 = useSidePanelStore.getState().openSideChatTab()
    expect(useSidePanelStore.getState().openTabs).toContain(tab2)
    expect(useSidePanelStore.getState().activeTab).toBe(tab2)
    expect(useSidePanelStore.getState().sideChatNames[tab2]).toBe('侧边聊天 2')

    // Reusing existing focuses the active sidechat tab
    const reused = useSidePanelStore.getState().openSideChatTab({ reuseExisting: true })
    expect(reused).toBe(tab2)
    expect(useSidePanelStore.getState().openTabs.length).toBe(2)
  })

  it('allows renaming side chat tabs', () => {
    const tab1 = useSidePanelStore.getState().openSideChatTab()
    useSidePanelStore.getState().renameSideChatTab(tab1, '重构讨论')
    expect(useSidePanelStore.getState().sideChatNames[tab1]).toBe('重构讨论')
  })

  it('ensures sideChatStore manages tab draft, quote, and clear', () => {
    const tabId = 'sidechat:unit-test'
    const tabState = useSideChatStore.getState().ensureTab(tabId)
    expect(tabState.tabId).toBe(tabId)
    expect(tabState.sessionId).toBe('sidechat-unit-test')
    expect(tabState.hasMaterialized).toBe(false)

    useSideChatStore.getState().setDraft(tabId, 'hello side chat')
    expect(useSideChatStore.getState().tabs[tabId].draft).toBe('hello side chat')

    useSideChatStore.getState().setQuotedText(tabId, 'function test() {}')
    expect(useSideChatStore.getState().tabs[tabId].quotedText).toBe('function test() {}')

    useSideChatStore.getState().clearTab(tabId)
    expect(useSideChatStore.getState().tabs[tabId].messages.length).toBe(0)
    expect(useSideChatStore.getState().tabs[tabId].quotedText).toBeNull()
  })

  it('supports askInSideChat entry point', () => {
    const openedTab = useSideChatStore.getState().askInSideChat({
      prompt: '解释这段代码',
      quoteText: 'const a = 1',
      autoSend: false,
      forceNewTab: true,
    })
    expect(isSideChatTabId(openedTab)).toBe(true)
    const state = useSideChatStore.getState().tabs[openedTab]
    expect(state).toBeDefined()
    expect(state.draft).toBe('解释这段代码')
    expect(state.quotedText).toBe('const a = 1')
  })
})
