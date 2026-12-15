import type { Pool } from "pg";
import DB from "../db/db_configuration";
import { TablesRepository } from "../tournament/tables/tables_repository";
import { ittfPointsByCategorySql } from "../ranking/ittf_points";

export type NextMatch = {
  id_match:        string;
  match_type:      "group" | "bracket";
  id_category:     string;
  id_tournament:   string;
  tournament_name: string;
  category_display:string;
  opponent_id:     string | null;
  opponent_name:   string | null;
  opponent_email:  string | null;
  // Foto del rival (null = sin foto: la app muestra su identicon).
  opponent_avatar_url: string | null;
  // Marco de avatar de regalo que lleva puesto el rival (null = sin marco).
  opponent_avatar_frame: string | null;
  opponent_club: string | null;
  // Escudo del club del rival (para el cartel del VS sin pedir la categoría entera).
  opponent_club_crest: string | null;
  // Cuántas veces ya jugaron contra este rival y cuántas ganó el jugador.
  h2h_played: number;
  h2h_won: number;
  table_number:    number | null;
  status:          string;
  group_name:      string | null;
  round:           number | null;
  // Solo se completan cuando table_number es null (todavía no le toca mesa)
  queue_position:  number | null;
  queue_total:     number | null;
  queue_blocked:   boolean;
  // Sin mesa, sin posición de cola y sin estar bloqueado por el rival: la
  // única explicación posible es que YA tenés otro partido tuyo ocupando tu
  // turno en la cola (nadie puede estar en dos mesas a la vez) — pasa seguido
  // cuando un jugador tiene varios partidos de grupo pendientes a la vez.
  self_pending:    boolean;
  // Cuando queue_blocked es true, en qué mesa está jugando el rival ahora
  // mismo (para poder seguirlo en vez de solo "esperando" a ciegas). No hay
  // una "posición en la fila" real que dar acá: en cuanto el rival termina,
  // este partido recién entra a la cola normal de mesas, así que cualquier
  // número previo sería inventado.
  blocking_table_number: number | null;
  // Fecha/sede del TORNEO (no del partido puntual — acá no hay hora de
  // partido salvo que el admin haya confirmado una programación, ver
  // scheduled_start_at) — para poder mostrar "cuándo y dónde" sin
  // inventar una hora que no existe.
  event_date: string | null;
  address: string | null;
  // Hora puntual del partido — solo si el admin confirmó una
  // programación real (panel Mesas → Programación); null casi siempre,
  // el flujo normal es la cola de mesas en vivo, no un horario fijo.
  scheduled_start_at: string | null;
};

export type PlayerStats = {
  matches_played: number;
  matches_won:    number;
  matches_lost:   number;
  sets_won:       number;
  sets_lost:      number;
};

export type PlayerDashboard = {
  next_match:         NextMatch | null;
  // El resto de partidos pendientes en OTRAS categorías en las que el
  // jugador también está inscrito (si tiene más de una activa a la vez).
  other_next_matches: NextMatch[];
  active_enrollments: number;
  stats:              PlayerStats;
  // Escudo del club del propio jugador (cartel del VS).
  my_club_crest:      string | null;
};

export class PlayerRepository {
  private pool: Pool;
  private tablesRepo: TablesRepository;
  constructor(pool?: Pool) {
    this.pool = pool ?? DB.getPool();
    this.tablesRepo = new TablesRepository(this.pool);
  }

  // Dobles (044): una pareja es un "usuario equipo" (doubles_teams). Las
  // vistas del jugador buscan por él Y por sus parejas — antes un jugador
  // de dobles no veía esa categoría ni sus partidos en ningún lado.
  private async myIds(id_user: string): Promise<string[]> {
    const res = await this.pool.query<{ id_user: string }>(
      `SELECT id_user FROM doubles_teams WHERE id_player_1 = $1 OR id_player_2 = $1`,
      [id_user]
    );
    return [id_user, ...res.rows.map((r) => r.id_user)];
  }

  // En lo que vuelve, la pareja se presenta como el propio jugador: así la
  // app y la web lo reconocen como "yo" (resaltado, ganado/perdido, slot).
  private asMe<T extends object>(rows: T[], ids: string[], id_user: string): T[] {
    if (ids.length === 1) return rows;
    const team = new Set(ids.slice(1));
    const keys = ["player1_id", "player2_id", "winner_id", "id_user"];
    for (const r of rows as Record<string, unknown>[]) {
      for (const k of keys) if (typeof r[k] === "string" && team.has(r[k] as string)) r[k] = id_user;
    }
    return rows;
  }

  async getDashboard(id_user: string): Promise<PlayerDashboard> {
    const ids = await this.myIds(id_user);
    // Próximo partido pendiente POR CATEGORÍA (grupo o llave — nunca las dos
    // a la vez, porque una categoría está en una sola fase por vez) — así un
    // jugador anotado en varias categorías ve el estado de cada una, no solo
    // la más urgente.
    const [groupNext, bracketNext, enrollCount, stats] = await Promise.all([
      this.pool.query<NextMatch>(
        `SELECT DISTINCT ON (tc.id_category)
           gm.id_match, 'group' AS match_type, tc.id_category,
           t.id_tournament, t.tournament_name,
           tc.category_type || ' ' || tc.category_range AS category_display,
           opp.id_user AS opponent_id,
           COALESCE(
             NULLIF(TRIM(opp.first_name || ' ' || opp.last_name), ''),
             opp.email
           ) AS opponent_name,
           opp.email AS opponent_email,
           opp.avatar_url AS opponent_avatar_url,
           opp.avatar_frame AS opponent_avatar_frame,
           oppcl.name AS opponent_club,
           oppcl.crest_image_url AS opponent_club_crest,
           gm.table_number,
           gm.status,
           cg.group_name,
           NULL::int AS round,
           t.event_date::text,
           t.address,
           gm.scheduled_start_at::text
         FROM group_matches gm
         JOIN category_groups cg  ON cg.id_group    = gm.id_group
         JOIN tournament_categories tc ON tc.id_category = cg.id_category
         JOIN tournaments t ON t.id_tournament = cg.id_tournament
         LEFT JOIN users opp ON opp.id_user = CASE
           WHEN gm.player1_id = ANY($1::uuid[]) THEN gm.player2_id
           ELSE gm.player1_id
         END
         LEFT JOIN clubs oppcl ON oppcl.id_club = opp.id_club
         WHERE (gm.player1_id = ANY($1::uuid[]) OR gm.player2_id = ANY($1::uuid[]))
           AND gm.winner_id IS NULL
           -- Un W.O. doble queda sin ganador pero ya está cerrado.
           AND gm.status NOT IN ('played', 'walkover')
           AND gm.player1_id IS NOT NULL AND gm.player2_id IS NOT NULL
           AND t.status <> 'cancelled'
         ORDER BY tc.id_category, gm.table_number DESC NULLS LAST`,
        [ids]
      ),
      this.pool.query<NextMatch>(
        `SELECT DISTINCT ON (tc.id_category)
           bm.id_match, 'bracket' AS match_type, tc.id_category,
           t.id_tournament, t.tournament_name,
           tc.category_type || ' ' || tc.category_range AS category_display,
           opp.id_user AS opponent_id,
           COALESCE(
             NULLIF(TRIM(opp.first_name || ' ' || opp.last_name), ''),
             opp.email
           ) AS opponent_name,
           opp.email AS opponent_email,
           opp.avatar_url AS opponent_avatar_url,
           opp.avatar_frame AS opponent_avatar_frame,
           oppcl.name AS opponent_club,
           oppcl.crest_image_url AS opponent_club_crest,
           bm.table_number,
           bm.status,
           NULL::text AS group_name,
           bm.round,
           t.event_date::text,
           t.address,
           NULL::text AS scheduled_start_at
         FROM bracket_matches bm
         JOIN tournament_categories tc ON tc.id_category = bm.id_category
         JOIN tournaments t ON t.id_tournament = bm.id_tournament
         LEFT JOIN users opp ON opp.id_user = CASE
           WHEN bm.player1_id = ANY($1::uuid[]) THEN bm.player2_id
           ELSE bm.player1_id
         END
         LEFT JOIN clubs oppcl ON oppcl.id_club = opp.id_club
         WHERE (bm.player1_id = ANY($1::uuid[]) OR bm.player2_id = ANY($1::uuid[]))
           AND bm.winner_id IS NULL
           -- Sin rival todavía (espera al ganador de otro partido) también
           -- cuenta: si no, el jugador veía "no tienes partido programado"
           -- aunque ya esté en la llave.
           AND bm.is_bye = FALSE
           AND t.status <> 'cancelled'
         ORDER BY tc.id_category, bm.table_number DESC NULLS LAST`,
        [ids]
      ),
      this.pool.query<{ count: string }>(
        `SELECT COUNT(*) AS count FROM enrollments e
         JOIN tournaments t ON t.id_tournament = e.id_tournament
         WHERE e.id_user = ANY($1::uuid[]) AND e.status = 'active' AND t.status <> 'cancelled'`,
        [ids]
      ),
      this.pool.query<PlayerStats>(
        `SELECT
           COALESCE(matches_played, 0) AS matches_played,
           COALESCE(matches_won,    0) AS matches_won,
           COALESCE(matches_lost,   0) AS matches_lost,
           COALESCE(sets_won,       0) AS sets_won,
           COALESCE(sets_lost,      0) AS sets_lost
         FROM player_stats WHERE id_user = ANY($1::uuid[])`,
        [ids]
      ),
    ]);

    // Una categoría solo puede tener un partido pendiente "actual" (grupo O
    // llave), pero por las dudas si alguna vez coinciden nos quedamos con el
    // primero que aparezca por categoría.
    const byCategory = new Map<string, NextMatch>();
    for (const row of [...groupNext.rows, ...bracketNext.rows]) {
      if (!byCategory.has(row.id_category)) byCategory.set(row.id_category, row);
    }
    const allNext = this.asMe([...byCategory.values()], ids, id_user);

    // Si todavía no tiene mesa, calculamos en qué posición de la cola está
    // (misma cola/orden que usa "Auto-asignar mesas" del admin) para que el
    // jugador sepa más o menos cuánto le falta, en vez de solo "esperando".
    // La cola es por torneo, así que se pide una sola vez por torneo aunque
    // varias categorías compartan el mismo campeonato.
    const tournamentIds = [...new Set(allNext.filter((m) => m.table_number === null).map((m) => m.id_tournament))];
    const queuesByTournament = new Map<string, { queue: { id_match: string }[]; blocked: { id_match: string }[] }>();
    await Promise.all(
      tournamentIds.map(async (tid) => {
        const { queue, blocked } = await this.tablesRepo.getQueueAndBlocked(tid);
        queuesByTournament.set(tid, { queue, blocked });
      })
    );

    for (const m of allNext) {
      m.queue_position = null;
      m.queue_total = null;
      m.queue_blocked = false;
      m.self_pending = false;
      m.blocking_table_number = null;
      if (m.table_number === null && m.opponent_id) {
        const q = queuesByTournament.get(m.id_tournament);
        if (q) {
          const idx = q.queue.findIndex((qm) => qm.id_match === m.id_match);
          if (idx !== -1) {
            m.queue_position = idx + 1;
            m.queue_total = q.queue.length;
          } else if (q.blocked.some((bm) => bm.id_match === m.id_match)) {
            m.queue_blocked = true;
          } else {
            m.self_pending = true;
          }
        }
      }
    }

    // Para los bloqueados por rival ocupado, buscamos en qué mesa está jugando
    // el rival ahora mismo — así el jugador puede seguir esa mesa en vez de
    // solo saber que "está esperando" sin ningún dato concreto.
    await Promise.all(
      allNext
        .filter((m) => m.queue_blocked && m.opponent_id)
        .map(async (m) => {
          const res = await this.pool.query<{ table_number: number }>(
            `SELECT table_number FROM group_matches
               WHERE id_tournament = $1 AND table_number IS NOT NULL
                 AND (player1_id = $2 OR player2_id = $2)
             UNION ALL
             SELECT table_number FROM bracket_matches
               WHERE id_tournament = $1 AND table_number IS NOT NULL
                 AND (player1_id = $2 OR player2_id = $2)
             LIMIT 1`,
            [m.id_tournament, m.opponent_id]
          );
          m.blocking_table_number = res.rows[0]?.table_number ?? null;
        })
    );

    // El destacado es el que ya tiene mesa asignada; si ninguno tiene mesa,
    // el que esté más adelante en su cola; el resto queda como "las otras
    // categorías en las que también estás jugando".
    allNext.sort((a, b) => {
      if ((a.table_number !== null) !== (b.table_number !== null)) {
        return a.table_number !== null ? -1 : 1;
      }
      return (a.queue_position ?? Infinity) - (b.queue_position ?? Infinity);
    });

    // Historial contra cada rival (para "Se han enfrentado N veces") y escudo
    // propio: dos consultas chicas en vez de que el Inicio baje el historial
    // entero y las categorías completas.
    const rivals = [...new Set(allNext.map((m) => m.opponent_id).filter((x): x is string => !!x))];
    const [h2h, myCrest] = await Promise.all([
      rivals.length === 0
        ? Promise.resolve({ rows: [] as { rival: string; played: string; won: string }[] })
        : this.pool.query<{ rival: string; played: string; won: string }>(
            `SELECT rival, COUNT(*) AS played, COUNT(*) FILTER (WHERE winner_id = ANY($1::uuid[])) AS won
               FROM (
                 SELECT CASE WHEN player1_id = ANY($1::uuid[]) THEN player2_id ELSE player1_id END AS rival, winner_id
                   FROM group_matches
                  WHERE status IN ('played', 'walkover')
                    AND (player1_id = ANY($1::uuid[]) OR player2_id = ANY($1::uuid[]))
                    AND (player1_id = ANY($2::uuid[]) OR player2_id = ANY($2::uuid[]))
                 UNION ALL
                 SELECT CASE WHEN player1_id = ANY($1::uuid[]) THEN player2_id ELSE player1_id END AS rival, winner_id
                   FROM bracket_matches
                  WHERE status IN ('played', 'walkover')
                    AND (player1_id = ANY($1::uuid[]) OR player2_id = ANY($1::uuid[]))
                    AND (player1_id = ANY($2::uuid[]) OR player2_id = ANY($2::uuid[]))
               ) x
              WHERE rival = ANY($2::uuid[])
              GROUP BY rival`,
            [ids, rivals]
          ),
      this.pool.query<{ crest: string | null }>(
        `SELECT cl.crest_image_url AS crest FROM users u LEFT JOIN clubs cl ON cl.id_club = u.id_club WHERE u.id_user = $1`,
        [id_user]
      ),
    ]);
    const h2hBy = new Map(h2h.rows.map((r) => [r.rival, r]));
    for (const m of allNext) {
      const r = m.opponent_id ? h2hBy.get(m.opponent_id) : undefined;
      m.h2h_played = Number(r?.played ?? 0);
      m.h2h_won = Number(r?.won ?? 0);
    }

    const next_match = allNext[0] ?? null;
    const other_next_matches = allNext.slice(1);

    const defaultStats: PlayerStats = {
      matches_played: 0, matches_won: 0, matches_lost: 0, sets_won: 0, sets_lost: 0,
    };

    return {
      next_match,
      other_next_matches,
      active_enrollments: Number(enrollCount.rows[0]?.count ?? 0),
      stats: stats.rows[0] ?? defaultStats,
      my_club_crest: myCrest.rows[0]?.crest ?? null,
    };
  }

  // Vista de una categoría desde la perspectiva del jugador
  async getCategoryView(id_user: string, id_tournament: string, id_category: string) {
    const ids = await this.myIds(id_user);
    const [phase, myGroup, myGroupMatches, myBracketMatches] = await Promise.all([
      // Fase actual
      this.pool.query<{ phase: string; competition_format: string; finished_early: boolean; qualifiers_per_group: number | null; has_silver: boolean }>(
        `SELECT COALESCE(phase, 'enrollment') AS phase, qualifiers_per_group,
                silver_category_id IS NOT NULL AS has_silver,
                COALESCE(competition_format, 'groups_bracket') AS competition_format,
                COALESCE(finished_early, false) AS finished_early
         FROM tournament_categories WHERE id_category = $1`,
        [id_category]
      ),
      // Mi grupo
      this.pool.query<{ id_group: string; group_name: string }>(
        `SELECT cg.id_group, cg.group_name
         FROM group_members gm
         JOIN category_groups cg ON cg.id_group = gm.id_group
         WHERE gm.id_user = ANY($1::uuid[]) AND cg.id_category = $2
         LIMIT 1`,
        [ids, id_category]
      ),
      // Mis partidos de grupo
      this.pool.query(
        `SELECT
           gm.id_match, gm.match_number, gm.status, gm.best_of_sets,
           gm.sets_player1, gm.sets_player2, gm.winner_id, gm.set_scores, gm.result_reason,
           gm.table_number, gm.played_table_number,
           gm.player1_id, gm.player2_id,
           opp.id_user AS opponent_id,
           COALESCE(NULLIF(TRIM(opp.first_name || ' ' || opp.last_name), ''), 'Jugador sin nombre') AS opponent_name,
           opp.avatar_url AS opponent_avatar_url,
           opp.avatar_frame AS opponent_avatar_frame,
           oppcl.name AS opponent_club,
           CASE WHEN gm.player1_id = ANY($1::uuid[]) THEN 'player1' ELSE 'player2' END AS my_slot,
           COALESCE(NULLIF(TRIM(ref.first_name || ' ' || ref.last_name), ''), 'Jugador sin nombre') AS referee_name
         FROM group_matches gm
         JOIN category_groups cg ON cg.id_group = gm.id_group
         LEFT JOIN users opp ON opp.id_user = CASE
           WHEN gm.player1_id = ANY($1::uuid[]) THEN gm.player2_id ELSE gm.player1_id
         END
         LEFT JOIN clubs oppcl ON oppcl.id_club = opp.id_club
         LEFT JOIN users ref ON ref.id_user = gm.referee_id
         WHERE (gm.player1_id = ANY($1::uuid[]) OR gm.player2_id = ANY($1::uuid[]))
           AND cg.id_category = $2
         ORDER BY gm.match_number`,
        [ids, id_category]
      ),
      // Mis partidos de llave
      this.pool.query(
        `SELECT
           bm.id_match, bm.round, bm.match_number, bm.status, bm.best_of_sets,
           bm.sets_player1, bm.sets_player2, bm.winner_id, bm.set_scores, bm.result_reason,
           bm.table_number, bm.played_table_number,
           bm.player1_id, bm.player2_id,
           opp.id_user AS opponent_id,
           COALESCE(NULLIF(TRIM(opp.first_name || ' ' || opp.last_name), ''), 'Jugador sin nombre') AS opponent_name,
           opp.avatar_url AS opponent_avatar_url,
           opp.avatar_frame AS opponent_avatar_frame,
           oppcl.name AS opponent_club,
           CASE WHEN bm.player1_id = ANY($1::uuid[]) THEN 'player1' ELSE 'player2' END AS my_slot,
           COALESCE(NULLIF(TRIM(ref.first_name || ' ' || ref.last_name), ''), 'Jugador sin nombre') AS referee_name
         FROM bracket_matches bm
         LEFT JOIN users opp ON opp.id_user = CASE
           WHEN bm.player1_id = ANY($1::uuid[]) THEN bm.player2_id ELSE bm.player1_id
         END
         LEFT JOIN clubs oppcl ON oppcl.id_club = opp.id_club
         LEFT JOIN users ref ON ref.id_user = bm.referee_id
         WHERE (bm.player1_id = ANY($1::uuid[]) OR bm.player2_id = ANY($1::uuid[]))
           AND bm.id_category = $2
         ORDER BY bm.round, bm.match_number`,
        [ids, id_category]
      ),
    ]);

    // Obtener todos los standings del grupo para mostrar la tabla completa
    const groupId = myGroup.rows[0]?.id_group;
    let allStandings: object[] = [];
    if (groupId) {
      const res = await this.pool.query(
        `SELECT
           gs.id_user, gs.played, gs.won, gs.lost,
           gs.sets_for, gs.sets_against, gs.points_for, gs.points_against, gs.position, gs.qualified_to_bracket,
           COALESCE(NULLIF(TRIM(u.first_name || ' ' || u.last_name), ''), 'Jugador sin nombre') AS player_name,
           u.avatar_url,
           cl.name AS club_name
         FROM group_standings gs
         JOIN users u ON u.id_user = gs.id_user
         LEFT JOIN clubs cl ON cl.id_club = u.id_club
         WHERE gs.id_group = $1
         ORDER BY gs.won DESC, (gs.sets_for - gs.sets_against) DESC, (gs.points_for - gs.points_against) DESC`,
        [groupId]
      );
      allStandings = res.rows;
    }

    // Orden de juego del grupo (como la papeleta): todos los partidos del
    // grupo, los "para después" al final. Así el jugador ve cuándo le toca.
    let groupOrder: object[] = [];
    if (groupId) {
      const res = await this.pool.query(
        `SELECT
           gm.id_match, gm.match_number, gm.status, gm.winner_id,
           gm.sets_player1, gm.sets_player2, gm.table_number, gm.played_table_number, gm.deferred_at,
           gm.player1_id, gm.player2_id,
           COALESCE(NULLIF(TRIM(u1.first_name || ' ' || u1.last_name), ''), 'Jugador sin nombre') AS player1_name,
           COALESCE(NULLIF(TRIM(u2.first_name || ' ' || u2.last_name), ''), 'Jugador sin nombre') AS player2_name,
           CASE WHEN gm.player1_id = ANY($2::uuid[]) THEN 'player1'
                WHEN gm.player2_id = ANY($2::uuid[]) THEN 'player2' END AS my_slot,
           cg.auto_table
         FROM group_matches gm
         JOIN category_groups cg ON cg.id_group = gm.id_group
         LEFT JOIN users u1 ON u1.id_user = gm.player1_id
         LEFT JOIN users u2 ON u2.id_user = gm.player2_id
         WHERE gm.id_group = $1
         ORDER BY gm.deferred_at ASC NULLS FIRST, gm.match_number`,
        [groupId, ids]
      );
      groupOrder = res.rows;
    }

    // Total de rondas del cuadro (para poder mostrar "Semifinal"/"Cuartos de final")
    const totalRoundsRes = await this.pool.query<{ total_rounds: number | null }>(
      `SELECT MAX(round) AS total_rounds FROM bracket_matches WHERE id_category = $1`,
      [id_category]
    );

    return {
      phase:              phase.rows[0]?.phase ?? "enrollment",
      // round_robin = grupo único, sin llave (061). finished_early = el
      // organizador cerró la categoría antes de tiempo: sin podio ni puntos (066).
      competition_format: phase.rows[0]?.competition_format ?? "groups_bracket",
      finished_early:     phase.rows[0]?.finished_early ?? false,
      // Cuántos de cada grupo pasan a la llave (para "Clasifican los 2 primeros").
      qualifiers_per_group: phase.rows[0]?.qualifiers_per_group ?? null,
      // Oro y Plata: el siguiente de cada grupo (puesto N+1) pasa a Plata.
      has_silver:         phase.rows[0]?.has_silver ?? false,
      my_group:          myGroup.rows[0] ?? null,
      standings:          this.asMe(allStandings, ids, id_user),
      my_group_matches:   this.asMe(myGroupMatches.rows, ids, id_user),
      group_order:        groupOrder,
      my_bracket_matches: this.asMe(myBracketMatches.rows, ids, id_user),
      bracket_total_rounds: totalRoundsRes.rows[0]?.total_rounds ?? null,
    };
  }

  // Inscritos de una categoría (visible para cualquier jugador, no solo
  // durante inscripciones abiertas — sirve para "ver quién juega" en
  // cualquier fase). No se expone el email: solo nombre, club y género.
  async getCategoryParticipants(id_tournament: string, id_category: string) {
    const res = await this.pool.query(
      `SELECT
         u.id_user,
         COALESCE(NULLIF(TRIM(u.first_name || ' ' || u.last_name), ''), 'Jugador sin nombre') AS player_name,
         u.avatar_url,
         cl.name AS club_name,
         u.gender,
         e.enrolled_at
       FROM enrollments e
       JOIN users u ON u.id_user = e.id_user
       LEFT JOIN clubs cl ON cl.id_club = u.id_club
       WHERE e.id_tournament = $1 AND e.id_category = $2 AND e.status = 'active'
       ORDER BY e.enrolled_at ASC`,
      [id_tournament, id_category]
    );
    return res.rows;
  }

  // Posiciones finales de una categoría ya terminada — se arman a partir de
  // en qué ronda de la llave quedó eliminado cada jugador (el campeón sale
  // del ganador de la final, el resto se agrupa por ronda: los que caen en
  // semis empatan en 3°, los de cuartos empatan en 5°, etc. — el clásico
  // "ranking 1-2-2-4" de los cuadros eliminatorios). Si la categoría nunca
  // llegó a llave (solo grupos), se usa la tabla de posiciones del grupo.
  async getCategoryStandings(id_tournament: string, id_category: string) {
    // Solo mostramos posiciones cuando la categoría ya está 100% terminada —
    // a mitad de torneo esto daría un podio incompleto/engañoso.
    const phaseRes = await this.pool.query(
      `SELECT phase, finished_early FROM tournament_categories WHERE id_category = $1`,
      [id_category]
    );
    // Finalizada antes de tiempo por el organizador: no se jugó completa,
    // así que no hay podio (sería un "campeón" que no ganó la final).
    if (phaseRes.rows[0]?.phase !== "finished" || phaseRes.rows[0]?.finished_early) {
      return { source: "none" as const, standings: [] };
    }

    const bracketRes = await this.pool.query(
      `SELECT COUNT(*)::int AS n FROM bracket_matches WHERE id_tournament = $1 AND id_category = $2`,
      [id_tournament, id_category]
    );
    const hasBracket = (bracketRes.rows[0]?.n ?? 0) > 0;

    if (hasBracket) {
      const query = `
        WITH total_rounds AS (
          SELECT MAX(round) AS tr FROM bracket_matches WHERE id_tournament = $1 AND id_category = $2
        ),
        final_match AS (
          SELECT bm.winner_id
          FROM bracket_matches bm, total_rounds tr
          WHERE bm.id_tournament = $1 AND bm.id_category = $2
            AND bm.round = tr.tr AND bm.match_number = 1
        ),
        losers AS (
          SELECT
            CASE WHEN bm.winner_id = bm.player1_id THEN bm.player2_id ELSE bm.player1_id END AS id_user,
            (POWER(2, (tr.tr - bm.round))::int + 1) AS position
          FROM bracket_matches bm, total_rounds tr
          WHERE bm.id_tournament = $1 AND bm.id_category = $2
            AND bm.status IN ('played', 'walkover')
            AND bm.is_bye = FALSE
            AND bm.player1_id IS NOT NULL AND bm.player2_id IS NOT NULL
        ),
        placed AS (
          SELECT winner_id AS id_user, 1 AS position FROM final_match WHERE winner_id IS NOT NULL
          UNION ALL
          SELECT id_user, position FROM losers WHERE id_user IS NOT NULL
        )
        SELECT
          p.position,
          u.id_user,
          COALESCE(NULLIF(TRIM(u.first_name || ' ' || u.last_name), ''), 'Jugador sin nombre') AS player_name,
          u.avatar_url,
          cl.name AS club_name
        FROM placed p
        JOIN users u ON u.id_user = p.id_user
        LEFT JOIN clubs cl ON cl.id_club = u.id_club
        ORDER BY p.position ASC, player_name ASC
      `;
      const res = await this.pool.query(query, [id_tournament, id_category]);
      return { source: "bracket" as const, standings: res.rows };
    }

    const query = `
      SELECT
        gs.position,
        u.id_user,
        COALESCE(NULLIF(TRIM(u.first_name || ' ' || u.last_name), ''), 'Jugador sin nombre') AS player_name,
        u.avatar_url,
        cl.name AS club_name
      FROM group_standings gs
      JOIN category_groups cg ON cg.id_group = gs.id_group
      JOIN users u ON u.id_user = gs.id_user
      LEFT JOIN clubs cl ON cl.id_club = u.id_club
      WHERE cg.id_tournament = $1 AND cg.id_category = $2 AND gs.position IS NOT NULL
      ORDER BY gs.position ASC, player_name ASC
    `;
    const res = await this.pool.query(query, [id_tournament, id_category]);
    return { source: "group" as const, standings: res.rows };
  }

  // Todos los inscritos de TODAS las categorías de un torneo en una sola
  // lista — para la pestaña "Jugadores" (antes había que abrir categoría por
  // categoría para ver quién estaba inscrito).
  async getTournamentParticipants(id_tournament: string) {
    const res = await this.pool.query(
      `SELECT
         u.id_user,
         COALESCE(NULLIF(TRIM(u.first_name || ' ' || u.last_name), ''), 'Jugador sin nombre') AS player_name,
         cl.name AS club_name,
         u.avatar_url,
         u.gender,
         tc.id_category,
         tc.category_type, tc.category_range,
         e.enrolled_at,
         -- Los "jugadores rápidos" que crea el admin (walk-in sin cuenta
         -- propia, ver createQuickPlayer) reciben un email sintético
         -- sin-registro+<uuid>@myttm.local y una password que nadie
         -- conoce — nunca se pueden loguear. Este flag distingue esos
         -- "walk-in" de una cuenta real para que la UI los pinte distinto,
         -- sin exponer el email real de nadie en la respuesta.
         (u.email NOT LIKE 'sin-registro+%@myttm.local') AS is_registered
       FROM enrollments e
       JOIN users u ON u.id_user = e.id_user
       JOIN tournament_categories tc ON tc.id_category = e.id_category
       LEFT JOIN clubs cl ON cl.id_club = u.id_club
       WHERE e.id_tournament = $1 AND e.status = 'active'
       ORDER BY tc.category_type ASC, tc.category_range ASC, player_name ASC`,
      [id_tournament]
    );
    return res.rows;
  }

  // Partidos de TODO el torneo (todas las categorías), para el feed de
  // "últimos resultados" en la portada y la pestaña pública de Partidos.
  // status: 'all' | 'scheduled' (sin mesa todavía) | 'live' (con mesa, sin
  // jugar) | 'finished' (jugado o walkover).
  async getTournamentMatches(
    id_tournament: string,
    opts: { status?: "all" | "scheduled" | "live" | "finished"; limit?: number; offset?: number; id_category?: string; stage?: "group" | "bracket" } = {}
  ) {
    const status = opts.status ?? "all";
    // Solo grupos o solo llaves (valor fijo, no viene del usuario tal cual).
    const stageClause = opts.stage === "group" ? "AND match_type = 'group'" : opts.stage === "bracket" ? "AND match_type = 'bracket'" : "";
    // Filtro por categoría (la app muestra una categoría a la vez: mezclar
    // los partidos de todas en una lista no se entendía). null = todas.
    const idCategory = opts.id_category && /^[0-9a-f-]{36}$/i.test(opts.id_category) ? opts.id_category : null;
    const limit = Math.min(opts.limit ?? 100, 100);
    const offset = Math.max(opts.offset ?? 0, 0);

    let statusClause = "";
    if (status === "finished") statusClause = "AND status IN ('played', 'walkover')";
    else if (status === "live") statusClause = "AND status NOT IN ('played', 'walkover') AND table_number IS NOT NULL";
    else if (status === "scheduled") statusClause = "AND status NOT IN ('played', 'walkover') AND table_number IS NULL";

    // Con status="all" (la página "ver todos los partidos", que arma sus
    // propias secciones/pestañas en el front) no queremos ordenar por
    // played_at: eso empuja los partidos sin jugar todavía al final, y si el
    // torneo tiene muchos partidos, el LIMIT los corta antes de llegar a
    // ellos — se veían "llaves" con la mayoría de los partidos faltantes.
    const orderClause =
      status === "finished"
        ? "ORDER BY played_at DESC NULLS LAST, category_type ASC, match_number ASC"
        : "ORDER BY category_type ASC, round ASC NULLS LAST, group_sort_order ASC NULLS LAST, match_number ASC";

    const query = `
      WITH matches AS (
        SELECT
          gm.id_match, 'group'::text AS match_type,
          tc.id_category, tc.category_type, tc.category_range,
          cg.group_name, cg.sort_order AS group_sort_order, NULL::int AS round, NULL::int AS total_rounds,
          gm.match_number,
          gm.player1_id,
          COALESCE(NULLIF(TRIM(p1.first_name || ' ' || p1.last_name), ''), 'Jugador sin nombre') AS player1_name,
          p1cl.name AS player1_club, p1cl.crest_image_url AS player1_crest,
          gm.player2_id,
          COALESCE(NULLIF(TRIM(p2.first_name || ' ' || p2.last_name), ''), 'Jugador sin nombre') AS player2_name,
          p1.avatar_url AS player1_avatar_url, p2.avatar_url AS player2_avatar_url,
          p2cl.name AS player2_club, p2cl.crest_image_url AS player2_crest,
          gm.status, gm.sets_player1, gm.sets_player2, gm.winner_id, gm.set_scores, gm.result_reason,
          gm.played_at::text, gm.table_number, gm.played_table_number,
          NULL::int AS next_round, NULL::int AS next_match_number, NULL::int AS next_match_slot
        FROM group_matches gm
        JOIN category_groups cg ON cg.id_group = gm.id_group
        JOIN tournament_categories tc ON tc.id_category = cg.id_category
        LEFT JOIN users p1 ON p1.id_user = gm.player1_id
        LEFT JOIN clubs p1cl ON p1cl.id_club = p1.id_club
        LEFT JOIN users p2 ON p2.id_user = gm.player2_id
        LEFT JOIN clubs p2cl ON p2cl.id_club = p2.id_club
        WHERE cg.id_tournament = $1

        UNION ALL

        SELECT
          bm.id_match, 'bracket'::text AS match_type,
          tc.id_category, tc.category_type, tc.category_range,
          NULL::text AS group_name, NULL::int AS group_sort_order, bm.round,
          MAX(bm.round) OVER (PARTITION BY bm.id_category) AS total_rounds,
          bm.match_number,
          bm.player1_id,
          COALESCE(NULLIF(TRIM(p1.first_name || ' ' || p1.last_name), ''), 'Jugador sin nombre') AS player1_name,
          p1cl.name AS player1_club, p1cl.crest_image_url AS player1_crest,
          bm.player2_id,
          COALESCE(NULLIF(TRIM(p2.first_name || ' ' || p2.last_name), ''), 'Jugador sin nombre') AS player2_name,
          p1.avatar_url AS player1_avatar_url, p2.avatar_url AS player2_avatar_url,
          p2cl.name AS player2_club, p2cl.crest_image_url AS player2_crest,
          bm.status, bm.sets_player1, bm.sets_player2, bm.winner_id, bm.set_scores, bm.result_reason,
          bm.played_at::text, bm.table_number, bm.played_table_number,
          bm.next_round, bm.next_match_number, bm.next_match_slot
        FROM bracket_matches bm
        JOIN tournament_categories tc ON tc.id_category = bm.id_category
        LEFT JOIN users p1 ON p1.id_user = bm.player1_id
        LEFT JOIN clubs p1cl ON p1cl.id_club = p1.id_club
        LEFT JOIN users p2 ON p2.id_user = bm.player2_id
        LEFT JOIN clubs p2cl ON p2cl.id_club = p2.id_club
        WHERE bm.id_tournament = $1
      )
      SELECT * FROM matches
      WHERE NOT (player1_id IS NULL AND player2_id IS NULL) ${statusClause} ${stageClause}
        AND ($4::uuid IS NULL OR id_category = $4::uuid)
      ${orderClause}
      LIMIT $2 OFFSET $3
    `;

    // Antes el frontend pedía limit=1000 fijo para "traer todo" — sin forma
    // de pedir más, los partidos que sobraban ese límite desaparecían de la
    // lista sin ningún aviso. Con offset real hace falta el total para que
    // el frontend sepa cuántas páginas mostrar.
    const countQuery = `
      WITH matches AS (
        SELECT cg.id_category, 'group'::text AS match_type, gm.player1_id, gm.player2_id, gm.status, gm.table_number
        FROM group_matches gm
        JOIN category_groups cg ON cg.id_group = gm.id_group
        WHERE cg.id_tournament = $1

        UNION ALL

        SELECT bm.id_category, 'bracket'::text AS match_type, bm.player1_id, bm.player2_id, bm.status, bm.table_number
        FROM bracket_matches bm
        WHERE bm.id_tournament = $1
      )
      SELECT COUNT(*)::text AS count FROM matches
      WHERE NOT (player1_id IS NULL AND player2_id IS NULL) ${statusClause} ${stageClause}
        AND ($2::uuid IS NULL OR id_category = $2::uuid)
    `;

    const [res, countRes] = await Promise.all([
      this.pool.query(query, [id_tournament, limit, offset, idCategory]),
      this.pool.query<{ count: string }>(countQuery, [id_tournament, idCategory]),
    ]);
    return { rows: res.rows, total: Number(countRes.rows[0]?.count ?? 0) };
  }

  // Detalle completo de UN partido (grupo o llave) — alimenta la página de
  // detalle de partido: sets, mesa, árbitro, torneo/categoría/ronda.
  // id_user (opcional): quien mira. Si juega en dobles, su pareja se presenta
  // como él (igual que en el resto de endpoints del jugador, ver asMe): así la
  // app reconoce "¡Ganaste!" también en dobles.
  private matchDetailSql(matchType: "group" | "bracket") {
    return (
      matchType === "group"
        ? `
      SELECT
        gm.id_match, 'group'::text AS match_type,
        t.tournament_name,
        tc.category_type, tc.category_range,
        cg.group_name, NULL::int AS round, NULL::int AS total_rounds,
        gm.match_number, gm.best_of_sets, gm.points_per_set,
        gm.player1_id,
        COALESCE(NULLIF(TRIM(p1.first_name || ' ' || p1.last_name), ''), 'Jugador sin nombre') AS player1_name,
        p1cl.name AS player1_club, p1cl.crest_image_url AS player1_crest,
        gm.player2_id,
        COALESCE(NULLIF(TRIM(p2.first_name || ' ' || p2.last_name), ''), 'Jugador sin nombre') AS player2_name,
          p1.avatar_url AS player1_avatar_url, p2.avatar_url AS player2_avatar_url, p1.avatar_frame AS player1_avatar_frame, p2.avatar_frame AS player2_avatar_frame,
        p2cl.name AS player2_club, p2cl.crest_image_url AS player2_crest,
        gm.winner_id, gm.sets_player1, gm.sets_player2, gm.set_scores, gm.cards, gm.live_timeout, gm.result_reason,
        gm.status, gm.played_at::text, gm.table_number, gm.played_table_number,
        gm.referee_id,
        COALESCE(NULLIF(TRIM(ref.first_name || ' ' || ref.last_name), ''), 'Jugador sin nombre') AS referee_name,
        NULL::int AS seed1, NULL::int AS seed2
      FROM group_matches gm
      JOIN category_groups cg ON cg.id_group = gm.id_group
      JOIN tournament_categories tc ON tc.id_category = cg.id_category
      JOIN tournaments t ON t.id_tournament = cg.id_tournament
      LEFT JOIN users p1 ON p1.id_user = gm.player1_id
      LEFT JOIN clubs p1cl ON p1cl.id_club = p1.id_club
      LEFT JOIN users p2 ON p2.id_user = gm.player2_id
      LEFT JOIN clubs p2cl ON p2cl.id_club = p2.id_club
      LEFT JOIN users ref ON ref.id_user = gm.referee_id
      WHERE gm.id_match = ANY($1::uuid[])
    `
        : `
      SELECT
        bm.id_match, 'bracket'::text AS match_type,
        t.tournament_name,
        tc.category_type, tc.category_range,
        NULL::text AS group_name, bm.round,
        (SELECT MAX(bm2.round) FROM bracket_matches bm2 WHERE bm2.id_category = bm.id_category) AS total_rounds,
        bm.match_number, bm.best_of_sets, bm.points_per_set,
        bm.player1_id,
        COALESCE(NULLIF(TRIM(p1.first_name || ' ' || p1.last_name), ''), 'Jugador sin nombre') AS player1_name,
        p1cl.name AS player1_club, p1cl.crest_image_url AS player1_crest,
        bm.player2_id,
        COALESCE(NULLIF(TRIM(p2.first_name || ' ' || p2.last_name), ''), 'Jugador sin nombre') AS player2_name,
          p1.avatar_url AS player1_avatar_url, p2.avatar_url AS player2_avatar_url, p1.avatar_frame AS player1_avatar_frame, p2.avatar_frame AS player2_avatar_frame,
        p2cl.name AS player2_club, p2cl.crest_image_url AS player2_crest,
        bm.winner_id, bm.sets_player1, bm.sets_player2, bm.set_scores, bm.cards, bm.live_timeout, bm.result_reason,
        bm.status, bm.played_at::text, bm.table_number, bm.played_table_number,
        bm.referee_id,
        COALESCE(NULLIF(TRIM(ref.first_name || ' ' || ref.last_name), ''), 'Jugador sin nombre') AS referee_name,
        bm.seed1, bm.seed2
      FROM bracket_matches bm
      JOIN tournament_categories tc ON tc.id_category = bm.id_category
      JOIN tournaments t ON t.id_tournament = bm.id_tournament
      LEFT JOIN users p1 ON p1.id_user = bm.player1_id
      LEFT JOIN clubs p1cl ON p1cl.id_club = p1.id_club
      LEFT JOIN users p2 ON p2.id_user = bm.player2_id
      LEFT JOIN clubs p2cl ON p2cl.id_club = p2.id_club
      LEFT JOIN users ref ON ref.id_user = bm.referee_id
      WHERE bm.id_match = ANY($1::uuid[])
    `
    );
  }

  async getMatchDetail(matchType: "group" | "bracket", id_match: string, id_user?: string) {
    const res = await this.pool.query(this.matchDetailSql(matchType), [[id_match]]);
    const row = res.rows[0] ?? null;
    if (!row || !id_user) return row;
    const ids = await this.myIds(id_user);
    return this.asMe([row], ids, id_user)[0];
  }

  // Varios partidos de una vez ("Partidos guardados"): una consulta por tipo
  // en vez de una por partido. Los que no existen simplemente no vuelven.
  async getMatchDetails(items: { match_type: "group" | "bracket"; id_match: string }[], id_user?: string) {
    const rows: any[] = [];
    for (const t of ["group", "bracket"] as const) {
      const ids = items.filter((i) => i.match_type === t).map((i) => i.id_match);
      if (ids.length) rows.push(...(await this.pool.query(this.matchDetailSql(t), [ids])).rows);
    }
    if (!rows.length || !id_user) return rows;
    return this.asMe(rows, await this.myIds(id_user), id_user);
  }

  // Historial de partidos jugados de UN jugador puntual, cruzando todos sus
  // torneos — es lo que alimenta la pestaña "Partidos" de la ficha pública
  // de cualquier jugador (no solo la propia).
  // offset: para paginar el historial (un jugador que juega todos los fines
  // de semana junta cientos de partidos; antes solo se veían los últimos 50).
  // id_tournament: solo los partidos de ese campeonato (recorrido de un podio).
  async getPlayerMatchHistory(id_user: string, limit = 15, offset = 0, id_tournament: string | null = null) {
    const ids = await this.myIds(id_user);
    const query = `
      WITH matches AS (
        SELECT
          gm.id_match, 'group'::text AS match_type,
          t.tournament_name,
          tc.category_type, tc.category_range,
          cg.group_name, NULL::int AS round, NULL::int AS total_rounds,
          gm.player1_id,
          COALESCE(NULLIF(TRIM(p1.first_name || ' ' || p1.last_name), ''), 'Jugador sin nombre') AS player1_name,
          gm.player2_id,
          COALESCE(NULLIF(TRIM(p2.first_name || ' ' || p2.last_name), ''), 'Jugador sin nombre') AS player2_name,
          p1.avatar_url AS player1_avatar_url, p2.avatar_url AS player2_avatar_url,
          oppcl.name AS opponent_club,
          gm.status, gm.sets_player1, gm.sets_player2, gm.winner_id, gm.played_at::text
        FROM group_matches gm
        JOIN category_groups cg ON cg.id_group = gm.id_group
        JOIN tournament_categories tc ON tc.id_category = cg.id_category
        JOIN tournaments t ON t.id_tournament = cg.id_tournament
        LEFT JOIN users p1 ON p1.id_user = gm.player1_id
        LEFT JOIN users p2 ON p2.id_user = gm.player2_id
        LEFT JOIN users opp ON opp.id_user = CASE WHEN gm.player1_id = ANY($1::uuid[]) THEN gm.player2_id ELSE gm.player1_id END
        LEFT JOIN clubs oppcl ON oppcl.id_club = opp.id_club
        WHERE (gm.player1_id = ANY($1::uuid[]) OR gm.player2_id = ANY($1::uuid[]))
          AND gm.status IN ('played', 'walkover')
          AND ($4::uuid IS NULL OR t.id_tournament = $4::uuid)

        UNION ALL

        SELECT
          bm.id_match, 'bracket'::text AS match_type,
          t.tournament_name,
          tc.category_type, tc.category_range,
          NULL::text AS group_name, bm.round,
          (SELECT MAX(bm2.round) FROM bracket_matches bm2 WHERE bm2.id_category = bm.id_category) AS total_rounds,
          bm.player1_id,
          COALESCE(NULLIF(TRIM(p1.first_name || ' ' || p1.last_name), ''), 'Jugador sin nombre') AS player1_name,
          bm.player2_id,
          COALESCE(NULLIF(TRIM(p2.first_name || ' ' || p2.last_name), ''), 'Jugador sin nombre') AS player2_name,
          p1.avatar_url AS player1_avatar_url, p2.avatar_url AS player2_avatar_url,
          oppcl.name AS opponent_club,
          bm.status, bm.sets_player1, bm.sets_player2, bm.winner_id, bm.played_at::text
        FROM bracket_matches bm
        JOIN tournament_categories tc ON tc.id_category = bm.id_category
        JOIN tournaments t ON t.id_tournament = bm.id_tournament
        LEFT JOIN users p1 ON p1.id_user = bm.player1_id
        LEFT JOIN users p2 ON p2.id_user = bm.player2_id
        LEFT JOIN users opp ON opp.id_user = CASE WHEN bm.player1_id = ANY($1::uuid[]) THEN bm.player2_id ELSE bm.player1_id END
        LEFT JOIN clubs oppcl ON oppcl.id_club = opp.id_club
        WHERE (bm.player1_id = ANY($1::uuid[]) OR bm.player2_id = ANY($1::uuid[]))
          AND bm.status IN ('played', 'walkover')
          AND ($4::uuid IS NULL OR t.id_tournament = $4::uuid)
      )
      SELECT * FROM matches
      ORDER BY played_at DESC NULLS LAST, id_match
      LIMIT $2 OFFSET $3
    `;
    const res = await this.pool.query(query, [ids, Math.min(limit, 50), Math.max(offset, 0), id_tournament]);
    return this.asMe(res.rows, ids, id_user);
  }

  // Podio (top 3) de este jugador en categorías ya finalizadas — mismo
  // criterio de posición que getCategoryStandings, generalizado a todas
  // las categorías de una — para mostrar logros en el perfil en vez de
  // solo datos de cuenta.
  async getPlayerAchievements(id_user: string) {
    const ids = await this.myIds(id_user);
    const query = `
      WITH my_categories AS (
        SELECT DISTINCT tc.id_category, tc.id_tournament, tc.category_type, tc.category_range,
               t.tournament_name, t.event_date, t.ranking_level
        FROM enrollments e
        JOIN tournament_categories tc ON tc.id_category = e.id_category
        JOIN tournaments t ON t.id_tournament = tc.id_tournament
        WHERE e.id_user = ANY($1::uuid[]) AND tc.phase = 'finished' AND NOT tc.finished_early
      ),
      bracket_totals AS (
        SELECT id_category, MAX(round) AS total_rounds
        FROM bracket_matches
        GROUP BY id_category
      ),
      final_matches AS (
        SELECT bm.id_category, bm.winner_id
        FROM bracket_matches bm
        JOIN bracket_totals bt ON bt.id_category = bm.id_category AND bm.round = bt.total_rounds
        WHERE bm.match_number = 1
      ),
      losers AS (
        SELECT bm.id_category,
               CASE WHEN bm.winner_id = bm.player1_id THEN bm.player2_id ELSE bm.player1_id END AS id_user,
               (POWER(2, (bt.total_rounds - bm.round))::int + 1) AS position
        FROM bracket_matches bm
        JOIN bracket_totals bt ON bt.id_category = bm.id_category
        WHERE bm.status IN ('played', 'walkover')
          AND bm.is_bye = FALSE
          AND bm.player1_id IS NOT NULL AND bm.player2_id IS NOT NULL
      ),
      placed AS (
        SELECT id_category, winner_id AS id_user, 1 AS position FROM final_matches WHERE winner_id IS NOT NULL
        UNION ALL
        SELECT id_category, id_user, position FROM losers WHERE id_user IS NOT NULL
      )
      SELECT
        mc.id_tournament, mc.tournament_name, mc.event_date::text,
        mc.id_category, mc.category_type, mc.category_range, mc.ranking_level,
        p.position
      FROM my_categories mc
      JOIN placed p ON p.id_category = mc.id_category AND p.id_user = ANY($1::uuid[])
      WHERE p.position <= 3
      ORDER BY mc.event_date DESC NULLS LAST, p.position ASC
    `;
    const res = await this.pool.query(query, [ids]);
    return res.rows;
  }

  // Mis inscripciones activas con info del torneo y fase de cada categoría
  async getMyEnrollments(id_user: string) {
    const ids = await this.myIds(id_user);
    const res = await this.pool.query(
      `SELECT
         t.id_tournament, t.tournament_name, t.event_date, t.address, t.region,
         tc.id_category, tc.category_type, tc.category_range, tc.gender,
         COALESCE(tc.phase, 'enrollment') AS phase,
         e.enrolled_at
       FROM enrollments e
       JOIN tournament_categories tc ON tc.id_category = e.id_category
       JOIN tournaments t ON t.id_tournament = e.id_tournament
       WHERE e.id_user = ANY($1::uuid[]) AND e.status = 'active' AND t.status <> 'cancelled'
       ORDER BY t.event_date DESC NULLS LAST, t.tournament_name`,
      [ids]
    );
    return res.rows;
  }

  // Rendimiento del jugador ("Mi juego"): números que el historial paginado
  // no alcanza a dar (trae 50 y sin puntos por set). Se calcula con TODOS
  // sus partidos terminados: sets a 10-10, sets aplastantes (rival bajo 5),
  // partidos al set decisivo, dónde quedó eliminado y la comparación de sus
  // últimos campeonatos (partidos, sets y puntos de ranking).
  async getPerformance(id_user: string) {
    const ids = await this.myIds(id_user);
    const res = await this.pool.query<{
      match_type: "group" | "bracket";
      id_tournament: string;
      id_category: string;
      player1_id: string | null;
      winner_id: string | null;
      status: string;
      sets_player1: number;
      sets_player2: number;
      best_of_sets: number | null;
      set_scores: { p1: number; p2: number }[] | null;
      round: number | null;
      played_at: string | null;
      tournament_name: string;
      event_date: string;
    }>(
      `WITH m AS (
         SELECT 'group'::text AS match_type, cg.id_tournament, cg.id_category,
                gm.player1_id, gm.winner_id, gm.status, gm.sets_player1, gm.sets_player2,
                gm.best_of_sets, gm.set_scores, NULL::int AS round, gm.played_at::text AS played_at
         FROM group_matches gm
         JOIN category_groups cg ON cg.id_group = gm.id_group
         WHERE (gm.player1_id = ANY($1::uuid[]) OR gm.player2_id = ANY($1::uuid[]))
           AND gm.status IN ('played', 'walkover')
         UNION ALL
         SELECT 'bracket'::text, bm.id_tournament, bm.id_category,
                bm.player1_id, bm.winner_id, bm.status, bm.sets_player1, bm.sets_player2,
                bm.best_of_sets, bm.set_scores, bm.round, bm.played_at::text AS played_at
         FROM bracket_matches bm
         WHERE (bm.player1_id = ANY($1::uuid[]) OR bm.player2_id = ANY($1::uuid[]))
           AND bm.status IN ('played', 'walkover') AND bm.is_bye = FALSE
       )
       SELECT m.*, t.tournament_name, COALESCE(t.event_date, t.created_at::date)::text AS event_date
       FROM m JOIN tournaments t ON t.id_tournament = m.id_tournament
       WHERE t.status <> 'cancelled'`,
      [ids]
    );
    const mine = new Set(ids);
    const out = {
      matches: { won: 0, lost: 0 },
      sets: { won: 0, lost: 0 },
      // Victorias sin ceder un set (2-0, 3-0).
      clean_wins: 0,
      // Partidos en que perdió el primer set: cuántos dio vuelta (won) y cuántos no (lost).
      comeback: { won: 0, lost: 0 },
      // Partidos en que ganó el primer set: los cerró (won) o se los dieron vuelta (lost).
      first_set_won: { won: 0, lost: 0 },
      // Derrotas sin ganar un set (0-2, 0-3).
      clean_losses: 0,
      deuce: { won: 0, lost: 0 }, // sets que llegaron a 10-10
      crushing: { won: 0, lost: 0 }, // ganados con el rival bajo 5 / perdidos con uno bajo 5
      decisive: { won: 0, lost: 0 }, // partidos que llegaron al último set
      eliminations: { groups: 0, bracket: 0, champion: 0 },
      // Partidos por formato (a 3, 5 y 7 sets).
      formats: { "3": { won: 0, lost: 0 }, "5": { won: 0, lost: 0 }, "7": { won: 0, lost: 0 } } as Record<string, { won: number; lost: number }>,
      // Finales de llave jugadas (ganadas / perdidas) y podios (1°, 2° o 3°).
      finals: { won: 0, lost: 0 },
      podiums: 0,
      // Remontadas épicas: partidos en que fue perdiendo 0-2 (a 5) o 0-3 (a 7).
      big_comeback: { won: 0, lost: 0 },
      // Últimos 5 resultados (true = ganó), el más reciente primero.
      recent: [] as boolean[],
      tournaments: [] as {
        id_tournament: string;
        tournament_name: string;
        event_date: string;
        played: number;
        won: number;
        sets_won: number;
        sets_lost: number;
        points: number;
      }[],
    };
    const byTournament = new Map<string, (typeof out.tournaments)[number]>();
    // Por categoría: ¿llegó a la llave?, ¿perdió en la llave?, ¿ganó la final?
    const byCategory = new Map<string, { inBracket: boolean; lostBracket: boolean; wonRound: number; lostRound: number }>();

    for (const r of res.rows) {
      const p1 = r.player1_id != null && mine.has(r.player1_id);
      const won = r.winner_id != null && mine.has(r.winner_id);
      const wo = r.status === "walkover";
      if (won) out.matches.won++;
      else if (r.winner_id) out.matches.lost++;
      if (won && !wo && (p1 ? r.sets_player2 : r.sets_player1) === 0) out.clean_wins++;
      if (!won && r.winner_id && !wo && (p1 ? r.sets_player1 : r.sets_player2) === 0) out.clean_losses++;

      const myS = p1 ? r.sets_player1 : r.sets_player2;
      const opS = p1 ? r.sets_player2 : r.sets_player1;
      if (!wo) {
        for (const s of r.set_scores ?? []) {
          const me = p1 ? s.p1 : s.p2;
          const op = p1 ? s.p2 : s.p1;
          if (me === op) continue;
          if (me >= 10 && op >= 10) me > op ? out.deuce.won++ : out.deuce.lost++;
          if (me > op && op < 5) out.crushing.won++;
          if (op > me && me < 5) out.crushing.lost++;
        }
        const first = (r.set_scores ?? [])[0];
        if (first && r.winner_id) {
          const lostFirst = p1 ? first.p1 < first.p2 : first.p2 < first.p1;
          if (lostFirst) won ? out.comeback.won++ : out.comeback.lost++;
          else won ? out.first_set_won.won++ : out.first_set_won.lost++;
        }
        const bo = r.best_of_sets ?? 0;
        if (r.winner_id && out.formats[String(bo)]) won ? out.formats[String(bo)].won++ : out.formats[String(bo)].lost++;
        // ¿Llegó a ir perdiendo 0-2 (a 5) o 0-3 (a 7)?
        if (bo >= 5 && r.winner_id) {
          const need = Math.ceil(bo / 2);
          let me = 0, op = 0, deep = false;
          for (const s of r.set_scores ?? []) {
            const a = p1 ? s.p1 : s.p2;
            const b = p1 ? s.p2 : s.p1;
            if (a > b) me++;
            else if (b > a) op++;
            if (me === 0 && op === need - 1) deep = true;
          }
          if (deep) won ? out.big_comeback.won++ : out.big_comeback.lost++;
        }
        if (r.best_of_sets && r.sets_player1 + r.sets_player2 === r.best_of_sets && r.winner_id) {
          won ? out.decisive.won++ : out.decisive.lost++;
        }
      }

      let t = byTournament.get(r.id_tournament);
      if (!t) {
        t = { id_tournament: r.id_tournament, tournament_name: r.tournament_name, event_date: r.event_date, played: 0, won: 0, sets_won: 0, sets_lost: 0, points: 0 };
        byTournament.set(r.id_tournament, t);
      }
      t.played++;
      if (won) t.won++;
      if (!wo) {
        t.sets_won += myS;
        t.sets_lost += opS;
        out.sets.won += myS;
        out.sets.lost += opS;
      }

      let c = byCategory.get(r.id_category);
      if (!c) {
        c = { inBracket: false, lostBracket: false, wonRound: 0, lostRound: 0 };
        byCategory.set(r.id_category, c);
      }
      if (r.match_type === "bracket") {
        c.inBracket = true;
        if (won) c.wonRound = Math.max(c.wonRound, r.round ?? 0);
        else if (r.winner_id) {
          c.lostBracket = true;
          c.lostRound = r.round ?? 0;
        }
      }
    }

    // Eliminaciones: solo categorías cuya llave ya existe (si no, todavía no se sabe).
    const catIds = [...byCategory.keys()];
    if (catIds.length) {
      const rounds = await this.pool.query<{ id_category: string; max_round: number }>(
        `SELECT id_category, MAX(round)::int AS max_round FROM bracket_matches
         WHERE id_category = ANY($1::uuid[]) GROUP BY id_category`,
        [catIds]
      );
      const maxRound = new Map(rounds.rows.map((x) => [x.id_category, x.max_round]));
      for (const [id, c] of byCategory) {
        const max = maxRound.get(id);
        if (max == null) continue;
        if (!c.inBracket) out.eliminations.groups++;
        else if (c.wonRound >= max) {
          out.eliminations.champion++;
          out.finals.won++;
          out.podiums++;
        } else if (c.lostBracket) {
          out.eliminations.bracket++;
          if (c.lostRound === max) {
            out.finals.lost++; // 2° lugar
            out.podiums++;
          } else if (max >= 2 && c.lostRound === max - 1) {
            out.podiums++; // semifinal = 3° lugar
          }
        }
      }
    }

    // Puntos de ranking de cada campeonato (tabla ITTF; 0 si no puntuaba o no terminó).
    const tIds = [...byTournament.keys()];
    if (tIds.length) {
      const pts = await this.pool.query<{ id_tournament: string; points: number }>(
        `SELECT id_tournament, SUM(points)::int AS points
         FROM (${ittfPointsByCategorySql("t.id_tournament = ANY($1::uuid[])", false)}) x
         WHERE x.id_user = ANY($2::uuid[])
         GROUP BY id_tournament`,
        [tIds, ids]
      );
      for (const p of pts.rows) {
        const t = byTournament.get(p.id_tournament);
        if (t) t.points = p.points;
      }
    }
    out.recent = res.rows
      .filter((r) => r.winner_id)
      .sort((a, b) => (b.played_at ?? "").localeCompare(a.played_at ?? ""))
      .slice(0, 5)
      .map((r) => mine.has(r.winner_id as string));
    out.tournaments = [...byTournament.values()].sort((a, b) => b.event_date.localeCompare(a.event_date)).slice(0, 5);
    return out;
  }
}
