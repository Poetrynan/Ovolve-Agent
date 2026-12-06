// src/tests/tier1/test_evolution_mci_series.test.ts
//
// MCI 双曲线的几何。方案 §E6 要求"展示 MCI 两条曲线"，但画得出来 ≠ 画得对：
// goal 与 probe 的取值区间通常不重叠，各自归一化会让两条线看起来一样高，
// 读者会误判"真实任务已经追平离线探针"。这组用例把共享 Y 轴钉死。
import { describe, it, expect } from 'vitest'
import {
  to_points,
  shared_extent,
  build_path,
  latest_delta,
  format_mci,
  format_delta,
  MCI_SERIES_SPECS,
} from '@lib/mciSeries'

const W = 300
const H = 96

function row(mci: number, timestamp: number, sampleSize = 5) {
  return { mci, timestamp, sampleSize }
}

describe('to_points — 丢弃半成品点并稳定排序', () => {
  it('按 timestamp 升序，即使后端乱序返回', () => {
    const pts = to_points([row(0.3, 300), row(0.1, 100), row(0.2, 200)])
    expect(pts.map((p) => p.timestamp)).toEqual([100, 200, 300])
  })

  it('丢弃 mci 或 timestamp 非有限值的行（NaN 会让整条 path 变 NaN）', () => {
    const pts = to_points([row(NaN, 100), row(0.4, NaN), row(0.5, 200), null, {}])
    expect(pts).toHaveLength(1)
    expect(pts[0].mci).toBe(0.5)
  })

  it('空 / null 输入返回空数组而不是抛', () => {
    expect(to_points(null)).toEqual([])
    expect(to_points(undefined)).toEqual([])
    expect(to_points([])).toEqual([])
  })

  it('同 timestamp 保持原顺序（稳定排序，避免每帧抖动）', () => {
    const pts = to_points([row(0.11, 500), row(0.99, 500)])
    expect(pts[0].mci).toBe(0.11)
    expect(pts[1].mci).toBe(0.99)
  })

  it('负数 mci 保留（safety 扣分可能压到 0 以下，clamp 会抹掉事故）', () => {
    const pts = to_points([row(-0.02, 100)])
    expect(pts[0].mci).toBe(-0.02)
  })
})

describe('shared_extent — 两条曲线必须共用同一 Y 轴', () => {
  it('取两组并集，而不是各自归一化', () => {
    const goal = to_points([row(0.42, 1), row(0.48, 2)])
    const probe = to_points([row(0.71, 1), row(0.80, 2)])
    expect(shared_extent([goal, probe])).toEqual({ min: 0.42, max: 0.8 })
  })

  it('只给一组时就是该组的极值', () => {
    expect(shared_extent([to_points([row(0.2, 1), row(0.6, 2)])])).toEqual({ min: 0.2, max: 0.6 })
  })

  it('全空退化为 MCI 天然定义域 [0,1]，绝不返回 [0,0] 让下游除零', () => {
    expect(shared_extent([[], []])).toEqual({ min: 0, max: 1 })
  })

  it('完全平的值给上下各 0.05 呼吸位，不平贴图框边', () => {
    const flat = to_points([row(0.5, 1), row(0.5, 2)])
    expect(shared_extent([flat])).toEqual({ min: 0.45, max: 0.55 })
  })
})

describe('build_path — 坐标映射', () => {
  const extent = { min: 0, max: 1 }

  it('空点集返回空串（不是 "M" 这种非法 path）', () => {
    expect(build_path([], W, H, extent)).toBe('')
  })

  it('单点输出零长度线段，靠 linecap 显示为圆点而不是什么都不画', () => {
    const d = build_path(to_points([row(0.5, 1)]), W, H, extent)
    expect(d).toMatch(/^M[\d.]+,[\d.]+ L[\d.]+,[\d.]+$/)
    const [x1] = d.slice(1).split(' L')[0].split(',')
    const [x2] = d.split(' L')[1].split(',')
    expect(x1).toBe(x2) // 零长度
  })

  it('首点贴左内边距、末点贴右内边距', () => {
    const d = build_path(to_points([row(0.1, 1), row(0.9, 2)]), W, H, extent)
    const segs = d.replace(/^M/, '').split(' L')
    expect(Number(segs[0].split(',')[0])).toBe(6)          // PAD_X
    expect(Number(segs[1].split(',')[0])).toBe(W - 6)      // width - PAD_X
  })

  it('最大值画在上边距，最小值画在下边距（Y 向下，别画反）', () => {
    const d = build_path(to_points([row(0.0, 1), row(1.0, 2)]), W, H, extent)
    const segs = d.replace(/^M/, '').split(' L')
    const yLow = Number(segs[0].split(',')[1])   // mci=0
    const yHigh = Number(segs[1].split(',')[1])  // mci=1
    expect(yLow).toBe(H - 8)                     // PAD_Y 下边距
    expect(yHigh).toBe(8)                        // PAD_Y 上边距
    expect(yHigh).toBeLessThan(yLow)
  })

  it('中值落在垂直中点附近（对称性检查，抓偏移 bug）', () => {
    const d = build_path(to_points([row(0.5, 1)]), W, H, extent)
    const y = Number(d.split(',')[1].split(' ')[0])
    expect(y).toBeCloseTo(H / 2, 0)
  })
})

describe('latest_delta — 变化量', () => {
  it('不足两点返回 null（0 会被读成"没变化"）', () => {
    expect(latest_delta([])).toBeNull()
    expect(latest_delta(to_points([row(0.5, 1)]))).toBeNull()
  })

  it('末点减首点', () => {
    expect(latest_delta(to_points([row(0.40, 1), row(0.46, 2)]))).toBeCloseTo(0.06, 10)
  })
})

describe('format — 读数展示', () => {
  it('mci 固定三位小数', () => {
    expect(format_mci(0.123456)).toBe('0.123')
    expect(format_mci(0.5)).toBe('0.500')
  })

  it('非有限值显示破折号而不是 NaN', () => {
    expect(format_mci(NaN)).toBe('—')
    expect(format_mci(null)).toBe('—')
    expect(format_mci(undefined)).toBe('—')
  })

  it('delta 带符号，零变化显示 ±', () => {
    expect(format_delta(0.06)).toBe('+0.060')
    expect(format_delta(-0.02)).toBe('-0.020')
    expect(format_delta(0)).toBe('±0.000')
    expect(format_delta(null)).toBe('—')
  })
})

describe('MCI_SERIES_SPECS — 两条口径各自的语义必须写明', () => {
  it('恰好两条，且 hint 非空（不能只写"MCI"让人误以为是同一种东西）', () => {
    expect(MCI_SERIES_SPECS.map((s) => s.id)).toEqual(['goal', 'probe'])
    for (const s of MCI_SERIES_SPECS) {
      expect(s.label.length).toBeGreaterThan(0)
      expect(s.hint.length).toBeGreaterThan(0)
    }
  })
})