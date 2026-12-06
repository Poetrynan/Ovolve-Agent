/**
 * skillGrouping.ts — Pure scope filtering and source grouping for installed skills.
 *
 * Keeps direct installed skills (user vs project scope) distinct from
 * plugin-bundled skills so resource lists stay dense, scannable, and honest
 * about which entity owns each skill's lifecycle.
 */

export type SkillScopeFilter = 'all' | 'user' | 'project' | 'plugin'
export type ResolvedSkillScope = 'user' | 'project' | 'plugin'

export interface SkillLike {
  id?: string
  name: string
  title?: string
  description?: string
  version?: string
  declaredVersion?: string
  status?: string
  trust?: string
  category?: string
  path?: string
  scope?: string
  triggers?: string[]
  [key: string]: unknown
}

export interface PluginLike {
  name: string
  description?: string
  version?: string
  status?: string
  skills?: string[]
  [key: string]: unknown
}

export interface ScopedSkillItem<S extends SkillLike = SkillLike, P extends PluginLike = PluginLike> {
  skill: S
  scope: ResolvedSkillScope
  parentPlugin?: P
}

export interface PluginSkillGroup<S extends SkillLike = SkillLike, P extends PluginLike = PluginLike> {
  pluginName: string
  plugin?: P
  skills: Array<ScopedSkillItem<S, P>>
}

export interface SkillSourceGroups<S extends SkillLike = SkillLike, P extends PluginLike = PluginLike> {
  direct: Array<ScopedSkillItem<S, P>>
  pluginGroups: Array<PluginSkillGroup<S, P>>
  totalVisible: number
}

/** Resolve a skill's effective scope using parent plugin ownership first, then backend scope or path heuristic. */
export function resolveSkillScope(
  skill: SkillLike,
  parentPlugin?: PluginLike,
): ResolvedSkillScope {
  if (parentPlugin || skill.scope === 'plugin') return 'plugin'
  if (skill.scope === 'user') return 'user'
  if (skill.scope === 'project' || skill.scope === 'workspace') return 'project'
  const rawPath = String(skill.path || '').replaceAll('\\', '/').toLowerCase()
  if (
    rawPath.includes('/.ovolve/skills/') ||
    rawPath.includes('/.claude/skills/') ||
    /\/(users|home)\/[^/]+\/\.agents\/skills\//.test(rawPath)
  ) {
    return 'user'
  }
  return 'project'
}

export function findParentPlugin<P extends PluginLike>(
  skillName: string,
  plugins: readonly P[],
): P | undefined {
  return plugins.find((p) => Array.isArray(p.skills) && p.skills.includes(skillName))
}

export function countSkillsByScope<S extends SkillLike, P extends PluginLike>(
  skills: readonly S[],
  plugins: readonly P[],
): Record<SkillScopeFilter, number> {
  const counts: Record<SkillScopeFilter, number> = {
    all: skills.length,
    user: 0,
    project: 0,
    plugin: 0,
  }
  for (const skill of skills) {
    const scope = resolveSkillScope(skill, findParentPlugin(skill.name, plugins))
    counts[scope] += 1
  }
  return counts
}

function matchesQuery(skill: SkillLike, pluginName: string, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase()
  if (!q) return true
  if ((skill.name || '').toLowerCase().includes(q)) return true
  if ((skill.title || '').toLowerCase().includes(q)) return true
  if ((skill.description || '').toLowerCase().includes(q)) return true
  if ((skill.category || '').toLowerCase().includes(q)) return true
  if (pluginName && pluginName.toLowerCase().includes(q)) return true
  if (Array.isArray(skill.triggers) && skill.triggers.some((t) => String(t).toLowerCase().includes(q))) {
    return true
  }
  return false
}

function sortSkillItems<S extends SkillLike, P extends PluginLike>(
  items: Array<ScopedSkillItem<S, P>>,
): Array<ScopedSkillItem<S, P>> {
  return [...items].sort((a, b) => {
    const aEnabled = a.skill.status !== 'disabled' ? 0 : 1
    const bEnabled = b.skill.status !== 'disabled' ? 0 : 1
    if (aEnabled !== bEnabled) return aEnabled - bEnabled
    return a.skill.name.localeCompare(b.skill.name)
  })
}

/** Filter installed skills by scope + search query, then partition into direct vs plugin-bundled groups. */
export function groupSkillsBySource<S extends SkillLike, P extends PluginLike>(
  skills: readonly S[],
  plugins: readonly P[],
  opts: { scope: SkillScopeFilter; query: string },
): SkillSourceGroups<S, P> {
  const direct: Array<ScopedSkillItem<S, P>> = []
  const byPlugin = new Map<string, PluginSkillGroup<S, P>>()

  for (const skill of skills) {
    const parentPlugin = findParentPlugin(skill.name, plugins)
    const scope = resolveSkillScope(skill, parentPlugin)
    if (opts.scope !== 'all' && scope !== opts.scope) continue
    if (!matchesQuery(skill, parentPlugin?.name ?? '', opts.query)) continue

    const item: ScopedSkillItem<S, P> = { skill, scope, parentPlugin }
    if (scope === 'plugin') {
      const pName = parentPlugin?.name || 'plugin'
      let grp = byPlugin.get(pName)
      if (!grp) {
        grp = { pluginName: pName, plugin: parentPlugin, skills: [] }
        byPlugin.set(pName, grp)
      }
      grp.skills.push(item)
    } else {
      direct.push(item)
    }
  }

  const sortedDirect = sortSkillItems(direct)
  const pluginGroups = Array.from(byPlugin.values())
    .map((g) => ({ ...g, skills: sortSkillItems(g.skills) }))
    .sort((a, b) => a.pluginName.localeCompare(b.pluginName))

  const totalVisible =
    sortedDirect.length + pluginGroups.reduce((sum, g) => sum + g.skills.length, 0)

  return { direct: sortedDirect, pluginGroups, totalVisible }
}
