import { Router } from "express";
import DB from "../db/db_configuration";
import { ITTF_POINTS, SILVER_GENERAL_DIVISOR, type RankingLevel } from "../ranking/ittf_points";
import { asyncHandler } from "../middlewares/wrap_async_middleware";
import { authRequired } from "../middlewares/auth_required_middleware";
import { requireRole } from "../middlewares/require_role_middleware";
import { PlayerRepository } from "./player_repository";
import { dismissCelebration, getCelebrationForCategory, getPendingCelebrations } from "./celebrations";
import { getLiveSummary } from "./live_summary";
import { sharedCache } from "../core/http/shared_cache";

const router = Router();
const repo   = new PlayerRepository();

// GET /api/v1/player/dashboard
router.get(
  "/dashboard",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const id_user = (req as any).user?.id_user;
    if (!id_user) return res.status(401).json({ ok: false, message: "Sin usuario en token" });
    const data = await repo.getDashboard(id_user);
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/player/me/performance — "Mi juego › Rendimiento": sets a
// 10-10, sets aplastantes, partidos al set decisivo, dónde quedó eliminado y
// la comparación de sus últimos campeonatos.
router.get(
  "/me/performance",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const id_user = (req as any).user?.id_user;
    if (!id_user) return res.status(401).json({ ok: false, message: "Sin usuario en token" });
    const data = await repo.getPerformance(id_user);
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/player/me/live-summary — "En vivo" del Inicio: cómo va cada
// categoría que estoy jugando (clasificados y eliminados, ronda en juego).
router.get(
  "/me/live-summary",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const data = await getLiveSummary(req.user!.id_user);
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/player/my-enrollments
router.get(
  "/my-enrollments",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const id_user = (req as any).user?.id_user;
    const data = await repo.getMyEnrollments(id_user);
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/player/tournament/:id_tournament/category/:id_category
router.get(
  "/tournament/:id_tournament/category/:id_category",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const id_user = (req as any).user?.id_user;
    const data = await repo.getCategoryView(
      id_user,
      req.params.id_tournament,
      req.params.id_category
    );
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/player/tournament/:id_tournament/category/:id_category/participants
router.get(
  "/tournament/:id_tournament/category/:id_category/participants",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const data = await repo.getCategoryParticipants(
      req.params.id_tournament,
      req.params.id_category
    );
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/player/tournament/:id_tournament/category/:id_category/standings
router.get(
  "/tournament/:id_tournament/category/:id_category/standings",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const data = await repo.getCategoryStandings(req.params.id_tournament, req.params.id_category);
    // Puntos de ranking de cada puesto, igual que la pestaña Ranking del admin:
    // tabla ITTF del nivel del campeonato; la Plata vale un cuarto; no puntuable = 0.
    const info = await DB.getPool().query<{ ranking_level: RankingLevel; is_ranked: boolean; is_silver: boolean }>(
      `SELECT t.ranking_level, t.is_ranked,
              EXISTS (SELECT 1 FROM tournament_categories g WHERE g.silver_category_id = tc.id_category) AS is_silver
         FROM tournament_categories tc JOIN tournaments t ON t.id_tournament = tc.id_tournament
        WHERE tc.id_category = $1`,
      [req.params.id_category]
    );
    const meta = info.rows[0];
    const table = meta ? ITTF_POINTS[meta.ranking_level] ?? ITTF_POINTS.local : ITTF_POINTS.local;
    const pointsFor = (position: number) => {
      if (!meta?.is_ranked) return 0;
      const size = position <= 2 ? position : Math.pow(2, Math.ceil(Math.log2(position)));
      const pts = (table as Record<number, number>)[size] ?? 0;
      return meta.is_silver ? Math.round(pts / SILVER_GENERAL_DIVISOR) : pts;
    };
    const standings = data.standings.map((r: any) => ({ ...r, points: pointsFor(Number(r.position)) }));
    return res.json({ ok: true, data: { ...data, standings } });
  })
);

// GET /api/v1/player/tournament/:id_tournament/participants — todos los
// inscritos del torneo, de todas las categorías juntas.
router.get(
  "/tournament/:id_tournament/participants",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const data = await repo.getTournamentParticipants(req.params.id_tournament);
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/player/tournament/:id_tournament/matches?status=finished&limit=6&offset=0&category=<id>
router.get(
  "/tournament/:id_tournament/matches",
  authRequired,
  requireRole(["admin", "player"]),
  // Lo mismo para todos los jugadores (no depende de quién pregunta): se comparte 2 s.
  sharedCache(2000),
  asyncHandler(async (req, res) => {
    const status = req.query.status as "all" | "scheduled" | "live" | "finished" | undefined;
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;
    const offset = req.query.offset ? parseInt(req.query.offset as string, 10) : undefined;
    const id_category = typeof req.query.category === "string" ? req.query.category : undefined;
    // ?stage=group|bracket: solo partidos de grupos o solo de llaves.
    const stage = req.query.stage === "group" || req.query.stage === "bracket" ? req.query.stage : undefined;
    const { rows, total } = await repo.getTournamentMatches(req.params.id_tournament, { status, limit, offset, id_category, stage });
    return res.json({ ok: true, data: { matches: rows, total } });
  })
);

// GET /api/v1/player/match/:match_type/:id_match — detalle de un partido
router.get(
  "/match/:match_type/:id_match",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const matchType = req.params.match_type;
    if (matchType !== "group" && matchType !== "bracket") {
      return res.status(400).json({ ok: false, message: "match_type inválido" });
    }
    const data = await repo.getMatchDetail(matchType, req.params.id_match, req.user!.id_user);
    if (!data) return res.status(404).json({ ok: false, message: "Partido no encontrado" });
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/player/matches?ids=group:<uuid>,bracket:<uuid>,... — varios
// partidos en una sola consulta ("Partidos guardados" de la app). Máx. 20.
// Responde la lista de los que existen; los que no, no vuelven.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.get(
  "/matches",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const raw = typeof req.query.ids === "string" ? req.query.ids.split(",") : [];
    const items: { match_type: "group" | "bracket"; id_match: string }[] = [];
    for (const r of raw) {
      const [t, id] = r.trim().split(":");
      if ((t === "group" || t === "bracket") && id && UUID_RE.test(id)) items.push({ match_type: t, id_match: id });
    }
    if (items.length > 20) {
      return res.status(400).json({ ok: false, message: "Máximo 20 partidos por consulta" });
    }
    const data = items.length ? await repo.getMatchDetails(items, req.user!.id_user) : [];
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/player/user/:id_user/matches — historial público de un jugador
router.get(
  "/user/:id_user/matches",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : undefined;
    const offset = req.query.offset ? parseInt(req.query.offset as string, 10) || 0 : 0;
    const t = typeof req.query.tournament === "string" ? req.query.tournament : "";
    const tournament = /^[0-9a-f-]{36}$/i.test(t) ? t : null;
    const data = await repo.getPlayerMatchHistory(req.params.id_user, limit, offset, tournament);
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/player/user/:id_user/achievements — podio (top 3) de un
// jugador en categorías ya finalizadas (propio o público, mismo criterio
// que el historial de partidos de arriba).
router.get(
  "/user/:id_user/achievements",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const data = await repo.getPlayerAchievements(req.params.id_user);
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/player/me/celebrations — posiciones finales que el jugador
// todavía no vio (ventana de celebración en web y app).
router.get(
  "/me/celebrations",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const data = await getPendingCelebrations(req.user!.id_user);
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/player/me/celebrations/category/:id_category — el resumen de
// una categoría terminada aunque ya se haya visto (volver a abrirlo desde
// "Logros" o la notificación "¡Eres campeón!").
router.get(
  "/me/celebrations/category/:id_category",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    if (!/^[0-9a-f-]{36}$/i.test(req.params.id_category)) return res.status(400).json({ ok: false, message: "Categoría inválida" });
    const data = await getCelebrationForCategory(req.user!.id_user, req.params.id_category);
    if (!data) return res.status(404).json({ ok: false, message: "No hay resumen para esta categoría" });
    return res.json({ ok: true, data });
  })
);

// POST /api/v1/player/me/celebrations/:id_notification/dismiss — la cerró.
router.post(
  "/me/celebrations/:id_notification/dismiss",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const ok = await dismissCelebration(req.user!.id_user, req.params.id_notification);
    if (!ok) return res.status(404).json({ ok: false, message: "Celebración no encontrada" });
    return res.json({ ok: true, data: null });
  })
);

export default router;
