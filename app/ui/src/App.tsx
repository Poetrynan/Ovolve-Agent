import { useEffect, useState } from 'react'
import { HashRouter, Routes, Route, Navigate } from 'react-router-dom'
import ChatPage from '@pages/ChatPage'
import AutomationPage from '@pages/AutomationPage'
import SettingsPage from '@pages/SettingsPage'
import BotPage from '@pages/BotPage'
import CapabilitiesPage from '@pages/CapabilitiesPage'
import EvolutionPage from '@pages/EvolutionPage'
import Sidebar from '@components/sidebar/Sidebar'
import WorkspaceShell from '@components/shell/WorkspaceShell'
import { TooltipProvider } from '@components/ui/tooltip'
import { Toaster } from '@components/ui/sonner'
import { GlobalSearchDialog } from '@components/search/GlobalSearchDialog'
import { useGlobalSearchStore } from '@store/globalSearchStore'
import { useThemeStore } from '@store/themeStore'
import { useAgentStore } from '@store/agentStore'
import { useModelStore } from '@store/modelStore'
import { useSidePanelStore } from '@store/sidePanelStore'
import { startApprovalsPolling } from '@store/approvalsStore'
// Side-effect import: creating the store on app boot pushes the persisted
// closeToTray value to the Electron main process, so the window's close
// handler honors it before the user has visited Settings this session.
import '@store/trayPrefsStore'


function App() {
  const [isSidebarOpen, setIsSidebarOpen] = useState(true)
  const { resolvedTheme, setTheme } = useThemeStore()

  // Connect to backend WebSocket once at root level
  useEffect(() => {
    void useModelStore.getState().loadProviders()
    useAgentStore.getState().connect()
    // 「演化裁决」的全局轮询：技能候选与演化提案不会主动通知前端，30s 一拉
    startApprovalsPolling()
  }, [])

  // Global shortcut: Ctrl+J (terminal drawer) & Ctrl+K (global search)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === 'j' || e.key === 'J')) {
        e.preventDefault()
        useSidePanelStore.getState().toggleBottomTerminal()
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K')) {
        e.preventDefault()
        useGlobalSearchStore.getState().toggle()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [])

  // Apply theme class to document element
  useEffect(() => {
    const root = window.document.documentElement
    root.classList.add('theme-switching')
    root.classList.remove('light', 'dark')
    root.classList.add(resolvedTheme)
    const clear = () => root.classList.remove('theme-switching')
    let raf2 = 0
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(clear)
    })
    // A window that isn't painting never runs a frame callback, so the class
    // would sit there with every transition in the app switched off.
    const timer = window.setTimeout(clear, 100)
    return () => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
      window.clearTimeout(timer)
    }
  }, [resolvedTheme])

  // Initialize theme from saved preference or default to dark
  useEffect(() => {
    const saved = localStorage.getItem('ovolve-theme')
    if (!saved) {
      setTheme('dark')
    }
  }, [setTheme])

  return (
    <TooltipProvider delayDuration={300}>
      <Toaster position="top-right" richColors />
      <HashRouter>
        <GlobalSearchDialog />
        <WorkspaceShell
          sidebar={<Sidebar />}
          sidebarOpen={isSidebarOpen}
        >
          <Routes>
            <Route path="/" element={<Navigate to="/chat" replace />} />
            <Route path="/chat" element={
              <ChatPage
                sidebarOpen={isSidebarOpen}
                onToggleSidebar={() => setIsSidebarOpen(!isSidebarOpen)}
              />
            } />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/settings/:section" element={<SettingsPage />} />
            {/* 「自动化」 — Goals (目标) + Cron (定时任务) merged under one roof. */}
            <Route path="/automation" element={<AutomationPage />} />
            <Route path="/automation/:tab" element={<AutomationPage />} />
            <Route path="/goals" element={<Navigate to="/automation/goals" replace />} />
            <Route path="/cron" element={<Navigate to="/automation/cron" replace />} />
            <Route path="/bot" element={<BotPage />} />
            {/* 「能力」 — plugins / skills / MCP / subagents under one roof.
                `/skills` is kept as an alias because the sidebar, slash
                commands and any bookmark pointed there before the merge. */}
            <Route path="/capabilities" element={<CapabilitiesPage />} />
            <Route path="/capabilities/:tab" element={<CapabilitiesPage />} />
            <Route path="/skills" element={<Navigate to="/capabilities/skills" replace />} />
            {/* 「演化」 — the consent queue for self-improvement proposals.
                Accepting one appends a rule to AGENTS.md / MEMORY.md, so this is
                a review surface the user must be able to reach directly, not a
                setting. It is NOT under /settings for that reason. */}
            <Route path="/evolution" element={<EvolutionPage />} />
            <Route path="/approvals" element={<Navigate to="/evolution" replace />} />

            <Route path="/usage" element={<Navigate to="/settings/usage" replace />} />
            <Route path="*" element={<Navigate to="/chat" replace />} />
          </Routes>
        </WorkspaceShell>
      </HashRouter>
    </TooltipProvider>
  )
}

export default App
