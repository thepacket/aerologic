// Minimal dependency-free server: proxies the University of Wyoming upper-air
// archive (which sends no CORS headers), serves the built SPA, and runs the
// per-cycle network aggregation (all stations → derived parameters).
import http from 'node:http'
import https from 'node:https'
import { gzipSync } from 'node:zlib'
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const PORT = process.env.PORT ?? 8642
const DIST = fileURLToPath(new URL('../dist', import.meta.url))
/** aggregates persist here so deploys/restarts never re-crawl the archive */
const DATA_DIR = process.env.DATA_DIR ?? fileURLToPath(new URL('../data', import.meta.url))

const argv = process.argv.slice(2)
const argNum = (name) => {
  const a = argv.find((x) => x.startsWith(`--${name}=`))
  return a ? Number(a.split('=')[1]) : NaN
}
/** cap stations per aggregation run (local testing / politeness testing) */
const AGG_LIMIT = Number.isFinite(argNum('agg-limit')) ? argNum('agg-limit') : Infinity
const AGG_DISABLE = argv.includes('--agg-disable')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
}

// ─── byte-budgeted LRU cache ────────────────────────────────────────────────
// Completed soundings are immutable; station lists for past cycles are
// effectively immutable too. Recent cycles get a short TTL since late
// reports keep trickling in for a few hours. Map iteration order is used as
// the LRU order (get() re-inserts).
const cache = new Map()
const CACHE_BUDGET = 96 * 1024 * 1024
let cacheBytes = 0

function cacheGet(key) {
  const e = cache.get(key)
  if (!e) return undefined
  cache.delete(key)
  cache.set(key, e) // refresh recency
  return e
}

function cacheSet(key, entry) {
  const old = cache.get(key)
  if (old) {
    cacheBytes -= old.body.length
    cache.delete(key)
  }
  cache.set(key, entry)
  cacheBytes += entry.body.length
  while (cacheBytes > CACHE_BUDGET && cache.size > 1) {
    const oldestKey = cache.keys().next().value
    const evicted = cache.get(oldestKey)
    cache.delete(oldestKey)
    cacheBytes -= evicted.body.length
  }
}

function cacheTTL(datetimeParam) {
  if (!datetimeParam) return 5 * 60 * 1000
  const t = Date.parse(datetimeParam.replace(' ', 'T') + 'Z')
  if (Number.isNaN(t)) return 5 * 60 * 1000
  const ageH = (Date.now() - t) / 3.6e6
  return ageH > 12 ? 7 * 24 * 3.6e6 : 10 * 60 * 1000
}

// ─── polite upstream queue ──────────────────────────────────────────────────
// All traffic to the archive funnels through one scheduler: at most
// UPSTREAM_CONCURRENCY sockets, and user-facing requests always preempt
// aggregation work so a background job never makes a visitor wait.
const UPSTREAM_CONCURRENCY = 4
const queues = { high: [], low: [] }
let upstreamActive = 0

function pumpQueue() {
  while (upstreamActive < UPSTREAM_CONCURRENCY) {
    const next = queues.high.shift() ?? queues.low.shift()
    if (!next) return
    upstreamActive++
    rawFetch(next.url)
      .then(next.resolve, next.reject)
      .finally(() => {
        upstreamActive--
        pumpQueue()
      })
  }
}

function queuedFetch(url, priority = 'high') {
  return new Promise((resolve, reject) => {
    queues[priority].push({ url, resolve, reject })
    pumpQueue()
  })
}

function rawFetch(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: { 'User-Agent': 'aerologic.fly.dev (radiosonde viewer; cached + rate-limited)' },
        timeout: 150000,
      },
      (res) => {
        if (res.statusCode >= 300) {
          res.resume()
          reject(new Error(`upstream ${res.statusCode}`))
          return
        }
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve(Buffer.concat(chunks)))
        res.on('error', reject)
      },
    )
    req.on('timeout', () => req.destroy(new Error('upstream timeout')))
    req.on('error', reject)
  })
}

/** In-flight fetches so concurrent requests for one URL share a round-trip. */
const inflight = new Map()

function fetchAndCache(upstream, type, datetimeParam, priority = 'high') {
  let p = inflight.get(upstream)
  if (!p) {
    p = queuedFetch(upstream, priority)
      .then((body) => {
        cacheSet(upstream, { body, type, expires: Date.now() + cacheTTL(datetimeParam) })
        return body
      })
      .finally(() => inflight.delete(upstream))
    inflight.set(upstream, p)
  }
  return p
}

async function handleWyoming(req, res, url) {
  // /api/wyo/sounding?...  →  https://weather.uwyo.edu/wsgi/sounding?...
  // /api/wyo/stations?...  →  https://weather.uwyo.edu/wsgi/sounding_json?...
  const path = url.pathname === '/api/wyo/stations' ? 'sounding_json' : 'sounding'
  const upstream = `https://weather.uwyo.edu/wsgi/${path}?${url.searchParams.toString()}`
  const type = path === 'sounding_json' ? 'application/json' : 'text/plain; charset=utf-8'
  const datetimeParam = url.searchParams.get('datetime')

  const hit = cacheGet(upstream)
  if (hit) {
    if (hit.expires <= Date.now()) {
      // stale-while-revalidate: answer immediately, refresh in background
      fetchAndCache(upstream, type, datetimeParam).catch(() => {})
    }
    res.writeHead(200, { 'Content-Type': hit.type, 'X-Cache': hit.expires > Date.now() ? 'hit' : 'stale' })
    res.end(hit.body)
    return
  }
  try {
    const body = await fetchAndCache(upstream, type, datetimeParam)
    res.writeHead(200, { 'Content-Type': type, 'X-Cache': 'miss' })
    res.end(body)
  } catch (err) {
    res.writeHead(502, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: String(err.message ?? err) }))
  }
}

// ─── cache warming ──────────────────────────────────────────────────────────
const DEFAULT_STATION = '71722'

function cycleStr(d) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:00:00`
}

function wallCycle() {
  const d = new Date()
  d.setUTCMinutes(0, 0, 0)
  d.setUTCHours(d.getUTCHours() >= 12 ? 12 : 0)
  return d
}

function effectiveCycle() {
  const d = wallCycle()
  if (Date.now() - d.getTime() < 75 * 60 * 1000) d.setUTCHours(d.getUTCHours() - 12)
  return d
}

function warmOne(path, params, datetimeParam, type) {
  // serialize exactly like handleWyoming does, so the cache key matches
  const sp = new URLSearchParams(params)
  const upstream = `https://weather.uwyo.edu/wsgi/${path}?${sp.toString()}`
  const hit = cache.get(upstream)
  if (hit && hit.expires > Date.now()) return
  fetchAndCache(upstream, type, datetimeParam).catch(() => {})
}

function warmCache() {
  for (let i = 0; i < 3; i++) {
    const dt = cycleStr(new Date(wallCycle().getTime() - i * 12 * 3.6e6))
    warmOne('sounding_json', { datetime: dt }, dt, 'application/json')
  }
  const dtEff = cycleStr(effectiveCycle())
  warmOne(
    'sounding',
    { datetime: dtEff, id: DEFAULT_STATION, 'type': 'TEXT:CSV', src: 'BUFR' },
    dtEff,
    'text/plain; charset=utf-8',
  )
}

// ─── network aggregation ────────────────────────────────────────────────────
// For one cycle: every station's sounding → derived parameters (same physics
// as the browser, bundled by esbuild into aggregate.gen.mjs). Soundings are
// streamed through low-priority queue slots and NOT inserted into the proxy
// cache, so a 150 MB cycle never evicts the interactive working set.
let computeStationParams = null
async function loadAggregateModule() {
  if (computeStationParams) return true
  try {
    const m = await import('./aggregate.gen.mjs')
    computeStationParams = m.computeStationParams
    return true
  } catch (err) {
    console.error('aggregate module unavailable:', err.message)
    return false
  }
}

const aggregates = new Map() // cycle string → finished result
const MAX_AGGREGATES = 30
const jobs = new Map() // cycle string → { done, total, failed }
let jobRunning = false
/** after a failure storm (upstream refusing bursts), hold off this long */
let crawlCooldownUntil = 0

const aggFile = (cycle) => `${DATA_DIR}/agg-${cycle.replace(/[ :]/g, '-')}.json`

async function persistAggregate(result) {
  try {
    await mkdir(DATA_DIR, { recursive: true })
    await writeFile(aggFile(result.cycle), JSON.stringify(result))
    // prune old files
    const files = (await readdir(DATA_DIR)).filter((f) => f.startsWith('agg-')).sort()
    for (const f of files.slice(0, Math.max(0, files.length - MAX_AGGREGATES))) {
      await unlink(`${DATA_DIR}/${f}`).catch(() => {})
    }
  } catch (err) {
    console.error('persist failed:', err.message)
  }
}

async function loadPersistedAggregates() {
  try {
    const files = (await readdir(DATA_DIR)).filter((f) => f.startsWith('agg-')).sort()
    for (const f of files) {
      try {
        const r = JSON.parse(await readFile(`${DATA_DIR}/${f}`, 'utf-8'))
        if (r?.cycle && r?.stations) aggregates.set(r.cycle, r)
      } catch {
        /* skip corrupt file */
      }
    }
    if (aggregates.size) console.log(`loaded ${aggregates.size} persisted aggregates`)
  } catch {
    /* no data dir yet */
  }
}

function hasCompleteAggregate(cycle) {
  const a = aggregates.get(cycle)
  return !!a && !a.partial
}

async function runAggregation(cycle) {
  if (jobRunning || hasCompleteAggregate(cycle) || jobs.has(cycle)) return
  if (Date.now() < crawlCooldownUntil) return
  if (!(await loadAggregateModule())) return
  jobRunning = true
  const job = { done: 0, total: 0, failed: 0 }
  jobs.set(cycle, job)
  const t0 = Date.now()
  try {
    const listRaw = await fetchAndCache(
      `https://weather.uwyo.edu/wsgi/sounding_json?${new URLSearchParams({ datetime: cycle })}`,
      'application/json',
      cycle,
      'low',
    )
    let stations = JSON.parse(listRaw.toString()).stations ?? []
    // one entry per station id, preferring BUFR
    const byId = new Map()
    for (const s of stations) {
      const prev = byId.get(s.stationid)
      if (!prev || (prev.src !== 'BUFR' && s.src === 'BUFR')) byId.set(s.stationid, s)
    }
    stations = [...byId.values()].slice(0, AGG_LIMIT)
    job.total = stations.length

    const rows = []
    let aborted = false
    const worker = async () => {
      for (;;) {
        if (aborted) return
        const st = stations.pop()
        if (!st) return
        try {
          const sp = new URLSearchParams({
            datetime: cycle, id: st.stationid, 'type': 'TEXT:CSV', src: st.src || 'BUFR',
          })
          const csv = await queuedFetch(`https://weather.uwyo.edu/wsgi/sounding?${sp}`, 'low')
          const row = computeStationParams(csv.toString(), st, cycle)
          if (row) rows.push(row)
          else job.failed++
        } catch {
          job.failed++
        }
        job.done++
        // failure storm = the archive is refusing bursts (rate limit) —
        // stop hammering it and retry after a cooldown instead
        if (job.done >= 40 && job.failed / job.done > 0.5) {
          if (!aborted) {
            aborted = true
            crawlCooldownUntil = Date.now() + 30 * 60 * 1000
            console.error(`aggregation ${cycle}: failure storm (${job.failed}/${job.done}) — backing off 30 min`)
          }
          return
        }
      }
    }
    // the queue enforces global upstream concurrency; workers just keep it fed
    await Promise.all(Array.from({ length: 4 }, worker))
    if (aborted) return

    const partial = rows.length < job.total * 0.6
    const result = {
      cycle,
      generatedAt: new Date().toISOString(),
      count: rows.length,
      partial: partial || undefined,
      stations: rows,
    }
    aggregates.set(cycle, result)
    while (aggregates.size > MAX_AGGREGATES) {
      aggregates.delete(aggregates.keys().next().value)
    }
    if (partial) {
      // serve it, but let the interval retry for a complete one later
      crawlCooldownUntil = Date.now() + 30 * 60 * 1000
    } else {
      await persistAggregate(result)
    }
    console.log(
      `aggregated ${cycle}: ${rows.length} stations, ${job.failed} failed, ${((Date.now() - t0) / 60000).toFixed(1)} min${partial ? ' (partial)' : ''}`,
    )
  } catch (err) {
    console.error(`aggregation ${cycle} failed:`, err.message)
  } finally {
    jobs.delete(cycle)
    jobRunning = false
  }
}

/** Aggregation is allowed for cycles up to 7 days old (on demand) and runs
 *  automatically for each new effective cycle. */
function handleNetwork(req, res, url) {
  const cycle = url.searchParams.get('cycle')
  const json = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' })
    res.end(JSON.stringify(obj))
  }
  if (!cycle || !/^\d{4}-\d{2}-\d{2} \d{2}:00:00$/.test(cycle)) {
    return json(400, { error: 'cycle=YYYY-MM-DD HH:00:00 required' })
  }
  const done = aggregates.get(cycle)
  if (done) return json(200, done)
  const job = jobs.get(cycle)
  if (job) return json(200, { status: 'building', ...job })

  const age = Date.now() - Date.parse(cycle.replace(' ', 'T') + 'Z')
  if (age > 7 * 24 * 3.6e6) {
    return json(404, { error: 'network view is only built for cycles from the last 7 days' })
  }
  if (age < -3.6e6) return json(404, { error: 'cycle is in the future' })
  if (jobRunning) return json(200, { status: 'queued-behind-another-cycle' })
  if (AGG_DISABLE) return json(503, { error: 'aggregation disabled on this server' })
  void runAggregation(cycle)
  return json(200, { status: 'building', done: 0, total: 0, failed: 0 })
}

// ─── static files (lazy gzip, memoized for immutable assets) ────────────────
const gzipMemo = new Map()

async function serveStatic(req, res, url) {
  let path = normalize(url.pathname).replace(/^(\.\.[/\\])+/, '')
  if (path === '/' || path === '\\') path = '/index.html'
  let file = join(DIST, path)
  try {
    const s = await stat(file)
    if (s.isDirectory()) file = join(file, 'index.html')
  } catch {
    file = join(DIST, 'index.html') // SPA fallback
  }
  try {
    let body = await readFile(file)
    const headers = {
      'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
      // Vite content-hashes everything under /assets (immutable); the HTML
      // shell must revalidate or clients keep old bundles.
      'Cache-Control': file.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    }
    const compressible = /\.(html|js|css|svg|json)$/.test(file)
    if (compressible && /\bgzip\b/.test(req.headers['accept-encoding'] ?? '')) {
      if (file.includes('/assets/')) {
        let gz = gzipMemo.get(file)
        if (!gz) {
          gz = gzipSync(body, { level: 9 })
          gzipMemo.set(file, gz)
        }
        body = gz
      } else {
        body = gzipSync(body, { level: 6 })
      }
      headers['Content-Encoding'] = 'gzip'
      headers['Vary'] = 'Accept-Encoding'
    }
    res.writeHead(200, headers)
    res.end(body)
  } catch {
    res.writeHead(404)
    res.end('not found')
  }
}

// ─── main ───────────────────────────────────────────────────────────────────
http
  .createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`)
    if (url.pathname.startsWith('/api/wyo/')) return handleWyoming(req, res, url)
    if (url.pathname === '/api/network') return handleNetwork(req, res, url)
    if (url.pathname === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      return res.end('{"status":"ok"}')
    }
    return serveStatic(req, res, url)
  })
  .listen(PORT, () => {
    console.log(`skew-t server on :${PORT}`)
    warmCache()
    setInterval(warmCache, 5 * 60 * 1000)
    if (!AGG_DISABLE) {
      // Persisted aggregates mean a deploy/restart usually needs NO crawl.
      // When one is needed, wait 2 min after boot so a restart loop can
      // never hammer the archive, then watch for new cycles.
      void loadPersistedAggregates().then(() => {
        setTimeout(() => void runAggregation(cycleStr(effectiveCycle())), 2 * 60 * 1000)
        setInterval(() => void runAggregation(cycleStr(effectiveCycle())), 10 * 60 * 1000)
      })
    }
  })
