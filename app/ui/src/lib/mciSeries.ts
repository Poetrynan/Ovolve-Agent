/**
 * mciSeries.ts — 进化页 MCI 双曲线的几何与口径。
 *
 * 为什么单独成模块：曲线容易画得像，但**画对**有三个坑，全在几何里而不是在 JSX 里。
 *
 * 1. **两条曲线必须共享同一 Y 轴**。goal 常年在 0.42–0.48 徘徊，probe 常在
 *    0.71–0.80；各自归一化会让两条线看起来一模一样高，读者会得出"真实任务和
 *    离线探针能力相当"的错误结论。extent 因此取两组的并集。
 * 2. **timestamp 顺序不能信后端**。`get_mci_history` 用 `ORDER BY started_at ASC`
 *    取前缀求累积，但多 source 合并或列缺值时顺序可能乱；先把点排一次序。
 * 3. **单点不能画成空线**。只有一个采样点时 polyline 什么都不渲染，页面看起来像
 *    "没有数据"，实际是"只有一次采样"。单点复制成零长度线段，靠 linecap 显示圆点。
 */

export interface MciPoint {
  /** 0..1 区间为主；safety 扣分可能把它压到负数，不要 clamp（clamp 会抹掉事故）。 */
  mci: number
  timestamp: number
  sampleSize: number
}

export type MciSourceId = 'goal' | 'probe'

export interface MciSeriesSpec {
  id: MciSourceId
  /** 图例文案。两者语义不同，必须各自标明，不能合成一个"MCI"。 */
  label: string
  /** 这笔数据是什么：真实任务跑出来的，还是离线探针跑出来的。 */
  hint: string
}

export const MCI_SERIES_SPECS: ReadonlyArray<MciSeriesSpec> = [
  {
    id: 'goal',
    label: '真实任务',
    hint: '每次 goal 终态计入，反映你实际在用的事情做得怎么样',
  },
  {
    id: 'probe',
    label: '离线探针',
    hint: '固定题库的自检，排除任务难度波动，反映基线能力',
  },
]

const PAD_X = 6
const PAD_Y = 8

/**
 * 后端行 → 可绘制点。丢弃 mci/timestamp 非有限值的行：
 * 半个点画不出线，留在数组里只会让 x 坐标算成 NaN，整条 path 变成 "M NaN…"，
 * SVG 会静默什么都不画 —— 排查起来比直接丢点难十倍。
 */
export function to_points(rows: any[] | null | undefined): MciPoint[] {
  const out: MciPoint[] = []
  for (const r of rows || []) {
    const mci = Number(r?.mci)
    const ts = Number(r?.timestamp)
    if (!Number.isFinite(mci) || !Number.isFinite(ts)) continue
    out.push({ mci, timestamp: ts, sampleSize: Number(r?.sampleSize ?? 0) || 0 })
  }
  // 稳定排序：同 timestamp 保持后端顺序，避免每次渲染抖动。
  return out
    .map((p, i) => ({ p, i }))
    .sort((a, b) => a.p.timestamp - b.p.timestamp || a.i - b.i)
    .map(({ p }) => p)
}

/**
 * 两组点共用的 Y 值域。空集时退化为 [0,1]（MCI 的天然定义域），
 * 别返回 [0,0] —— 那会让 build_path 除零。
 */
export function shared_extent(groups: ReadonlyArray<MciPoint[]>): { min: number; max: number } {
  let min = Infinity
  let max = -Infinity
  for (const g of groups) {
    for (const p of g) {
      if (p.mci < min) min = p.mci
      if (p.mci > max) max = p.mci
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 0, max: 1 }
  if (max === min) {
    // 全平的曲线：上下各留 0.05 的呼吸位，否则线会贴在图框边上。
    return { min: min - 0.05, max: max + 0.05 }
  }
  return { min, max }
}

/**
 * 点集 → SVG path `d`。坐标用 viewBox 单位（调用方给宽高）。
 * 单点输出零长度线段，配合 stroke-linecap="round" 呈现为一个圆点。
 */
export function build_path(
  points: ReadonlyArray<MciPoint>,
  width: number,
  height: number,
  extent: { min: number; max: number },
): string {
  if (!points.length) return ''
  const innerW = Math.max(1, width - PAD_X * 2)
  const innerH = Math.max(1, height - PAD_Y * 2)
  const span = extent.max - extent.min || 1

  const xy = points.map((p, i) => {
    // 单点居中，多点首尾贴边 —— 否则单点会画在左上角，看起来像数据缺失。
    const x = points.length === 1
      ? PAD_X + innerW / 2
      : PAD_X + (i * innerW) / (points.length - 1)
    const norm = (p.mci - extent.min) / span
    const y = PAD_Y + innerH - Math.min(1, Math.max(0, norm)) * innerH
    return `${round2(x)},${round2(y)}`
  })

  if (xy.length === 1) return `M${xy[0]} L${xy[0]}`
  return 'M' + xy.join(' L')
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/** 最近一次采样相对第一次的变化量。点不足 2 个返回 null（不是 0 —— 0 会被读成"没变"）。 */
export function latest_delta(points: ReadonlyArray<MciPoint>): number | null {
  if (points.length < 2) return null
  return points[points.length - 1].mci - points[0].mci
}

/** 展示用：固定 3 位小数，保持两条曲线的读数精度一致。 */
export function format_mci(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return '—'
  return Number(v).toFixed(3)
}

/** 变化量展示：带符号，保留 3 位；null 显示 —。 */
export function format_delta(d: number | null): string {
  if (d === null || !Number.isFinite(d)) return '—'
  const sign = d > 0 ? '+' : d < 0 ? '' : '±'
  return `${sign}${d.toFixed(3)}`
}