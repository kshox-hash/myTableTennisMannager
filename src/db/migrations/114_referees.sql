-- Rol "Árbitro": cuentas que crea cada organizador para sus mesas (una
-- tablet o celular por mesa). Entran con usuario y contraseña (el email
-- guardado es <usuario>@arbitro.myttm.local) y solo ven "Arbitrar" y su
-- perfil. referee_owner = el organizador que la creó (su lista de árbitros).
INSERT INTO roles (id_role, name) VALUES ('33333333-3333-3333-3333-333333333333', 'referee')
  ON CONFLICT DO NOTHING;
ALTER TABLE users ADD COLUMN IF NOT EXISTS referee_owner UUID REFERENCES users(id_user) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS users_referee_owner_idx ON users (referee_owner) WHERE referee_owner IS NOT NULL;
