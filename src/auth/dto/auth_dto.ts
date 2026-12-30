import type { GuardianPending } from "../guardian";
import type { EffectiveRole } from "../../core/constants/roles";

export const ERRORS = {
  EMAIL_ALREADY_EXISTS: "EMAIL_ALREADY_EXISTS",
  INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
  INVALID_ADMIN_SECRET: "INVALID_ADMIN_SECRET",
  // Cuenta creada por Google (password_hash null) intentando entrar con
  // contraseña — mensaje aparte de INVALID_CREDENTIALS para que la persona
  // sepa que tiene que usar el botón de Google, no que "se equivocó".
  GOOGLE_ONLY_ACCOUNT: "GOOGLE_ONLY_ACCOUNT",
  // El token de Google no verificó (vencido, mal formado, audience
  // distinta) o no trajo email — no es un error de credenciales nuestro.
  GOOGLE_TOKEN_INVALID: "GOOGLE_TOKEN_INVALID",
  // Recuperar contraseña: código mal escrito, o vencido / sin intentos.
  RESET_CODE_INVALID: "RESET_CODE_INVALID",
  RESET_CODE_EXPIRED: "RESET_CODE_EXPIRED",
  // Menor de 14: falta el correo del apoderado, o es el mismo de la cuenta.
  GUARDIAN_REQUIRED: "GUARDIAN_REQUIRED",
  GUARDIAN_SAME_EMAIL: "GUARDIAN_SAME_EMAIL",
} as const;

export type AuthError = typeof ERRORS[keyof typeof ERRORS];

export type UserRole = "admin" | "player";

// Cuenta de un menor de 14 a la espera de su apoderado: no se entrega sesión.
export type AuthPending = { guardian: GuardianPending };

export type AuthSuccess = {
  token: string;
  user: {
    id_user: string;
    email: string;
    // Puede ser "superadmin" (ver resolveEffectiveRole) sin que la cuenta
    // tenga esa fila en la base — UserRole (abajo) sigue reflejando lo
    // que hay realmente guardado en users.id_role.
    role: EffectiveRole;
  };
  // Solo lo manda el login con Google: true si a esta cuenta le falta el
  // género (dato clave para inscribirse en categorías) — el registro por
  // email lo pide en el mismo formulario, pero Google solo entrega
  // nombre/apellido/email/foto, así que hace falta un paso aparte después.
  profile_incomplete?: boolean;
};

export type CreateUserInput = {
  email: string;
  password_hash: string;
  id_role?: string;
  first_name?: string;
  last_name?: string;
  gender?: "male" | "female" | "other";
  club_name?: string;
  dominant_hand?: "right-handed" | "left-handed";
  forehand_rubber?: string;
  backhand_rubber?: string;
  birth_date?: string;
  country?: string;
  region?: string;
  category?: string;
  guardian_status?: "pending";
};

export type UserCreatedDB = {
  id_user: string;
  email: string;
  created_at: Date | string;
};

export type RoleIdDB = {
  id_role: string;
};

export type UserWithPasswordDB = {
  id_user: string;
  email: string;
  // null en cuentas creadas por Google — ver GOOGLE_ONLY_ACCOUNT.
  password_hash: string | null;
  role: UserRole;
};

// Fila que necesita el login con Google — a diferencia de
// UserWithPasswordDB (que solo trae lo justo para el login por contraseña),
// acá hace falta gender (para armar profile_incomplete) y google_sub (para
// saber si ya estaba vinculada).
export type UserAuthProfileDB = {
  id_user: string;
  email: string;
  role: UserRole;
  gender: "male" | "female" | "other" | null;
  google_sub: string | null;
};

export type CreateGoogleUserInput = {
  email: string;
  google_sub: string;
  first_name?: string;
  last_name?: string;
  avatar_url?: string;
};