-- Perfil privado por defecto (ley 21.719): fuera de sus campeonatos, el jugador
-- sale como "José P." y sin foto, hasta que él mismo elija mostrarse.
ALTER TABLE users ADD COLUMN IF NOT EXISTS public_profile BOOLEAN NOT NULL DEFAULT FALSE;
