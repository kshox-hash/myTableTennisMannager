import type { Request, Response } from "express";
import { AuthService } from "./auth_service";
import { ERRORS } from "./dto/auth_dto";
import {
  GUARDIAN_PENDING_MESSAGE,
  GUARDIAN_REQUIRED_MESSAGE,
  GUARDIAN_SAME_EMAIL_MESSAGE,
  approveConsent,
  findConsent,
  resendGuardian,
  type GuardianPending,
} from "./guardian";
import { UserRepository } from "../users/user_repository";
import { UserService } from "../users/user_service";

// 403 y no 200: la app antigua muestra el mensaje en vez de buscar una sesión
// que no viene. La web usa `guardian` para ofrecer reenviar el correo.
export function sendGuardianPending(res: Response, guardian: GuardianPending) {
  return res.status(403).json({ ok: false, code: "GUARDIAN_PENDING", message: GUARDIAN_PENDING_MESSAGE, guardian });
}

export class AuthController {
  constructor(private service: AuthService) {}

  signUp = async (req: Request, res: Response) => {
    const result = await this.service.register(req.body);

    if (!result.ok) {
      if (result.error === ERRORS.EMAIL_ALREADY_EXISTS) {
        return res.status(409).json({
          ok: false,
          message: "Email ya existe",
        });
      }

      if (result.error === ERRORS.INVALID_ADMIN_SECRET) {
        return res.status(403).json({
          ok: false,
          message: "Código de administrador inválido",
        });
      }

      if (result.error === ERRORS.GUARDIAN_REQUIRED) {
        return res.status(400).json({ ok: false, code: "GUARDIAN_REQUIRED", message: GUARDIAN_REQUIRED_MESSAGE });
      }

      if (result.error === ERRORS.GUARDIAN_SAME_EMAIL) {
        return res.status(400).json({ ok: false, message: GUARDIAN_SAME_EMAIL_MESSAGE });
      }

      return res.status(400).json({
        ok: false,
        message: result.error,
      });
    }

    if ("guardian" in result.data) return sendGuardianPending(res, result.data.guardian);

    return res.status(201).json({
      ok: true,
      data: result.data,
    });
  };

  signIn = async (req: Request, res: Response) => {
    const result = await this.service.login(req.body);

    if (!result.ok) {
      if (result.error === ERRORS.INVALID_CREDENTIALS) {
        return res.status(401).json({
          ok: false,
          message: "Credenciales inválidas",
        });
      }

      if (result.error === ERRORS.GOOGLE_ONLY_ACCOUNT) {
        return res.status(401).json({
          ok: false,
          message: "Esta cuenta usa Google para iniciar sesión — usa el botón \"Continuar con Google\".",
        });
      }

      return res.status(400).json({
        ok: false,
        message: result.error,
      });
    }

    if ("guardian" in result.data) return sendGuardianPending(res, result.data.guardian);

    return res.status(200).json({
      ok: true,
      data: result.data,
    });
  };

  google = async (req: Request, res: Response) => {
    const result = await this.service.loginWithGoogle(req.body.credential);

    if (!result.ok) {
      return res.status(401).json({
        ok: false,
        message: "No se pudo verificar la cuenta de Google. Inténtalo de nuevo.",
      });
    }

    if ("guardian" in result.data) return sendGuardianPending(res, result.data.guardian);

    return res.status(200).json({
      ok: true,
      data: result.data,
    });
  };

  // POST /auth/password/forgot — siempre 200 (no revela si el email existe).
  forgotPassword = async (req: Request, res: Response) => {
    await this.service.forgotPassword(req.body.email);
    return res.json({
      ok: true,
      message: "Si el email tiene una cuenta, te enviamos un código para crear una contraseña nueva.",
    });
  };

  // POST /auth/password/reset — con el código correcto cambia la contraseña y entra.
  resetPassword = async (req: Request, res: Response) => {
    const result = await this.service.resetPassword(req.body);
    if (!result.ok) {
      return res.status(400).json({
        ok: false,
        message:
          result.error === ERRORS.RESET_CODE_EXPIRED
            ? "El código venció. Pide uno nuevo."
            : "El código no es correcto.",
      });
    }
    if ("guardian" in result.data) return sendGuardianPending(res, result.data.guardian);
    return res.json({ ok: true, data: result.data });
  };

  // POST /auth/guardian/resend — reenvía el correo al apoderado (o a otra dirección).
  guardianResend = async (req: Request, res: Response) => {
    const result = await resendGuardian(req.body.ticket, req.body.guardian_email);
    if ("status" in result) return res.status(result.status).json({ ok: false, message: result.message });
    return res.json({ ok: true, data: result });
  };

  // GET /auth/guardian/:token — solo muestra a quién corresponde el enlace. No
  // decide nada: los antivirus de correo abren los enlaces por su cuenta.
  guardianInfo = async (req: Request, res: Response) => {
    const row = await findConsent(String(req.params.token));
    if (!row) return res.status(404).json({ ok: false, message: GUARDIAN_LINK_INVALID });
    return res.json({ ok: true, data: { first_name: row.first_name, last_name: row.last_name } });
  };

  // POST /auth/guardian/:token — la decisión. "reject" borra los datos de la cuenta.
  guardianDecide = async (req: Request, res: Response) => {
    const token = String(req.params.token);
    const row = await findConsent(token);
    if (!row) return res.status(404).json({ ok: false, message: GUARDIAN_LINK_INVALID });
    const done =
      req.body.decision === "approve"
        ? await approveConsent(row, token, req.body.public_profile === true)
        : (await new UserService(new UserRepository()).deleteAccount(row.id_user)).ok;
    if (!done) return res.status(404).json({ ok: false, message: GUARDIAN_LINK_INVALID });
    return res.json({ ok: true, data: { decision: req.body.decision } });
  };
}

const GUARDIAN_LINK_INVALID = "Este enlace ya se usó o venció.";
