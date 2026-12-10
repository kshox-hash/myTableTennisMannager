-- ============================================================
--  107 — Marcos de avatar de regalo (ej. Interclubes Cordillera)
--  avatar_frames_owned: marcos que el jugador ganó (los entrega el
--    superadmin; por ahora por SQL).
--  avatar_frame: el que lleva puesto (NULL = sin marco). Solo puede ser
--    uno de los que tiene (lo valida el servidor al cambiarlo).
--  Solo agrega columnas: no cambia datos existentes.
-- ============================================================

ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_frames_owned TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar_frame TEXT;

-- Marco de regalo del campeonato (ej. 'cordillera' en el Interclubes): quien
-- vincula su cuenta en ese campeonato se lo gana y le queda puesto.
ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS gift_avatar_frame TEXT;
