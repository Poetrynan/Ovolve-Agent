import { describe, expect, it } from 'vitest'
import { SETTINGS_NAV_GROUPS } from '@lib/settingsNavGroups'

describe('SETTINGS_NAV_GROUPS agent cluster', () => {
  it('clusters skills, plugins, and evolution under Agent with external hrefs', () => {
    const agent = SETTINGS_NAV_GROUPS.find((g) => g.labelKey === 'settingsPage.groups.agent')
    expect(agent).toBeTruthy()
    const ids = agent!.items.map((i) => i.id)
    expect(ids[0]).toBe('personalization')
    expect(ids).toContain('memory')
    expect(ids).toContain('skills')
    expect(ids).toContain('plugins')
    expect(ids).toContain('evolution')
    expect(agent!.items.find((i) => i.id === 'skills')?.href).toBe('/capabilities/skills')
    expect(agent!.items.find((i) => i.id === 'plugins')?.href).toBe('/capabilities/plugins')
    expect(agent!.items.find((i) => i.id === 'evolution')?.href).toBe('/evolution')
  })
})
