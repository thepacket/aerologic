/** Server-side aggregation entry point.
 *
 *  Bundled by esbuild into server/aggregate.gen.mjs so the dependency-free
 *  Node server can run the same physics the browser uses. One call per
 *  station sounding: parse the archive CSV, run the full analysis, return a
 *  compact row of derived parameters for the network map. */
import { parseWyomingCSV } from '../data/wyoming'
import { analyzeSounding } from '../met/indices'
import { interpProfile } from '../met/parcel'
import { MS2KT } from '../met/kinematics'

export interface NetworkStation {
  id: string
  name: string
  lat: number
  lon: number
  src: string
  /** level count and top height km, as data-quality hints */
  n: number
  top: number
  mucape: number
  mlcape: number
  mucin: number
  pw: number
  k: number
  tt: number
  li: number
  /** freezing level m AGL */
  fzl: number
  lr75: number
  /** 0–6 km bulk shear, kt */
  shr6: number
  srh3: number
  t500: number
  /** surface temperature / dewpoint °C */
  t2: number
  td2: number
  ptype: string
}

const r = (v: number, d = 0): number => {
  if (!Number.isFinite(v)) return NaN
  const f = 10 ** d
  return Math.round(v * f) / f
}

export function computeStationParams(
  csv: string,
  station: { stationid: string; name: string; lat: number; lon: number; src: string },
  cycle: string,
): NetworkStation | null {
  try {
    const snd = parseWyomingCSV(csv, station, cycle, station.src || '')
    const a = analyzeSounding(snd)
    if (!a) return null
    const top = snd.levels[snd.levels.length - 1]
    return {
      id: station.stationid,
      name: station.name?.trim() ?? '',
      lat: r(station.lat, 2),
      lon: r(station.lon, 2),
      src: station.src,
      n: snd.levels.length,
      top: r(top.z / 1000, 1),
      mucape: r(a.mu.cape),
      mlcape: r(a.ml.cape),
      mucin: r(a.mu.cin),
      pw: r(a.pw, 1),
      k: r(a.k),
      tt: r(a.totalTotals),
      li: r(a.sb.li, 1),
      fzl: r(a.freezingLevelZ),
      lr75: r(a.lapse700500, 1),
      shr6: r(a.shear6 * MS2KT),
      srh3: r(a.srh3),
      t500: r(interpProfile(a.prof, 't', 500), 1),
      t2: r(a.prof.t[0], 1),
      td2: r(a.prof.td[0], 1),
      ptype: a.winter.ptype,
    }
  } catch {
    return null
  }
}
