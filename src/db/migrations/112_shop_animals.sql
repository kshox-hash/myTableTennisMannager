-- ============================================================
--  112 — Los marcos de animales en 3D a la venta en la tienda
--  Los que no estaban en la tienda entran a 30 paletitas. Si alguno ya
--  tenía precio, lo mantiene; solo se asegura de que quede a la venta.
-- ============================================================

INSERT INTO frame_shop (frame, price, for_sale) VALUES
  ('dragon', 30, TRUE),
  ('gato', 30, TRUE),
  ('gata', 30, TRUE),
  ('gatita', 30, TRUE),
  ('gatita_colgada', 30, TRUE),
  ('bulldog', 30, TRUE),
  ('quiltro', 30, TRUE),
  ('pastor', 30, TRUE),
  ('zorro', 30, TRUE)
ON CONFLICT (frame) DO UPDATE SET for_sale = TRUE;

-- El gorro pascuero se retiró: deja de venderse.
UPDATE frame_shop SET for_sale = FALSE WHERE frame = 'pascuero';
