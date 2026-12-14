-- ============================================================
--  109 — Paletitas: se ganan por partido y se canjean por marcos premium
--  Lo ganado NO se guarda: se cuenta desde los partidos terminados, así una
--  corrección o un resultado borrado ajusta el saldo solo. Aquí queda cuánto
--  da cada partido, qué marcos se canjean (y su precio) y los canjes hechos.
--  Solo agrega tablas: no cambia datos existentes.
-- ============================================================

CREATE TABLE IF NOT EXISTS paletitas_config (
  id         BOOLEAN     PRIMARY KEY DEFAULT TRUE CHECK (id),
  per_match  INTEGER     NOT NULL DEFAULT 5 CHECK (per_match >= 0),
  only_wins  BOOLEAN     NOT NULL DEFAULT FALSE,
  -- Los partidos jugados antes de esta fecha no dan paletitas.
  starts_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO paletitas_config DEFAULT VALUES ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS frame_shop (
  frame    TEXT    PRIMARY KEY,
  price    INTEGER NOT NULL DEFAULT 15 CHECK (price > 0),
  for_sale BOOLEAN NOT NULL DEFAULT TRUE
);
INSERT INTO frame_shop (frame) VALUES ('diamante'), ('diamante_fino'), ('laurel_dorado'), ('neon_rosa'), ('myttm2')
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS frame_purchases (
  id_purchase UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  id_user     UUID        NOT NULL REFERENCES users(id_user) ON DELETE CASCADE,
  frame       TEXT        NOT NULL,
  price       INTEGER     NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id_user, frame)
);
