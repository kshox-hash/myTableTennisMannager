-- "Mismo jugador" dentro de un ranking del organizador, sin enlazar cuentas:
-- los puntos y partidos de id_user cuentan como de id_user_main en ESE
-- ranking (Ver ranking, Sembrado e Inscripción con "Interno"). Las cuentas
-- siguen separadas y el ranking general no cambia.
CREATE TABLE IF NOT EXISTS ranking_player_aliases (
  id_ranking   UUID NOT NULL REFERENCES rankings(id_ranking) ON DELETE CASCADE,
  id_user      UUID NOT NULL REFERENCES users(id_user) ON DELETE CASCADE,
  id_user_main UUID NOT NULL REFERENCES users(id_user) ON DELETE CASCADE,
  created_by   UUID REFERENCES users(id_user) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id_ranking, id_user),
  CHECK (id_user <> id_user_main)
);
CREATE INDEX IF NOT EXISTS ranking_player_aliases_main_idx ON ranking_player_aliases (id_ranking, id_user_main);
