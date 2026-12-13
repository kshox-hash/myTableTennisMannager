-- ============================================================
--  108 — Regalos que manda el superadmin
--  Un marco de avatar para un jugador. Al entrar (web o app) le sale la caja;
--  al abrirla (opened_at) el marco queda en "Mis marcos", sin ponérselo.
--  Solo agrega una tabla: no cambia datos existentes.
-- ============================================================

CREATE TABLE IF NOT EXISTS user_gifts (
  id_gift    UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  id_user    UUID        NOT NULL REFERENCES users(id_user) ON DELETE CASCADE,
  frame      TEXT        NOT NULL,
  sent_by    UUID        REFERENCES users(id_user) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  opened_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_user_gifts_pending ON user_gifts (id_user) WHERE opened_at IS NULL;
