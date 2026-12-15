-- Árbitro (y mesa, opcional) de un grupo completo: la mesa de control lo
-- elige una vez y cada partido del grupo, en el orden de la papeleta, le
-- llega solo al árbitro (y entra solo a la mesa) apenas termina el anterior.
-- deferred_at: el árbitro dejó ese partido "para después" (no se presentó
-- un jugador): se juega al final del grupo.
ALTER TABLE category_groups
  ADD COLUMN IF NOT EXISTS auto_referee_id UUID REFERENCES users(id_user) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS auto_table SMALLINT;
ALTER TABLE group_matches ADD COLUMN IF NOT EXISTS deferred_at TIMESTAMPTZ;
