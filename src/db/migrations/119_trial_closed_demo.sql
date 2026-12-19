-- ============================================================
--  119 — Cuentas demo: sin vencimiento y cerradas
--
--  users.trial_expires_at queda solo como marca de "cuenta demo": ya no
--  bloquea nada al pasar la fecha.
--  Los campeonatos que cree una cuenta demo quedan is_demo: siempre privados,
--  sin página pública, sin inscripciones de jugadores reales y sin sumar al
--  ranking general. Solo los NUEVOS: los que ya existían no se tocan.
--  tournaments.is_practice: el campeonato de práctica del recorrido (antes se
--  reconocía por is_demo, que ahora también llevan los demás de la cuenta).
-- ============================================================

ALTER TABLE tournaments ADD COLUMN IF NOT EXISTS is_practice BOOLEAN NOT NULL DEFAULT FALSE;

UPDATE tournaments t SET is_practice = TRUE
  FROM users u
 WHERE t.is_demo AND u.id_user = t.created_by AND u.demo_expires_at IS NULL;

CREATE OR REPLACE FUNCTION tournaments_demo_guard() RETURNS trigger AS $$
BEGIN
  IF NOT NEW.is_demo AND EXISTS (
    SELECT 1 FROM users
     WHERE id_user = NEW.created_by
       AND (demo_expires_at IS NOT NULL OR (TG_OP = 'INSERT' AND trial_expires_at IS NOT NULL))
  ) THEN
    NEW.is_demo := TRUE;
  END IF;
  IF NEW.is_demo THEN
    NEW.visibility := 'private';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
