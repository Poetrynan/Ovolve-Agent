import { describe, it, expect } from 'vitest'
import {
  groupRewindFiles,
  rewindReasonKey,
  shortRewindPath,
  type RewindFile,
} from '../components/chat/TurnRewindDialog'

describe('TurnRewindDialog helpers', () => {
  it('groups files into the three user-visible buckets', () => {
    const files: RewindFile[] = [
      { path: 'src/a.ts', action: 'restore', existsNow: true },
      { path: 'src/b.ts', action: 'delete', existsNow: true },
      { path: 'src/c.bin', action: 'skip', reason: 'tooLarge', existsNow: true },
      { path: 'src/d.ts', action: 'unsafe', reason: 'externalModified', existsNow: true },
      { path: 'src/e.ts', action: 'unchanged', existsNow: true },
    ]
    const grouped = groupRewindFiles(files)
    expect(grouped.restore.map((f) => f.path)).toEqual(['src/a.ts'])
    expect(grouped.remove.map((f) => f.path)).toEqual(['src/b.ts'])
    expect(grouped.skipped.map((f) => f.path)).toEqual(['src/c.bin'])
    expect(grouped.unsafe.map((f) => f.path)).toEqual(['src/d.ts'])
  })

  it('translates reason codes to locale keys', () => {
    expect(rewindReasonKey('tooLarge')).toBe('rewind.reasonTooLarge')
    expect(rewindReasonKey('directory')).toBe('rewind.reasonDirectory')
    expect(rewindReasonKey('noPostImage')).toBe('rewind.reasonNoPostImage')
    expect(rewindReasonKey('externalModified')).toBe('rewind.reasonExternalModified')
    expect(rewindReasonKey('unreadable')).toBe('rewind.reasonUnreadable')
    expect(rewindReasonKey('other')).toBe('rewind.reasonUnknown')
  })

  it('truncates long paths to their tail components', () => {
    expect(shortRewindPath('D:\\repo\\src\\components\\chat\\Dialog.tsx', 3)).toBe(
      '…\\components\\chat\\Dialog.tsx',
    )
    expect(shortRewindPath('src/a.ts', 3)).toBe('src\\a.ts')
  })
})
