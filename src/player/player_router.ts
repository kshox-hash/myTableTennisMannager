import { canSeePlayer } from "../core/http/name_privacy";
import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../middlewares/wrap_async_middleware";
import { authRequired } from "../middlewares/auth_required_middleware";
import { requireRole } from "../middlewares/require_role_middleware";
import { PlayerRepository } from "./player_repository";
import { dismissCelebration, getCelebrationForCategory, getPendingCelebrations } from "./celebrations";
import { getPendingGifts, openGift } from "../gifts/gifts_repository";
import { buyFrame, getPaletitas, markPaletitasSeen, paletitasNews } from "../gifts/paletitas_repository";
import { getLiveSummary } from "./live_summary";
import { categoryStandingsWithPoints } from "./category_standings";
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
    const data = await categoryStandingsWithPoints(req.params.id_tournament, req.params.id_category);
    return res.json({ ok: true, data });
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
  // El árbitro abre aquí el partido que le toca (pantalla de arbitraje).
  requireRole(["admin", "player", "referee"]),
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
    if (!(await canSeePlayer(req, req.params.id_user))) return res.json({ ok: true, data: [] }); // perfil privado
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
    if (!(await canSeePlayer(req, req.params.id_user))) return res.json({ ok: true, data: [] }); // perfil privado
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

// GET /api/v1/player/me/gifts — regalos sin abrir (la caja sale al entrar).
router.get(
  "/me/gifts",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    return res.json({ ok: true, data: await getPendingGifts(req.user!.id_user) });
  })
);

// POST /api/v1/player/me/gifts/:id_gift/open — la abrió: el marco queda suyo.
router.post(
  "/me/gifts/:id_gift/open",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const id = String(req.params.id_gift);
    const data = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id) ? await openGift(req.user!.id_user, id) : null;
    if (!data) return res.status(404).json({ ok: false, message: "Este regalo ya no está disponible" });
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/player/me/paletitas — saldo y marcos que se pueden canjear.
router.get(
  "/me/paletitas",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    return res.json({ ok: true, data: await getPaletitas(req.user!.id_user) });
  })
);

// GET /api/v1/player/me/paletitas/news — las que todavía no vio llegar.
router.get(
  "/me/paletitas/news",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    return res.json({ ok: true, data: await paletitasNews(req.user!.id_user) });
  })
);

// POST /api/v1/player/me/paletitas/seen — body { matches, grants }: ya las vio.
router.post(
  "/me/paletitas/seen",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const p = z.object({ matches: z.number().int().min(0), grants: z.array(z.string().uuid()).max(200) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: "Datos inválidos" });
    await markPaletitasSeen(req.user!.id_user, p.data.matches, p.data.grants);
    return res.json({ ok: true });
  })
);

const BUY_ERRORS = {
  NOT_FOR_SALE: "Este marco ya no se puede canjear",
  ALREADY_OWNED: "Ya tienes este marco",
  NOT_ENOUGH: "Todavía no te alcanzan las paletitas",
} as const;

// POST /api/v1/player/me/paletitas/buy/:frame — canjear un marco premium.
router.post(
  "/me/paletitas/buy/:frame",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const r = await buyFrame(req.user!.id_user, String(req.params.frame));
    if (!r.ok) return res.status(409).json({ ok: false, message: BUY_ERRORS[r.error] });
    return res.json({ ok: true, data: { balance: r.balance } });
  })
);

export default router;
