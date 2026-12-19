import { Router, type Request } from "express";
import jwt from "jsonwebtoken";
import { asyncHandler } from "../../middlewares/wrap_async_middleware";
import { PublicTournamentRepository } from "./public_tournament_repository";
import { RankingRepository } from "../../ranking/ranking_repository";
import { ittfPointsByCategorySql } from "../../ranking/ittf_points";
import DB from "../../db/db_configuration";
import { sharedCache } from "../../core/http/shared_cache";
import { categoryStandingsWithPoints } from "../../player/category_standings";

const router = Router();

// Lecturas públicas: no dependen de quién pregunta, se comparten unos segundos
// (ver shared_cache). Solo bajo /public: por este router pasan también rutas
// de organizador que NO se deben compartir. El detalle de un partido (marcador
// del stream, consulta cada 1 s) dura 1 s; el resto 2 s.
// Con ?demo=1 (dueño de una cuenta demo mirando su campeonato cerrado) la
// respuesta es solo para él: no se guarda ni se comparte.
const shared = sharedCache((req) => (req.originalUrl.includes("/public/matches/") ? 1000 : 2000));
router.use("/public", (req, res, next) => (req.query.demo ? next() : shared(req, res, next)));
const repo = new PublicTournamentRepository();
const rankingRepo = new RankingRepository();

// pg devuelve las columnas DATE como objetos Date, no strings — hay que
// normalizar antes de comparar o de mandarlas al cliente.
function formatDate(value: string | Date | null): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return value.toString().slice(0, 10);
}

// played_at es TIMESTAMPTZ — a diferencia de formatDate (para columnas DATE)
// acá sí importa la hora, así que se manda el ISO completo.
function formatTimestamp(value: string | Date | null): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return new Date(value).toISOString();
}

// Mismo cálculo que UserService.computeAge (privado, sin exportar) — la
// vitrina pública del plantel de un club muestra edad, nunca la fecha de
// nacimiento completa (mismo criterio que getPublicCard, ver auditoría de
// seguridad referenciada ahí).
function computeAge(birthDate: string | null): number | null {
  if (!birthDate) return null;
  const d = new Date(birthDate);
  if (Number.isNaN(d.getTime())) return null;
  const today = new Date();
  let age = today.getFullYear() - d.getFullYear();
  const hadBirthdayThisYear =
    today.getMonth() > d.getMonth() || (today.getMonth() === d.getMonth() && today.getDate() >= d.getDate());
  if (!hadBirthdayThisYear) age -= 1;
  return age;
}

// "No ha empezado" / "En curso" / "Finalizado" / "Cancelado" — mismo
// cálculo que `statusCase` en el repo (usado ahí para el listado, que trae
// el estado ya resuelto por SQL); acá en JS porque el detalle de un torneo
// (getById más abajo) ya trae las categorías con su fase a mano, no hace
// falta otra query. categoryPhases = fase de CADA categoría del torneo
// ("enrollment"/"groups"/"bracket"/"finished"): si alguna ya salió de
// "enrollment" el torneo está en curso aunque falten días para la fecha
// del evento (antes se mostraba "Próximamente" con cuenta regresiva
// mientras UNA sola categoría de varias ya había arrancado) — y si TODAS
// llegaron a "finished" el torneo se da por terminado aunque la fecha sea
// hoy o esté en el futuro.
function displayStatus(status: string, eventDate: string | Date | null, categoryPhases: string[], endDate?: string | null): string {
  if (status === "cancelled") return "cancelled";
  if (categoryPhases.length > 0 && categoryPhases.every((p) => p === "finished")) return "finished";
  if (categoryPhases.some((p) => p !== "enrollment")) return "ongoing";
  const date = formatDate(eventDate);
  if (!date) return "upcoming";
  const today = new Date().toISOString().slice(0, 10);
  if (date > today) return "upcoming";
  // En curso desde el primer día hasta el último (campeonatos de varios días).
  if (date === today || (endDate && endDate >= today)) return "ongoing";
  return "finished";
}

// Campeonatos demo (cuentas de prueba): no existen para el público, ni por
// link directo. Cualquier ruta de este router con :id_tournament responde 404.
// Única excepción: su dueño, con su sesión y ?demo=1 (vista de Jugador de la demo).
async function isHiddenDemo(id: string, req: Request): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return false;
  const r = await DB.getPool().query<{ created_by: string }>(
    `SELECT created_by FROM tournaments WHERE id_tournament = $1 AND is_demo`,
    [id]
  );
  if (!r.rows[0]) return false;
  return !req.query.demo || viewerId(req) !== r.rows[0].created_by;
}
function viewerId(req: Request): string | null {
  const [type, token] = (req.headers.authorization ?? "").split(" ");
  if (type !== "Bearer" || !token || !process.env.JWT_SECRET) return null;
  try {
    return (jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] }) as { id_user?: string }).id_user ?? null;
  } catch {
    return null;
  }
}
router.param("id_tournament", (req, res, next, id) => {
  isHiddenDemo(String(id), req)
    .then((demo) => (demo ? res.status(404).json({ ok: false, message: "Campeonato no encontrado" }) : next()))
    .catch(next);
});

// GET /api/v1/tournament/public/tournaments?page=&limit=&q=&region=
// Listado público, sin autenticación — vitrina para el landing y una
// página propia de "Torneos" que cualquier visitante puede navegar.
router.get(
  "/public/tournaments",
  asyncHandler(async (req, res) => {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(req.query.limit) || 12));
    const q = typeof req.query.q === "string" ? req.query.q.trim() || undefined : undefined;
    const region = typeof req.query.region === "string" ? req.query.region.trim() || undefined : undefined;
    const statusParam = typeof req.query.status === "string" ? req.query.status.trim() : undefined;
    const status =
      statusParam && ["upcoming", "ongoing", "finished", "cancelled"].includes(statusParam) ? statusParam : undefined;
    const categoryType =
      typeof req.query.category_type === "string" ? req.query.category_type.trim() || undefined : undefined;
    const categoryRange =
      typeof req.query.category_range === "string" ? req.query.category_range.trim() || undefined : undefined;
    const genderParam = typeof req.query.gender === "string" ? req.query.gender.trim() : undefined;
    const gender = genderParam && ["male", "female", "mixed"].includes(genderParam) ? genderParam : undefined;

    // Marcador de stream: pide también los privados (fase de prueba).
    const includePrivate = req.query.include_private === "1";

    const { rows, total } = await repo.list({ q, region, status, categoryType, categoryRange, gender, includePrivate }, { page, limit });

    return res.json({
      ok: true,
      data: {
        page,
        limit,
        total,
        total_pages: Math.max(1, Math.ceil(total / limit)),
        tournaments: rows.map((t) => ({
          id_tournament: t.id_tournament,
          tournament_name: t.tournament_name,
          address: t.address,
          region: t.region,
          event_date: formatDate(t.event_date),
          event_time: t.event_time,
          end_date: t.end_date ?? null,
          status: t.computed_status,
          category_count: t.category_count,
          enrolled_count: t.enrolled_count,
          organizer_id: t.organizer_id,
          organizer_avatar_url: t.organizer_avatar_url,
        })),
      },
    });
  })
);

// GET /api/v1/tournament/public/category-filters — valores reales (no una
// lista fija) para poblar los selects de "tipo de categoría", "rango" y
// "región" del filtro de /torneos.
router.get(
  "/public/category-filters",
  asyncHandler(async (_req, res) => {
    const filters = await repo.getCategoryFilters();
    return res.json({
      ok: true,
      data: {
        category_types: filters.categoryTypes,
        category_ranges: filters.categoryRanges,
        regions: filters.regions,
      },
    });
  })
);

// GET /api/v1/tournament/public/stats — números reales para el landing.
router.get(
  "/public/stats",
  asyncHandler(async (_req, res) => {
    const stats = await repo.getStats();
    return res.json({ ok: true, data: stats });
  })
);

// GET /api/v1/tournament/public/tournaments/:id_tournament
router.get(
  "/public/tournaments/:id_tournament",
  asyncHandler(async (req, res) => {
    const { id_tournament } = req.params;
    const tournament = await repo.getById(id_tournament);
    if (!tournament) {
      return res.status(404).json({ ok: false, message: "Campeonato no encontrado" });
    }
    const categories = await repo.getCategories(id_tournament);

    return res.json({
      ok: true,
      data: {
        id_tournament: tournament.id_tournament,
        tournament_name: tournament.tournament_name,
        description: tournament.description,
        address: tournament.address,
        region: tournament.region,
        event_date: formatDate(tournament.event_date),
        event_time: tournament.event_time,
        end_date: tournament.end_date ?? null,
        status: displayStatus(tournament.status, tournament.event_date, categories.map((c) => c.phase), tournament.end_date),
        organizer_club_name: tournament.organizer_club_name ?? tournament.organizer_user_name,
        organizer_id: tournament.organizer_id,
        organizer_avatar_url: tournament.organizer_avatar_url,
        ranking_level: tournament.ranking_level ?? "local",
        categories: categories.map((c) => ({
          id_category: c.id_category,
          category_type: c.category_type,
          category_range: c.category_range,
          gender: c.gender,
          status: c.status,
          enrolled_count: c.enrolled_count,
          quotas: c.quotas,
          has_bracket: c.has_bracket,
          is_finished: c.is_finished,
          phase: c.phase,
          competition_format: c.competition_format,
          is_gold: !!c.is_gold,
          is_silver: !!c.is_silver,
          play_date: c.play_date ?? null,
          start_time: c.start_time ?? null,
        })),
      },
    });
  })
);

// GET /api/v1/tournament/public/organizers — directorio de "Comunidad":
// todo admin con al menos un torneo público, sin acción extra de su
// parte.
router.get(
  "/public/organizers",
  asyncHandler(async (_req, res) => {
    const rows = await repo.listOrganizers();
    return res.json({
      ok: true,
      data: rows.map((o) => ({
        id_user: o.id_user,
        organizer_name: o.organizer_name,
        club_name: o.club_name,
        club_crest_url: o.club_crest_url ?? null,
        avatar_url: o.avatar_url,
        public_tournament_count: o.public_tournament_count,
      })),
    });
  })
);

// GET /api/v1/tournament/public/organizers/:id_user — ficha pública de un
// organizador puntual: sus torneos públicos + su ranking SOLO si él mismo
// lo hizo público (public_ranking_enabled, ver PATCH /users/me).
router.get(
  "/public/organizers/:id_user",
  asyncHandler(async (req, res) => {
    const { id_user } = req.params;
    const organizer = await repo.getOrganizerProfile(id_user);
    if (!organizer) {
      return res.status(404).json({ ok: false, message: "Organizador no encontrado" });
    }

    const tournaments = await repo.listOrganizerTournaments(id_user);
    const clubMembers = organizer.id_club ? await repo.listClubMembers(organizer.id_club) : [];

    let ranking: Array<{
      id_user: string;
      first_name: string | null;
      last_name: string | null;
      club_name: string | null;
      ranking_points: number;
      ranking_position: number;
      matches_played: number;
      matches_won: number;
    }> | null = null;
    if (organizer.public_ranking_enabled) {
      const rows = await rankingRepo.getOrganizerRanking(id_user);
      // Mismo shapeRankingRow que ranking_router.ts (sin email) — no hay
      // forma limpia de compartir esa función privada entre routers sin
      // exportarla, y es solo esto: sacar el email de la fila cruda.
      ranking = rows.map((r) => ({
        id_user: r.id_user,
        first_name: r.first_name,
        last_name: r.last_name,
        club_name: r.club_name,
        ranking_points: r.ranking_points,
        ranking_position: r.ranking_position,
        matches_played: r.matches_played,
        matches_won: r.matches_won,
      }));
    }

    return res.json({
      ok: true,
      data: {
        id_user: organizer.id_user,
        organizer_name: organizer.organizer_name,
        club_name: organizer.club_name,
        avatar_url: organizer.avatar_url,
        // El logo que subió como organizador (Mi perfil), sin la foto de jugador.
        organizer_logo_url: organizer.organizer_logo_url,
        // Colores de sus documentos publicados (fixture/grupos); null = por defecto.
        doc_colors: { primary: organizer.doc_color_primary, accent: organizer.doc_color_accent },
        club: organizer.id_club
          ? {
              id_club: organizer.id_club,
              name: organizer.club_name,
              description: organizer.club_description,
              crest_image_url: organizer.club_crest_image_url,
              header_image_url: organizer.club_header_image_url,
              founded_date: formatDate(organizer.club_founded_date),
              member_count: organizer.club_member_count,
              members: clubMembers.map((m) => ({
                id_user: m.id_user,
                first_name: m.first_name,
                last_name: m.last_name,
                avatar_url: m.avatar_url,
                age: computeAge(m.birth_date),
                dominant_hand: m.dominant_hand,
              })),
            }
          : null,
        tournaments: tournaments.map((t) => ({
          id_tournament: t.id_tournament,
          tournament_name: t.tournament_name,
          address: t.address,
          region: t.region,
          event_date: formatDate(t.event_date),
          event_time: t.event_time,
          end_date: t.end_date ?? null,
          status: t.computed_status,
          category_count: t.category_count,
          enrolled_count: t.enrolled_count,
        })),
        ranking,
      },
    });
  })
);

// GET /api/v1/tournament/public/organizers/:id_user/club-members?offset=&limit=
// Paginado aparte de la ficha del organizador — un club real puede tener
// cientos de socios; la ficha solo trae la primera página (ver
// listClubMembers), esto es lo que pide "Cargar más" en el frontend.
router.get(
  "/public/organizers/:id_user/club-members",
  asyncHandler(async (req, res) => {
    const { id_user } = req.params;
    const organizer = await repo.getOrganizerProfile(id_user);
    if (!organizer || !organizer.id_club) {
      return res.status(404).json({ ok: false, message: "Club no encontrado" });
    }
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 30));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const rows = await repo.listClubMembers(organizer.id_club, limit, offset);
    return res.json({
      ok: true,
      data: {
        members: rows.map((m) => ({
          id_user: m.id_user,
          first_name: m.first_name,
          last_name: m.last_name,
          avatar_url: m.avatar_url,
          age: computeAge(m.birth_date),
          dominant_hand: m.dominant_hand,
        })),
        total: organizer.club_member_count,
      },
    });
  })
);

// GET /api/v1/tournament/public/tournaments/:id_tournament/matches?page=&limit=
// Grilla combinada de partidos (grupos + llave) de TODAS las categorías del
// torneo — la pestaña "Matches" a nivel torneo. Paginado: antes de esto
// traía el torneo entero de una sola pasada, sin límite, para tráfico
// anónimo (el de mayor volumen del sitio).
router.get(
  "/public/tournaments/:id_tournament/matches",
  asyncHandler(async (req, res) => {
    const { id_tournament } = req.params;
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const { rows, total } = await repo.getAllMatches(id_tournament, { page, limit });
    return res.json({
      ok: true,
      data: {
        page,
        limit,
        total,
        total_pages: Math.max(1, Math.ceil(total / limit)),
        matches: rows.map((m) => ({
          id_match: m.id_match,
          stage: m.stage,
          category_type: m.category_type,
          category_range: m.category_range,
          gender: m.gender,
          round: m.round,
          player1_id: m.player1_id,
          player1_name: m.player1_id ? `${m.player1_first ?? ""} ${m.player1_last ?? ""}`.trim() : null,
          player1_club: m.player1_club,
          player1_crest: m.player1_crest ?? null,
          player1_avatar_url: m.player1_avatar_url,
          player2_id: m.player2_id,
          player2_name: m.player2_id ? `${m.player2_first ?? ""} ${m.player2_last ?? ""}`.trim() : null,
          player2_club: m.player2_club,
          player2_crest: m.player2_crest ?? null,
          player2_avatar_url: m.player2_avatar_url,
          winner_id: m.winner_id,
          sets_player1: m.sets_player1,
          sets_player2: m.sets_player2,
          status: m.status,
          best_of_sets: m.best_of_sets,
          played_at: formatTimestamp(m.played_at),
          set_scores: m.set_scores ?? null,
          // Mesa asignada (null si no tiene): el marcador de stream lista solo los partidos en mesa.
          table_number: m.table_number ?? null,
          // Tiempo muerto o peloteo en curso: la transmisión arranca la presentación con el peloteo.
          live_timeout: m.live_timeout ?? null,
        })),
      },
    });
  })
);

// Puntos de ranking (tabla ITTF por ronda alcanzada en la llave) que dio
// este campeonato, por jugador y categoría. Solo categorías terminadas.
const UUID_PTS = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.get(
  "/public/tournaments/:id_tournament/points",
  asyncHandler(async (req, res) => {
    const { id_tournament } = req.params;
    if (!UUID_PTS.test(id_tournament)) return res.json({ ok: true, data: [] });
    const r = await DB.getPool().query(
      `SELECT id_user, id_category, points FROM (${ittfPointsByCategorySql("t.id_tournament = $1", false)}) x WHERE points > 0`,
      [id_tournament]
    );
    return res.json({ ok: true, data: r.rows });
  })
);

// GET /api/v1/tournament/public/recent-matches?tournament=&for_user=&limit=
// Franja de marcadores (en vivo + últimos resultados) de torneos públicos.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
router.get(
  "/public/recent-matches",
  asyncHandler(async (req, res) => {
    const idTournament = typeof req.query.tournament === "string" && UUID_RE.test(req.query.tournament) ? req.query.tournament : undefined;
    const forUser = typeof req.query.for_user === "string" && UUID_RE.test(req.query.for_user) ? req.query.for_user : undefined;
    const limit = Math.min(30, Math.max(1, Number(req.query.limit) || 16));
    const rows = await repo.getRecentMatches({ idTournament, forUser, limit });
    const name = (f: string | null, l: string | null) => `${f ?? ""} ${l ?? ""}`.trim();
    return res.json({
      ok: true,
      data: rows.map((m) => ({
        id_match: m.id_match,
        stage: m.stage,
        id_tournament: m.id_tournament,
        tournament_name: m.tournament_name,
        category_type: m.category_type,
        category_range: m.category_range,
        round: m.round,
        total_rounds: m.total_rounds,
        group_name: m.group_name,
        table_number: m.table_number,
        is_live: m.is_live,
        player1_id: m.player1_id,
        player1_name: name(m.player1_first, m.player1_last),
        player1_country: m.player1_country,
        player2_id: m.player2_id,
        player2_name: name(m.player2_first, m.player2_last),
        player2_country: m.player2_country,
        winner_id: m.winner_id,
        sets_player1: m.sets_player1,
        sets_player2: m.sets_player2,
        status: m.status,
        set_scores: m.set_scores ?? null,
        result_reason: m.result_reason ?? null,
        played_at: formatTimestamp(m.played_at),
        player1_club: m.player1_club ?? null,
        player1_crest: m.player1_crest ?? null,
        player2_club: m.player2_club ?? null,
        player2_crest: m.player2_crest ?? null,
        event_date: m.event_date ?? null,
      })),
    });
  })
);

// GET /api/v1/tournament/public/matches/:match_type/:id_match
// Ficha de un partido puntual — el drill-down "Ver juego" desde cualquier
// lista/tarjeta de partido (Partidos, Grupos, Llaves).
router.get(
  "/public/matches/:match_type/:id_match",
  asyncHandler(async (req, res) => {
    const matchType = req.params.match_type;
    if (matchType !== "group" && matchType !== "bracket") {
      return res.status(400).json({ ok: false, message: "match_type inválido" });
    }
    const data = await repo.getMatchDetail(matchType, req.params.id_match);
    if (!data || (data.id_tournament && (await isHiddenDemo(String(data.id_tournament), req)))) {
      return res.status(404).json({ ok: false, message: "Partido no encontrado" });
    }
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/tournament/public/tournaments/:id_tournament/categories/:id_category/standings
// Posiciones finales con puntos de ranking (pestaña Ranking de Comunidad,
// agrupada por ronda). Mismo cálculo que la ruta del jugador.
router.get(
  "/public/tournaments/:id_tournament/categories/:id_category/standings",
  asyncHandler(async (req, res) => {
    const data = await categoryStandingsWithPoints(req.params.id_tournament, req.params.id_category);
    return res.json({ ok: true, data });
  })
);

// GET /api/v1/tournament/public/tournaments/:id_tournament/categories/:id_category
// Ficha pública de una categoría — grupos con standings y resultados, cuadro
// eliminatorio si ya se generó, y la lista de jugadores inscritos.
router.get(
  "/public/tournaments/:id_tournament/categories/:id_category",
  asyncHandler(async (req, res) => {
    const { id_category } = req.params;
    const detail = await repo.getCategoryDetail(id_category);
    if (!detail.category) {
      return res.status(404).json({ ok: false, message: "Categoría no encontrada" });
    }
    return res.json({
      ok: true,
      data: {
        id_category: detail.category.id_category,
        category_type: detail.category.category_type,
        category_range: detail.category.category_range,
        gender: detail.category.gender,
        phase: detail.category.phase,
        competition_format: detail.category.competition_format,
        ranking_level: detail.category.ranking_level ?? "local",
        is_gold: !!detail.category.is_gold,
        qualifiers_per_group: detail.category.qualifiers_per_group ?? null,
        players: detail.players.map((p) => ({
          id_user: p.id_user,
          first_name: p.first_name,
          last_name: p.last_name,
          club_name: p.club_name,
          club_crest_url: p.club_crest_url ?? null,
          avatar_url: p.avatar_url,
        })),
        groups: detail.groups,
        bracket_matches: detail.bracketMatches.map((m) => ({
          ...m,
          set_scores: m.set_scores ?? null,
        })),
      },
    });
  })
);

export default router;
