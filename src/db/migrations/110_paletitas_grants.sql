-- ============================================================
--  110 — Paletitas que regala el superadmin
--  Se suman a las ganadas por partido. Borrar la fila las quita.
--  Solo agrega una tabla: no cambia datos existentes.
-- ============================================================

CREATE TABLE IF NOT EXISTS paletitas_grants (
  id_grant   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  id_user    UUID        NOT NULL REFERENCES users(id_user) ON DELETE CASCADE,
  amount     INTEGER     NOT NULL CHECK (amount > 0),
  given_by   UUID        REFERENCES users(id_user) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_paletitas_grants_user ON paletitas_grants (id_user);
