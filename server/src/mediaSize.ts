import type { MediaKind, MediaQuality, SizeRating, SizeSummary } from './types.ts'

/** Average GB per hour of video, by kind and quality. */
export type Rates = Record<MediaKind, { hd: number; uhd: number }>

/** Measured from the Operator's library in December 2026; used until there are enough files to average. */
export const STARTING_RATES: Rates = { tv: { hd: 1.46, uhd: 8.67 }, movie: { hd: 4.25, uhd: 11.01 } }
const MIN_FILES = 5

export interface FileFact {
  kind: MediaKind
  resolution: number
  bytes: number
  hours: number
}

export function ratesFrom(files: FileFact[]): Rates {
  const rate = (kind: MediaKind, resolution: number, fallback: number) => {
    const f = files.filter((x) => x.kind === kind && x.resolution === resolution && x.hours > 0.05 && x.bytes > 0)
    if (f.length < MIN_FILES) return fallback
    return f.reduce((a, x) => a + x.bytes, 0) / 1e9 / f.reduce((a, x) => a + x.hours, 0)
  }
  const kind = (k: MediaKind) => ({ hd: rate(k, 1080, STARTING_RATES[k].hd), uhd: rate(k, 2160, STARTING_RATES[k].uhd) })
  return { tv: kind('tv'), movie: kind('movie') }
}

/** "H:MM:SS" or "MM:SS", as Radarr and Sonarr report a file's length. */
export function runTimeHours(s: string | null | undefined): number {
  const p = (s ?? '').split(':').map(Number)
  if (p.length < 2 || p.some((x) => !Number.isFinite(x))) return 0
  return p.reduce((a, x) => a * 60 + x, 0) / 3600
}

export interface Length {
  kind: MediaKind
  /** The movie's runtime, or the show's typical episode length. */
  minutes: number | null
  aired: number
  unaired: number
  seasons: number
}

export function fmtGb(gb: number): string {
  if (gb >= 1000) return `${(gb / 1000).toFixed(1)} TB`
  return `${gb >= 10 ? Math.round(gb) : gb.toFixed(1)} GB`
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`

export function sizeSummary(l: Length, rates: Rates, freeGb: number | null, limits: { heavyPct: number; tooBigPct: number }): SizeSummary {
  const none = { detail: null, rating: null, gb1080: null, gb4k: null, confirm: [] }
  const later = l.unaired ? ` · +${l.unaired} still to air` : ''
  const episodes = l.kind === 'tv' ? `${count(l.seasons, 'season')} · ${count(l.aired, 'episode')}` : ''
  if (l.kind === 'tv' && !l.aired) return { headline: `${count(l.seasons, 'season')} · nothing aired yet${later}`, ...none }
  if (!l.minutes) return { headline: l.kind === 'tv' ? `${episodes} · length unknown${later}` : 'Length unknown', ...none }

  const hours = (l.minutes * (l.kind === 'tv' ? l.aired : 1)) / 60
  const headline =
    l.kind === 'tv'
      ? `${hours >= 10 ? Math.round(hours) : +hours.toFixed(1)} hours · ${episodes} · about ${l.minutes} min each${later}`
      : l.minutes < 60
        ? `${l.minutes} min`
        : `${Math.floor(l.minutes / 60)} h ${l.minutes % 60} min`

  const hd = hours * rates[l.kind].hd
  const uhd = hours * rates[l.kind].uhd
  const share = (gb: number) => (freeGb === null ? null : freeGb <= 0 ? Infinity : (100 * gb) / freeGb)
  const rate = (gb: number): SizeRating | null => {
    const s = share(gb)
    return s === null ? null : s > limits.tooBigPct ? 'Too big' : s >= limits.heavyPct ? 'Heavy' : 'Light'
  }
  // `Any` has no estimate of its own, so it follows the 1080p rating.
  const confirm: MediaQuality[] = [...(rate(hd) === 'Too big' ? (['1080p', 'any'] as const) : []), ...(rate(uhd) === 'Too big' ? (['4k'] as const) : [])]
  return {
    headline,
    detail: `about ${fmtGb(hd)} in 1080p${freeGb === null ? '' : `, ${fmtGb(Math.max(0, freeGb))} free`}`,
    rating: rate(hd),
    gb1080: fmtGb(hd),
    gb4k: fmtGb(uhd),
    confirm,
  }
}
