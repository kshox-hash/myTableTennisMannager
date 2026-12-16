import type { Pool } from "pg";
import DB from "../../db/db_configuration";
import { ROLE_IDS } from "../../core/constants/roles";
import { foldSql, foldLike } from "../../core/search_fold";

// Nombre público de un organizador — sin exponer el email (null si no tiene
// nombre cargado, nunca el email como fallback). Prefiere el nombre de
// ORGANIZADOR (organizer_first_name/last_name, editable en AdminProfilePage)
// sobre el nombre de JUGADOR (first_name/last_name) — una cuenta admin
// también navega el área de jugador con el mismo id_user (ver
// ROLE_RANK/availableViews), así que antes cambiar el nombre para
// inscribirse en un torneo cambiaba también el nombre público del
// organizador. NULL en organizer_first_name/last_name (nunca lo tocó) cae
// al nombre de jugador, para no dejar en blanco a ningún admin existente.
const ORGANIZER_NAME_SQL = `COALESCE(
  NULLIF(TRIM(CONCAT(u.organizer_first_name, ' ', u.organizer_last_name)), ''),
  NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '')
)`;

// Mismo criterio que ORGANIZER_NAME_SQL pero para la foto — organizer_avatar_url
// (separada de avatar_url, la del jugador) gana si existe. `alias` es el
// alias de `users` en cada query (u/ou según el FROM/JOIN).
const organizerAvatarSql = (alias: string) => `COALESCE(${alias}.organizer_avatar_url, ${alias}.avatar_url)`;

export interface PublicTournamentRow {
  id_tournament: string;
  tournament_name: string;
  description: string | null;
  address: string | null;
  contact_phone: string | null;
  region: string | null;
  event_date: string | Date | null;
  event_time: string | null;
  // Último día (campeonatos de varios días); null = un solo día.
  end_date?: string | null;
  status: string;
  // Estado ya resuelto (upcoming/ongoing/finished/cancelled) — ver
  // statusCase más abajo. A diferencia de `status` (active/cancelled crudo
  // de la tabla), este es el que se muestra tal cual en la vitrina.
  computed_status: string;
  category_count: number;
  enrolled_count: number;
  // Foto del organizador (R2) — se muestra en el cuadradito de cada torneo
  // en la vitrina pública, en vez de las iniciales.
  organizer_avatar_url: string | null;
  organizer_id: string;
}

export interface PublicCategoryRow {
  play_date?: string | null;
  start_time?: string | null;
  id_category: string;
  category_type: string;
  category_range: string;
  gender: string;
  status: string;
  enrolled_count: number;
  has_bracket: boolean;
  is_finished: boolean;
  competition_format: "groups_bracket" | "round_robin";
  /** Copa de Oro (tiene una Plata asociada). */
  is_gold?: boolean;
  /** Copa de Plata (se arma con el 3° de cada grupo del Oro). */
  is_silver?: boolean;
  // Fase real de la categoría (enrollment/groups/bracket/finished) — el
  // frontend público la usaba solo indirecto (has_bracket/is_finished),
  // así que "enrollment" (todavía no se generaron grupos) y "groups" (ya
  // hay grupos jugándose) se veían igual, ambos como "Group stage".
  phase: string;
  // Cupo máximo real de la categoría (NULL = sin límite) — ya vivía en la
  // tabla, solo faltaba seleccionarlo para el detalle público.
  quotas: number | null;
}

export interface PublicTournamentDetailRow {
  end_date?: string | null;
  ranking_level?: string;
  id_tournament: string;
  tournament_name: string;
  description: string | null;
  address: string | null;
  contact_phone: string | null;
  region: string | null;
  event_date: string | Date | null;
  event_time: string | null;
  status: string;
  organizer_club_name: string | null;
  // El admin que crea el torneo no siempre tiene un club asignado — sin
  // esto, "organizer_club_name" quedaba null y la vitrina pública no
  // mostraba quién organiza.
  organizer_user_name: string | null;
  // Para linkear desde el detalle del torneo a la página pública del
  // organizador ("Comunidad", ver listOrganizers/getOrganizerProfile).
  organizer_id: string;
  organizer_avatar_url: string | null;
}

// "Comunidad" — directorio público de TODOS los admins (su perfil no es
// información privada) y la ficha pública de cada uno. Sin concepto de
// "miembros"/jugadores: solo organizadores + sus torneos + (opcional) su
// ranking, ver public_ranking_enabled en users.
export interface PublicOrganizerRow {
  id_user: string;
  organizer_name: string | null;
  club_name: string | null;
  club_crest_url?: string | null;
  avatar_url: string | null;
  public_tournament_count: number;
}

export interface PublicOrganizerProfileRow {
  organizer_logo_url: string | null;
  id_user: string;
  doc_color_primary: string | null;
  doc_color_accent: string | null;
  organizer_name: string | null;
  club_name: string | null;
  avatar_url: string | null;
  public_ranking_enabled: boolean;
  // Ficha del club del organizador, para la pestaña/sección "Club" de su
  // perfil público — solo datos de identidad (nombre, escudo, portada,
  // reseña, fecha de fundación), nunca lo administrativo del club (cuotas,
  // caja, solicitudes de ingreso) que sigue siendo solo para el propio admin.
  id_club: string | null;
  club_description: string | null;
  club_crest_image_url: string | null;
  club_header_image_url: string | null;
  club_founded_date: string | Date | null;
  club_member_count: number;
}

export class PublicTournamentRepository {
  private pool: Pool;
  constructor(pool?: Pool) {
    this.pool = pool ?? DB.getPool();
  }

  // Mismo cálculo que `displayStatus` en el router (para getById, que arma
  // esto en JS porque ya tiene las categorías a mano) — acá en SQL para
  // poder filtrar/ordenar/mostrar sobre el estado ya calculado. Un solo
  // método porque también lo usa listOrganizerTournaments() (perfil
  // público de organizador, "Comunidad").
  //
  // El estado por fecha (upcoming/ongoing/finished según event_date vs
  // hoy) es solo el FALLBACK: si alguna categoría ya salió de "enrollment"
  // (armó grupos, llave, o terminó), el torneo está realmente en curso
  // aunque falten días para la fecha del evento — antes un torneo con 3
  // categorías donde solo UNA había arrancado seguía mostrando
  // "Próximamente" con cuenta regresiva. Si TODAS las categorías llegaron
  // a "finished", el torneo se da por terminado aunque la fecha del evento
  // sea hoy o esté en el futuro (arrancó antes de lo previsto, o se jugó
  // todo en un rato).
  private statusCaseSql(): string {
    return `(CASE
        WHEN t.status = 'cancelled' THEN 'cancelled'
        WHEN EXISTS (SELECT 1 FROM tournament_categories tc WHERE tc.id_tournament = t.id_tournament)
         AND NOT EXISTS (
           SELECT 1 FROM tournament_categories tc
           WHERE tc.id_tournament = t.id_tournament AND tc.phase <> 'finished'
         ) THEN 'finished'
        WHEN EXISTS (
          SELECT 1 FROM tournament_categories tc
          WHERE tc.id_tournament = t.id_tournament AND tc.phase <> 'enrollment'
        ) THEN 'ongoing'
        WHEN t.event_date IS NULL THEN 'upcoming'
        WHEN t.event_date > CURRENT_DATE THEN 'upcoming'
        WHEN COALESCE(t.end_date, t.event_date) >= CURRENT_DATE THEN 'ongoing'
        ELSE 'finished'
      END)`;
  }

  async list(
    filters: {
      q?: string;
      region?: string;
      status?: string;
      categoryType?: string;
      categoryRange?: string;
      gender?: string;
      // Solo lo pide el marcador de stream (fase de prueba, un solo admin):
      // incluye también los torneos privados. La web nunca lo manda.
      includePrivate?: boolean;
    },
    pagination: { page: number; limit: number }
  ): Promise<{ rows: PublicTournamentRow[]; total: number }> {
    // Fijo, no depende de ningún filtro que mande el cliente — un torneo
    // 'private' o 'internal' nunca puede aparecer en el listado público sin
    // login. El acceso directo por id (getById más abajo) no tiene este
    // filtro a propósito: así "privado" sigue siendo accesible con el link.
    // kind = 'tournament': las ligas también son filas de `tournaments`
    // (ver 045_leagues.sql) pero tienen su propia vitrina (/ligas), no van
    // en el listado de torneos.
    const conditions: string[] = filters.includePrivate
      ? ["t.visibility IN ('public', 'private')", "t.kind = 'tournament'", "NOT t.is_demo"]
      : ["t.visibility = 'public'", "t.kind = 'tournament'"];
    const values: unknown[] = [];
    let i = 1;

    if (filters.q) {
      conditions.push(`${foldSql("t.tournament_name")} LIKE ${i++}`);
      values.push(foldLike(filters.q));
    }
    if (filters.region) {
      conditions.push(`t.region = $${i++}`);
      values.push(filters.region);
    }
    const statusCase = this.statusCaseSql();
    if (filters.status) {
      conditions.push(`${statusCase} = $${i++}`);
      values.push(filters.status);
    } else {
      // Sin filtro explícito de estado, la vitrina por defecto no mezcla
      // torneos cancelados con el resto — siguen 100% accesibles eligiendo
      // "Cancelled" en el filtro de estado, esto solo cambia qué se ve de
      // entrada al explorar sin filtros.
      conditions.push(`${statusCase} != 'cancelled'`);
    }
    // Filtro de categoría — categoryType/categoryRange/gender viven en
    // tournament_categories, no en tournaments, así que van como EXISTS en
    // vez de una condición directa (un torneo puede tener varias
    // categorías; alcanza con que UNA matchee los tres). Un solo EXISTS con
    // las tres condiciones adentro en vez de tres EXISTS separados: así
    // exige que sea la MISMA categoría la que cumpla tipo+rango+género, no
    // que cada condición la cumpla una categoría distinta del torneo.
    if (filters.categoryType || filters.categoryRange || filters.gender) {
      const sub: string[] = ["tc.id_tournament = t.id_tournament"];
      if (filters.categoryType) {
        sub.push(`tc.category_type = $${i++}`);
        values.push(filters.categoryType);
      }
      if (filters.categoryRange) {
        sub.push(`tc.category_range = $${i++}`);
        values.push(filters.categoryRange);
      }
      if (filters.gender) {
        sub.push(`tc.gender = $${i++}`);
        values.push(filters.gender);
      }
      conditions.push(`EXISTS (SELECT 1 FROM tournament_categories tc WHERE ${sub.join(" AND ")})`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const countRes = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM tournaments t ${where}`,
      values
    );
    const total = Number(countRes.rows[0]?.count ?? 0);

    const offset = (pagination.page - 1) * pagination.limit;
    // Subconsultas escalares en vez de LEFT JOIN + GROUP BY: unir
    // tournament_categories Y enrollments directo contra tournaments
    // produce el producto cruzado de ambas por cada torneo ANTES de que el
    // GROUP BY lo vuelva a juntar — con 3 categorías × 36 inscritos
    // promedio, son ~108 filas intermedias por torneo, sea cual sea el
    // LIMIT pedido. Medido con EXPLAIN ANALYZE (1000 torneos): 175ms con
    // el join, 1.5ms con las subconsultas — porque ahora cada una corre
    // solo sobre las 12 filas que quedaron después del LIMIT, ya indexadas
    // por id_tournament, en vez de aportar al armado de la página entera.
    const rowsRes = await this.pool.query<PublicTournamentRow>(
      `SELECT
         t.id_tournament, t.tournament_name, t.description, t.address, t.contact_phone, t.region,
         t.event_date, t.event_time, t.end_date::text AS end_date, t.status,
         t.created_by AS organizer_id,
         ${organizerAvatarSql("ou")} AS organizer_avatar_url,
         ${statusCase} AS computed_status,
         (SELECT COUNT(*) FROM tournament_categories tc WHERE tc.id_tournament = t.id_tournament)::int AS category_count,
         (SELECT COUNT(*) FROM enrollments e WHERE e.id_tournament = t.id_tournament AND e.status = 'active')::int AS enrolled_count
       FROM tournaments t
       LEFT JOIN users ou ON ou.id_user = t.created_by
       ${where}
       -- Lo accionable primero: upcoming/ongoing por fecha más próxima,
       -- después finished por fecha más reciente (no la más vieja de todo
       -- el sistema) — antes un solo ASC ponía primero el torneo con la
       -- fecha más antigua de toda la plataforma en la página 1 sin filtros.
       ORDER BY
         (${statusCase} = 'finished') ASC,
         CASE WHEN ${statusCase} != 'finished' THEN t.event_date END ASC NULLS LAST,
         CASE WHEN ${statusCase} = 'finished' THEN t.event_date END DESC NULLS LAST,
         t.created_at DESC
       LIMIT $${i++} OFFSET $${i++}`,
      [...values, pagination.limit, offset]
    );

    return { rows: rowsRes.rows, total };
  }

  async getById(id_tournament: string): Promise<PublicTournamentDetailRow | null> {
    const res = await this.pool.query<PublicTournamentDetailRow>(
      `SELECT t.id_tournament, t.tournament_name, t.description, t.address, t.contact_phone, t.region,
              t.event_date, t.event_time, t.end_date::text AS end_date, t.status,
              -- Preferir el club "real" (el que el admin arma en Clubes, con
              -- escudo/fundación) por sobre el campo de texto suelto de su
              -- perfil (legacy_club, id_club) — antes solo se leía este
              -- último, así que un admin con club real pero sin ese texto
              -- suelto no mostraba "presenta" en su propio torneo.
              COALESCE(real_club.name, legacy_club.name) AS organizer_club_name,
              ${ORGANIZER_NAME_SQL} AS organizer_user_name,
              t.created_by AS organizer_id,
              t.ranking_level,
              ${organizerAvatarSql("u")} AS organizer_avatar_url
       FROM tournaments t
       LEFT JOIN users u ON u.id_user = t.created_by
       LEFT JOIN clubs real_club ON real_club.created_by = u.id_user
       LEFT JOIN clubs legacy_club ON legacy_club.id_club = u.id_club
       WHERE t.id_tournament = $1 AND t.kind = 'tournament' AND NOT t.is_demo`,
      [id_tournament]
    );
    return res.rows[0] ?? null;
  }

  // "Comunidad": directorio público de organizadores — TODO admin
  // registrado entra acá (su perfil público -nombre, club, avatar- no es
  // información privada), tenga o no torneos con visibilidad pública. El
  // conteo de torneos públicos se muestra igual (0 para quien todavía no
  // publicó ninguno), pero ya no decide si aparece o no en el listado —
  // antes el filtro dejaba la Comunidad vacía apenas no había ningún
  // torneo público en la plataforma, lo cual no tiene que ver con
  // privacidad. Ordenado por cantidad de torneos, no por fecha de alta —
  // el que más organiza aparece primero.
  async listOrganizers(): Promise<PublicOrganizerRow[]> {
    const res = await this.pool.query<PublicOrganizerRow>(
      `SELECT
         u.id_user,
         ${ORGANIZER_NAME_SQL} AS organizer_name,
         cl.name AS club_name,
         cl.crest_image_url AS club_crest_url,
         ${organizerAvatarSql("u")} AS avatar_url,
         COUNT(t.id_tournament) FILTER (
           WHERE t.visibility = 'public' AND t.status <> 'cancelled' AND t.kind = 'tournament'
         )::int AS public_tournament_count
       FROM users u
       LEFT JOIN clubs cl ON cl.created_by = u.id_user
       LEFT JOIN tournaments t ON t.created_by = u.id_user
       WHERE u.id_role = $1
         AND u.demo_expires_at IS NULL AND NOT u.community_hidden
         -- Comunidad es un directorio de CLUBES: solo organizadores con club creado.
         AND cl.id_club IS NOT NULL
       GROUP BY u.id_user, organizer_name, cl.name, cl.crest_image_url, u.avatar_url, u.organizer_avatar_url
       ORDER BY public_tournament_count DESC, organizer_name ASC NULLS LAST`,
      [ROLE_IDS.admin]
    );
    return res.rows.map((r) => ({ ...r, public_tournament_count: Number(r.public_tournament_count) }));
  }

  // Ficha pública de un organizador puntual — solo admins (nunca un
  // jugador, aunque alguien pruebe su id por la URL), sea cual sea su
  // cantidad de torneos públicos (0 incluido: recién creó su cuenta).
  async getOrganizerProfile(id_user: string): Promise<PublicOrganizerProfileRow | null> {
    const res = await this.pool.query<PublicOrganizerProfileRow>(
      `SELECT
         u.id_user,
         ${ORGANIZER_NAME_SQL} AS organizer_name,
         cl.name AS club_name,
         ${organizerAvatarSql("u")} AS avatar_url,
         -- Solo el logo/foto que el admin subió COMO ORGANIZADOR (sin caer a
         -- su foto de jugador): es lo que va en el encabezado de sus documentos.
         u.organizer_avatar_url AS organizer_logo_url,
         u.public_ranking_enabled,
         u.doc_color_primary,
         u.doc_color_accent,
         cl.id_club,
         cl.description AS club_description,
         cl.crest_image_url AS club_crest_image_url,
         cl.header_image_url AS club_header_image_url,
         cl.founded_date AS club_founded_date,
         COALESCE((SELECT COUNT(*) FROM users m WHERE m.id_club = cl.id_club), 0)::int AS club_member_count
       FROM users u
       LEFT JOIN clubs cl ON cl.created_by = u.id_user
       WHERE u.id_user = $1 AND u.id_role = $2
         AND u.demo_expires_at IS NULL AND NOT u.community_hidden`,
      [id_user, ROLE_IDS.admin]
    );
    return res.rows[0] ?? null;
  }

  // Plantel público de un club — solo nombre y foto (nunca el email, a
  // diferencia de clubs_repository.NAME_SQL que cae al email como último
  // fallback: acá eso expondría el email de un jugador a cualquier
  // visitante sin login). "Jugador" es el mismo fallback que ya usa
  // organizerRankingRowFromJson en el frontend para un nombre vacío.
  // LIMIT fijo — un club real puede tener cientos/miles de socios y esto
  // es solo una vitrina ("+N más" en el frontend), no un listado completo;
  // el total real ya viaja aparte en club_member_count.
  async listClubMembers(
    id_club: string,
    limit = 30,
    offset = 0
  ): Promise<{
    id_user: string; first_name: string | null; last_name: string | null; avatar_url: string | null;
    birth_date: string | null; dominant_hand: string | null;
  }[]> {
    const res = await this.pool.query<{
      id_user: string; first_name: string | null; last_name: string | null; avatar_url: string | null;
      birth_date: string | null; dominant_hand: string | null;
    }>(
      `SELECT id_user, first_name, last_name, avatar_url, birth_date::text, dominant_hand
       FROM users
       WHERE id_club = $1
       ORDER BY NULLIF(TRIM(CONCAT(first_name, ' ', last_name)), '') ASC NULLS LAST
       LIMIT $2 OFFSET $3`,
      [id_club, limit, offset]
    );
    return res.rows;
  }

  // Torneos públicos de UN organizador puntual — mismo statusCaseSql() que
  // list(), para que "En curso"/"Próximamente"/"Finalizado" se calculen
  // igual acá que en el listado general.
  async listOrganizerTournaments(id_user: string): Promise<PublicTournamentRow[]> {
    const statusCase = this.statusCaseSql();
    const res = await this.pool.query<PublicTournamentRow>(
      `SELECT
         t.id_tournament, t.tournament_name, t.description, t.address, t.contact_phone, t.region,
         t.event_date, t.event_time, t.end_date::text AS end_date, t.status,
         t.created_by AS organizer_id,
         ${organizerAvatarSql("ou")} AS organizer_avatar_url,
         ${statusCase} AS computed_status,
         (SELECT COUNT(*) FROM tournament_categories tc WHERE tc.id_tournament = t.id_tournament)::int AS category_count,
         (SELECT COUNT(*) FROM enrollments e WHERE e.id_tournament = t.id_tournament AND e.status = 'active')::int AS enrolled_count
       FROM tournaments t
       LEFT JOIN users ou ON ou.id_user = t.created_by
       WHERE t.created_by = $1 AND t.visibility = 'public' AND t.status <> 'cancelled' AND t.kind = 'tournament'
       ORDER BY
         (${statusCase} = 'finished') ASC,
         CASE WHEN ${statusCase} != 'finished' THEN t.event_date END ASC NULLS LAST,
         CASE WHEN ${statusCase} = 'finished' THEN t.event_date END DESC NULLS LAST,
         t.created_at DESC`,
      [id_user]
    );
    return res.rows;
  }

  // Números reales para la vitrina del landing — nada de cifras infladas,
  // los mismos que ve un admin, solo agregados a nivel plataforma.
  async getStats(): Promise<{ tournaments: number; categories: number; players: number }> {
    const res = await this.pool.query<{ tournaments: string; categories: string; players: string }>(
      `SELECT
         (SELECT COUNT(*) FROM tournaments WHERE status != 'cancelled')::text AS tournaments,
         (SELECT COUNT(*) FROM tournament_categories)::text AS categories,
         (SELECT COUNT(DISTINCT id_user) FROM enrollments WHERE status = 'active')::text AS players`
    );
    const row = res.rows[0];
    return {
      tournaments: Number(row?.tournaments ?? 0),
      categories: Number(row?.categories ?? 0),
      players: Number(row?.players ?? 0),
    };
  }

  // Valores REALES para poblar los selects de "tipo de categoría", "rango" y
  // "región" del filtro de /torneos. category_type/category_range son texto
  // libre (VARCHAR sin lista fija en la base) así que no hay otra opción
  // que listar lo que existe. Región SÍ tiene una lista fija (CHILE_REGIONS,
  // en el frontend, para el formulario de creación) pero se perfiló contra
  // producción y 5 de las 16 regiones no tienen ningún torneo público hoy —
  // mostrarlas en el filtro solo lleva a resultados vacíos garantizados, así
  // que acá también se listan solo las que de verdad tienen algo. Todo
  // filtrado a torneos públicos (mismo filtro de visibilidad que list()),
  // para no exponer nombres/regiones de torneos privados.
  async getCategoryFilters(): Promise<{ categoryTypes: string[]; categoryRanges: string[]; regions: string[] }> {
    const [categoriesRes, regionsRes] = await Promise.all([
      this.pool.query<{ category_type: string; category_range: string }>(
        `SELECT DISTINCT tc.category_type, tc.category_range
         FROM tournament_categories tc
         JOIN tournaments t ON t.id_tournament = tc.id_tournament
         WHERE t.visibility = 'public'
         ORDER BY tc.category_type ASC, tc.category_range ASC`
      ),
      this.pool.query<{ region: string }>(
        `SELECT DISTINCT region FROM tournaments
         WHERE visibility = 'public' AND region IS NOT NULL
         ORDER BY region ASC`
      ),
    ]);
    return {
      categoryTypes: [...new Set(categoriesRes.rows.map((r) => r.category_type))].sort(),
      categoryRanges: [...new Set(categoriesRes.rows.map((r) => r.category_range))].sort(),
      regions: regionsRes.rows.map((r) => r.region),
    };
  }

  // Todos los partidos del torneo (grupos + llave, de todas las categorías)
  // en una sola grilla — es lo que en la referencia es la pestaña "Matches"
  // a nivel torneo, en vez de tener que entrar categoría por categoría.
  // Grilla combinada de grupos + llave, paginada — antes traía TODOS los
  // partidos del torneo de una sola vez (tráfico anónimo, el de mayor
  // volumen del sitio), sin límite. El UNION ALL queda igual, solo se
  // envuelve para poder contar y paginar sobre el resultado combinado.
  async getAllMatches(
    id_tournament: string,
    pagination: { page: number; limit: number }
  ): Promise<{
    rows: Array<{
      id_match: string;
      stage: "group" | "bracket";
      category_type: string;
      category_range: string;
      gender: string;
      round: number | null;
      player1_id: string | null;
      player1_first: string | null;
      player1_last: string | null;
      player1_club: string | null;
      player1_crest?: string | null;
      player1_avatar_url: string | null;
      player2_id: string | null;
      player2_first: string | null;
      player2_last: string | null;
      player2_club: string | null;
      player2_crest?: string | null;
      player2_avatar_url: string | null;
      winner_id: string | null;
      sets_player1: number;
      sets_player2: number;
      status: string;
      best_of_sets: number;
      played_at: string | Date | null;
      set_scores: unknown;
      table_number: number | null;
      live_timeout?: unknown;
    }>;
    total: number;
  }> {
    const union = `
      SELECT gm.id_match, 'group' AS stage, tc.category_type, tc.category_range, tc.gender,
             NULL::int AS round,
             gm.player1_id, u1.first_name AS player1_first, u1.last_name AS player1_last, c1.name AS player1_club, c1.crest_image_url AS player1_crest, u1.avatar_url AS player1_avatar_url,
             gm.player2_id, u2.first_name AS player2_first, u2.last_name AS player2_last, c2.name AS player2_club, c2.crest_image_url AS player2_crest, u2.avatar_url AS player2_avatar_url,
             gm.winner_id, gm.sets_player1, gm.sets_player2, gm.status, gm.best_of_sets, gm.played_at, gm.set_scores, gm.result_reason, gm.table_number, gm.live_timeout
      FROM group_matches gm
      JOIN tournament_categories tc ON tc.id_category = gm.id_category
      JOIN users u1 ON u1.id_user = gm.player1_id
      JOIN users u2 ON u2.id_user = gm.player2_id
      LEFT JOIN clubs c1 ON c1.id_club = u1.id_club
      LEFT JOIN clubs c2 ON c2.id_club = u2.id_club
      WHERE gm.id_tournament = $1

      UNION ALL

      SELECT bm.id_match, 'bracket' AS stage, tc.category_type, tc.category_range, tc.gender,
             bm.round,
             bm.player1_id, u1.first_name AS player1_first, u1.last_name AS player1_last, c1.name AS player1_club, c1.crest_image_url AS player1_crest, u1.avatar_url AS player1_avatar_url,
             bm.player2_id, u2.first_name AS player2_first, u2.last_name AS player2_last, c2.name AS player2_club, c2.crest_image_url AS player2_crest, u2.avatar_url AS player2_avatar_url,
             bm.winner_id, bm.sets_player1, bm.sets_player2, bm.status, bm.best_of_sets, bm.played_at, bm.set_scores, bm.result_reason, bm.table_number, bm.live_timeout
      FROM bracket_matches bm
      JOIN tournament_categories tc ON tc.id_category = bm.id_category
      LEFT JOIN users u1 ON u1.id_user = bm.player1_id
      LEFT JOIN users u2 ON u2.id_user = bm.player2_id
      LEFT JOIN clubs c1 ON c1.id_club = u1.id_club
      LEFT JOIN clubs c2 ON c2.id_club = u2.id_club
      WHERE bm.id_tournament = $1 AND bm.is_bye = FALSE AND bm.player1_id IS NOT NULL AND bm.player2_id IS NOT NULL
    `;

    const countRes = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM (${union}) sub`,
      [id_tournament]
    );
    const total = Number(countRes.rows[0]?.count ?? 0);

    const offset = (pagination.page - 1) * pagination.limit;
    const rowsRes = await this.pool.query(
      `SELECT * FROM (${union}) sub
       ORDER BY played_at DESC NULLS LAST, status ASC, category_type ASC
       LIMIT $2 OFFSET $3`,
      [id_tournament, pagination.limit, offset]
    );
    return { rows: rowsRes.rows, total };
  }

  // Franja de resultados (estilo marcador de WTT): los partidos EN VIVO (con
  // mesa asignada y sin resultado) primero, y después los últimos jugados.
  // Solo torneos públicos y no cancelados — los privados/internos nunca
  // aparecen acá. Filtros opcionales: un torneo puntual, o los torneos en los
  // que está inscrito un jugador (su Inicio).
  async getRecentMatches(filters: { idTournament?: string; forUser?: string; limit: number }): Promise<
    Array<{
      id_match: string; stage: "group" | "bracket"; id_tournament: string; tournament_name: string;
      category_type: string; category_range: string; round: number | null; total_rounds: number | null;
      group_name: string | null; table_number: number | null; is_live: boolean;
      player1_id: string; player1_first: string | null; player1_last: string | null; player1_country: string | null;
      player2_id: string; player2_first: string | null; player2_last: string | null; player2_country: string | null;
      winner_id: string | null; sets_player1: number; sets_player2: number; status: string;
      set_scores: unknown; result_reason: string | null; played_at: string | Date | null;
      player1_club: string | null; player1_crest: string | null; player2_club: string | null; player2_crest: string | null;
      event_date: string | null;
    }>
  > {
    const values: unknown[] = [];
    const tConds = ["t.visibility = 'public'", "t.status <> 'cancelled'", "t.kind = 'tournament'"];
    if (filters.idTournament) {
      values.push(filters.idTournament);
      tConds.push(`t.id_tournament = $${values.length}`);
    }
    if (filters.forUser) {
      values.push(filters.forUser);
      tConds.push(`EXISTS (SELECT 1 FROM enrollments e WHERE e.id_tournament = t.id_tournament AND e.id_user = $${values.length} AND e.status = 'active')`);
    }
    const tWhere = tConds.join(" AND ");
    // El club de cada jugador en ESA categoría: el que puso el organizador en
    // la inscripción o, si no, el de su perfil (igual que la llave del admin).
    const clubJoins = (a: string) => `
         LEFT JOIN enrollments e1 ON e1.id_user = ${a}.player1_id AND e1.id_category = ${a}.id_category AND e1.status = 'active'
         LEFT JOIN enrollments e2 ON e2.id_user = ${a}.player2_id AND e2.id_category = ${a}.id_category AND e2.status = 'active'
         LEFT JOIN clubs c1 ON c1.id_club = COALESCE(e1.club_override, u1.id_club)
         LEFT JOIN clubs c2 ON c2.id_club = COALESCE(e2.club_override, u2.id_club)`;
    // Dos pasadas: hasta 3 EN VIVO (mesa asignada, sin resultado) y después
    // los jugados en los últimos 30 días. En una sola consulta ordenada por
    // "en vivo primero", un torneo con muchas mesas ocupadas llenaba todo el
    // límite con partidos 0-0 y los resultados reales no aparecían nunca.
    const liveCond = (a: string) => `(${a}.table_number IS NOT NULL AND ${a}.status NOT IN ('played','walkover'))`;
    const doneCond = (a: string) => `(${a}.status IN ('played','walkover') AND ${a}.played_at > NOW() - INTERVAL '30 days')`;
    const run = async (recent: (a: string) => string, limit: number) => {
    const vals = [...values, limit];
    const res = await this.pool.query(
      `SELECT * FROM (
         SELECT gm.id_match, 'group' AS stage, t.id_tournament, t.tournament_name,
                tc.category_type, tc.category_range, NULL::int AS round, NULL::int AS total_rounds,
                cg.group_name, gm.table_number,
                (gm.table_number IS NOT NULL AND gm.status NOT IN ('played','walkover')) AS is_live,
                gm.player1_id, u1.first_name AS player1_first, u1.last_name AS player1_last, u1.country AS player1_country,
                gm.player2_id, u2.first_name AS player2_first, u2.last_name AS player2_last, u2.country AS player2_country,
                gm.winner_id, gm.sets_player1, gm.sets_player2, gm.status, gm.set_scores, gm.result_reason, gm.played_at,
                c1.name AS player1_club, c1.crest_image_url AS player1_crest,
                c2.name AS player2_club, c2.crest_image_url AS player2_crest, t.event_date::text AS event_date
         FROM group_matches gm
         JOIN tournaments t ON t.id_tournament = gm.id_tournament
         JOIN tournament_categories tc ON tc.id_category = gm.id_category
         JOIN category_groups cg ON cg.id_group = gm.id_group
         JOIN users u1 ON u1.id_user = gm.player1_id
         JOIN users u2 ON u2.id_user = gm.player2_id
         ${clubJoins("gm")}
         WHERE ${tWhere} AND ${recent("gm")}
         UNION ALL
         SELECT bm.id_match, 'bracket' AS stage, t.id_tournament, t.tournament_name,
                tc.category_type, tc.category_range, bm.round,
                (SELECT MAX(b2.round) FROM bracket_matches b2 WHERE b2.id_category = bm.id_category) AS total_rounds,
                NULL AS group_name, bm.table_number,
                (bm.table_number IS NOT NULL AND bm.status NOT IN ('played','walkover')) AS is_live,
                bm.player1_id, u1.first_name, u1.last_name, u1.country,
                bm.player2_id, u2.first_name, u2.last_name, u2.country,
                bm.winner_id, bm.sets_player1, bm.sets_player2, bm.status, bm.set_scores, bm.result_reason, bm.played_at,
                c1.name, c1.crest_image_url, c2.name, c2.crest_image_url, t.event_date::text
         FROM bracket_matches bm
         JOIN tournaments t ON t.id_tournament = bm.id_tournament
         JOIN tournament_categories tc ON tc.id_category = bm.id_category
         JOIN users u1 ON u1.id_user = bm.player1_id
         JOIN users u2 ON u2.id_user = bm.player2_id
         ${clubJoins("bm")}
         WHERE ${tWhere} AND bm.is_bye = FALSE AND ${recent("bm")}
       ) sub
       ORDER BY is_live DESC, played_at DESC NULLS LAST
       LIMIT $${vals.length}`,
      vals
    );
    return res.rows;
    };
    const [live, done] = await Promise.all([run(liveCond, Math.min(3, filters.limit)), run(doneCond, filters.limit)]);
    return [...live, ...done].slice(0, filters.limit);
  }

  async getCategoryDetail(id_category: string): Promise<{
    category: { id_category: string; id_tournament: string; category_type: string; category_range: string; gender: string; phase: string; competition_format: string; ranking_level?: string; is_gold?: boolean; qualifiers_per_group?: number | null } | null;
    players: Array<{ id_user: string; first_name: string | null; last_name: string | null; club_name: string | null; club_crest_url: string | null; avatar_url: string | null }>;
    groups: Array<{
      id_group: string;
      group_name: string;
      standings: Array<{
        id_user: string; name: string; avatar_url: string | null; club_name: string | null; played: number; won: number; lost: number;
        sets_for: number; sets_against: number; position: number | null; qualified_to_bracket: boolean;
      }>;
      matches: Array<{
        id_match: string; player1_id: string; player1_name: string; player1_avatar_url: string | null;
        player2_id: string; player2_name: string; player2_avatar_url: string | null;
        sets_player1: number; sets_player2: number; status: string; best_of_sets: number;
        set_scores: unknown;
      }>;
    }>;
    bracketMatches: Array<{
      id_match: string; round: number; match_number: number; player1_id: string | null; player1_name: string | null;
      player1_avatar_url: string | null;
      player2_id: string | null; player2_name: string | null; player2_avatar_url: string | null;
      winner_id: string | null;
      sets_player1: number; sets_player2: number; status: string; is_bye: boolean; best_of_sets: number;
      set_scores: unknown;
    }>;
  }> {
    const categoryRes = await this.pool.query(
      `SELECT tc.id_category, tc.id_tournament, tc.category_type, tc.category_range, tc.gender, tc.phase, tc.competition_format,
              t.ranking_level, (tc.silver_category_id IS NOT NULL) AS is_gold, tc.qualifiers_per_group
       FROM tournament_categories tc JOIN tournaments t ON t.id_tournament = tc.id_tournament
       WHERE tc.id_category = $1`,
      [id_category]
    );
    const category = categoryRes.rows[0] ?? null;
    if (!category) {
      return { category: null, players: [], groups: [], bracketMatches: [] };
    }

    const playersRes = await this.pool.query(
      // Mismo club que muestra el admin: el que fijó el organizador en la
      // inscripción (club_override) o, si no, el del perfil del jugador.
      `SELECT DISTINCT u.id_user, u.first_name, u.last_name, u.avatar_url, c.name AS club_name,
              c.crest_image_url AS club_crest_url
       FROM enrollments e
       JOIN users u ON u.id_user = e.id_user
       LEFT JOIN clubs c ON c.id_club = COALESCE(e.club_override, u.id_club)
       WHERE e.id_category = $1 AND e.status = 'active'
       ORDER BY u.first_name ASC, u.last_name ASC`,
      [id_category]
    );

    const groupsRes = await this.pool.query(
      `SELECT id_group, group_name FROM category_groups WHERE id_category = $1 ORDER BY sort_order ASC`,
      [id_category]
    );

    // Antes: 2 consultas POR GRUPO en serie (16 grupos = 33 consultas, en
    // producción 300-600 ms solo de ida y vuelta a la base). Ahora 2
    // consultas para todos los grupos y se reparten en memoria, con el
    // mismo orden que antes dentro de cada grupo.
    const groupIds = groupsRes.rows.map((g) => g.id_group);
    const [allStandings, allMatches] = await Promise.all([
      this.pool.query(
        `SELECT gs.id_group, gs.id_user, u.first_name, u.last_name, u.avatar_url, cl.name AS club_name, gs.played, gs.won, gs.lost,
                gs.sets_for, gs.sets_against, gs.position, gs.qualified_to_bracket
         FROM group_standings gs
         JOIN users u ON u.id_user = gs.id_user
         JOIN category_groups cg ON cg.id_group = gs.id_group
         LEFT JOIN enrollments e
           ON e.id_user = gs.id_user AND e.id_tournament = cg.id_tournament AND e.id_category = cg.id_category
         LEFT JOIN clubs cl ON cl.id_club = COALESCE(e.club_override, u.id_club)
         WHERE gs.id_group = ANY($1::uuid[])
         ORDER BY gs.id_group, gs.position ASC NULLS LAST, gs.won DESC`,
        [groupIds]
      ),
      this.pool.query(
        `SELECT gm.id_group, gm.id_match, gm.player1_id, u1.first_name AS p1_first, u1.last_name AS p1_last, u1.avatar_url AS p1_avatar,
                gm.player2_id, u2.first_name AS p2_first, u2.last_name AS p2_last, u2.avatar_url AS p2_avatar,
                gm.sets_player1, gm.sets_player2, gm.status, gm.best_of_sets, gm.set_scores, gm.result_reason, gm.live_timeout
         FROM group_matches gm
         JOIN users u1 ON u1.id_user = gm.player1_id
         JOIN users u2 ON u2.id_user = gm.player2_id
         WHERE gm.id_group = ANY($1::uuid[])
         ORDER BY gm.id_group, gm.match_number ASC`,
        [groupIds]
      ),
    ]);
    const byGroup = <T extends { id_group: string }>(rows: T[]) => {
      const m = new Map<string, T[]>();
      for (const r of rows) {
        const list = m.get(r.id_group);
        if (list) list.push(r);
        else m.set(r.id_group, [r]);
      }
      return m;
    };
    const standingsByGroup = byGroup(allStandings.rows);
    const matchesByGroup = byGroup(allMatches.rows);

    const groups = [];
    for (const g of groupsRes.rows) {
      const standingsRes = { rows: standingsByGroup.get(g.id_group) ?? [] };
      const matchesRes = { rows: matchesByGroup.get(g.id_group) ?? [] };
      groups.push({
        id_group: g.id_group,
        group_name: g.group_name,
        standings: standingsRes.rows.map((r) => ({
          id_user: r.id_user,
          name: `${r.first_name ?? ""} ${r.last_name ?? ""}`.trim(),
          avatar_url: r.avatar_url,
          club_name: r.club_name ?? null,
          played: r.played,
          won: r.won,
          lost: r.lost,
          sets_for: r.sets_for,
          sets_against: r.sets_against,
          position: r.position,
          qualified_to_bracket: r.qualified_to_bracket,
        })),
        matches: matchesRes.rows.map((r) => ({
          id_match: r.id_match,
          player1_id: r.player1_id,
          player1_name: `${r.p1_first ?? ""} ${r.p1_last ?? ""}`.trim(),
          player1_avatar_url: r.p1_avatar,
          player2_id: r.player2_id,
          player2_name: `${r.p2_first ?? ""} ${r.p2_last ?? ""}`.trim(),
          player2_avatar_url: r.p2_avatar,
          sets_player1: r.sets_player1,
          sets_player2: r.sets_player2,
          status: r.status,
          best_of_sets: r.best_of_sets,
          set_scores: r.set_scores ?? null,
          result_reason: r.result_reason ?? null,
          live_timeout: r.live_timeout ?? null,
        })),
      });
    }

    const bracketRes = await this.pool.query(
      `SELECT bm.id_match, bm.round, bm.match_number, bm.player1_id, u1.first_name AS p1_first, u1.last_name AS p1_last, u1.avatar_url AS p1_avatar,
              bm.player2_id, u2.first_name AS p2_first, u2.last_name AS p2_last, u2.avatar_url AS p2_avatar,
              bm.winner_id, bm.sets_player1, bm.sets_player2, bm.status, bm.is_bye, bm.best_of_sets, bm.set_scores, bm.result_reason
       FROM bracket_matches bm
       LEFT JOIN users u1 ON u1.id_user = bm.player1_id
       LEFT JOIN users u2 ON u2.id_user = bm.player2_id
       WHERE bm.id_category = $1
       ORDER BY bm.round ASC, bm.match_number ASC`,
      [id_category]
    );

    return {
      category,
      players: playersRes.rows,
      groups,
      bracketMatches: bracketRes.rows.map((r) => ({
        id_match: r.id_match,
        round: r.round,
        match_number: r.match_number,
        player1_id: r.player1_id,
        player1_name: r.player1_id ? `${r.p1_first ?? ""} ${r.p1_last ?? ""}`.trim() : null,
        player1_avatar_url: r.player1_id ? r.p1_avatar : null,
        player2_id: r.player2_id,
        player2_name: r.player2_id ? `${r.p2_first ?? ""} ${r.p2_last ?? ""}`.trim() : null,
        player2_avatar_url: r.player2_id ? r.p2_avatar : null,
        winner_id: r.winner_id,
        sets_player1: r.sets_player1,
        sets_player2: r.sets_player2,
        status: r.status,
        is_bye: r.is_bye,
        best_of_sets: r.best_of_sets,
        set_scores: r.set_scores,
      })),
    };
  }

  // Ficha de un partido puntual — mismo shape que
  // PlayerRepository.getMatchDetail (endpoint autenticado), sin id/nombre
  // del árbitro (dato interno de organización, no hace falta en la vista
  // pública) y agregando id_tournament/id_category para armar los links de
  // "volver" sin otro pedido aparte.
  async getMatchDetail(matchType: "group" | "bracket", id_match: string): Promise<any | null> {
    const query =
      matchType === "group"
        ? `
      SELECT
        gm.id_match, 'group'::text AS match_type,
        t.id_tournament, t.tournament_name,
        tc.id_category, tc.category_type, tc.category_range,
        cg.group_name, NULL::int AS round, NULL::int AS total_rounds,
        gm.match_number, gm.best_of_sets,
        gm.player1_id,
        COALESCE(NULLIF(TRIM(p1.first_name || ' ' || p1.last_name), ''), 'Jugador sin nombre') AS player1_name,
        p1cl.name AS player1_club, p1.avatar_url AS player1_avatar_url,
        gm.player2_id,
        COALESCE(NULLIF(TRIM(p2.first_name || ' ' || p2.last_name), ''), 'Jugador sin nombre') AS player2_name,
        p2cl.name AS player2_club, p2.avatar_url AS player2_avatar_url,
        gm.winner_id, gm.sets_player1, gm.sets_player2, gm.set_scores, gm.cards, gm.live_timeout, gm.result_reason,
        gm.status, gm.played_at::text, gm.table_number, gm.played_table_number,
        NULL::int AS seed1, NULL::int AS seed2
      FROM group_matches gm
      JOIN category_groups cg ON cg.id_group = gm.id_group
      JOIN tournament_categories tc ON tc.id_category = cg.id_category
      JOIN tournaments t ON t.id_tournament = cg.id_tournament
      LEFT JOIN users p1 ON p1.id_user = gm.player1_id
      LEFT JOIN clubs p1cl ON p1cl.id_club = p1.id_club
      LEFT JOIN users p2 ON p2.id_user = gm.player2_id
      LEFT JOIN clubs p2cl ON p2cl.id_club = p2.id_club
      WHERE gm.id_match = $1
    `
        : `
      SELECT
        bm.id_match, 'bracket'::text AS match_type,
        t.id_tournament, t.tournament_name,
        tc.id_category, tc.category_type, tc.category_range,
        NULL::text AS group_name, bm.round,
        (SELECT MAX(bm2.round) FROM bracket_matches bm2 WHERE bm2.id_category = bm.id_category) AS total_rounds,
        bm.match_number, bm.best_of_sets,
        bm.player1_id,
        COALESCE(NULLIF(TRIM(p1.first_name || ' ' || p1.last_name), ''), 'Jugador sin nombre') AS player1_name,
        p1cl.name AS player1_club, p1.avatar_url AS player1_avatar_url,
        bm.player2_id,
        COALESCE(NULLIF(TRIM(p2.first_name || ' ' || p2.last_name), ''), 'Jugador sin nombre') AS player2_name,
        p2cl.name AS player2_club, p2.avatar_url AS player2_avatar_url,
        bm.winner_id, bm.sets_player1, bm.sets_player2, bm.set_scores, bm.cards, bm.live_timeout, bm.result_reason,
        bm.status, bm.played_at::text, bm.table_number, bm.played_table_number,
        bm.seed1, bm.seed2
      FROM bracket_matches bm
      JOIN tournament_categories tc ON tc.id_category = bm.id_category
      JOIN tournaments t ON t.id_tournament = bm.id_tournament
      LEFT JOIN users p1 ON p1.id_user = bm.player1_id
      LEFT JOIN clubs p1cl ON p1cl.id_club = p1.id_club
      LEFT JOIN users p2 ON p2.id_user = bm.player2_id
      LEFT JOIN clubs p2cl ON p2cl.id_club = p2.id_club
      WHERE bm.id_match = $1
    `;
    const res = await this.pool.query(query, [id_match]);
    return res.rows[0] ?? null;
  }

  async getCategories(id_tournament: string): Promise<PublicCategoryRow[]> {
    const res = await this.pool.query<PublicCategoryRow>(
      `SELECT
         c.id_category, c.category_type, c.category_range, c.gender, c.status, c.phase, c.competition_format, c.quotas,
         c.play_date::text AS play_date, to_char(c.start_time, 'HH24:MI') AS start_time,
         (c.silver_category_id IS NOT NULL) AS is_gold,
         EXISTS (SELECT 1 FROM tournament_categories gold WHERE gold.silver_category_id = c.id_category) AS is_silver,
         COUNT(e.id_enrollment) FILTER (WHERE e.status = 'active')::int AS enrolled_count,
         EXISTS(SELECT 1 FROM bracket_matches bm WHERE bm.id_category = c.id_category) AS has_bracket,
         EXISTS(
           SELECT 1 FROM bracket_matches bm
           WHERE bm.id_category = c.id_category
             AND bm.status IN ('played', 'walkover')
             AND bm.round = (SELECT MAX(round) FROM bracket_matches WHERE id_category = c.id_category)
         ) AS is_finished
       FROM tournament_categories c
       LEFT JOIN enrollments e ON e.id_category = c.id_category
       WHERE c.id_tournament = $1
         AND NOT (COALESCE(c.phase, 'enrollment') = 'enrollment'
           AND EXISTS (SELECT 1 FROM tournament_categories gold WHERE gold.silver_category_id = c.id_category))
       GROUP BY c.id_category
       ORDER BY c.category_type ASC, c.category_range ASC, c.gender ASC`,
      [id_tournament]
    );
    return res.rows;
  }
}
