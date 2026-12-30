import { canSeePlayer } from "../core/http/name_privacy";
import type { Request, Response } from "express";
import { sendGuardianPending } from "../auth/auth_controller";
import { GUARDIAN_REQUIRED_MESSAGE, GUARDIAN_SAME_EMAIL_MESSAGE } from "../auth/guardian";
import { UserService } from "./user_service";

export class UserController {
  constructor(private service: UserService) {}

  // GET /api/v1/users/me
  me = async (req: Request, res: Response) => {
    const result = await this.service.getProfile(req.user!.id_user, req.user!.role === "superadmin");

    if (!result.ok) {
      return res.status(404).json({ ok: false, message: "Usuario no encontrado" });
    }

    return res.json({ ok: true, data: result.data });
  };

  // PUT /api/v1/users/me/avatar-frame { frame: "cordillera" | null }
  setAvatarFrame = async (req: Request, res: Response) => {
    const raw = req.body?.frame;
    const frame = typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 40) : null;
    const result = await this.service.setAvatarFrame(req.user!.id_user, frame, req.user!.role === "superadmin");
    if (!result.ok) {
      return res.status(400).json({ ok: false, message: "No tienes ese marco." });
    }
    return res.json({ ok: true, data: result.data });
  };

  // GET /api/v1/users/me/stats
  stats = async (req: Request, res: Response) => {
    const result = await this.service.getStats(req.user!.id_user);
    if (!result.ok) return res.status(500).json({ ok: false });
    return res.json({ ok: true, data: result.data });
  };

  // GET /api/v1/users/:id_user/profile — ficha pública (cualquier jugador la puede ver)
  publicProfile = async (req: Request, res: Response) => {
    const result = await this.service.getPublicProfile(req.params.id_user);
    if (!result.ok) {
      return res.status(404).json({ ok: false, message: "Usuario no encontrado" });
    }
    if (await canSeePlayer(req, req.params.id_user)) return res.json({ ok: true, data: { ...result.data, private: false } });
    // Perfil privado: la misma forma, sin sus datos (el nombre corto lo pone name_privacy).
    return res.json({
      ok: true,
      data: {
        private: true,
        id_user: result.data.id_user,
        first_name: result.data.first_name,
        last_name: result.data.last_name,
        club_name: result.data.club_name,
        club_verified: result.data.club_verified,
        tournaments_count: 0,
        gender: null, country: null, avatar_url: null, avatar_frame: null, dominant_hand: null,
        forehand_rubber: null, backhand_rubber: null, region: null, member_since: null,
        stats: { matches_played: 0, matches_won: 0, matches_lost: 0, sets_won: 0, sets_lost: 0 },
      },
    });
  };

  // GET /api/v1/users/:id_user/public-card — ficha mínima, sin login (vitrina pública)
  publicCard = async (req: Request, res: Response) => {
    const result = await this.service.getPublicCard(req.params.id_user);
    if (!result.ok) {
      return res.status(404).json({ ok: false, message: "Usuario no encontrado" });
    }
    if (await canSeePlayer(req, req.params.id_user)) return res.json({ ok: true, data: { ...result.data, private: false } });
    return res.json({
      ok: true,
      data: {
        private: true,
        id_user: result.data.id_user,
        first_name: result.data.first_name,
        last_name: result.data.last_name,
        club_name: result.data.club_name,
        club_verified: result.data.club_verified,
        dominant_hand: null, forehand_rubber: null, backhand_rubber: null,
        country: null, avatar_url: null, avatar_frame: null,
      },
    });
  };

  // GET /api/v1/users/admin/search?q= — admin busca jugadores por email/nombre
  adminSearchPlayers = async (req: Request, res: Response) => {
    const q = typeof req.query.q === "string" ? req.query.q : "";
    const result = await this.service.searchPlayers(q, req.query.scope === "referee");

    if (!result.ok) {
      return res.status(400).json({ ok: false, message: "La búsqueda debe tener al menos 2 caracteres" });
    }

    return res.json({ ok: true, data: result.data });
  };

  // GET /api/v1/users/find?q= — "Buscar jugador": por nombre o correo exacto
  findPlayers = async (req: Request, res: Response) => {
    const q = typeof req.query.q === "string" ? req.query.q : "";
    const result = await this.service.findPlayers(q);
    if (!result.ok) {
      return res.status(400).json({ ok: false, message: "Escribe al menos 2 letras" });
    }
    return res.json({ ok: true, data: result.data });
  };

  // GET /api/v1/users/lookup?email= — cualquier usuario logueado busca un
  // jugador por su email exacto para abrir su ficha
  lookupByEmail = async (req: Request, res: Response) => {
    const email = typeof req.query.email === "string" ? req.query.email : "";
    const result = await this.service.lookupByEmail(email);

    if (!result.ok) {
      if (result.error === "INVALID_EMAIL") {
        return res.status(400).json({ ok: false, message: "Ingresa un correo válido" });
      }
      return res.status(404).json({ ok: false, message: "No hay ningún jugador con ese correo" });
    }

    return res.json({ ok: true, data: result.data });
  };

  // POST /api/v1/users/admin/quick-create — crea un jugador sin cuenta (walk-in) para inscribirlo
  adminQuickCreatePlayer = async (req: Request, res: Response) => {
    const result = await this.service.createQuickPlayer(req.body, req.user!.id_user);
    if (!result.ok) return res.status(500).json({ ok: false });
    return res.status(201).json({ ok: true, data: result.data });
  };

  // PATCH /api/v1/users/me
  updateMe = async (req: Request, res: Response) => {
    const result = await this.service.updateProfile(req.user!.id_user, req.body);
    if (!result.ok) {
      if (result.error === "GUARDIAN_REQUIRED") {
        return res.status(400).json({ ok: false, code: "GUARDIAN_REQUIRED", message: GUARDIAN_REQUIRED_MESSAGE });
      }
      if (result.error === "GUARDIAN_SAME_EMAIL") {
        return res.status(400).json({ ok: false, message: GUARDIAN_SAME_EMAIL_MESSAGE });
      }
      if (result.error === "PUBLIC_PROFILE_MINOR") {
        return res.status(403).json({ ok: false, message: "Si tienes menos de 14 años, el perfil público lo autoriza tu apoderado." });
      }
      return res.status(404).json({ ok: false, message: "Usuario no encontrado" });
    }
    if ("guardian" in result.data) return sendGuardianPending(res, result.data.guardian);
    return res.json({ ok: true, data: result.data });
  };

  // POST /api/v1/users/me/avatar/upload-url — URL firmada para subir la foto directo a R2
  avatarUploadUrl = async (req: Request, res: Response) => {
    const contentType = typeof req.body?.contentType === "string" ? req.body.contentType : "";
    const result = await this.service.getAvatarUploadUrl(req.user!.id_user, contentType);
    if (!result.ok) {
      if (result.error === "R2_NOT_CONFIGURED") {
        return res.status(503).json({ ok: false, message: "El almacenamiento de imágenes no está configurado." });
      }
      return res.status(400).json({ ok: false, message: "Formato de imagen no permitido (usa JPG, PNG o WEBP)." });
    }
    return res.json({ ok: true, data: result.data });
  };

  // POST /api/v1/users/me/avatar — confirma que la subida a R2 terminó y guarda la URL
  avatarConfirm = async (req: Request, res: Response) => {
    const key = typeof req.body?.key === "string" ? req.body.key : "";
    const result = await this.service.confirmAvatar(req.user!.id_user, key);
    if (!result.ok) {
      if (result.error === "R2_NOT_CONFIGURED") {
        return res.status(503).json({ ok: false, message: "El almacenamiento de imágenes no está configurado." });
      }
      if (result.error === "UPLOAD_NOT_FOUND") {
        return res.status(404).json({ ok: false, message: "No se encontró la imagen subida. Inténtalo de nuevo." });
      }
      if (result.error === "BAD_FILE") {
        return res.status(400).json({ ok: false, message: "La imagen es inválida o muy pesada." });
      }
      return res.status(400).json({ ok: false, message: "Solicitud inválida." });
    }
    return res.json({ ok: true, data: result.data });
  };

  // DELETE /api/v1/users/me/avatar
  avatarRemove = async (req: Request, res: Response) => {
    const result = await this.service.removeAvatar(req.user!.id_user);
    if (!result.ok) {
      if (result.error === "R2_NOT_CONFIGURED") {
        return res.status(503).json({ ok: false, message: "El almacenamiento de imágenes no está configurado." });
      }
      return res.status(404).json({ ok: false, message: "Usuario no encontrado" });
    }
    return res.json({ ok: true, data: result.data });
  };

  // --- Foto de organizador — mismas 3 rutas que la de jugador de arriba,
  // separadas (ver AdminProfilePage.tsx). ---

  organizerAvatarUploadUrl = async (req: Request, res: Response) => {
    const contentType = typeof req.body?.contentType === "string" ? req.body.contentType : "";
    const result = await this.service.getOrganizerAvatarUploadUrl(req.user!.id_user, contentType);
    if (!result.ok) {
      if (result.error === "R2_NOT_CONFIGURED") {
        return res.status(503).json({ ok: false, message: "El almacenamiento de imágenes no está configurado." });
      }
      return res.status(400).json({ ok: false, message: "Formato de imagen no permitido (usa JPG, PNG o WEBP)." });
    }
    return res.json({ ok: true, data: result.data });
  };

  organizerAvatarConfirm = async (req: Request, res: Response) => {
    const key = typeof req.body?.key === "string" ? req.body.key : "";
    const result = await this.service.confirmOrganizerAvatar(req.user!.id_user, key);
    if (!result.ok) {
      if (result.error === "R2_NOT_CONFIGURED") {
        return res.status(503).json({ ok: false, message: "El almacenamiento de imágenes no está configurado." });
      }
      if (result.error === "UPLOAD_NOT_FOUND") {
        return res.status(404).json({ ok: false, message: "No se encontró la imagen subida. Inténtalo de nuevo." });
      }
      if (result.error === "BAD_FILE") {
        return res.status(400).json({ ok: false, message: "La imagen es inválida o muy pesada." });
      }
      return res.status(400).json({ ok: false, message: "Solicitud inválida." });
    }
    return res.json({ ok: true, data: result.data });
  };

  organizerAvatarRemove = async (req: Request, res: Response) => {
    const result = await this.service.removeOrganizerAvatar(req.user!.id_user);
    if (!result.ok) {
      if (result.error === "R2_NOT_CONFIGURED") {
        return res.status(503).json({ ok: false, message: "El almacenamiento de imágenes no está configurado." });
      }
      return res.status(404).json({ ok: false, message: "Usuario no encontrado" });
    }
    return res.json({ ok: true, data: result.data });
  };

  // DELETE /api/v1/users/me — elimina la cuenta (datos personales fuera).
  deleteMe = async (req: Request, res: Response) => {
    const result = await this.service.deleteAccount(req.user!.id_user);
    if (!result.ok) return res.status(404).json({ ok: false, message: "Usuario no encontrado" });
    return res.json({ ok: true });
  };
}
