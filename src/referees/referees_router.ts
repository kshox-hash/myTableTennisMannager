import { Router } from "express";
import { z } from "zod";
import DB from "../db/db_configuration";
import { asyncHandler } from "../middlewares/wrap_async_middleware";
import { authRequired } from "../middlewares/auth_required_middleware";
import { requireRole } from "../middlewares/require_role_middleware";
import { hashPassword } from "../bcrypt/bcrypt";
import { REFEREE_EMAIL_DOMAIN, ROLE_IDS, refereeEmail } from "../core/constants/roles";

/**
 * Árbitros de cada organizador: cuentas con rol "referee" que el organizador
 * crea para sus mesas (una tablet o celular por mesa). Entran con usuario y
 * contraseña, solo ven "Arbitrar" y su perfil, y la pantalla de arbitraje
 * aparece sola cuando la mesa de control les asigna un partido.
 */

const router = Router();
const pool = () => DB.getPool();

type RefereeRow = { id_user: string; first_name: string | null; last_name: string | null; email: string; created_at: string };

const toJson = (r: RefereeRow) => ({
  id_user: r.id_user,
  first_name: r.first_name,
  last_name: r.last_name,
  username: r.email.replace(`@${REFEREE_EMAIL_DOMAIN}`, ""),
  created_at: r.created_at,
});

const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9._-]{3,30}$/, "El usuario lleva de 3 a 30 letras, números, punto o guion (sin espacios ni tildes)");
const passwordSchema = z.string().min(6, "La contraseña debe tener al menos 6 caracteres").max(100);

const createSchema = z.object({
  first_name: z.string().trim().min(1, "Escribe el nombre").max(60),
  last_name: z.string().trim().max(60).optional().default(""),
  username: usernameSchema,
  password: passwordSchema,
});

/**
 * Dueños de las listas que puedo usar: la mía y, si me paso un campeonato,
 * la del dueño y la de cada coorganizador de ese campeonato (así la mesa de
 * control comparte los árbitros del campeonato).
 */
async function ownersFor(me: string, tournamentId?: string): Promise<string[]> {
  if (!tournamentId) return [me];
  const r = await pool().query<{ id_user: string }>(
    `SELECT t.created_by AS id_user FROM tournaments t
      WHERE t.id_tournament = $1
        AND (t.created_by = $2 OR EXISTS (SELECT 1 FROM tournament_organizers o WHERE o.id_tournament = t.id_tournament AND o.id_user = $2))
     UNION
     SELECT o.id_user FROM tournament_organizers o
      WHERE o.id_tournament = $1
        AND EXISTS (SELECT 1 FROM tournaments t WHERE t.id_tournament = $1
                     AND (t.created_by = $2 OR EXISTS (SELECT 1 FROM tournament_organizers x WHERE x.id_tournament = $1 AND x.id_user = $2)))`,
    [tournamentId, me]
  );
  return [...new Set([me, ...r.rows.map((x) => x.id_user)])];
}

// GET /api/v1/referees?tournament=<id> — mis árbitros (y los del equipo del campeonato)
router.get(
  "/",
  authRequired,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const tournamentId = typeof req.query.tournament === "string" && req.query.tournament ? req.query.tournament : undefined;
    const owners = await ownersFor(req.user!.id_user, tournamentId);
    const r = await pool().query<RefereeRow & { mine: boolean }>(
      `SELECT id_user, first_name, last_name, email, created_at
         FROM users
        WHERE referee_owner = ANY($1::uuid[]) AND id_role = $2
        ORDER BY (referee_owner = $3) DESC, first_name NULLS LAST, last_name NULLS LAST`,
      [owners, ROLE_IDS.referee, req.user!.id_user]
    );
    return res.json({ ok: true, data: r.rows.map(toJson) });
  })
);

// POST /api/v1/referees { first_name, last_name?, username, password }
router.post(
  "/",
  authRequired,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const parsed = createSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ ok: false, message: parsed.error.issues[0]?.message ?? "Datos inválidos" });
    const { first_name, last_name, username, password } = parsed.data;
    const email = refereeEmail(username);
    const taken = await pool().query(`SELECT 1 FROM users WHERE LOWER(email) = $1`, [email]);
    if ((taken.rowCount ?? 0) > 0) return res.status(409).json({ ok: false, message: "Ese usuario ya existe: elige otro" });
    const r = await pool().query<RefereeRow>(
      `INSERT INTO users (email, password_hash, id_role, first_name, last_name, referee_owner)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id_user, first_name, last_name, email, created_at`,
      [email, await hashPassword(password), ROLE_IDS.referee, first_name, last_name || null, req.user!.id_user]
    );
    return res.status(201).json({ ok: true, data: toJson(r.rows[0]) });
  })
);

// PATCH /api/v1/referees/:id_user { first_name?, last_name?, password? } — solo el dueño
router.patch(
  "/:id_user",
  authRequired,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const parsed = z
      .object({
        first_name: z.string().trim().min(1, "Escribe el nombre").max(60).optional(),
        last_name: z.string().trim().max(60).optional(),
        password: passwordSchema.optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ ok: false, message: parsed.error.issues[0]?.message ?? "Datos inválidos" });
    const { first_name, last_name, password } = parsed.data;
    const r = await pool().query<RefereeRow>(
      `UPDATE users SET
         first_name = COALESCE($3, first_name),
         last_name = CASE WHEN $4::text IS NULL THEN last_name ELSE NULLIF($4, '') END,
         password_hash = COALESCE($5, password_hash)
       WHERE id_user = $1 AND referee_owner = $2 AND id_role = $6
       RETURNING id_user, first_name, last_name, email, created_at`,
      [req.params.id_user, req.user!.id_user, first_name ?? null, last_name ?? null, password ? await hashPassword(password) : null, ROLE_IDS.referee]
    );
    if (!r.rows[0]) return res.status(404).json({ ok: false, message: "Árbitro no encontrado" });
    return res.json({ ok: true, data: toJson(r.rows[0]) });
  })
);

// DELETE /api/v1/referees/:id_user — solo el dueño. Los partidos que tenía
// asignados quedan sin árbitro (referee_id ON DELETE SET NULL).
router.delete(
  "/:id_user",
  authRequired,
  requireRole("admin"),
  asyncHandler(async (req, res) => {
    const r = await pool().query(`DELETE FROM users WHERE id_user = $1 AND referee_owner = $2 AND id_role = $3`, [
      req.params.id_user,
      req.user!.id_user,
      ROLE_IDS.referee,
    ]);
    if ((r.rowCount ?? 0) === 0) return res.status(404).json({ ok: false, message: "Árbitro no encontrado" });
    return res.json({ ok: true, data: { deleted: true } });
  })
);

// GET /api/v1/referees/me — perfil del árbitro: su nombre, usuario y quién lo agregó
router.get(
  "/me",
  authRequired,
  requireRole("referee"),
  asyncHandler(async (req, res) => {
    const r = await pool().query<RefereeRow & { owner_first: string | null; owner_last: string | null; owner_org_first: string | null; owner_org_last: string | null }>(
      `SELECT u.id_user, u.first_name, u.last_name, u.email, u.created_at,
              o.first_name AS owner_first, o.last_name AS owner_last,
              o.organizer_first_name AS owner_org_first, o.organizer_last_name AS owner_org_last
         FROM users u LEFT JOIN users o ON o.id_user = u.referee_owner
        WHERE u.id_user = $1`,
      [req.user!.id_user]
    );
    const row = r.rows[0];
    if (!row) return res.status(404).json({ ok: false, message: "Cuenta no encontrada" });
    const owner =
      [row.owner_org_first ?? row.owner_first, row.owner_org_first ? row.owner_org_last : row.owner_last].filter(Boolean).join(" ") || null;
    return res.json({ ok: true, data: { ...toJson(row), owner_name: owner } });
  })
);

export default router;
