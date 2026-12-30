-- ============================================================
--  120 — Permiso del apoderado (menores de 14) y autorización de fichas
--
--  Ley 19.628 modificada por la 21.719: los datos de un menor de 14 años
--  necesitan el consentimiento de su madre, padre o apoderado.
--  users.guardian_status: NULL = no lo necesita (o cuenta anterior a esta
--  regla), 'pending' = no puede entrar hasta que autoricen, 'approved' = ok.
--  guardian_consents guarda la constancia: quién autorizó y cuándo.
--  users.data_authorized_*: ficha "Sin cuenta" creada por un organizador que
--  declaró tener la autorización del jugador.
--  No cambia ninguna cuenta existente.
-- ============================================================

ALTER TABLE users ADD COLUMN IF NOT EXISTS guardian_status TEXT
  CHECK (guardian_status IN ('pending', 'approved'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS data_authorized_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS data_authorized_by UUID REFERENCES users(id_user) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS guardian_consents (
  id_user        UUID PRIMARY KEY REFERENCES users(id_user) ON DELETE CASCADE,
  guardian_email TEXT NOT NULL,
  token_hash     TEXT UNIQUE,
  expires_at     TIMESTAMPTZ NOT NULL,
  sent_count     INT NOT NULL DEFAULT 1,
  last_sent_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at    TIMESTAMPTZ
);
