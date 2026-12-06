import { describe, expect, it } from 'vitest'
import {
  countSkillsByScope,
  groupSkillsBySource,
  resolveSkillScope,
  type PluginLike,
  type SkillLike,
} from '@/lib/skillGrouping'

const PLUGINS: PluginLike[] = [
  { name: 'science-suite', skills: ['pubmed-search', 'chembl-lookup'] },
]

const SKILLS: SkillLike[] = [
  { name: 'code-review', description: 'Review PRs thoroughly', scope: 'project', status: 'imported' },
  { name: 'my-notes', description: 'Personal note organizer', scope: 'user', status: 'imported' },
  { name: 'archived-helper', description: 'Old helper', scope: 'user', status: 'disabled' },
  { name: 'pubmed-search', description: 'Query biomedical papers', status: 'imported', triggers: ['pubmed'] },
  { name: 'chembl-lookup', description: 'Compound database search', status: 'imported' },
  { name: 'home-inferred', description: 'Loaded from home dir', path: '/Users/dev/.agents/skills/home-inferred', status: 'imported' },
]

describe('skillGrouping', () => {
  it('resolves plugin ownership ahead of local scope and infers user scope from home paths', () => {
    expect(resolveSkillScope(SKILLS[3], PLUGINS[0])).toBe('plugin')
    expect(resolveSkillScope(SKILLS[0])).toBe('project')
    expect(resolveSkillScope(SKILLS[1])).toBe('user')
    expect(resolveSkillScope(SKILLS[5])).toBe('user')
  })

  it('counts skills accurately per scope', () => {
    expect(countSkillsByScope(SKILLS, PLUGINS)).toEqual({
      all: 6,
      user: 3,
      project: 1,
      plugin: 2,
    })
  })

  it('groups direct installed skills separately from plugin-bundled skills and orders enabled first', () => {
    const grouped = groupSkillsBySource(SKILLS, PLUGINS, { scope: 'all', query: '' })
    expect(grouped.totalVisible).toBe(6)
    expect(grouped.direct.map((x) => x.skill.name)).toEqual([
      'code-review',
      'home-inferred',
      'my-notes',
      'archived-helper',
    ])
    expect(grouped.pluginGroups).toHaveLength(1)
    expect(grouped.pluginGroups[0].pluginName).toBe('science-suite')
    expect(grouped.pluginGroups[0].skills.map((x) => x.skill.name)).toEqual([
      'chembl-lookup',
      'pubmed-search',
    ])
  })

  it('filters by scope and query including triggers and plugin names', () => {
    const userOnly = groupSkillsBySource(SKILLS, PLUGINS, { scope: 'user', query: '' })
    expect(userOnly.direct).toHaveLength(3)
    expect(userOnly.pluginGroups).toHaveLength(0)

    const byPluginName = groupSkillsBySource(SKILLS, PLUGINS, { scope: 'all', query: 'science-suite' })
    expect(byPluginName.direct).toHaveLength(0)
    expect(byPluginName.pluginGroups[0].skills).toHaveLength(2)

    const byTrigger = groupSkillsBySource(SKILLS, PLUGINS, { scope: 'plugin', query: 'pubmed' })
    expect(byTrigger.totalVisible).toBe(1)
    expect(byTrigger.pluginGroups[0].skills[0].skill.name).toBe('pubmed-search')
  })
})
