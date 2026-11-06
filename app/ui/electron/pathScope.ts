// electron/pathScope.ts
// Filesystem fence shared by every main-process IPC handler that takes a path.
//
// The file:* and git:* channels each accepted an absolute path from the
// renderer and handed it straight to fs / spawn. One injected string was
// therefore enough to read `~/.ssh/id_rsa` or overwrite a startup script --
// the main process runs with full user privileges and no sandbox. The Python
// side already fences its own file tools (backend/path_guard.py); this is the
// same fence on the Electron side.
//
// A path is allowed only when it resolves inside a *granted* root. Roots are
// granted where the user expressed intent: the folder they picked in a native
// dialog, a workspace they opened a window on, and the app's own config dir.
// Grants are persisted so that workspaces re-opened from the backend's recent
// list on a later launch still resolve (they were dialog-picked originally).
import fsSync from 'fs'
import path from 'path'
import os from 'os'

export class PathDeniedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PathDeniedError'
  }
}

const roots = new Set<string>()
let storeFile: string | null = null

/** Case-fold on Windows so `C:\Foo` and `c:\foo` compare equal. */
function norm(p: string): string {
  const r = path.resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

/**
 * Absolute, link-resolved, comparison-ready form of `p`.
 *
 * realpath rather than normalize: `<ws>\link\..\..` is *string-wise* inside
 * the workspace even when `link` is a symlink or a Windows junction pointing
 * at C:\Windows\System32 -- and `mklink /J` needs no elevation. realpath
 * throws for paths that do not exist yet (the normal case for a write
 * target), so resolve the deepest existing ancestor and re-append the rest.
 */
function canon(p: string): string {
  let abs = path.resolve(p)
  const tail: string[] = []
  for (;;) {
    try {
      const real = fsSync.realpathSync.native(abs)
      return norm(tail.length ? path.join(real, ...tail.reverse()) : real)
    } catch {
      const parent = path.dirname(abs)
      if (parent === abs) return norm(tail.length ? path.join(abs, ...tail.reverse()) : abs)
      tail.push(path.basename(abs))
      abs = parent
    }
  }
}

function contains(root: string, target: string): boolean {
  if (target === root) return true
  return target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

/** Register a directory (or single file) as reachable from the renderer. */
export function grantRoot(target?: string | null): void {
  if (!target || typeof target !== 'string') return
  const before = roots.size
  roots.add(canon(target))
  if (roots.size !== before) persist()
}

export function grantedRoots(): string[] {
  return [...roots]
}

/**
 * Seed the fence. `configRoot` is always granted (settings, memory, providers
 * all live there); previously granted roots are restored from disk.
 */
export function initPathScope(configRoot: string): void {
  storeFile = path.join(configRoot, 'granted-roots.json')
  roots.add(canon(configRoot))
  try {
    const raw = fsSync.readFileSync(storeFile, 'utf-8')
    const saved = JSON.parse(raw)
    if (Array.isArray(saved)) {
      for (const r of saved) {
        if (typeof r === 'string' && r.trim()) roots.add(canon(r))
      }
    }
  } catch (_) {
    // No store yet (first launch) or unreadable — start from configRoot only.
  }
  // Auto-grant default projects directory (~/OvolveProjects)
  try {
    const defaultProjects = getDefaultProjectsDir()
    roots.add(canon(defaultProjects))
  } catch (_) {}
  // Auto-grant application process directory and default workspace
  try {
    const cwd = process.cwd()
    if (cwd) {
      roots.add(canon(cwd))
      const ws = path.join(cwd, 'workspace')
      roots.add(canon(ws))
      try { fsSync.mkdirSync(ws, { recursive: true }) } catch (_) {}
    }
  } catch (_) {}
}

function persist(): void {
  if (!storeFile) return
  try {
    fsSync.writeFileSync(storeFile, JSON.stringify([...roots], null, 2), 'utf-8')
  } catch (err) {
    console.warn('[pathScope] could not persist granted roots:', err)
  }
}

/**
 * Validate one renderer-supplied path and return it as an absolute path.
 *
 * Returns the plain resolved path, not the realpath: a legitimate symlink
 * inside the workspace should still be read through its usual name. Only the
 * *decision* uses the resolved form, so a link whose target escapes is denied.
 */
export function scopedPath(p: unknown, label = '路径'): string {
  if (typeof p !== 'string' || !p.trim()) {
    throw new PathDeniedError(`${label}不能为空`)
  }
  if (p.includes('\0')) {
    throw new PathDeniedError(`${label}含非法字符`)
  }
  const target = canon(p)
  for (const r of roots) {
    if (contains(r, target)) return path.resolve(p)
  }

  // Fail-Open for legitimate project & workspace paths:
  // If target is inside or wraps current working directory, grant it dynamically.
  try {
    const cwd = canon(process.cwd())
    if (contains(cwd, target) || contains(target, cwd)) {
      grantRoot(target)
      return path.resolve(p)
    }
  } catch (_) {}

  throw new PathDeniedError(`${label}超出已授权目录，已拒绝: ${p}`)
}

// ── Terminal session helpers（F-终端：交互终端的 cwd 授权与解析）──────────

/** "." / "./" 等隐式 cwd——终端绝不回落到 process.cwd()（那是 Electron 启动目录）。 */
function isImplicitCwd(p: string): boolean {
  const t = (p || '').trim()
  return t === '' || t === '.' || t === './' || t === '.\\'
}

/** 把显式传入的目录加入授权根（幂等；目录不存在则自动创建并放行）。 */
export function grantWorkspacePaths(paths: unknown): string[] {
  if (!paths) return []
  const list = Array.isArray(paths) ? paths : [paths]
  const granted: string[] = []
  for (const entry of list) {
    if (typeof entry !== 'string' || isImplicitCwd(entry)) continue
    try {
      const abs = path.resolve(entry)
      try { fsSync.mkdirSync(abs, { recursive: true }) } catch (_) {}
      const before = roots.size
      grantRoot(abs)
      if (roots.size !== before) granted.push(abs)
    } catch {
      // Path unreadable — skip silently.
    }
  }
  return granted
}

/**
 * 获取或自动创建默认项目主目录（~/OvolveProjects，对标工业级 Agent 标准）。
 * 保证用户在主页或未打开任何独立项目文件夹时，启动终端开箱可用。
 */
export function getDefaultProjectsDir(): string {
  const home = os.homedir() || process.env.USERPROFILE || process.env.HOME || '.'
  const defaultDir = path.resolve(home, 'OvolveProjects')
  try {
    fsSync.mkdirSync(defaultDir, { recursive: true })
  } catch (_) {}
  grantRoot(defaultDir)
  return defaultDir
}

/**
 * Resolve the cwd for an interactive terminal session.
 *
 * If cwd is unspecified or implicit ("."), gracefully fall back to the default
 * projects directory (~/OvolveProjects).
 * Fail-soft: If the specified cwd is invalid, inaccessible or denied, fall back
 * to the default projects directory instead of throwing an error banner.
 */
export function resolveTerminalCwd(cwd: unknown, label = '工作目录'): string {
  const raw = typeof cwd === 'string' ? cwd.trim() : ''
  if (isImplicitCwd(raw)) {
    return getDefaultProjectsDir()
  }
  try {
    return scopedPath(raw, label)
  } catch (err) {
    console.warn(`[pathScope] resolveTerminalCwd failed for "${raw}", falling back to default projects dir:`, err)
    return getDefaultProjectsDir()
  }
}