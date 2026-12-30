import { refereeEmail } from "../../core/constants/roles";
import { z } from "zod";

export const signUpSchema = z.object({
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email("Debes ingresar un email válido")
    .max(150, "El email es demasiado largo"),

  password: z
    .string()
    .min(8, "La contraseña debe tener al menos 8 caracteres")
    .max(72, "La contraseña es demasiado larga"),

  role: z.enum(["admin", "player"]).optional(),
  admin_secret: z.string().optional(),

  // Ficha del jugador (Punto 1 de la doc del proyecto) — opcionales acá
  // porque el registro rápido (solo email/password) sigue siendo válido;
  // se pueden completar después desde "Editar perfil".
  first_name: z.string().trim().min(1).max(100).optional(),
  last_name: z.string().trim().min(1).max(100).optional(),
  gender: z.enum(["male", "female", "other"]).optional(),
  club_name: z.string().trim().max(150).optional(),
  dominant_hand: z.enum(["right-handed", "left-handed"]).optional(),
  forehand_rubber: z.enum(["smooth", "short_pips", "medium_pips", "long_pips", "antispin"]).optional(),
  backhand_rubber: z.enum(["smooth", "short_pips", "medium_pips", "long_pips", "antispin"]).optional(),
  birth_date: z.string().trim().min(1).max(10).optional(),
  country: z.string().trim().max(100).optional(),
  region: z.string().trim().max(40).optional(),
  category: z.string().trim().max(50).optional(),
  // Correo de la madre, padre o apoderado: obligatorio si tiene menos de 14 años.
  guardian_email: z.string().trim().toLowerCase().email("Escribe un correo válido para el apoderado").max(150).optional(),
});

// Reenviar el correo al apoderado (o corregir la dirección).
export const guardianResendSchema = z.object({
  ticket: z.string().min(10),
  guardian_email: z.string().trim().toLowerCase().email("Escribe un correo válido para el apoderado").max(150).optional(),
});

export const guardianDecisionSchema = z.object({
  decision: z.enum(["approve", "reject"]),
  // El apoderado permite que el perfil sea público (por defecto, privado).
  public_profile: z.boolean().optional(),
});

export const signInSchema = z.object({
  // Email, o el usuario de una cuenta de árbitro (sin @): se busca como
  // <usuario>@arbitro.myttm.local (ver refereeEmail).
  email: z
    .string()
    .trim()
    .toLowerCase()
    .transform((v) => (v.includes("@") ? v : refereeEmail(v)))
    .pipe(z.string().email("Debes ingresar un email o tu usuario")),

  password: z.string().min(1, "La contraseña es obligatoria"),
});

export const googleAuthSchema = z.object({
  // El ID token (JWT) que entrega Google Identity Services — se verifica
  // contra Google en auth_service, acá solo se chequea que venga algo.
  credential: z.string().min(10, "Falta el token de Google"),
});

export const forgotPasswordSchema = z.object({
  email: z.string().trim().toLowerCase().email("Debes ingresar un email válido"),
});

export const resetPasswordSchema = z.object({
  email: z.string().trim().toLowerCase().email("Debes ingresar un email válido"),
  code: z.string().trim().regex(/^\d{6}$/, "El código tiene 6 dígitos"),
  password: z
    .string()
    .min(8, "La contraseña debe tener al menos 8 caracteres")
    .max(72, "La contraseña es demasiado larga"),
});

export type ResetPasswordDTO = z.infer<typeof resetPasswordSchema>;
export type SignUpDTO = z.infer<typeof signUpSchema>;
export type SignInDTO = z.infer<typeof signInSchema>;
export type GoogleAuthDTO = z.infer<typeof googleAuthSchema>;