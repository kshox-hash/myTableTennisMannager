import { Router } from "express";
import { z } from "zod";
import DB from "../db/db_configuration";
import { comparePassword, hashPassword } from "../bcrypt/bcrypt";
import { authRequired } from "../middlewares/auth_required_middleware";
import { requireRole } from "../middlewares/require_role_middleware";
import { validateBody } from "../middlewares/validate_body_middleware";
import { asyncHandler } from "../middlewares/wrap_async_middleware";
import { UserRepository } from "../users/user_repository";
import { UserService } from "../users/user_service";
import { UserController } from "../users/user_controller";
import { updateProfileSchema, quickCreatePlayerSchema } from "../users/schema/user_schema";

const userRouter = Router();

const repo = new UserRepository();
const service = new UserService(repo);
const controller = new UserController(service);

// GET /api/v1/users/me
userRouter.get("/me", authRequired, asyncHandler(controller.me));

// PUT /api/v1/users/me/avatar-frame — ponerse o sacarse un marco de avatar
userRouter.put("/me/avatar-frame", authRequired, asyncHandler(controller.setAvatarFrame));

// PUT /api/v1/users/me/password — body { current_password?, new_password }.
// Pide la contraseña actual si la cuenta tiene una; una cuenta solo con Google
// (sin contraseña) puede ponerse una sin la actual.
userRouter.put(
  "/me/password",
  authRequired,
  asyncHandler(async (req, res) => {
    const p = z
      .object({
        current_password: z.string().max(100).optional(),
        new_password: z.string().min(8, "La contraseña nueva debe tener al menos 8 caracteres").max(100),
      })
      .safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: p.error.issues[0]?.message ?? "Datos inválidos" });
    const pool = DB.getPool();
    const r = await pool.query<{ password_hash: string | null }>(
      `SELECT password_hash FROM users WHERE id_user = $1 AND deleted_at IS NULL`,
      [req.user!.id_user]
    );
    if (!r.rows[0]) return res.status(404).json({ ok: false, message: "Cuenta no encontrada" });
    const current = r.rows[0].password_hash;
    if (current) {
      if (!p.data.current_password || !(await comparePassword(p.data.current_password, current))) {
        return res.status(400).json({ ok: false, message: "La contraseña actual no es correcta" });
      }
    }
    await pool.query(`UPDATE users SET password_hash = $2 WHERE id_user = $1`, [req.user!.id_user, await hashPassword(p.data.new_password)]);
    return res.json({ ok: true, data: { hadPassword: !!current } });
  })
);

// GET /api/v1/users/me/stats
userRouter.get("/me/stats", authRequired, asyncHandler(controller.stats));

// GET /api/v1/users/admin/search?q= — admin busca jugadores para inscribirlos manualmente
userRouter.get(
  "/admin/search",
  authRequired,
  requireRole("admin"),
  asyncHandler(controller.adminSearchPlayers)
);

// GET /api/v1/users/find?q= — "Buscar jugador" de la app: nombre o correo exacto (sin devolver correos)
userRouter.get("/find", authRequired, asyncHandler(controller.findPlayers));

// GET /api/v1/users/lookup?email= — buscador de la barra (jugador y admin), match exacto
userRouter.get("/lookup", authRequired, asyncHandler(controller.lookupByEmail));

// POST /api/v1/users/admin/quick-create — crea un jugador sin cuenta (walk-in) para inscribirlo
userRouter.post(
  "/admin/quick-create",
  authRequired,
  requireRole("admin"),
  validateBody(quickCreatePlayerSchema),
  asyncHandler(controller.adminQuickCreatePlayer)
);

// GET /api/v1/users/:id_user/profile
userRouter.get("/:id_user/profile", authRequired, asyncHandler(controller.publicProfile));

// GET /api/v1/users/:id_user/public-card — sin auth, para las páginas públicas del sitio
userRouter.get("/:id_user/public-card", asyncHandler(controller.publicCard));

// PATCH /api/v1/users/me
userRouter.patch(
  "/me",
  authRequired,
  validateBody(updateProfileSchema),
  asyncHandler(controller.updateMe)
);

// DELETE /api/v1/users/me — eliminar la cuenta (exigido por Google Play)
userRouter.delete("/me", authRequired, asyncHandler(controller.deleteMe));

// --- Avatar (foto de perfil) — subida directa a Cloudflare R2 ---
// POST /api/v1/users/me/avatar/upload-url  → URL firmada para el PUT a R2
userRouter.post("/me/avatar/upload-url", authRequired, asyncHandler(controller.avatarUploadUrl));
// POST /api/v1/users/me/avatar  → confirma la subida y guarda la URL pública
userRouter.post("/me/avatar", authRequired, asyncHandler(controller.avatarConfirm));
// DELETE /api/v1/users/me/avatar
userRouter.delete("/me/avatar", authRequired, asyncHandler(controller.avatarRemove));

// --- Foto de organizador — separada de la de jugador de arriba (ver
// AdminProfilePage.tsx / 055_organizer_avatar.sql) ---
userRouter.post("/me/organizer-avatar/upload-url", authRequired, asyncHandler(controller.organizerAvatarUploadUrl));
userRouter.post("/me/organizer-avatar", authRequired, asyncHandler(controller.organizerAvatarConfirm));
userRouter.delete("/me/organizer-avatar", authRequired, asyncHandler(controller.organizerAvatarRemove));

export default userRouter;
