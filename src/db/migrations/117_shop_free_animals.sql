-- ============================================================
--  117 — Tienda: todo gratis por ahora (animales, MyTTM e Interclubes) y
--  Cordillera fuera (se regala al enlazar la cuenta).
--  El precio puede ser 0 (gratis) desde ahora.
-- ============================================================

ALTER TABLE frame_shop DROP CONSTRAINT IF EXISTS frame_shop_price_check;
ALTER TABLE frame_shop ADD CONSTRAINT frame_shop_price_check CHECK (price >= 0);

INSERT INTO frame_shop (frame, price, for_sale) VALUES
  ('gran_amistoso', 0, TRUE), -- Interclubes Gran Amistoso
  ('myttm_paletas', 0, TRUE),
  ('dragon', 0, TRUE),
  ('gato', 0, TRUE),
  ('gata', 0, TRUE),
  ('gatita', 0, TRUE),
  ('gatita_colgada', 0, TRUE),
  ('bulldog', 0, TRUE),
  ('quiltro', 0, TRUE),
  ('pastor', 0, TRUE),
  ('zorro', 0, TRUE)
ON CONFLICT (frame) DO UPDATE SET price = 0, for_sale = TRUE;

UPDATE frame_shop SET for_sale = FALSE WHERE frame = 'cordillera';

-- Por ahora todo lo que se vende es gratis.
UPDATE frame_shop SET price = 0 WHERE for_sale;
