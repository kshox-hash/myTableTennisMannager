import crypto from "crypto";
import type { Request } from "express";
import { monitorEventLoopDelay } from "perf_hooks";
import DB from "../../db/db_configuration";
import { sharedCacheStats } from "../http/shared_cache";

// Registro por minuto en la tabla server_metrics: cuántas consultas, cuánto
// tardaron, procesador, memoria, base de datos y qué rutas pesaron más. Sirve
// para ver en un campeonato real cómo se porta el servidor. No guarda datos
// personales: los equipos distintos se cuentan con un resumen que se borra
// al cerrar cada minuto.

const MINUTE = 60_000;
const KEEP_DAYS = 120;

let lat: number[] = [];
let errors = 0;
let routes = new Map<string, { n: number; total: number; max: number }>();
let clients = new Set<string>();
let dbBusy = 0;
let dbWait = 0;
let cpu = process.cpuUsage();
let cpuAt = Date.now();
let cache = { ...sharedCacheStats };
const loop = monitorEventLoopDelay({ resolution: 20 });
let started = false;

/** Lo llama el monitor de peticiones al terminar cada una. */
export function recordHit(req: Request, ms: number, status: number) {
  if (!started) return;
  lat.push(ms);
  if (status >= 500) errors++;
  // Las respuestas compartidas salen antes de llegar a la ruta: se nombran por la dirección (ids como :id).
  const route = req.route?.path
    ? `${req.method} ${req.baseUrl}${req.route.path}`
    : req.method === "OPTIONS"
      ? "OPTIONS"
      : `${req.method} ${(req.originalUrl ?? "").split("?")[0].replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id")}`.slice(0, 120);
  const r = routes.get(route) ?? { n: 0, total: 0, max: 0 };
  r.n++;
  r.total += ms;
  if (ms > r.max) r.max = ms;
  routes.set(route, r);
  if (clients.size < 50_000) {
    clients.add(crypto.createHash("sha1").update(`${req.ip}|${req.headers["user-agent"] ?? ""}`).digest("base64").slice(0, 12));
  }
}

function sampleDb() {
  const pool = DB.getPool();
  dbBusy = Math.max(dbBusy, pool.totalCount - pool.idleCount);
  dbWait = Math.max(dbWait, pool.waitingCount);
}

async function flush() {
  const now = Date.now();
  const sorted = lat.sort((a, b) => a - b);
  const q = (p: number) => (sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]) : 0);
  const usage = process.cpuUsage(cpu);
  const cpuPct = ((usage.user + usage.system) / 1000 / Math.max(1, now - cpuAt)) * 100;
  const mem = process.memoryUsage();
  const top = [...routes.entries()]
    .map(([route, r]) => ({ route, n: r.n, avg_ms: Math.round(r.total / r.n), max_ms: Math.round(r.max), total_ms: Math.round(r.total) }))
    .sort((a, b) => b.total_ms - a.total_ms)
    .slice(0, 15);
  const row = {
    requests: sorted.length,
    errors,
    p50: q(0.5),
    p95: q(0.95),
    p99: q(0.99),
    max: sorted.length ? Math.round(sorted[sorted.length - 1]) : 0,
    cpu: Math.round(cpuPct * 10) / 10,
    rss: Math.round(mem.rss / 1048576),
    heap: Math.round(mem.heapUsed / 1048576),
    loop: Math.round(loop.percentile(99) / 1e6),
    hits: sharedCacheStats.hits - cache.hits,
    misses: sharedCacheStats.misses - cache.misses,
    shared: sharedCacheStats.shared - cache.shared,
    clients: clients.size,
    busy: dbBusy,
    wait: dbWait,
  };
  lat = [];
  errors = 0;
  routes = new Map();
  clients = new Set();
  dbBusy = 0;
  dbWait = 0;
  cpu = process.cpuUsage();
  cpuAt = now;
  cache = { ...sharedCacheStats };
  loop.reset();

  const pool = DB.getPool();
  const live = await pool.query<{ n: number }>(
    `SELECT COUNT(DISTINCT t.id_tournament)::int AS n
       FROM tournaments t JOIN tournament_categories c ON c.id_tournament = t.id_tournament
      WHERE t.status = 'active' AND c.phase IN ('groups', 'bracket')`,
  );
  await pool.query(
    `INSERT INTO server_metrics (at, requests, errors, p50_ms, p95_ms, p99_ms, max_ms, cpu_pct, rss_mb, heap_mb, loop_p99_ms,
                                 db_max_busy, db_max_wait, cache_hits, cache_misses, cache_shared, clients, live_tournaments, top_routes)
     VALUES (date_trunc('minute', now()), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb)
     ON CONFLICT (at) DO NOTHING`,
    [row.requests, row.errors, row.p50, row.p95, row.p99, row.max, row.cpu, row.rss, row.heap, row.loop,
     row.busy, row.wait, row.hits, row.misses, row.shared, row.clients, live.rows[0]?.n ?? 0, JSON.stringify(top)],
  );
}

/** Se llama una vez al arrancar el servidor. METRICS_RECORDER=0 lo apaga. */
export function startMetricsRecorder() {
  if (started || process.env.METRICS_RECORDER === "0") return;
  started = true;
  loop.enable();
  setInterval(sampleDb, 2_000).unref();
  // Cada minuto cerrado (alineado al reloj), y una vez al día se borra lo antiguo.
  const tick = () => {
    void flush().catch((e) => console.error("[metrics] no se pudo guardar:", e?.message ?? e));
    setTimeout(tick, MINUTE - (Date.now() % MINUTE)).unref();
  };
  setTimeout(tick, MINUTE - (Date.now() % MINUTE)).unref();
  const prune = () =>
    void DB.getPool()
      .query(`DELETE FROM server_metrics WHERE at < now() - make_interval(days => $1)`, [KEEP_DAYS])
      .catch(() => {});
  setTimeout(prune, 5 * MINUTE).unref();
  setInterval(prune, 24 * 60 * MINUTE).unref();
}

/** Filas de las últimas `hours` horas (para el panel Sistema y la descarga). */
export async function readMetrics(hours: number) {
  const r = await DB.getPool().query(
    `SELECT to_char(at AT TIME ZONE 'America/Santiago', 'YYYY-MM-DD HH24:MI') AS minute, requests, errors, p50_ms, p95_ms, p99_ms, max_ms,
            cpu_pct::float AS cpu_pct, rss_mb, heap_mb, loop_p99_ms, db_max_busy, db_max_wait, cache_hits, cache_misses, cache_shared,
            clients, live_tournaments, top_routes
       FROM server_metrics WHERE at >= now() - make_interval(hours => $1) ORDER BY at`,
    [hours],
  );
  return r.rows;
}
