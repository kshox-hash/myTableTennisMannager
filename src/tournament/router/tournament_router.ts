import { Router, type Response } from "express";
import DB from "../../db/db_configuration";
import { AdminTournamentController } from "../admin/admin_tournament_controller";
import { AdminTournamentService } from "../admin/admin_tournament_service";
import { AdminTournamentRepository } from "../admin/admin_tournament_repository";

import { authRequired } from "../../middlewares/auth_required_middleware";
import { requireRole } from "../../middlewares/require_role_middleware";
import { validateBody } from "../../middlewares/validate_body_middleware";
import { asyncHandler } from "../../middlewares/wrap_async_middleware";
import { cancelRequest, listRequests, myRequests, requestLink, respondRequest } from "../admin/account_link_requests";
import { LinkError, listLinks, planLink, unlinkAccount } from "../admin/account_link";
import { finishTournament } from "../admin/finish_tournament";
import { saveTournamentSchedule } from "../admin/tournament_schedule";
import { z } from "zod";
import { RANKED_PLAYERS_CTE, RankingRepository } from "../../ranking/ranking_repository";
import { requireTournamentOwnership } from "../../middlewares/require_tournament_ownership_middleware";
import { closeAbsentMatchesAfterAttendance } from "../../brackets/absent_close";
import { listUndoPoints, previewUndo, undoToPoint } from "../../activity/undo_history";

import {
  createTournamentSchema,
  updateTournamentSchema,
  adminAddPlayerSchema,
} from "../scheme/tournament_scheme";

const router = Router();

const repository = new AdminTournamentRepository();
const service = new AdminTournamentService(repository);
const controller = new AdminTournamentController(service);

// LIST TOURNAMENTS (player / jugador) — solo authRequired, sin requireRole
router.get(
  "/player/tournaments",
  authRequired,
  asyncHandler(controller.adminListTournaments)
);

// UN TORNEO PUNTUAL (player / jugador) — ej. tocar un evento del calendario
router.get(
  "/player/tournaments/:id_tournament",
  authRequired,
  asyncHandler(controller.getTournamentById)
);

// CREATE TOURNAMENT
router.post(
  "/admin/create/tournament",
  authRequired,
  requireRole("admin"),
  validateBody(createTournamentSchema),
  asyncHandler(controller.adminCreateTournament)
);

// LIST ALL TOURNAMENTS
router.get(
  "/admin/tournaments",
  authRequired,
  requireRole("admin"),
  asyncHandler(controller.adminListTournaments)
);

// MY STATS (perfil de organizador) — antes de /my para que no lo tape ningún patrón
router.get(
  "/admin/get/tournaments/my/stats",
  authRequired,
  requireRole("admin"),
  asyncHandler(controller.adminGetMyStats)
);

// MY TOURNAMENTS
router.get(
  "/admin/get/tournaments/my",
  authRequired,
  requireRole("admin"),
  asyncHandler(controller.adminGetMyTournaments)
);

// UPDATE TOURNAMENT (solo el organizador)
router.patch(
  "/admin/tournaments/:id_tournament",
  authRequired,
  requireRole("admin"),
  validateBody(updateTournamentSchema),
  requireTournamentOwnership(),
  asyncHandler(controller.adminUpdateTournament)
);

// FINALIZAR CAMPEONATO en cualquier momento (solo el organizador): cierra
// las categorías abiertas (sin podio), borra los partidos pendientes y avisa.
router.post(
  "/admin/tournaments/:id_tournament/finish",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(async (req, res) => {
    const r = await finishTournament(String(req.params.id_tournament), req.user!.id_user);
    if (!r.ok) return res.status(r.status).json({ ok: false, message: r.message });
    return res.json({ ok: true, data: { categories: r.categories, cancelled_matches: r.cancelledMatches } });
  })
);

// RANKING DEL CAMPEONATO: a qué ranking del organizador suma. Los rankings
// son del dueño del campeonato (created_by), aunque lo cambie un co-organizador.
const rankingRepo = new RankingRepository();

router.get(
  "/admin/tournaments/:id_tournament/ranking",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(async (req, res) => {
    const r = await DB.getPool().query(
      `SELECT t.created_by, t.id_ranking, t.is_ranked, rk.name AS ranking_name,
              (EXISTS (SELECT 1 FROM tournament_categories tc WHERE tc.id_tournament = t.id_tournament)
               AND NOT EXISTS (SELECT 1 FROM tournament_categories tc WHERE tc.id_tournament = t.id_tournament AND tc.phase <> 'finished')) AS finished
       FROM tournaments t
       LEFT JOIN rankings rk ON rk.id_ranking = t.id_ranking
       WHERE t.id_tournament = $1`,
      [req.params.id_tournament]
    );
    const t = r.rows[0];
    if (!t) return res.status(404).json({ ok: false, message: "Campeonato no encontrado" });
    const rankings = await rankingRepo.listOwnerRankings(t.created_by);
    return res.json({
      ok: true,
      data: { id_ranking: t.id_ranking, ranking_name: t.ranking_name, is_ranked: t.is_ranked, finished: t.finished, rankings },
    });
  })
);

// TABLA COMPLETA DEL RANKING DEL CAMPEONATO — la que usa Sembrado con "Interno"
// (Oro y categorías normales, sin Plata). La ve todo el equipo (dueño,
// coorganizador e invitado), para revisar quién suma y quién no. Marca los
// inscritos de este campeonato y avisa cuando un inscrito no aparece pero hay
// alguien con su mismo nombre en el ranking (otra cuenta: los puntos quedaron
// repartidos).
router.get(
  "/admin/tournaments/:id_tournament/ranking-table",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(undefined, { allowViewer: true }),
  asyncHandler(async (req, res) => {
    const pool = DB.getPool();
    const t = (await pool.query<{ created_by: string; id_ranking: string | null }>(
      `SELECT created_by, id_ranking FROM tournaments WHERE id_tournament = $1`,
      [req.params.id_tournament]
    )).rows[0];
    if (!t) return res.status(404).json({ ok: false, message: "Campeonato no encontrado" });
    const idRanking = t.id_ranking ?? (await rankingRepo.resolveRankingId(t.created_by));
    const name = idRanking
      ? (await pool.query<{ name: string }>(`SELECT name FROM rankings WHERE id_ranking = $1`, [idRanking])).rows[0]?.name ?? null
      : null;
    const rows = idRanking ? await rankingRepo.getOrganizerRanking(t.created_by, 2000, "sembrado", idRanking) : [];
    // Qué campeonatos junta este ranking (para ver si falta alguno)
    const included = idRanking
      ? (await pool.query<{ tournament_name: string; is_ranked: boolean; event_date: string | null }>(
          `SELECT tournament_name, is_ranked, event_date::text FROM tournaments
           WHERE id_ranking = $1 AND status <> 'cancelled' ORDER BY COALESCE(event_date, created_at::date) DESC`,
          [idRanking]
        )).rows
      : [];
    // Club con que juega en ESTE campeonato (el de la inscripción; si no, el del perfil)
    const enrolled = (await pool.query<{ id_user: string; first_name: string | null; last_name: string | null; club: string | null }>(
      `SELECT DISTINCT ON (u.id_user) u.id_user, u.first_name, u.last_name, cl.name AS club
       FROM enrollments e JOIN users u ON u.id_user = e.id_user
       LEFT JOIN clubs cl ON cl.id_club = COALESCE(e.club_override, u.id_club)
       WHERE e.id_tournament = $1 AND e.status = 'active' AND NOT u.is_team
       ORDER BY u.id_user, (e.club_override IS NULL)`,
      [req.params.id_tournament]
    )).rows;
    const norm = (a: string | null, b: string | null) =>
      `${a ?? ""} ${b ?? ""}`.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
    const aliases = idRanking ? await rankingRepo.getRankingAliases(idRanking) : new Map<string, string>();
    const enrolledClub = new Map<string, string>();
    for (const e of enrolled) if (e.club) enrolledClub.set(aliases.get(e.id_user) ?? e.id_user, e.club);
    // Un inscrito unido a otra cuenta cuenta como inscrita la principal
    const enrolledIds = new Set(enrolled.map((e) => aliases.get(e.id_user) ?? e.id_user));
    const inRanking = new Set(rows.map((r) => r.id_user));
    const byName = new Map<string, string[]>();
    for (const r of rows) {
      const k = norm(r.first_name, r.last_name);
      if (k) byName.set(k, [...(byName.get(k) ?? []), r.id_user]);
    }
    // Inscritos que no están en el ranking pero hay alguien con su mismo nombre (otra cuenta)
    const mismatches = enrolled
      .filter((e) => !aliases.has(e.id_user) && !inRanking.has(e.id_user) && byName.has(norm(e.first_name, e.last_name)))
      .map((e) => ({ id_user: e.id_user, name: `${e.first_name ?? ""} ${e.last_name ?? ""}`.trim(), same_name_ids: byName.get(norm(e.first_name, e.last_name)) }));
    const nameOf = new Map<string, string>();
    for (const r of rows) nameOf.set(r.id_user, `${r.first_name ?? ""} ${r.last_name ?? ""}`.trim() || r.email);
    for (const e of enrolled) if (!nameOf.has(e.id_user)) nameOf.set(e.id_user, `${e.first_name ?? ""} ${e.last_name ?? ""}`.trim());
    const aliasList = idRanking
      ? (await pool.query<{ id_user: string; id_user_main: string; alias_name: string; main_name: string }>(
          `SELECT a.id_user, a.id_user_main,
                  TRIM(COALESCE(u1.first_name,'') || ' ' || COALESCE(u1.last_name,'')) AS alias_name,
                  TRIM(COALESCE(u2.first_name,'') || ' ' || COALESCE(u2.last_name,'')) AS main_name
           FROM ranking_player_aliases a
           JOIN users u1 ON u1.id_user = a.id_user JOIN users u2 ON u2.id_user = a.id_user_main
           WHERE a.id_ranking = $1 ORDER BY a.created_at DESC`,
          [idRanking]
        )).rows
      : [];
    // Inscritos que no suman nada en el ranking (para unirlos a mano)
    const unranked = enrolled
      .filter((e) => !aliases.has(e.id_user) && !inRanking.has(e.id_user))
      .map((e) => ({ id_user: e.id_user, name: nameOf.get(e.id_user) ?? "" }))
      .sort((x, y) => x.name.localeCompare(y.name));
    return res.json({
      ok: true,
      data: {
        id_ranking: idRanking,
        ranking_name: name,
        tournaments: included.map((x) => ({ name: x.tournament_name, is_ranked: x.is_ranked, date: x.event_date })),
        rows: rows.map((r) => ({
          id_user: r.id_user,
          name: `${r.first_name ?? ""} ${r.last_name ?? ""}`.trim() || r.email,
          club: enrolledClub.get(r.id_user) ?? r.club_name,
          points: r.ranking_points,
          position: r.ranking_position,
          played: r.matches_played,
          won: r.matches_won,
          enrolled: enrolledIds.has(r.id_user),
          duplicate_name: (byName.get(norm(r.first_name, r.last_name))?.length ?? 0) > 1,
        })),
        mismatches,
        aliases: aliasList,
        unranked,
      },
    });
  })
);

// "MISMO JUGADOR" EN EL RANKING DEL CAMPEONATO (sin enlazar cuentas). Lo
// hace el dueño o un coorganizador; queda en ese ranking para todos sus
// campeonatos. Pide que el campeonato tenga un ranking asignado.
const rankingAliasSchema = z.object({ id_user: z.string().uuid(), id_user_main: z.string().uuid() });
async function tournamentRankingId(idTournament: string): Promise<string | null> {
  const r = await DB.getPool().query<{ id_ranking: string | null }>(`SELECT id_ranking FROM tournaments WHERE id_tournament = $1`, [idTournament]);
  return r.rows[0]?.id_ranking ?? null;
}
router.post(
  "/admin/tournaments/:id_tournament/ranking-aliases",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  validateBody(rankingAliasSchema),
  asyncHandler(async (req, res) => {
    const { id_user, id_user_main } = req.body as z.infer<typeof rankingAliasSchema>;
    if (id_user === id_user_main) return res.status(400).json({ ok: false, message: "Es el mismo jugador" });
    const idRanking = await tournamentRankingId(req.params.id_tournament);
    if (!idRanking) return res.status(409).json({ ok: false, message: "Primero asigna un ranking a este campeonato (la medalla 🏅)." });
    const pool = DB.getPool();
    // La principal no puede ser a su vez alias de otra: se sigue hasta la raíz
    const root = (await pool.query<{ id_user_main: string }>(
      `SELECT id_user_main FROM ranking_player_aliases WHERE id_ranking = $1 AND id_user = $2`, [idRanking, id_user_main]
    )).rows[0]?.id_user_main ?? id_user_main;
    if (root === id_user) return res.status(400).json({ ok: false, message: "Esa unión ya existe al revés" });
    await pool.query(
      `INSERT INTO ranking_player_aliases (id_ranking, id_user, id_user_main, created_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id_ranking, id_user) DO UPDATE SET id_user_main = EXCLUDED.id_user_main, created_by = EXCLUDED.created_by, created_at = now()`,
      [idRanking, id_user, root, req.user!.id_user]
    );
    // Lo que apuntaba al alias ahora apunta a la principal
    await pool.query(`UPDATE ranking_player_aliases SET id_user_main = $3 WHERE id_ranking = $1 AND id_user_main = $2`, [idRanking, id_user, root]);
    return res.json({ ok: true });
  })
);
router.delete(
  "/admin/tournaments/:id_tournament/ranking-aliases/:id_user",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(async (req, res) => {
    const idRanking = await tournamentRankingId(req.params.id_tournament);
    if (!idRanking) return res.json({ ok: true });
    await DB.getPool().query(`DELETE FROM ranking_player_aliases WHERE id_ranking = $1 AND id_user = $2`, [idRanking, req.params.id_user]);
    return res.json({ ok: true });
  })
);

const rankingChoiceSchema = z.object({
  mode: z.enum(["new", "existing", "none"]),
  name: z.string().trim().min(1).max(80).optional(),
  id_ranking: z.string().uuid().optional(),
});

// Visibilidad del campeonato (público / interno / privado), editable en
// cualquier momento — también con el campeonato empezado (antes había que
// cambiarlo directo en la base).
const visibilitySchema = z.object({ visibility: z.enum(["public", "internal", "private"]) });

router.patch(
  "/admin/tournaments/:id_tournament/visibility",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  validateBody(visibilitySchema),
  asyncHandler(async (req, res) => {
    const { visibility } = req.body as z.infer<typeof visibilitySchema>;
    const r = await DB.getPool().query(
      `UPDATE tournaments SET visibility = $2 WHERE id_tournament = $1 RETURNING visibility`,
      [String(req.params.id_tournament), visibility]
    );
    if (!r.rows[0]) return res.status(404).json({ ok: false, message: "Campeonato no encontrado" });
    return res.json({ ok: true, data: { visibility: r.rows[0].visibility } });
  })
);

// MARCO DE REGALO (solo superadmin): quien vincule su cuenta en este
// campeonato se gana ese marco de avatar (ej. Interclubes → "cordillera").
// null = no regala nada. Ver giveGiftFrame en admin/account_link.ts.
const giftFrameSchema = z.object({ frame: z.enum(["cordillera"]).nullable() });

router.get(
  "/admin/tournaments/:id_tournament/gift-frame",
  authRequired,
  requireRole("superadmin"),
  asyncHandler(async (req, res) => {
    const r = await DB.getPool().query(`SELECT gift_avatar_frame FROM tournaments WHERE id_tournament = $1`, [String(req.params.id_tournament)]);
    if (!r.rows[0]) return res.status(404).json({ ok: false, message: "Campeonato no encontrado" });
    return res.json({ ok: true, data: { frame: r.rows[0].gift_avatar_frame } });
  })
);

router.patch(
  "/admin/tournaments/:id_tournament/gift-frame",
  authRequired,
  requireRole("superadmin"),
  validateBody(giftFrameSchema),
  asyncHandler(async (req, res) => {
    const { frame } = req.body as z.infer<typeof giftFrameSchema>;
    const r = await DB.getPool().query(
      `UPDATE tournaments SET gift_avatar_frame = $2 WHERE id_tournament = $1 RETURNING gift_avatar_frame`,
      [String(req.params.id_tournament), frame]
    );
    if (!r.rows[0]) return res.status(404).json({ ok: false, message: "Campeonato no encontrado" });
    return res.json({ ok: true, data: { frame: r.rows[0].gift_avatar_frame } });
  })
);

router.post(
  "/admin/tournaments/:id_tournament/ranking",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  validateBody(rankingChoiceSchema),
  asyncHandler(async (req, res) => {
    const { mode, name, id_ranking } = req.body as z.infer<typeof rankingChoiceSchema>;
    const id = String(req.params.id_tournament);
    const owner = await DB.getPool().query(`SELECT created_by, id_ranking FROM tournaments WHERE id_tournament = $1`, [id]);
    const createdBy: string | undefined = owner.rows[0]?.created_by;
    const previousRanking: string | null = owner.rows[0]?.id_ranking ?? null;
    if (!createdBy) return res.status(404).json({ ok: false, message: "Campeonato no encontrado" });

    let rankingId: string | null = null;
    if (mode === "new") {
      if (!name) return res.status(400).json({ ok: false, message: "Falta el nombre del ranking" });
      // Dos rankings con el mismo nombre no se distinguen en la lista.
      const taken = (await rankingRepo.listOwnerRankings(createdBy)).some(
        (r) => r.name.trim().toLowerCase() === name.trim().toLowerCase()
      );
      if (taken) {
        return res.status(409).json({ ok: false, message: "Ya tienes un ranking con ese nombre: elígelo en \"Sumar a un ranking que ya tengo\"" });
      }
      rankingId = await rankingRepo.createRanking(createdBy, name);
    } else if (mode === "existing") {
      const r = id_ranking ? await rankingRepo.getRanking(id_ranking) : null;
      if (!r || r.id_owner !== createdBy) return res.status(400).json({ ok: false, message: "Ese ranking no es de este organizador" });
      rankingId = r.id_ranking;
    }
    // "none": no suma a ningún ranking (tampoco al general de la plataforma).
    await DB.getPool().query(`UPDATE tournaments SET id_ranking = $2, is_ranked = $3 WHERE id_tournament = $1`, [
      id,
      rankingId,
      mode !== "none",
    ]);
    // Historial del ranking (ver migración 094): se saca del anterior y se suma al nuevo.
    if (previousRanking !== rankingId) {
      if (previousRanking) {
        await DB.getPool().query(
          `INSERT INTO ranking_log (id_ranking, id_tournament, action, id_user) VALUES ($1, $2, 'removed', $3)`,
          [previousRanking, id, req.user!.id_user]
        );
      }
      if (rankingId) {
        await DB.getPool().query(
          `INSERT INTO ranking_log (id_ranking, id_tournament, action, id_user) VALUES ($1, $2, 'added', $3)`,
          [rankingId, id, req.user!.id_user]
        );
      }
    }
    return res.json({ ok: true, data: { id_ranking: rankingId, is_ranked: mode !== "none" } });
  })
);

// DÍAS DEL CAMPEONATO: día y hora de cada categoría (+ horas por jornada).
const scheduleSchema = z
  .object({
    day_hours: z.number().int().min(1).max(16).optional(),
    categories: z
      .array(
        z.object({
          id_category: z.string().uuid(),
          play_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
          start_time: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/).nullable(),
        })
      )
      .max(100),
  })
  .strict();
router.put(
  "/admin/tournaments/:id_tournament/schedule",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  validateBody(scheduleSchema),
  asyncHandler(async (req, res) => {
    const r = await saveTournamentSchedule(String(req.params.id_tournament), req.body.day_hours, req.body.categories);
    if (!r.ok) return res.status(r.status).json({ ok: false, message: r.message });
    return res.json({ ok: true, data: { end_date: r.end_date } });
  })
);

// HORARIO DE GRUPOS Y LLAVE de una categoría: lo que el organizador configura
// en Fechas y horarios (la web calcula y dibuja; acá solo se guarda).
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const groupScheduleSchema = z
  .object({
    // null = lo del campeonato (hora de la categoría, mesas, minutos según sets).
    start: hhmm.nullable(),
    tables: z.number().int().min(1).max(200).nullable(),
    matchMinutes: z.number().min(1).max(600).nullable(),
    breakMinutes: z.number().min(0).max(1440),
    photo: z.boolean(),
    bracketName: z.string().max(60),
    silverName: z.string().max(60),
    base: z.string().max(60),
    overrides: z.record(z.string().regex(/^(r\d{1,3}|break|photo|bracket|silver)[se]$/), hhmm),
    finals: z
      .array(
        z
          .object({
            start: hhmm.nullable(),
            end: z.union([hhmm, z.literal("")]).nullable(),
            label: z.string().max(40),
            detail: z.string().max(60),
            bracket: z.enum(["bracket", "silver"]),
          })
          .strict()
      )
      .max(40),
  })
  .strict();
router.get(
  "/admin/tournaments/:id_tournament/categories/:id_category/group-schedule",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(undefined, { allowViewer: true }),
  asyncHandler(async (req, res) => {
    const r = await DB.getPool().query(
      `SELECT group_schedule FROM tournament_categories WHERE id_category = $1 AND id_tournament = $2`,
      [String(req.params.id_category), String(req.params.id_tournament)]
    );
    if (!r.rows[0]) return res.status(404).json({ ok: false, message: "Categoría no encontrada" });
    return res.json({ ok: true, data: { config: r.rows[0].group_schedule ?? null } });
  })
);
router.put(
  "/admin/tournaments/:id_tournament/categories/:id_category/group-schedule",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  validateBody(groupScheduleSchema),
  asyncHandler(async (req, res) => {
    const r = await DB.getPool().query(
      `UPDATE tournament_categories SET group_schedule = $1::jsonb WHERE id_category = $2 AND id_tournament = $3`,
      [JSON.stringify(req.body), String(req.params.id_category), String(req.params.id_tournament)]
    );
    if (!r.rowCount) return res.status(404).json({ ok: false, message: "Categoría no encontrada" });
    return res.json({ ok: true });
  })
);

// CANCEL TOURNAMENT (solo el organizador)
router.post(
  "/admin/tournaments/:id_tournament/cancel",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(controller.adminCancelTournament)
);

// DELETE TOURNAMENT (borrado real en cascada, solo el organizador) — usado
// puntualmente para limpieza de datos de prueba; no tiene botón en la UI.
router.delete(
  "/admin/tournaments/:id_tournament",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(controller.adminDeleteTournament)
);

// BITÁCORA DE ACTIVIDAD
router.get(
  "/admin/tournaments/:id_tournament/activity",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(undefined, { allowViewer: true }),
  asyncHandler(controller.adminGetActivity)
);

// HISTORIAL PARA DESHACER (Actividad, como un Ctrl+Z)
router.get(
  "/admin/tournaments/:id_tournament/history",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(undefined, { allowViewer: true }),
  asyncHandler(async (req, res) => {
    const rows = await listUndoPoints(req.params.id_tournament as string);
    res.json({ ok: true, data: rows });
  })
);

// Antes de confirmar: cuántos resultados se perderían (también los de árbitros).
router.get(
  "/admin/tournaments/:id_tournament/history/:id_point/preview",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(async (req, res) => {
    const result = await previewUndo(req.params.id_tournament as string, req.params.id_point as string);
    if (!result.ok) return res.status(404).json({ ok: false, message: "Ese cambio ya no está en el historial." });
    res.json({ ok: true, data: { lostResults: result.lostResults, gainedResults: result.gainedResults } });
  })
);

router.post(
  "/admin/tournaments/:id_tournament/history/:id_point/undo",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(async (req, res) => {
    const result = await undoToPoint(req.params.id_tournament as string, req.params.id_point as string, req.user!.id_user);
    if (!result.ok) {
      return res.status(404).json({ ok: false, message: "Ese cambio ya no está en el historial (quizás ya se deshizo)." });
    }
    res.json({ ok: true, data: result });
  })
);

// ENROLLMENTS BY TOURNAMENT
router.get(
  "/admin/tournaments/:id_tournament/enrollments",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(undefined, { allowViewer: true }),
  asyncHandler(controller.adminGetTournamentEnrollments)
);

// CATEGORIES WITH ENROLLED COUNT
router.get(
  "/admin/tournaments/:id_tournament/categories",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(undefined, { allowViewer: true }),
  asyncHandler(controller.adminGetTournamentCategories)
);

// PLAYERS BY CATEGORY
router.get(
  "/admin/tournaments/:id_tournament/category/:id_category/players",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(undefined, { allowViewer: true }),
  asyncHandler(controller.adminGetCategoryPlayers)
);

// UPDATE CATEGORY PRIORITY (cola de orden entre categorías, flechas arriba/abajo)
router.patch(
  "/admin/tournaments/:id_tournament/category/:id_category/priority",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(controller.adminUpdateCategoryPriority)
);

// CERRAR/REABRIR INSCRIPCIONES DE UNA CATEGORÍA (también lo que desbloquea
// la pestaña Sembrado, ver CategoryWorkspace.tsx en el frontend)
router.patch(
  "/admin/tournaments/:id_tournament/category/:id_category/status",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(controller.adminUpdateCategoryStatus)
);

// "EMPEZAR CAMPEONATO" / CANCELAR SEMBRADO — bloquea o desbloquea el botón,
// persiste en el servidor (sobrevive recargar la página).
router.patch(
  "/admin/tournaments/:id_tournament/category/:id_category/seeding-in-progress",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(controller.adminSetSeedingInProgress)
);

// REMOVE ENROLLMENT (admin cancels)
router.post(
  "/admin/tournaments/:id_tournament/enrollments/remove",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(controller.adminRemoveEnrollment)
);

// POSICIÓN EN EL RANKING GENERAL DE LOS INSCRITOS — aparte de la lista porque
// suma los puntos de toda la plataforma, y la lista se recarga seguido.
router.get(
  "/admin/tournaments/:id_tournament/enrollments/ranks",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(async (req, res) => {
    // ?source=interno: el ranking propio al que suma este campeonato (el mismo
    // que usa Sembrado con "Interno"); sin asignar, el más reciente del organizador.
    if (req.query.source === "interno") {
      const pool = DB.getPool();
      const t = await pool.query<{ created_by: string; id_ranking: string | null }>(
        `SELECT created_by, id_ranking FROM tournaments WHERE id_tournament = $1`,
        [req.params.id_tournament]
      );
      const owner = t.rows[0];
      if (!owner) return res.json({ ok: true, data: [] });
      const rrepo = new RankingRepository(pool);
      const rid = owner.id_ranking ?? (await rrepo.resolveRankingId(owner.created_by));
      const rows = rid ? await rrepo.getOrganizerRanking(owner.created_by, 2000, "sembrado", rid) : [];
      const aliases = rid ? await rrepo.getRankingAliases(rid) : new Map<string, string>();
      const posByUser = new Map(rows.map((x) => [x.id_user, x.ranking_position]));
      const enrolled = await pool.query<{ id_user: string }>(
        `SELECT DISTINCT id_user FROM enrollments WHERE id_tournament = $1 AND status = 'active'`,
        [req.params.id_tournament]
      );
      const ids = new Set(enrolled.rows.map((x) => x.id_user));
      const data = [...ids]
        .map((id) => ({ id_user: id, ranking_position: posByUser.get(aliases.get(id) ?? id) }))
        .filter((x) => x.ranking_position != null);
      return res.json({ ok: true, data });
    }
    const r = await DB.getPool().query(
      `WITH ranked_players AS (${RANKED_PLAYERS_CTE})
       SELECT DISTINCT e.id_user, rp.ranking_position
       FROM enrollments e
       JOIN ranked_players rp ON rp.id_user = e.id_user
       WHERE e.id_tournament = $1 AND e.status = 'active'`,
      [req.params.id_tournament]
    );
    return res.json({ ok: true, data: r.rows });
  })
);

const attendanceSchema = z.object({
  id_user: z.string().uuid(),
  id_category: z.string().uuid(),
  attendance: z.enum(["present", "pending", "absent"]),
});

// ASISTENCIA DEL INSCRITO. Se cambia en cualquier fase: con la categoría ya
// empezada es solo un aviso y no toca grupos ni partidos. Antes de armar
// grupos, "absent" deja al jugador fuera (checked_in = false).
router.post(
  "/admin/tournaments/:id_tournament/enrollments/attendance",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(async (req, res) => {
    const p = attendanceSchema.safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: "Datos inválidos" });
    const r = await DB.getPool().query(
      `UPDATE enrollments e
          SET attendance = $4::varchar,
              checked_in = CASE WHEN c.phase = 'enrollment' THEN $4::varchar <> 'absent' ELSE e.checked_in END
         FROM tournament_categories c
        WHERE c.id_category = e.id_category
          AND e.id_tournament = $1 AND e.id_user = $2 AND e.id_category = $3 AND e.status = 'active'
        RETURNING e.id_enrollment`,
      [req.params.id_tournament, p.data.id_user, p.data.id_category, p.data.attendance]
    );
    if ((r.rowCount ?? 0) === 0) return res.status(404).json({ ok: false, message: "No se encontró inscripción activa" });
    // Con los grupos en juego, "No vino" puede ser lo último que faltaba para
    // cerrar su grupo: sus partidos pasan a W.O. y clasifican los que jugaron.
    if (p.data.attendance === "absent") {
      await closeAbsentMatchesAfterAttendance(req.params.id_tournament, p.data.id_category, p.data.id_user);
    }
    return res.json({ ok: true });
  })
);

const editEnrolledPlayerSchema = z.object({
  id_user: z.string().uuid(),
  id_category: z.string().uuid(),
  id_club: z.string().uuid().nullable(),
  first_name: z.string().trim().min(1).max(100).optional(),
  last_name: z.string().trim().max(100).nullable().optional(),
  birth_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});

// EDITAR UN INSCRITO. Sin cuenta: sus datos son del organizador, se corrigen
// directo. Con cuenta: solo por qué club juega en esta categoría (el club es de
// palabra); su perfil y su sello de verificado no se tocan.
router.patch(
  "/admin/tournaments/:id_tournament/enrollments/player",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(async (req, res) => {
    const p = editEnrolledPlayerSchema.safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: "Datos inválidos" });
    const { id_user, id_category, id_club, first_name, last_name, birth_date } = p.data;
    const pool = DB.getPool();

    const found = await pool.query<{ email: string; first_name: string | null }>(
      `SELECT u.email, u.first_name
       FROM enrollments e JOIN users u ON u.id_user = e.id_user
       WHERE e.id_tournament = $1 AND e.id_category = $2 AND e.id_user = $3 AND e.status = 'active'`,
      [req.params.id_tournament, id_category, id_user]
    );
    if (found.rowCount === 0) return res.status(404).json({ ok: false, message: "No se encontró inscripción activa" });
    if (id_club) {
      const club = await pool.query(`SELECT 1 FROM clubs WHERE id_club = $1 AND is_listed`, [id_club]);
      if (club.rowCount === 0) return res.status(404).json({ ok: false, message: "Club no encontrado" });
    }

    if (/^sin-registro\+[0-9a-f-]+@myttm\.local$/i.test(found.rows[0].email)) {
      await pool.query(
        `UPDATE users SET first_name = $2, last_name = $3, birth_date = $4, id_club = $5 WHERE id_user = $1`,
        [id_user, first_name ?? found.rows[0].first_name, last_name ?? null, birth_date ?? null, id_club]
      );
    } else {
      await pool.query(
        `UPDATE enrollments SET club_override = $4
         WHERE id_tournament = $1 AND id_category = $2 AND id_user = $3`,
        [req.params.id_tournament, id_category, id_user, id_club]
      );
      // Parche (2026-12-18): la mesa también corrige el nombre de un jugador con
      // cuenta (lo anotaron mal). Solo nombre y apellido; nada más de su perfil.
      if (first_name) {
        await pool.query(`UPDATE users SET first_name = $2, last_name = $3 WHERE id_user = $1`, [
          id_user,
          first_name,
          last_name ?? null,
        ]);
      }
    }
    return res.json({ ok: true });
  })
);

// ENLAZAR A UN "SIN CUENTA" CON SU CUENTA (mesa de control). Sin id_account
// solo muestra a quién corresponde el correo; con id_account, le manda la
// solicitud: se enlaza recién cuando el jugador la acepta desde su cuenta.
const linkAccountSchema = z.object({
  id_user: z.string().uuid(),
  email: z.string().trim().email().max(200),
  id_account: z.string().uuid().optional(),
});
const linkFail = (res: Response, err: unknown) => {
  if (err instanceof LinkError) return res.status(err.status).json({ ok: false, message: err.message });
  throw err;
};
router.post(
  "/admin/tournaments/:id_tournament/account-links",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(async (req, res) => {
    const p = linkAccountSchema.safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: "Escribe un correo válido." });
    const t = String(req.params.id_tournament);
    const { id_user, email, id_account } = p.data;
    try {
      const plan = id_account
        ? await requestLink(t, id_user, id_account, email, req.user!.id_user)
        : await planLink(DB.getPool(), t, id_user, email, { checkBusy: false });
      return res.json({
        ok: true,
        data: { requested: !!id_account, walkin_name: plan.walkin.name, account: plan.account, categories: plan.categories.length },
      });
    } catch (err) {
      return linkFail(res, err);
    }
  })
);
router.get(
  "/admin/tournaments/:id_tournament/account-links",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(undefined, { allowViewer: true }),
  asyncHandler(async (req, res) => res.json({ ok: true, data: await listLinks(String(req.params.id_tournament)) }))
);
router.post(
  "/admin/tournaments/:id_tournament/account-links/:id_link/undo",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(async (req, res) => {
    const idLink = String(req.params.id_link);
    if (!/^[0-9]{1,18}$/.test(idLink)) return res.status(400).json({ ok: false, message: "Enlace inválido" });
    try {
      await unlinkAccount(String(req.params.id_tournament), idLink, req.user!.id_user);
      return res.json({ ok: true, data: null });
    } catch (err) {
      return linkFail(res, err);
    }
  })
);

router.get(
  "/admin/tournaments/:id_tournament/account-links/requests",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(undefined, { allowViewer: true }),
  asyncHandler(async (req, res) => res.json({ ok: true, data: await listRequests(String(req.params.id_tournament)) }))
);
router.post(
  "/admin/tournaments/:id_tournament/account-links/requests/:id_request/cancel",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id_request);
    if (!/^[0-9]{1,18}$/.test(id)) return res.status(400).json({ ok: false, message: "Solicitud inválida" });
    try {
      await cancelRequest(String(req.params.id_tournament), id);
      return res.json({ ok: true, data: null });
    } catch (err) {
      return linkFail(res, err);
    }
  })
);
// Lo que el jugador tiene por aceptar (cualquier cuenta: solo ve lo suyo).
router.get(
  "/player/account-links",
  authRequired,
  asyncHandler(async (req, res) => res.json({ ok: true, data: await myRequests(req.user!.id_user) }))
);
router.post(
  "/player/account-links/:id_request",
  authRequired,
  asyncHandler(async (req, res) => {
    const id = String(req.params.id_request);
    const accept = req.body?.accept;
    if (!/^[0-9]{1,18}$/.test(id) || typeof accept !== "boolean") return res.status(400).json({ ok: false, message: "Datos inválidos" });
    try {
      return res.json({ ok: true, data: await respondRequest(req.user!.id_user, id, accept) });
    } catch (err) {
      return linkFail(res, err);
    }
  })
);

// MARCAR PAGO DE LA INSCRIPCIÓN (admin, en cualquier fase: se paga en la
// mesa de control y puede ser con el torneo ya empezado)
router.post(
  "/admin/tournaments/:id_tournament/enrollments/paid",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(async (req, res) => {
    const { id_user, id_category, paid, payment_method } = req.body ?? {};
    if (typeof id_user !== "string" || typeof id_category !== "string" || typeof paid !== "boolean") {
      return res.status(400).json({ ok: false, message: "Faltan campos: id_user, id_category, paid" });
    }
    // Medio de pago (opcional): efectivo o transferencia. Al quitar el pago se borra.
    if (payment_method != null && payment_method !== "cash" && payment_method !== "transfer") {
      return res.status(400).json({ ok: false, message: "payment_method debe ser 'cash' o 'transfer'" });
    }
    const method = paid ? (payment_method ?? null) : null;
    const r = await DB.getPool().query(
      `UPDATE enrollments SET paid = $4, paid_at = CASE WHEN $4 THEN now() ELSE NULL END, payment_method = $5
        WHERE id_tournament = $1 AND id_user = $2 AND id_category = $3 AND status = 'active'
        RETURNING id_enrollment`,
      [req.params.id_tournament, id_user, id_category, paid, method]
    );
    if ((r.rowCount ?? 0) === 0) return res.status(404).json({ ok: false, message: "No se encontró inscripción activa" });
    return res.json({ ok: true, data: { paid, payment_method: method } });
  })
);

// SET CHECK-IN (admin marca presente/ausente antes de generar grupos)
router.post(
  "/admin/tournaments/:id_tournament/enrollments/check-in",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(controller.adminSetCheckIn)
);

// ADMIN ADD PLAYER TO CATEGORY (fuera de inscripción normal)
// POST /api/v1/tournament/admin/tournaments/:id_tournament/category/:id_category/players
router.post(
  "/admin/tournaments/:id_tournament/category/:id_category/players",
  authRequired,
  requireRole("admin"),
  validateBody(adminAddPlayerSchema),
  requireTournamentOwnership(),
  asyncHandler(controller.adminAddPlayer)
);

// REMOVE PLAYER FROM CATEGORY
router.delete(
  "/admin/tournaments/:id_tournament/category/:id_category/player/:id_user",
  authRequired,
  requireRole("admin"),
  requireTournamentOwnership(),
  asyncHandler(controller.adminRemovePlayerFromCategory)
);

export default router;
