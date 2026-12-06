import { describe, expect, it } from 'vitest'
import zh from '@/locales/zh.json'
import en from '@/locales/en.json'

function getByPath(obj: Record<string, any>, keyPath: string): unknown {
  return keyPath.split('.').reduce<unknown>((acc, seg) => {
    if (acc && typeof acc === 'object' && seg in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[seg]
    }
    return undefined
  }, obj)
}

const REQUIRED_KEYS = [
  'settingsPage.navSkills',
  'settingsPage.navPlugins',
  'settingsPage.navEvolution',
  'settingsPage.navPersonalization',
  'settingsPage.backToSettings',
  'skillsPage.scope.all',
  'skillsPage.scope.user',
  'skillsPage.scope.project',
  'skillsPage.scope.plugin',
  'skillsPage.groupDirect',
  'skillsPage.groupUser',
  'skillsPage.groupProject',
  'skillsPage.groupPluginPrefix',
  'skillsPage.managePlugin',
  'skillsPage.detailScope',
  'skillsPage.detailPath',
  'capabilitiesPage.plugins.searchInstalled',
  'capabilitiesPage.plugins.searchStore',
  'capabilitiesPage.plugins.tabInstalled',
  'capabilitiesPage.plugins.tabStore',
  'capabilitiesPage.plugins.localInstallToggle',
  'evolutionPage.loopsTitle',
  'evolutionPage.loopsSubtitle',
  'evolutionPage.runDreamNow',
  'evolutionPage.runDistillNow',
  'evolutionPage.writeGateBanner',
  'evolutionPage.runLedgerTitle',
  'evolutionPage.criticTitle',
  'evolutionPage.criticMode.off',
  'evolutionPage.criticMode.shadow',
  'evolutionPage.criticMode.enforce',
  'evolutionPage.criticExplain.offTitle',
  'evolutionPage.criticExplain.shadowTitle',
  'evolutionPage.criticExplain.enforceTitle',
  'evolutionPage.nextDue.off',
  'evolutionPage.nextDue.due',
  'evolutionPage.nextDue.minutes',
  'evolutionPage.nextDue.hours',
  'evolutionPage.nextDue.days',
  'evolutionPage.skipReason.due',
  'evolutionPage.skipReason.disabled',
  'evolutionPage.skipReason.write_gate',
  'evolutionPage.skipReason.project_too_young',
  'evolutionPage.skipReason.too_recent',
  'evolutionPage.skipReason.spawn_gap',
  'evolutionPage.skipDetail.write_gate',
]

describe('zh/en locale parity for evolution and capabilities keys', () => {
  it('defines every required key with a non-empty string in both zh.json and en.json', () => {
    for (const key of REQUIRED_KEYS) {
      const zhVal = getByPath(zh as Record<string, any>, key)
      const enVal = getByPath(en as Record<string, any>, key)
      expect(typeof zhVal, `zh missing ${key}`).toBe('string')
      expect((zhVal as string).trim().length, `zh empty ${key}`).toBeGreaterThan(0)
      expect(typeof enVal, `en missing ${key}`).toBe('string')
      expect((enVal as string).trim().length, `en empty ${key}`).toBeGreaterThan(0)
    }
  })
})
