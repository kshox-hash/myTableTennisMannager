-- ============================================================
--  118 — Votaciones de un campeonato: el superadmin lanza una pregunta
--  (mejor jugador, fair play, cualquier cosa) con sus opciones y solo los
--  inscritos en ese campeonato la ven y votan (una vez; pueden cambiar el
--  voto mientras está abierta).
-- ============================================================

CREATE TABLE IF NOT EXISTS polls (
  id_poll       UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  id_tournament UUID        NOT NULL REFERENCES tournaments(id_tournament) ON DELETE CASCADE,
  question     TEXT        NOT NULL,
  description  TEXT,
  status       TEXT        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  -- Los votantes ven cómo va después de votar (y todos al cerrar).
  show_results BOOLEAN     NOT NULL DEFAULT TRUE,
  closes_at    TIMESTAMPTZ,
  created_by   UUID        REFERENCES users(id_user) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Opción de texto o un jugador (id_user: sale con su foto y marco).
CREATE TABLE IF NOT EXISTS poll_options (
  id_option UUID    PRIMARY KEY DEFAULT gen_random_uuid(),
  id_poll   UUID    NOT NULL REFERENCES polls(id_poll) ON DELETE CASCADE,
  label     TEXT    NOT NULL,
  id_user   UUID    REFERENCES users(id_user) ON DELETE SET NULL,
  position  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS polls_tournament_idx ON polls (id_tournament);

CREATE INDEX IF NOT EXISTS poll_options_poll_idx ON poll_options (id_poll, position);

CREATE TABLE IF NOT EXISTS poll_votes (
  id_poll    UUID        NOT NULL REFERENCES polls(id_poll) ON DELETE CASCADE,
  id_user    UUID        NOT NULL REFERENCES users(id_user) ON DELETE CASCADE,
  id_option  UUID        NOT NULL REFERENCES poll_options(id_option) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id_poll, id_user)
);
CREATE INDEX IF NOT EXISTS poll_votes_option_idx ON poll_votes (id_option);
