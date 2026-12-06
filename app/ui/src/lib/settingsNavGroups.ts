/**
 * Settings sidebar groups. Kept as data so nav structure can be unit-tested
 * without mounting the full SettingsPage.
 */
import type { SettingsNavGroup } from '@components/settings/SettingsNav'
import {
  Palette, Bot, Shield, Brain, Gauge, EyeOff, Terminal, Layers, BarChart3,
  FolderGit2, Sparkles, Dna, User, Blocks,
} from 'lucide-react'

export const SETTINGS_NAV_GROUPS: SettingsNavGroup[] = [
  {
    labelKey: 'settingsPage.groups.basics',
    items: [
      { id: 'general', labelKey: 'settingsPage.tabs.general', icon: Palette },
      { id: 'models', labelKey: 'settingsPage.tabs.models', icon: Bot },
      { id: 'permissions', labelKey: 'settingsPage.tabs.permissions', icon: Shield },
      { id: 'privacy', labelKey: 'settingsPage.tabs.privacy', icon: EyeOff },
    ],
  },
  {
    labelKey: 'settingsPage.groups.agent',
    items: [
      { id: 'personalization', labelKey: 'settingsPage.navPersonalization', icon: User },
      { id: 'behavior', labelKey: 'settingsPage.tabs.behavior', icon: Gauge },
      { id: 'memory', labelKey: 'settingsPage.tabs.memory', icon: Brain },
      { id: 'context', labelKey: 'settingsPage.tabs.context', icon: Layers },
      { id: 'skills', labelKey: 'settingsPage.navSkills', icon: Sparkles, href: '/capabilities/skills' },
      { id: 'plugins', labelKey: 'settingsPage.navPlugins', icon: Blocks, href: '/capabilities/plugins' },
      { id: 'evolution', labelKey: 'settingsPage.navEvolution', icon: Dna, href: '/evolution' },
    ],
  },
  {
    labelKey: 'settingsPage.groups.workspace',
    items: [
      { id: 'worktree', labelKey: 'settingsPage.tabs.worktree', icon: FolderGit2 },
    ],
  },
  {
    labelKey: 'settingsPage.groups.data',
    items: [
      { id: 'usage', labelKey: 'settingsPage.tabs.usage', icon: BarChart3 },
    ],
  },
  {
    labelKey: 'settingsPage.groups.extensions',
    items: [
      { id: 'hooks', labelKey: 'settingsPage.tabs.hooks', icon: Terminal },
    ],
  },
]
