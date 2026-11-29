-- Enlaces de un inscrito "Sin cuenta" con la cuenta real del jugador (mesa de
-- control). Solo registro: permite revertir un enlace equivocado.
CREATE TABLE IF NOT EXISTS account_links (
  id_link       BIGSERIAL PRIMARY KEY,
  id_tournament UUID NOT NULL REFERENCES tournaments(id_tournament) ON DELETE CASCADE,
  id_walkin     UUID NOT NULL REFERENCES users(id_user) ON DELETE CASCADE,
  id_account    UUID NOT NULL REFERENCES users(id_user) ON DELETE CASCADE,
  category_ids  UUID[] NOT NULL,
  -- Categorías donde el enlace fijó el club que tenía la ficha.
  club_category_ids UUID[] NOT NULL DEFAULT '{}',
  linked_by     UUID REFERENCES users(id_user) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  undone_at     TIMESTAMPTZ,
  undone_by     UUID REFERENCES users(id_user) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_account_links_tournament ON account_links (id_tournament);
