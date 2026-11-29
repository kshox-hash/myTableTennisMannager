-- Enlazar a un "Sin cuenta" necesita que el jugador acepte desde su cuenta:
-- la mesa solo manda la solicitud.
CREATE TABLE IF NOT EXISTS account_link_requests (
  id_request    BIGSERIAL PRIMARY KEY,
  id_tournament UUID NOT NULL REFERENCES tournaments(id_tournament) ON DELETE CASCADE,
  id_walkin     UUID NOT NULL REFERENCES users(id_user) ON DELETE CASCADE,
  id_account    UUID NOT NULL REFERENCES users(id_user) ON DELETE CASCADE,
  requested_by  UUID NOT NULL REFERENCES users(id_user) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected', 'cancelled')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at    TIMESTAMPTZ
);
-- Una solicitud pendiente por ficha y campeonato.
CREATE UNIQUE INDEX IF NOT EXISTS idx_account_link_requests_pending
  ON account_link_requests (id_tournament, id_walkin) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_account_link_requests_account ON account_link_requests (id_account) WHERE status = 'pending';
