-- Horario de grupos y llave de cada categoría: lo que el organizador configura
-- en Fechas y horarios, para descargarlo después desde Publicar.
ALTER TABLE tournament_categories ADD COLUMN IF NOT EXISTS group_schedule JSONB;
