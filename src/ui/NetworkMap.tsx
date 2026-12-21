import { useEffect, useRef, useState } from 'react'
import { useStore, type NetworkParam } from '../state/store'
import { cycleString } from '../data/wyoming'
import { G, tipHandlers } from './Tip'
import land from '../assets/land110.json'

/** NETWORK view: every radiosonde station in one cycle, colored by a derived
 *  parameter computed server-side with the same physics as the browser. */

interface NetStation {
  id: string
  name: string
  lat: number
  lon: number
  src: string
  n: number
  top: number
  [k: string]: string | number | null
}

interface NetResult {
  cycle: string
  generatedAt: string
  count: number
  partial?: boolean
  stations: NetStation[]
}

interface Building {
  status: string
  done?: number
  total?: number
}

type Ramp = [number, [number, number, number]][]

interface ParamDef {
  key: NetworkParam
  label: string
  unit: string
  ramp: Ramp
  tip: string
}

const SEQ_WARM: (a: number, b: number) => Ramp = (a, b) => [
  [a, [18, 26, 42]],
  [a + (b - a) * 0.33, [50, 110, 160]],
  [a + (b - a) * 0.66, [235, 170, 60]],
  [b, [255, 80, 70]],
]
const SEQ_MOIST: (a: number, b: number) => Ramp = (a, b) => [
  [a, [30, 32, 40]],
  [a + (b - a) * 0.5, [40, 140, 130]],
  [b, [90, 230, 190]],
]
const DIVERGE_T: (a: number, b: number) => Ramp = (a, b) => [
  [a, [70, 110, 220]],
  [(a + b) / 2, [200, 205, 215]],
  [b, [240, 80, 60]],
]

export const NET_PARAMS: ParamDef[] = [
  { key: 'mucape', label: 'MUCAPE', unit: 'J/kg', ramp: SEQ_WARM(0, 3000), tip: G.mucape },
  { key: 'mlcape', label: 'MLCAPE', unit: 'J/kg', ramp: SEQ_WARM(0, 2500), tip: G.mlcape },
  { key: 'mucin', label: 'MUCIN', unit: 'J/kg', ramp: [[-200, [70, 110, 220]], [0, [200, 205, 215]]], tip: G.mucin },
  { key: 'pw', label: 'PW', unit: 'mm', ramp: SEQ_MOIST(0, 60), tip: G.pw },
  { key: 'k', label: 'K', unit: '', ramp: SEQ_WARM(0, 40), tip: G.k },
  { key: 'tt', label: 'TOTALS', unit: '', ramp: SEQ_WARM(30, 60), tip: G.tt },
  { key: 'li', label: 'LI', unit: '°C', ramp: DIVERGE_T(-8, 8), tip: G.li },
  { key: 'fzl', label: 'FZL', unit: 'm', ramp: SEQ_MOIST(0, 5500), tip: G.fzl },
  { key: 'lr75', label: 'Γ700-500', unit: '°C/km', ramp: SEQ_WARM(4, 9), tip: G.lr75 },
  { key: 'shr6', label: 'SHR6', unit: 'kt', ramp: SEQ_WARM(0, 70), tip: G.shr6 },
  { key: 'srh3', label: 'SRH3', unit: 'm²/s²', ramp: SEQ_WARM(0, 500), tip: G.srh3 },
  { key: 't500', label: 'T500', unit: '°C', ramp: DIVERGE_T(-40, -4), tip: G.t500 },
  { key: 't2', label: 'T SFC', unit: '°C', ramp: DIVERGE_T(-40, 40), tip: G.t2 },
]

function rampColor(ramp: Ramp, v: number): string {
  if (v <= ramp[0][0]) return `rgb(${ramp[0][1].join(',')})`
  for (let i = 0; i < ramp.length - 1; i++) {
    const [v0, c0] = ramp[i]
    const [v1, c1] = ramp[i + 1]
    if (v <= v1) {
      const f = (v - v0) / (v1 - v0)
      return `rgb(${c0.map((c, k) => Math.round(c + f * (c1[k] - c))).join(',')})`
    }
  }
  return `rgb(${ramp[ramp.length - 1][1].join(',')})`
}

type Ring = [number, number][]
function landRings(): Ring[] {
  const rings: Ring[] = []
  for (const f of (land as any).features) {
    const g = f.geometry
    if (g.type === 'Polygon') rings.push(g.coordinates[0])
    else if (g.type === 'MultiPolygon') for (const p of g.coordinates) rings.push(p[0])
  }
  return rings
}
const RINGS = landRings()

/** per-cycle fetch cache with polling support */
const netCache = new Map<string, NetResult>()

export function NetworkMap() {
  const wrapRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const cycle = useStore((s) => s.cycle)
  const param = useStore((s) => s.networkParam)
  const setParam = useStore((s) => s.setNetworkParam)
  const selectStation = useStore((s) => s.selectStation)
  const setStageView = useStore((s) => s.setStageView)
  const selected = useStore((s) => s.selected)

  const [size, setSize] = useState({ w: 0, h: 0 })
  const [view, setView] = useState({ lon: 10, lat: 25, scale: 3.4 })
  const [result, setResult] = useState<NetResult | null>(null)
  const [building, setBuilding] = useState<Building | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [hoverSt, setHoverSt] = useState<NetStation | null>(null)
  const drag = useRef<{ x: number; y: number; lon: number; lat: number; moved: boolean } | null>(null)

  const cycleKey = cycleString(cycle)

  // fetch + poll while the server aggregates
  useEffect(() => {
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null
    setResult(netCache.get(cycleKey) ?? null)
    setBuilding(null)
    setError(null)
    if (netCache.has(cycleKey)) return

    const poll = async () => {
      try {
        const res = await fetch(`/api/network?cycle=${encodeURIComponent(cycleKey)}`)
        const json = await res.json()
        if (!alive) return
        if (!res.ok) {
          setError(json.error ?? `HTTP ${res.status}`)
          return
        }
        if (json.stations) {
          // partial aggregates (upstream was refusing bursts) are shown but
          // not cached, so a later visit picks up the complete rebuild
          if (!json.partial) netCache.set(cycleKey, json)
          setResult(json)
          setBuilding(null)
          return
        }
        setBuilding(json)
        timer = setTimeout(poll, 4000)
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e))
      }
    }
    void poll()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [cycleKey])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const ro = new ResizeObserver((es) => {
      const r = es[0].contentRect
      setSize({ w: r.width, h: r.height })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const def = NET_PARAMS.find((p) => p.key === param) ?? NET_PARAMS[0]

  const proj = (lon: number, lat: number) => ({
    x: size.w / 2 + (lon - view.lon) * view.scale,
    y: size.h / 2 - (lat - view.lat) * view.scale * 1.25,
  })
  const unproj = (x: number, y: number) => ({
    lon: view.lon + (x - size.w / 2) / view.scale,
    lat: view.lat - (y - size.h / 2) / (view.scale * 1.25),
  })

  // draw
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || size.w === 0) return
    const dpr = window.devicePixelRatio || 1
    canvas.width = Math.round(size.w * dpr)
    canvas.height = Math.round(size.h * dpr)
    canvas.style.width = `${size.w}px`
    canvas.style.height = `${size.h}px`
    const ctx = canvas.getContext('2d')!
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = '#07090c'
    ctx.fillRect(0, 0, size.w, size.h)

    ctx.fillStyle = '#10151d'
    ctx.strokeStyle = '#1e2836'
    ctx.lineWidth = 0.8
    for (const ring of RINGS) {
      ctx.beginPath()
      let first = true
      for (const [lon, lat] of ring) {
        const { x, y } = proj(lon, lat)
        if (first) {
          ctx.moveTo(x, y)
          first = false
        } else ctx.lineTo(x, y)
      }
      ctx.closePath()
      ctx.fill()
      ctx.stroke()
    }

    // graticule
    ctx.strokeStyle = 'rgba(30, 37, 50, 0.5)'
    for (let lat = -60; lat <= 60; lat += 30) {
      const a = proj(-180, lat)
      const b = proj(180, lat)
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(b.x, b.y)
      ctx.stroke()
    }

    if (result) {
      const rMark = Math.max(3, Math.min(6, view.scale * 1.1))
      for (const st of result.stations) {
        const { x, y } = proj(st.lon, st.lat)
        if (x < -8 || x > size.w + 8 || y < -8 || y > size.h + 8) continue
        const v = st[def.key]
        ctx.beginPath()
        ctx.arc(x, y, rMark, 0, Math.PI * 2)
        if (typeof v === 'number' && Number.isFinite(v)) {
          ctx.fillStyle = rampColor(def.ramp, v)
          ctx.fill()
          // light hairline so bottom-of-ramp values stay visible on the stage
          ctx.strokeStyle = 'rgba(147, 161, 181, 0.55)'
          ctx.lineWidth = 0.8
          ctx.stroke()
        } else {
          ctx.strokeStyle = 'rgba(147, 161, 181, 0.35)'
          ctx.lineWidth = 1
          ctx.stroke()
        }
        if (selected?.stationid === st.id || hoverSt?.id === st.id) {
          ctx.beginPath()
          ctx.arc(x, y, rMark + 3.5, 0, Math.PI * 2)
          ctx.strokeStyle = hoverSt?.id === st.id ? '#eef3fa' : '#48d6ff'
          ctx.lineWidth = 1.4
          ctx.stroke()
        }
      }
    }
  }, [size, view, result, def, hoverSt, selected])

  const nearest = (mx: number, my: number): NetStation | null => {
    if (!result) return null
    let best: NetStation | null = null
    let bd = 144
    for (const st of result.stations) {
      const { x, y } = proj(st.lon, st.lat)
      const d = (x - mx) ** 2 + (y - my) ** 2
      if (d < bd) {
        bd = d
        best = st
      }
    }
    return best
  }

  const fmtVal = (st: NetStation, p: ParamDef) => {
    const v = st[p.key]
    return typeof v === 'number' && Number.isFinite(v) ? `${v}${p.unit ? ' ' + p.unit : ''}` : '—'
  }

  return (
    <div ref={wrapRef} className="netmap-wrap">
      <canvas
        ref={canvasRef}
        className="skewt-canvas"
        style={{ cursor: 'crosshair' }}
        onWheel={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          const mx = e.clientX - rect.left
          const my = e.clientY - rect.top
          const before = unproj(mx, my)
          const ns = Math.min(60, Math.max(1.6, view.scale * Math.exp(-e.deltaY * 0.0015)))
          setView({
            lon: before.lon - (mx - size.w / 2) / ns,
            lat: before.lat + (my - size.h / 2) / (ns * 1.25),
            scale: ns,
          })
        }}
        onMouseDown={(e) => {
          drag.current = { x: e.clientX, y: e.clientY, lon: view.lon, lat: view.lat, moved: false }
        }}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect()
          if (drag.current) {
            const dx = e.clientX - drag.current.x
            const dy = e.clientY - drag.current.y
            if (Math.abs(dx) + Math.abs(dy) > 4) drag.current.moved = true
            setView((v) => ({
              ...v,
              lon: drag.current!.lon - dx / v.scale,
              lat: drag.current!.lat + dy / (v.scale * 1.25),
            }))
          } else {
            setHoverSt(nearest(e.clientX - rect.left, e.clientY - rect.top))
          }
        }}
        onMouseUp={(e) => {
          const wasDrag = drag.current?.moved
          drag.current = null
          if (wasDrag) return
          const rect = e.currentTarget.getBoundingClientRect()
          const st = nearest(e.clientX - rect.left, e.clientY - rect.top)
          if (st) {
            void selectStation({ stationid: st.id, name: st.name, lat: st.lat, lon: st.lon, src: st.src })
            setStageView('skewt')
          }
        }}
        onMouseLeave={() => {
          drag.current = null
          setHoverSt(null)
        }}
      />

      <div className="netmap-params">
        {NET_PARAMS.map((p) => (
          <button
            key={p.key}
            className="seg-btn"
            data-active={param === p.key}
            onClick={() => setParam(p.key)}
            {...tipHandlers(p.tip)}
          >
            {p.label}
          </button>
        ))}
      </div>

      <div className="netmap-legend">
        <div className="netmap-legend-bar">
          {Array.from({ length: 60 }, (_, i) => {
            const lo = def.ramp[0][0]
            const hi = def.ramp[def.ramp.length - 1][0]
            return (
              <span
                key={i}
                style={{ background: rampColor(def.ramp, lo + ((hi - lo) * i) / 59) }}
              />
            )
          })}
        </div>
        <div className="netmap-legend-labels mono">
          <span>{def.ramp[0][0]}</span>
          <span>{def.label}{def.unit ? ` (${def.unit})` : ''}</span>
          <span>{def.ramp[def.ramp.length - 1][0]}</span>
        </div>
      </div>

      {result && (
        <div className="netmap-status mono">
          {result.count} stations{result.partial ? ' (partial — rebuilding later)' : ''} · {cycleKey.replace(':00:00', 'Z')} · click a station for its sounding
        </div>
      )}

      {building && (
        <div className="stage-empty">
          <div className="stage-empty-title">AGGREGATING NETWORK</div>
          <div className="stage-empty-sub mono">
            {building.total
              ? `${building.done}/${building.total} stations analyzed`
              : building.status === 'queued-behind-another-cycle'
                ? 'waiting for another cycle to finish…'
                : 'starting…'}
          </div>
        </div>
      )}
      {error && !result && (
        <div className="stage-empty">
          <div className="stage-empty-title">NETWORK VIEW UNAVAILABLE</div>
          <div className="stage-empty-sub">{error}</div>
        </div>
      )}

      {hoverSt && (
        <div className="netmap-tip">
          <div className="netmap-tip-head">
            <span className="mono">{hoverSt.id}</span> {hoverSt.name || '(unnamed)'}
          </div>
          <div className="netmap-tip-grid mono">
            {NET_PARAMS.slice(0, 8).map((p) => (
              <span key={p.key} data-active={p.key === param}>
                {p.label} {fmtVal(hoverSt, p)}
              </span>
            ))}
            <span>{hoverSt.n} lvls · top {hoverSt.top} km{typeof hoverSt.ptype === 'string' ? ` · ${hoverSt.ptype}` : ''}</span>
          </div>
        </div>
      )}
    </div>
  )
}
