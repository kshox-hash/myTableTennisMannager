-- ============================================================
--  111 — Paletitas nuevas: hasta dónde ya las vio llegar el jugador
--  Para mostrarle una sola vez la animación de lo que ganó o le regalaron,
--  en la web o en la app. No afecta el saldo.
-- ============================================================

CREATE TABLE IF NOT EXISTS paletitas_seen (
  id_user UUID    PRIMARY KEY REFERENCES users(id_user) ON DELETE CASCADE,
  matches INTEGER NOT NULL DEFAULT 0
);
ALTER TABLE paletitas_grants ADD COLUMN IF NOT EXISTS seen_at TIMESTAMPTZ;
