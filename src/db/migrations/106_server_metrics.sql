-- Registro por minuto de cómo se porta el servidor (para medir un campeonato
-- en vivo y decidir cuándo crecer). Sin datos personales: solo cifras.
CREATE TABLE IF NOT EXISTS server_metrics (
  at            TIMESTAMPTZ PRIMARY KEY,
  requests      INT NOT NULL,
  errors        INT NOT NULL,
  p50_ms        INT NOT NULL,
  p95_ms        INT NOT NULL,
  p99_ms        INT NOT NULL,
  max_ms        INT NOT NULL,
  cpu_pct       NUMERIC(5,1) NOT NULL,
  rss_mb        INT NOT NULL,
  heap_mb       INT NOT NULL,
  loop_p99_ms   INT NOT NULL,
  db_max_busy   INT NOT NULL,   -- conexiones a la base ocupadas (máximo en el minuto)
  db_max_wait   INT NOT NULL,   -- consultas esperando conexión (máximo en el minuto)
  cache_hits    INT NOT NULL,
  cache_misses  INT NOT NULL,
  cache_shared  INT NOT NULL,
  clients       INT NOT NULL,   -- equipos distintos que consultaron (cuenta, sin guardar quiénes)
  live_tournaments INT NOT NULL,
  top_routes    JSONB NOT NULL DEFAULT '[]'::jsonb
);
