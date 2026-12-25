import { useEffect, useRef } from 'react'
import uPlot from 'uplot'
import { STATUS_LABEL, type Status } from './api'

export function Lamp({ status, size }: { status: Status; size?: 'lg' }) {
  return <span className={`lamp ${status}${size ? ' ' + size : ''}`} role="img" aria-label={STATUS_LABEL[status]} />
}

export const PALETTE = ['#7fa7c9', '#e0b46c', '#b79ad6', '#6cc4c0', '#e58f8f', '#a8b58a', '#d9ded6', '#8e9a92']

export interface SeriesDef {
  label: string
  color: string
  fill?: boolean
  dash?: number[]
  width?: number
}

interface ChartProps {
  data: (number | null)[][] | uPlot.AlignedData
  series: SeriesDef[]
  height?: number
  unit?: string
  yRange?: [number, number]
  axes?: boolean
  thresholds?: { value: number; color: string }[]
  version?: number
  tight?: boolean
}

const AXIS = { stroke: '#8e9a92', grid: { stroke: '#18211d', width: 1 }, ticks: { stroke: '#26332e', width: 1, size: 4 }, font: '12px "Sentinel Digits", Oxygen, "Nimbus Sans", Arial, sans-serif' }

export function Chart({ data, series, height = 160, unit = '', yRange, axes = true, thresholds = [], version, tight }: ChartProps) {
  const host = useRef<HTMLDivElement>(null)
  const plot = useRef<uPlot | null>(null)
  // Read when drawing, as they can arrive after the chart is made.
  const limits = useRef(thresholds)

  useEffect(() => {
    const el = host.current!
    const opts: uPlot.Options = {
      width: el.clientWidth,
      height,
      legend: { show: false },
      cursor: { points: { size: 6 }, drag: { x: false, y: false } },
      padding: axes ? [8, 22, 0, 0] : [2, 0, 2, 0],
      scales: { x: { time: true }, y: yRange ? { range: yRange } : tight ? { range: (_u, min, max) => [min - 1.5, max + 1.5] } : { range: (_u, _min, max) => [0, max > 0 ? max * 1.15 : 1] } },
      axes: axes
        ? [
            { ...AXIS, space: 70 },
            { ...AXIS, size: 50, values: (_u, vals) => vals.map((v) => `${v === 0 ? 0 : Math.abs(v) < 1 ? +v.toPrecision(2) : +v.toFixed(1)}${unit}`) },
          ]
        : [{ show: false }, { show: false }],
      series: [
        {},
        ...series.map((sd) => ({
          label: sd.label,
          stroke: sd.color,
          width: sd.width ?? 1.5,
          dash: sd.dash,
          fill: sd.fill ? sd.color + '22' : undefined,
          points: { show: false },
        })),
      ],
      hooks: {
        draw: [
          (u: uPlot) => {
            const ctx = u.ctx
            for (const th of limits.current) {
              const y = u.valToPos(th.value, 'y', true)
              if (y < u.bbox.top || y > u.bbox.top + u.bbox.height) continue
              ctx.save()
              ctx.strokeStyle = th.color
              ctx.setLineDash([4, 4])
              ctx.lineWidth = 1
              ctx.beginPath()
              ctx.moveTo(u.bbox.left, y)
              ctx.lineTo(u.bbox.left + u.bbox.width, y)
              ctx.stroke()
              ctx.restore()
            }
          },
        ],
      },
    }
    plot.current = new uPlot(opts, data as uPlot.AlignedData, el)
    const ro = new ResizeObserver(() => plot.current?.setSize({ width: el.clientWidth, height }))
    ro.observe(el)
    return () => {
      ro.disconnect()
      plot.current?.destroy()
      plot.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [series.length, height, axes, unit])

  useEffect(() => {
    limits.current = thresholds
  })

  useEffect(() => {
    plot.current?.setData(data as uPlot.AlignedData)
  }, [data, version])

  return <div ref={host} style={{ width: '100%', minWidth: 0 }} />
}

export function Legend({ items }: { items: { label: string; color: string; value?: string }[] }) {
  return (
    <div className="chart-legend">
      {items.map((i) => (
        <span key={i.label}>
          <i style={{ background: i.color }} />
          {i.label}
          {i.value !== undefined && <b style={{ color: 'var(--ink)', marginLeft: 6, fontWeight: 600 }}>{i.value}</b>}
        </span>
      ))}
    </div>
  )
}

export function Spark({ values, version, color = '#7fa7c9', range }: { values: (number | null)[]; version: number; color?: string; range?: [number, number] }) {
  const t = values.map((_, i) => i)
  return <Chart data={[t, values]} series={[{ label: '', color }]} height={28} axes={false} yRange={range} tight={!range} version={version} />
}

export function tempClass(v: number | null, warn: number, crit: number) {
  if (v === null) return ''
  return v >= crit ? 'crit' : v >= warn ? 'warn' : ''
}
