import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../middlewares/wrap_async_middleware";
import { authRequired } from "../middlewares/auth_required_middleware";
import { requireRole } from "../middlewares/require_role_middleware";
import { SuperadminRepository } from "./superadmin_repository";
import { ClubsRepository } from "../clubs/clubs_repository";
import { confirmHandler, crestKey, headerKey, uploadUrlHandler } from "../clubs/clubs_router";
import { deleteObject } from "../media/r2_client";
import { NotificationsRepository } from "../notifications/notifications_repository";
import DB from "../db/db_configuration";
import { hashPassword } from "../bcrypt/bcrypt";
import { ROLE_IDS, getSuperadminEmails, isEnvSuperadmin, loadSuperadmins } from "../core/constants/roles";
import { UserRepository } from "../users/user_repository";
import { UserService } from "../users/user_service";
import { createDemoAccount, deleteDemoAccount, deleteTrialAccount, demoPassword, slugOf } from "../demo/demo_seeder";
import { mailConfigured, sendMail } from "../core/mailer";
import { trialAccessEmail } from "../emails/trial_access";
import { GIFT_FRAMES, cancelGift, listSentGifts, sendGift } from "../gifts/gifts_repository";
import { SHOP_FRAMES, givePaletitas, listGrants, listShop, removeGrant, setShopItem } from "../gifts/paletitas_repository";
import { systemStatus } from "../core/health/system_monitor";
import { readMetrics } from "../core/health/metrics_recorder";
import { scanConfigured, scanSheet } from "./sheet_scan";

const router = Router();
const repo = new SuperadminRepository();
const clubs = new ClubsRepository();
const users = new UserService(new UserRepository());
const notifications = new NotificationsRepository(DB.getPool());

// Estricto: "superadmin" nada más — a diferencia de casi todas las otras
// rutas de este backend, acá NO se quiere que un admin común entre (el
// bypass de requireRole es al revés: superadmin pasa cualquier gate de
// "admin", pero un admin normal no puede pasar este de "superadmin").
router.use(authRequired, requireRole("superadmin"));

const playersQuerySchema = z.object({
  q: z.string().trim().max(100).default(""),
  filter: z.enum(["all", "enrolled", "new"]).default("all"),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const roleSchema = z.object({
  role: z.enum(["admin", "player"]),
});

const catalogSchema = z.object({
  name: z.string().trim().min(2).max(150),
  comuna: z.string().trim().max(80).nullable().optional(),
});
const assignAdminSchema = z.object({ email: z.string().trim().email().nullable() });
const approveClubSchema = z.object({ name: z.string().trim().min(2).max(150).optional() });

// ── Escanear hoja de grupo (prueba) ──────────────────────────
// POST /api/v1/superadmin/scan-sheet { image: base64, mediaType }
// Solo lee y devuelve; no guarda resultados.
const scanSchema = z.object({
  image: z.string().min(100).max(12_000_000),
  mediaType: z.enum(["image/jpeg", "image/png", "image/webp"]).default("image/jpeg"),
});
router.post(
  "/scan-sheet",
  asyncHandler(async (req, res) => {
    if (!scanConfigured()) {
      res.status(503).json({ ok: false, message: "Falta ANTHROPIC_API_KEY en el servidor" });
      return;
    }
    const body = scanSchema.parse(req.body);
    const t0 = Date.now();
    const data = await scanSheet(body.image, body.mediaType);
    res.json({ ok: true, data, ms: Date.now() - t0 });
  })
);

// ── Catálogo de clubes ───────────────────────────────────────

// GET /api/v1/superadmin/clubs
router.get(
  "/clubs",
  asyncHandler(async (_req, res) => res.json({ ok: true, data: await clubs.listCatalog() }))
);

// POST /api/v1/superadmin/clubs — agregar un club al catálogo
router.post(
  "/clubs",
  asyncHandler(async (req, res) => {
    const p = catalogSchema.safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: "Datos inválidos" });
    const r = await clubs.addToCatalog(p.data.name, p.data.comuna ?? null);
    if (!r.ok) return res.status(409).json({ ok: false, message: "Ya existe un club con ese nombre" });
    return res.status(201).json({ ok: true, data: { id_club: r.data } });
  })
);

// PATCH /api/v1/superadmin/clubs/:id_club — corregir nombre y comuna
router.patch(
  "/clubs/:id_club",
  asyncHandler(async (req, res) => {
    const p = catalogSchema.safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: "Datos inválidos" });
    const r = await clubs.updateCatalogClub(req.params.id_club, p.data.name, p.data.comuna ?? null);
    if (!r.ok) {
      return r.error === "CLUB_NAME_TAKEN"
        ? res.status(409).json({ ok: false, message: "Ya existe un club con ese nombre" })
        : res.status(404).json({ ok: false, message: "Club no encontrado" });
    }
    return res.json({ ok: true });
  })
);

// DELETE /api/v1/superadmin/clubs/:id_club — sus socios quedan sin club
router.delete(
  "/clubs/:id_club",
  asyncHandler(async (req, res) => {
    const r = await clubs.deleteFromCatalog(req.params.id_club);
    if (!r.ok) {
      return r.error === "CLUB_HAS_ADMIN"
        ? res.status(409).json({ ok: false, message: "Primero quita el administrador del club" })
        : res.status(404).json({ ok: false, message: "Club no encontrado" });
    }
    await Promise.all([
      deleteObject(headerKey(req.params.id_club)).catch(() => {}),
      deleteObject(crestKey(req.params.id_club)).catch(() => {}),
    ]);
    return res.json({ ok: true });
  })
);

// Escudo del club — mismo flujo que el dueño, para los clubes sin administrador.
router.post(
  "/clubs/:id_club/crest/upload-url",
  asyncHandler(async (req, res) => uploadUrlHandler(req, res, crestKey(req.params.id_club)))
);
router.post(
  "/clubs/:id_club/crest",
  asyncHandler(async (req, res) =>
    confirmHandler(req, res, crestKey(req.params.id_club), (url) => clubs.setCrestUrl(req.params.id_club, url))
  )
);
router.delete(
  "/clubs/:id_club/crest",
  asyncHandler(async (req, res) => {
    await clubs.setCrestUrl(req.params.id_club, null);
    await deleteObject(crestKey(req.params.id_club)).catch(() => {});
    return res.json({ ok: true });
  })
);

// PATCH /api/v1/superadmin/clubs/:id_club/admin — body: { email } (null = quitar)
router.patch(
  "/clubs/:id_club/admin",
  asyncHandler(async (req, res) => {
    const p = assignAdminSchema.safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: "Escribe un correo válido" });
    const r = await clubs.assignAdmin(req.params.id_club, p.data.email);
    if (!r.ok) {
      if (r.error === "USER_NOT_FOUND") return res.status(404).json({ ok: false, message: "No hay ninguna cuenta con ese correo" });
      if (r.error === "ALREADY_HAS_CLUB") return res.status(409).json({ ok: false, message: "Esa cuenta ya administra otro club" });
      return res.status(404).json({ ok: false, message: "Club no encontrado" });
    }
    return res.json({ ok: true });
  })
);

// GET /api/v1/superadmin/club-requests — pedidos de club nuevo pendientes
router.get(
  "/club-requests",
  asyncHandler(async (_req, res) => res.json({ ok: true, data: await clubs.listClubRequests() }))
);

// POST /api/v1/superadmin/club-requests/:id_request/approve — body: { name? }
router.post(
  "/club-requests/:id_request/approve",
  asyncHandler(async (req, res) => {
    const p = approveClubSchema.safeParse(req.body ?? {});
    if (!p.success) return res.status(400).json({ ok: false, message: "Nombre inválido" });
    const r = await clubs.approveClubRequest(req.params.id_request, req.user!.id_user, p.data.name);
    if (!r.ok) {
      if (r.error === "CLUB_NAME_TAKEN") return res.status(409).json({ ok: false, message: "Ya existe un club con ese nombre" });
      return res.status(404).json({ ok: false, message: "Solicitud no encontrada" });
    }
    await notifications.create({
      idUser: r.data.idUser,
      type: "club_join_approved",
      title: "Agregamos tu club",
      message: `${r.data.name} ya está en MyTTM y quedaste en ese club.`,
    });
    return res.json({ ok: true });
  })
);

// POST /api/v1/superadmin/club-requests/:id_request/reject
router.post(
  "/club-requests/:id_request/reject",
  asyncHandler(async (req, res) => {
    const r = await clubs.rejectClubRequest(req.params.id_request, req.user!.id_user);
    if (!r.ok) return res.status(404).json({ ok: false, message: "Solicitud no encontrada" });
    // Rechazo silencioso: al jugador no le llega ninguna notificación.
    return res.json({ ok: true });
  })
);

// GET /api/v1/superadmin/admins
router.get(
  "/admins",
  asyncHandler(async (_req, res) => {
    const rows = await repo.listAdmins();
    return res.json({ ok: true, data: rows });
  })
);

// PATCH /api/v1/superadmin/admins/:id/community — body { hidden }: saca o vuelve
// a mostrar a ese organizador en "Comunidad".
router.patch(
  "/admins/:id/community",
  asyncHandler(async (req, res) => {
    const p = z.object({ hidden: z.boolean() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: "Datos inválidos" });
    const r = await DB.getPool().query(`UPDATE users SET community_hidden = $2 WHERE id_user = $1 RETURNING community_hidden`, [
      String(req.params.id),
      p.data.hidden,
    ]);
    if (!r.rowCount) return res.status(404).json({ ok: false, message: "No existe" });
    return res.json({ ok: true, data: r.rows[0] });
  })
);

// GET /api/v1/superadmin/system-status — salud del servidor: memoria,
// retraso, tráfico, tareas automáticas y base de datos, con alertas.
router.get(
  "/system-status",
  asyncHandler(async (_req, res) => {
    return res.json({ ok: true, data: await systemStatus() });
  })
);

// GET /api/v1/superadmin/metrics?hours=24[&format=csv] — registro por minuto
// del servidor (consultas, tiempos, procesador, memoria, base, caché).
router.get(
  "/metrics",
  asyncHandler(async (req, res) => {
    const hours = Math.min(24 * 120, Math.max(1, Number(req.query.hours) || 24));
    const rows = await readMetrics(hours);
    if (req.query.format !== "csv") return res.json({ ok: true, data: rows });
    const cols = ["minute", "requests", "errors", "p50_ms", "p95_ms", "p99_ms", "max_ms", "cpu_pct", "rss_mb", "heap_mb", "loop_p99_ms", "db_max_busy", "db_max_wait", "cache_hits", "cache_misses", "cache_shared", "clients", "live_tournaments"];
    const top = (r: any) => (r.top_routes ?? []).slice(0, 5).map((t: any) => `${t.route} ${t.n}x ${t.avg_ms}ms`).join(" | ");
    const csv = [[...cols, "top_routes"].join(","), ...rows.map((r: any) => [...cols.map((c) => r[c]), `"${top(r).replace(/"/g, "'")}"`].join(","))].join("\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="myttm-servidor-${hours}h.csv"`);
    // BOM al inicio: Excel lo abre con tildes bien.
    return res.send("﻿" + csv);
  })
);

// GET /api/v1/superadmin/stats — KPIs generales de la plataforma
router.get(
  "/stats",
  asyncHandler(async (_req, res) => {
    const data = await repo.getPlatformStats();
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/superadmin/stats/downloads — descargas del APK (ver
// app_version_router /download): totales, hoy, 7 y 30 días, web vs app, y
// por día los últimos 30.
router.get(
  "/stats/downloads",
  asyncHandler(async (_req, res) => {
    const data = await repo.getDownloadStats();
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/superadmin/stats/registrations?days=30
router.get(
  "/stats/registrations",
  asyncHandler(async (req, res) => {
    const daysRaw = Number(req.query.days ?? 30);
    const days = Number.isInteger(daysRaw) ? Math.min(365, Math.max(7, daysRaw)) : 30;
    const rows = await repo.getRegistrationsByDay(days);
    return res.json({ ok: true, data: rows });
  })
);

// GET /api/v1/superadmin/stats/gender
router.get(
  "/stats/gender",
  asyncHandler(async (_req, res) => {
    const rows = await repo.getGenderBreakdown();
    return res.json({ ok: true, data: rows });
  })
);

// GET /api/v1/superadmin/stats/countries
router.get(
  "/stats/countries",
  asyncHandler(async (_req, res) => {
    const rows = await repo.getCountryBreakdown();
    return res.json({ ok: true, data: rows });
  })
);

// GET /api/v1/superadmin/stats/monthly-registrations?months=12
router.get(
  "/stats/monthly-registrations",
  asyncHandler(async (req, res) => {
    const monthsRaw = Number(req.query.months ?? 12);
    const months = Number.isInteger(monthsRaw) ? Math.min(36, Math.max(3, monthsRaw)) : 12;
    const rows = await repo.getMonthlyRegistrationsByRole(months);
    return res.json({ ok: true, data: rows });
  })
);

// GET /api/v1/superadmin/stats/top-clubs
router.get(
  "/stats/top-clubs",
  asyncHandler(async (_req, res) => {
    const rows = await repo.getTopClubsByMembers();
    return res.json({ ok: true, data: rows });
  })
);

// GET /api/v1/superadmin/players?q=&filter=all|enrolled&limit=&offset=
router.get(
  "/players",
  asyncHandler(async (req, res) => {
    const p = playersQuerySchema.safeParse(req.query);
    if (!p.success) return res.status(400).json({ ok: false, message: "Parámetros inválidos" });
    const data = await repo.listPlayers({
      q: p.data.q,
      enrolledOnly: p.data.filter === "enrolled",
      newOnly: p.data.filter === "new",
      limit: p.data.limit,
      offset: p.data.offset,
    });
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/superadmin/users/search?q=
router.get(
  "/users/search",
  asyncHandler(async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (q.length < 2) return res.status(400).json({ ok: false, message: "La búsqueda debe tener al menos 2 caracteres" });
    const rows = await repo.searchUsers(q);
    return res.json({ ok: true, data: rows });
  })
);

// POST /api/v1/superadmin/users/:id_user/role   body: { role: "admin" | "player" }
router.post(
  "/users/:id_user/role",
  asyncHandler(async (req, res) => {
    const p = roleSchema.safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: "Datos inválidos", issues: p.error.issues });
    const updated = await repo.setUserRole(req.params.id_user, p.data.role);
    if (!updated) return res.status(404).json({ ok: false, message: "Usuario no encontrado" });
    return res.json({ ok: true, data: updated });
  })
);

// DELETE /api/v1/superadmin/users/:id_user — igual que "eliminar mi cuenta":
// la fila se anonimiza (sus partidos y rankings son también de los rivales).
const deletionMessages = {
  NOT_FOUND: [404, "Jugador no encontrado"],
  SUPERADMIN: [403, "Un superadministrador no se puede eliminar desde acá"],
  CLUB_ADMIN: [409, "Administra un club: primero quítalo como administrador del club"],
  HAS_TOURNAMENTS: [409, "Creó campeonatos: no se puede eliminar sin dejarlos sin organizador"],
} as const;

router.delete(
  "/users/:id_user",
  asyncHandler(async (req, res) => {
    if (!z.string().uuid().safeParse(req.params.id_user).success) {
      return res.status(404).json({ ok: false, message: "Jugador no encontrado" });
    }
    if (req.params.id_user === req.user!.id_user) {
      return res.status(403).json({ ok: false, message: "No puedes eliminar tu propia cuenta desde acá" });
    }
    const blocker = await repo.deletionBlocker(req.params.id_user);
    if (blocker) {
      const [status, message] = deletionMessages[blocker];
      return res.status(status).json({ ok: false, message });
    }
    const result = await users.deleteAccount(req.params.id_user);
    if (!result.ok) return res.status(404).json({ ok: false, message: "Jugador no encontrado" });
    return res.json({ ok: true });
  })
);

// ── Súper usuarios ───────────────────────────────────────────
// Los de la variable SUPERADMIN_EMAILS (fijos) + los agregados desde acá.

// GET /api/v1/superadmin/superadmins
router.get(
  "/superadmins",
  asyncHandler(async (_req, res) => {
    const emails = getSuperadminEmails();
    const added = await DB.getPool().query(
      `SELECT LOWER(s.email) AS email, s.created_at,
              NULLIF(TRIM(CONCAT(a.first_name, ' ', a.last_name)), '') AS added_by_name
         FROM superadmins s LEFT JOIN users a ON a.id_user = s.added_by`
    );
    const meta = new Map(added.rows.map((r: any) => [r.email, r]));
    const users = await DB.getPool().query(
      `SELECT LOWER(email) AS email, NULLIF(TRIM(CONCAT(first_name, ' ', last_name)), '') AS name
         FROM users WHERE LOWER(email) = ANY($1::text[])`,
      [emails]
    );
    const names = new Map(users.rows.map((r: any) => [r.email, r.name]));
    const data = emails
      .map((email) => ({
        email,
        name: names.get(email) ?? null,
        has_account: names.has(email),
        fixed: isEnvSuperadmin(email),
        added_at: (meta.get(email) as any)?.created_at ?? null,
        added_by_name: (meta.get(email) as any)?.added_by_name ?? null,
      }))
      .sort((a, b) => Number(b.fixed) - Number(a.fixed) || a.email.localeCompare(b.email));
    return res.json({ ok: true, data });
  })
);

// Crea la cuenta (organizador) para un súper usuario que todavía no tiene, o
// le cambia la contraseña si ya existe.
async function ensureAccount(email: string, password: string, firstName?: string, lastName?: string) {
  const hash = await hashPassword(password);
  const found = await DB.getPool().query<{ id_user: string }>(`SELECT id_user FROM users WHERE LOWER(email) = $1`, [email]);
  if (found.rows[0]) {
    await DB.getPool().query(`UPDATE users SET password_hash = $2 WHERE id_user = $1`, [found.rows[0].id_user, hash]);
    return "updated" as const;
  }
  await DB.getPool().query(
    `INSERT INTO users (email, password_hash, id_role, first_name, last_name) VALUES ($1, $2, $3, $4, $5)`,
    [email, hash, ROLE_IDS.admin, firstName || null, lastName || null]
  );
  return "created" as const;
}

const passwordSchema = z.string().min(8, "La contraseña debe tener al menos 8 caracteres").max(100);

// POST /api/v1/superadmin/superadmins — body { email, password?, first_name?, last_name? }.
// Con contraseña: si la cuenta no existe se crea (organizador) y queda lista para entrar.
// Sin contraseña: se activa cuando esa persona se registre con ese correo.
router.post(
  "/superadmins",
  asyncHandler(async (req, res) => {
    const p = z
      .object({
        email: z.string().trim().email(),
        password: passwordSchema.optional(),
        first_name: z.string().trim().max(100).optional(),
        last_name: z.string().trim().max(100).optional(),
      })
      .safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: p.error.issues[0]?.message ?? "Datos inválidos" });
    const email = p.data.email.toLowerCase();
    if (p.data.password) await ensureAccount(email, p.data.password, p.data.first_name, p.data.last_name);
    await DB.getPool().query(
      `INSERT INTO superadmins (email, added_by) VALUES ($1, $2) ON CONFLICT (email) DO NOTHING`,
      [email, req.user!.id_user]
    );
    await loadSuperadmins(DB.getPool());
    return res.status(201).json({ ok: true });
  })
);

// POST /api/v1/superadmin/organizers — body { email, password, first_name, last_name }.
// Crea la cuenta de un organizador que todavía no tiene cuenta (queda lista para
// entrar con esa contraseña). Si el correo ya tiene cuenta, no se toca su
// contraseña: solo se le da el rol de organizador.
router.post(
  "/organizers",
  asyncHandler(async (req, res) => {
    const p = z
      .object({
        email: z.string().trim().email("Correo inválido"),
        password: passwordSchema,
        first_name: z.string().trim().min(1, "Falta el nombre").max(100),
        last_name: z.string().trim().max(100).optional(),
      })
      .safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: p.error.issues[0]?.message ?? "Datos inválidos" });
    const email = p.data.email.toLowerCase();
    const pool = DB.getPool();
    const found = await pool.query<{ id_user: string }>(`SELECT id_user FROM users WHERE LOWER(email) = $1`, [email]);
    if (found.rows[0]) {
      await pool.query(`UPDATE users SET id_role = $2 WHERE id_user = $1`, [found.rows[0].id_user, ROLE_IDS.admin]);
      return res.json({ ok: true, data: { result: "promoted" } });
    }
    await pool.query(
      `INSERT INTO users (email, password_hash, id_role, first_name, last_name) VALUES ($1, $2, $3, $4, $5)`,
      [email, await hashPassword(p.data.password), ROLE_IDS.admin, p.data.first_name, p.data.last_name || null]
    );
    return res.status(201).json({ ok: true, data: { result: "created" } });
  })
);

// PATCH /api/v1/superadmin/superadmins/:email/password — body { password }: fija o
// cambia la contraseña de ese súper usuario (crea la cuenta si todavía no existe).
router.patch(
  "/superadmins/:email/password",
  asyncHandler(async (req, res) => {
    const email = String(req.params.email).trim().toLowerCase();
    const p = z.object({ password: passwordSchema }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: p.error.issues[0]?.message ?? "Contraseña inválida" });
    if (!getSuperadminEmails().includes(email)) return res.status(404).json({ ok: false, message: "Ese correo no es súper usuario" });
    const result = await ensureAccount(email, p.data.password);
    return res.json({ ok: true, data: { result } });
  })
);

// DELETE /api/v1/superadmin/superadmins/:email — los fijos (variable de entorno) no se quitan;
// tampoco uno mismo (para no quedarse fuera).
router.delete(
  "/superadmins/:email",
  asyncHandler(async (req, res) => {
    const email = String(req.params.email).trim().toLowerCase();
    if (isEnvSuperadmin(email)) return res.status(400).json({ ok: false, message: "Este súper usuario es fijo: se quita en la configuración del servidor" });
    const me = await DB.getPool().query(`SELECT LOWER(email) AS email FROM users WHERE id_user = $1`, [req.user!.id_user]);
    if (me.rows[0]?.email === email) return res.status(400).json({ ok: false, message: "No puedes quitarte a ti mismo" });
    await DB.getPool().query(`DELETE FROM superadmins WHERE LOWER(email) = $1`, [email]);
    await loadSuperadmins(DB.getPool());
    return res.json({ ok: true });
  })
);

// ── Solicitudes de demo (formulario público /demo) ───────────

// GET /api/v1/superadmin/demo-requests
router.get(
  "/demo-requests",
  asyncHandler(async (_req, res) => {
    const r = await DB.getPool().query(
      `SELECT id_demo_request, name, email, phone, organization, org_type, players, message, lang, created_at, contacted_at
         FROM demo_requests ORDER BY created_at DESC LIMIT 300`
    );
    return res.json({ ok: true, data: r.rows });
  })
);

// PATCH /api/v1/superadmin/demo-requests/:id — marcar/desmarcar "contactado"
router.patch(
  "/demo-requests/:id",
  asyncHandler(async (req, res) => {
    const p = z.object({ contacted: z.boolean() }).safeParse(req.body);
    const id = Number(req.params.id);
    if (!p.success || !Number.isInteger(id)) return res.status(400).json({ ok: false, message: "Datos inválidos" });
    const r = await DB.getPool().query(
      `UPDATE demo_requests SET contacted_at = CASE WHEN $2 THEN NOW() ELSE NULL END
        WHERE id_demo_request = $1 RETURNING contacted_at`,
      [id, p.data.contacted]
    );
    if (!r.rowCount) return res.status(404).json({ ok: false, message: "No existe" });
    return res.json({ ok: true, data: r.rows[0] });
  })
);

// ── Cuentas demo (organizador temporal con un campeonato de ejemplo) ──

// GET /api/v1/superadmin/demos — cuentas demo activas
router.get(
  "/demos",
  asyncHandler(async (_req, res) => {
    const r = await DB.getPool().query(
      `SELECT u.id_user, u.email, u.organizer_first_name AS label, u.created_at, u.demo_expires_at
         FROM users u WHERE u.demo_expires_at IS NOT NULL ORDER BY u.created_at DESC`
    );
    return res.json({ ok: true, data: r.rows });
  })
);

// POST /api/v1/superadmin/demos — body { label? }: crea la cuenta y devuelve el
// acceso (la contraseña solo se ve acá; para dársela a quien la pidió).
router.post(
  "/demos",
  asyncHandler(async (req, res) => {
    const p = z
      .object({
        label: z.string().trim().max(100).optional(),
        password: z.string().min(6, "La contraseña debe tener al menos 6 caracteres").max(100).optional().or(z.literal("")),
      })
      .safeParse(req.body ?? {});
    if (!p.success) return res.status(400).json({ ok: false, message: p.error.issues[0]?.message ?? "Datos inválidos" });
    const label = p.data.label || null;
    const demo = await createDemoAccount({ organization: label, contactName: label, password: p.data.password || null });
    return res.status(201).json({
      ok: true,
      data: { id_user: demo.idUser, email: demo.email, password: demo.password, expires_at: demo.expiresAt },
    });
  })
);

// PATCH /api/v1/superadmin/demos/:id/password — body { password }: cambia la contraseña de la demo.
router.patch(
  "/demos/:id/password",
  asyncHandler(async (req, res) => {
    const p = z.object({ password: z.string().min(6, "La contraseña debe tener al menos 6 caracteres").max(100) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: p.error.issues[0]?.message ?? "Contraseña inválida" });
    const r = await DB.getPool().query(
      `UPDATE users SET password_hash = $2 WHERE id_user = $1 AND demo_expires_at IS NOT NULL`,
      [String(req.params.id), await hashPassword(p.data.password)]
    );
    if (!r.rowCount) return res.status(404).json({ ok: false, message: "Esa demo ya no existe" });
    return res.json({ ok: true });
  })
);

// DELETE /api/v1/superadmin/demos/:id — borra la demo antes de que venza.
router.delete(
  "/demos/:id",
  asyncHandler(async (req, res) => {
    await deleteDemoAccount(String(req.params.id));
    return res.json({ ok: true });
  })
);

// ── Cuentas demo (organizador, sin vencimiento) ───────────────
// La cuenta no vence: queda hasta que el súper usuario la elimine. Es
// cerrada: sus campeonatos son siempre privados y no reciben inscripciones
// de jugadores reales (migración 119). users.trial_expires_at es solo la
// marca de cuenta demo; va a 100 años y nadie la compara con la fecha.

// GET /api/v1/superadmin/trials — cuentas demo
router.get(
  "/trials",
  asyncHandler(async (_req, res) => {
    const r = await DB.getPool().query(
      `SELECT u.id_user, u.email,
              TRIM(CONCAT(u.organizer_first_name, ' ', u.organizer_last_name)) AS name,
              u.created_at, u.trial_expires_at, u.trial_sent_to AS sent_to,
              (SELECT COUNT(*)::int FROM tournaments t WHERE t.created_by = u.id_user) AS tournaments
         FROM users u
        WHERE u.trial_expires_at IS NOT NULL AND u.deleted_at IS NULL
        ORDER BY u.created_at DESC`
    );
    return res.json({ ok: true, data: r.rows });
  })
);

// Manda el correo con el acceso (plantilla en src/emails/trial_access.ts) a
// `to`; `login` es el correo de la cuenta demo con que entra.
// Devuelve si salió; si no, el panel muestra el acceso para pasarlo a mano.
async function sendTrialAccess(to: string, login: string, name: string | null, password: string) {
  const m = trialAccessEmail({ name, email: login, password });
  return sendMail(to, m.subject, m.html, m.text);
}

// POST /api/v1/superadmin/trials — body { email, name? }: crea una cuenta demo
// NUEVA (demo-<nombre>@myttm.cl) y le manda el acceso
// a `email` (puede ser de alguien que ya tiene cuenta). La contraseña vuelve
// en la respuesta por si el correo no sale.
router.post(
  "/trials",
  asyncHandler(async (req, res) => {
    const p = z
      .object({
        email: z.string().trim().toLowerCase().email("Correo inválido").max(200),
        name: z.string().trim().max(100).optional().or(z.literal("")),
      })
      .safeParse(req.body ?? {});
    if (!p.success) return res.status(400).json({ ok: false, message: p.error.issues[0]?.message ?? "Datos inválidos" });
    const sendTo = p.data.email;
    const name = p.data.name || null;
    const pool = DB.getPool();
    // Correo de la cuenta demo: a partir del nombre (o del correo de destino).
    const slug = slugOf(name ?? sendTo.split("@")[0]) || "organizador";
    let login = `demo-${slug}@myttm.cl`;
    for (let n = 2; (await pool.query(`SELECT 1 FROM users WHERE LOWER(email) = $1`, [login])).rowCount; n++) {
      login = `demo-${slug}${n}@myttm.cl`;
    }
    const password = demoPassword();
    // Sin nombre: "Organizador" (lo cambia en su perfil).
    const [first, ...rest] = (name ?? "Organizador").split(/\s+/);
    const last = rest.join(" ");
    const u = await pool.query(
      `INSERT INTO users (email, password_hash, id_role, first_name, last_name, organizer_first_name, organizer_last_name, trial_expires_at, trial_sent_to)
       VALUES ($1, $2, $3, $4::text, $5::text, $4::text, $5::text, now() + interval '100 years', $6)
       RETURNING id_user`,
      [login, await hashPassword(password), ROLE_IDS.admin, first, last, sendTo]
    );
    const sent = await sendTrialAccess(sendTo, login, name, password);
    return res.status(201).json({
      ok: true,
      data: { id_user: u.rows[0].id_user, email: login, sent_to: sendTo, password, sent },
    });
  })
);

// POST /api/v1/superadmin/trials/:id/resend — contraseña nueva y se vuelve a
// mandar el correo (la anterior no se guarda en claro, no se puede reenviar).
router.post(
  "/trials/:id/resend",
  asyncHandler(async (req, res) => {
    const password = demoPassword();
    const r = await DB.getPool().query(
      `UPDATE users SET password_hash = $2 WHERE id_user = $1 AND trial_expires_at IS NOT NULL
       RETURNING email, trial_sent_to, NULLIF(TRIM(CONCAT(organizer_first_name, ' ', organizer_last_name)), 'Organizador') AS name`,
      [String(req.params.id), await hashPassword(password)]
    );
    if (!r.rowCount) return res.status(404).json({ ok: false, message: "Esa prueba ya no existe" });
    const row = r.rows[0];
    const sendTo = row.trial_sent_to ?? row.email;
    const sent = await sendTrialAccess(sendTo, row.email, row.name, password);
    return res.json({ ok: true, data: { email: row.email, sent_to: sendTo, password, sent } });
  })
);

// DELETE /api/v1/superadmin/trials/:id — elimina la cuenta demo con sus
// campeonatos y jugadores ficticios (ver deleteTrialAccount).
router.delete(
  "/trials/:id",
  asyncHandler(async (req, res) => {
    const ok = await deleteTrialAccount(String(req.params.id));
    if (!ok) return res.status(404).json({ ok: false, message: "Esa demo ya no existe" });
    return res.json({ ok: true });
  })
);

// GET /api/v1/superadmin/trials/email-preview — el correo de acceso con datos
// de ejemplo, para verlo en el panel antes de mandarlo.
router.get(
  "/trials/email-preview",
  asyncHandler(async (_req, res) => {
    const m = trialAccessEmail({
      name: "Club Ñuñoa",
      email: "demo-clubnunoa@myttm.cl",
      password: "abcd-efgh-jkmn",
    });
    return res.json({ ok: true, data: { subject: m.subject, html: m.html, mailConfigured } });
  })
);

// POST /api/v1/superadmin/trials/:id/activate — pasa a cuenta completa. Sus
// campeonatos dejan de ser demo (siguen privados hasta que los publique); el
// de práctica no.
router.post(
  "/trials/:id/activate",
  asyncHandler(async (req, res) => {
    const r = await DB.getPool().query(
      `UPDATE users SET trial_expires_at = NULL WHERE id_user = $1 AND trial_expires_at IS NOT NULL`,
      [String(req.params.id)]
    );
    if (!r.rowCount) return res.status(404).json({ ok: false, message: "Esa demo ya no existe" });
    await DB.getPool().query(`UPDATE tournaments SET is_demo = FALSE WHERE created_by = $1 AND is_demo AND NOT is_practice`, [
      String(req.params.id),
    ]);
    return res.json({ ok: true });
  })
);

// PATCH /api/v1/superadmin/trials/:id/password — body { password }
router.patch(
  "/trials/:id/password",
  asyncHandler(async (req, res) => {
    const p = z.object({ password: z.string().min(6, "La contraseña debe tener al menos 6 caracteres").max(100) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: p.error.issues[0]?.message ?? "Contraseña inválida" });
    const r = await DB.getPool().query(
      `UPDATE users SET password_hash = $2 WHERE id_user = $1 AND trial_expires_at IS NOT NULL`,
      [String(req.params.id), await hashPassword(p.data.password)]
    );
    if (!r.rowCount) return res.status(404).json({ ok: false, message: "Esa prueba ya no existe" });
    return res.json({ ok: true });
  })
);

// ── Ranking MyTTM: qué campeonatos suman ─────────────────────
// El ranking general de la plataforma solo suma los campeonatos aprobados
// acá (migración 103). Los rankings de cada organizador no cambian.

// GET /api/v1/superadmin/myttm-ranking/tournaments — campeonatos puntuables
router.get(
  "/myttm-ranking/tournaments",
  asyncHandler(async (_req, res) => {
    const r = await DB.getPool().query(
      `SELECT t.id_tournament, t.tournament_name, t.event_date::text AS event_date, t.ranking_level, t.counts_myttm,
              COALESCE(NULLIF(TRIM(COALESCE(o.organizer_first_name, '') || ' ' || COALESCE(o.organizer_last_name, '')), ''),
                       NULLIF(TRIM(COALESCE(o.first_name, '') || ' ' || COALESCE(o.last_name, '')), ''), o.email) AS organizer,
              EXISTS (SELECT 1 FROM tournament_categories tc WHERE tc.id_tournament = t.id_tournament AND tc.phase = 'finished') AS has_finished
       FROM tournaments t
       JOIN users o ON o.id_user = t.created_by
       WHERE t.is_ranked AND t.status <> 'cancelled' AND NOT t.is_demo AND t.kind = 'tournament'
       ORDER BY t.event_date DESC NULLS LAST, t.tournament_name`
    );
    return res.json({ ok: true, data: r.rows });
  })
);

const countsMyttmSchema = z.object({ counts: z.boolean() });

// PATCH /api/v1/superadmin/myttm-ranking/tournaments/:id — aprobar o sacar
router.patch(
  "/myttm-ranking/tournaments/:id",
  asyncHandler(async (req, res) => {
    const { counts } = countsMyttmSchema.parse(req.body);
    const r = await DB.getPool().query(
      `UPDATE tournaments SET counts_myttm = $2 WHERE id_tournament = $1 RETURNING id_tournament, counts_myttm`,
      [String(req.params.id), counts]
    );
    if (r.rowCount === 0) return res.status(404).json({ ok: false, message: "Campeonato no encontrado" });
    return res.json({ ok: true, data: r.rows[0] });
  })
);

// ── Regalos (marcos de avatar) ───────────────────────────────

// GET /api/v1/superadmin/gifts — los últimos enviados, abiertos o no
router.get(
  "/gifts",
  asyncHandler(async (_req, res) => res.json({ ok: true, data: await listSentGifts() }))
);

// POST /api/v1/superadmin/gifts — body { id_user, frame }. Se puede mandar
// uno que ya tiene: solo vuelve a ver la caja.
router.post(
  "/gifts",
  asyncHandler(async (req, res) => {
    const p = z.object({ id_user: z.string().uuid(), frame: z.enum(GIFT_FRAMES) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: "Elige a quién y qué regalo" });
    const sent = await sendGift(p.data.id_user, p.data.frame, req.user!.id_user);
    if (!sent) return res.status(404).json({ ok: false, message: "Esa cuenta ya no existe" });
    return res.status(201).json({ ok: true });
  })
);

// DELETE /api/v1/superadmin/gifts/:id_gift — anular uno sin abrir
router.delete(
  "/gifts/:id_gift",
  asyncHandler(async (req, res) => {
    const id = String(req.params.id_gift);
    const done = z.string().uuid().safeParse(id).success && (await cancelGift(id));
    if (!done) return res.status(409).json({ ok: false, message: "Ya lo abrió: no se puede anular" });
    return res.json({ ok: true });
  })
);

// ── Tienda de marcos (se canjean con paletitas) ──────────────

// GET /api/v1/superadmin/frame-shop
router.get(
  "/frame-shop",
  asyncHandler(async (_req, res) => res.json({ ok: true, data: await listShop() }))
);

// PUT /api/v1/superadmin/frame-shop/:frame — body { price, for_sale }. Sacarlo
// de la tienda no se lo quita a quien ya lo canjeó.
router.put(
  "/frame-shop/:frame",
  asyncHandler(async (req, res) => {
    const p = z
      .object({ frame: z.string().refine((f) => (SHOP_FRAMES as readonly string[]).includes(f)), price: z.number().int().min(0).max(10000), for_sale: z.boolean() })
      .safeParse({ ...req.body, frame: req.params.frame });
    if (!p.success) return res.status(400).json({ ok: false, message: "Pon un precio entre 0 (gratis) y 10.000 paletitas" });
    await setShopItem(p.data);
    return res.json({ ok: true });
  })
);

// GET /api/v1/superadmin/paletitas — las últimas que se dieron a mano
router.get(
  "/paletitas",
  asyncHandler(async (_req, res) => res.json({ ok: true, data: await listGrants() }))
);

// POST /api/v1/superadmin/paletitas — body { id_user, amount }
router.post(
  "/paletitas",
  asyncHandler(async (req, res) => {
    const p = z.object({ id_user: z.string().uuid(), amount: z.number().int().min(1).max(1000) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: "Elige a quién y entre 1 y 1.000 paletitas" });
    const balance = await givePaletitas(p.data.id_user, p.data.amount, req.user!.id_user);
    if (balance === null) return res.status(404).json({ ok: false, message: "Esa cuenta ya no existe" });
    return res.status(201).json({ ok: true, data: { balance } });
  })
);

// DELETE /api/v1/superadmin/paletitas/:id_grant — quitarlas
router.delete(
  "/paletitas/:id_grant",
  asyncHandler(async (req, res) => {
    const id = String(req.params.id_grant);
    const done = z.string().uuid().safeParse(id).success && (await removeGrant(id));
    if (!done) return res.status(404).json({ ok: false, message: "Ya no están" });
    return res.json({ ok: true });
  })
);

export default router;
