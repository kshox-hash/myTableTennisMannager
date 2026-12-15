-- Clásicos de la tienda: solo Interclubes Cordillera y MYTTM Oficial.
-- Los demás dejan de venderse (quien ya los tiene, los conserva).
UPDATE frame_shop SET for_sale = FALSE
  WHERE frame IN ('diamante', 'diamante_fino', 'laurel_dorado', 'neon_rosa', 'myttm2');
INSERT INTO frame_shop (frame, price, for_sale) VALUES
  ('cordillera', 15, TRUE), ('myttm_paletas', 15, TRUE)
ON CONFLICT (frame) DO UPDATE SET for_sale = TRUE;
