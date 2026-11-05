// src/tests/toolTrace.test.ts
import { describe, it, expect } from 'vitest'
import {
  normalizeToolStatus,
  isLiveCall,
  isFailedCall,
  toEpochMs,
  getToolActionLabel,
  resolveToolDetail,
  lastReasoningLine,
  reasoningSeconds,
  formatWorkingDuration,
} from '@lib/toolTrace'
import type { ToolCall } from '@apptypes/index'

describe('toolTrace', () => {
  describe('normalizeToolStatus', () => {
    it('normalizes common aliases', () => {
      expect(normalizeToolStatus('in_progress')).toBe('running')
      expect(normalizeToolStatus('executing')).toBe('running')
      expect(normalizeToolStatus('success')).toBe('completed')
      expect(normalizeToolStatus('error')).toBe('failed')
      expect(normalizeToolStatus('awaiting_confirmation')).toBe('needs_confirmation')
      expect(normalizeToolStatus('unknown_weird_string')).toBe('running')
    })
  })

  describe('isLiveCall', () => {
    it('returns true when working and in-flight', () => {
      const call: ToolCall = {
        id: '1',
        toolName: 'read_file',
        args: {},
        status: 'running',
        timestamp: Date.now(),
      }
      expect(isLiveCall(call, true)).toBe(true)
      expect(isLiveCall(call, false)).toBe(false)
    })

    it('returns false when completed', () => {
      const call: ToolCall = {
        id: '1',
        toolName: 'read_file',
        args: {},
        status: 'completed',
        completedAt: Date.now(),
        timestamp: Date.now() - 1000,
      }
      expect(isLiveCall(call, true)).toBe(false)
    })
  })

  describe('isFailedCall', () => {
    it('identifies non-zero exit code as failed', () => {
      const call: ToolCall = {
        id: '1',
        toolName: 'run_command',
        args: {},
        status: 'completed',
        exitCode: 1,
        timestamp: Date.now(),
      }
      expect(isFailedCall(call)).toBe(true)
    })
  })

  describe('toEpochMs', () => {
    it('converts seconds to ms if < 100_000_000_000', () => {
      expect(toEpochMs(1700000000)).toBe(1700000000000)
      expect(toEpochMs(1700000000123)).toBe(1700000000123)
    })
  })

  describe('lastReasoningLine', () => {
    it('extracts the last non-empty line', () => {
      const text = 'First line\nSecond line\n\n   \n'
      expect(lastReasoningLine(text)).toBe('Second line')
      expect(lastReasoningLine('')).toBe('')
    })
  })

  describe('reasoningSeconds', () => {
    it('calculates rounded seconds floored at 1', () => {
      const start = 10000
      const end = 15400
      expect(reasoningSeconds(start, end, false)).toBe(5)
      expect(reasoningSeconds(start, 10200, false)).toBe(1)
      expect(reasoningSeconds(undefined, end, false)).toBe(null)
    })
  })

  describe('getToolActionLabel', () => {
    it('maps tool names to semantic action verbs', () => {
      expect(getToolActionLabel('read_file')).toBe('读取文件')
      expect(getToolActionLabel('write_to_file')).toBe('写入文件')
      expect(getToolActionLabel('find_by_name')).toBe('查找文件')
      expect(getToolActionLabel('grep_search')).toBe('搜索内容')
      expect(getToolActionLabel('run_command')).toBe('执行命令')
      expect(getToolActionLabel('web_search')).toBe('全网检索')
    })
  })

  describe('resolveToolDetail', () => {
    it('extracts filename from read file args', () => {
      const call: ToolCall = {
        id: 'c1',
        toolName: 'read_file',
        args: { AbsolutePath: 'd:/src/components/chat/ActivityFeed.tsx' },
        status: 'completed',
        timestamp: Date.now(),
      }
      expect(resolveToolDetail(call)).toEqual({
        type: 'chip',
        text: 'ActivityFeed.tsx',
      })
    })

    it('extracts first line of command', () => {
      const call: ToolCall = {
        id: 'c2',
        toolName: 'run_command',
        args: { CommandLine: 'git status\ngit diff' },
        status: 'completed',
        timestamp: Date.now(),
      }
      expect(resolveToolDetail(call)).toEqual({
        type: 'chip',
        text: 'git status',
      })
    })
  })

  describe('formatWorkingDuration', () => {
    it('formats milliseconds with tenths or minutes', () => {
      const mockT = (_key: string, _def: string, params?: { n: any }) => `${params?.n} 秒`
      expect(formatWorkingDuration(1200, mockT)).toBe('1.2 秒')
    })
  })
})
