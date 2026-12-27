import type { Pool, PoolClient } from "pg";
import DB from "../../db/db_configuration";
import { NotificationsRepository } from "../../notifications/notifications_repository";
import { ActivityLogRepository } from "../../activity/activity_log_repository";

export type TableMatch = {
  id_match:      string;
  match_type:    "group" | "bracket";
  id_category:   string;
  category_type: string;
  category_range:string;
  group_name:    string | null;
  round:         number | null;
  round_label:   string | null;
  match_number:  number;
  player1_id:    string | null;
  player2_id:    string | null;
  player1_name:  string | null;
  player2_name:  string | null;
  /** Club con el que juega esta categoría (o el de su perfil). */
  player1_club?: string | null;
  player2_club?: string | null;
  /** Partido de grupo: el grupo y todos sus jugadores (la tele llama al grupo completo). */
  id_group?: string | null;
  group_players?: { name: string; club: string | null }[] | null;
  table_number:  number;
  called_out_of_order?: boolean;
  /** Sets anotados hasta ahora (marcador en vivo); null si no ha empezado. */
  set_scores?: { p1: number; p2: number }[] | null;
};

// Club del jugador en la categoría: el elegido al inscribirse o, si no, el de su perfil.
const clubSql = (match: "gm" | "bm", n: 1 | 2) => `(SELECT c.name FROM clubs c WHERE c.id_club = COALESCE(
             (SELECT e.club_override FROM enrollments e WHERE e.id_user = ${match}.player${n}_id AND e.id_category = tc.id_category LIMIT 1),
             u${n}.id_club)) AS player${n}_club`;

// Todos los jugadores del grupo, en el orden del grupo.
const groupPlayersSql = `(SELECT json_agg(json_build_object(
               'name', COALESCE(NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''), 'Jugador sin nombre'),
               'club', c.name) ORDER BY m.group_position NULLS LAST, m.seed NULLS LAST, u.last_name)
             FROM group_members m
             JOIN users u ON u.id_user = m.id_user
             LEFT JOIN enrollments e ON e.id_user = m.id_user AND e.id_category = cg.id_category
             LEFT JOIN clubs c ON c.id_club = COALESCE(e.club_override, u.id_club)
             WHERE m.id_group = cg.id_group) AS group_players`;

export type TableStatus = {
  table_number: number;
  match: TableMatch | null;
};

export type ReadyMatch = {
  id_match:      string;
  match_type:    "group" | "bracket";
  id_category:   string;
  category_type: string;
  category_range:string;
  group_name:    string | null;
  round:         number | null;
  match_number:  number;
  player1_id:    string;
  player2_id:    string;
  player1_name:  string | null;
  player2_name:  string | null;
  // Árbitro asignado (null = sin árbitro). Si está ocupado en otra mesa
  // —jugando o arbitrando— el partido tampoco puede ir a mesa.
  referee_id?:   string | null;
};

/** Persona que ya está en una mesa: jugando o arbitrando. */
export interface BusyPerson {
  name: string;
  table_number: number;
  refereeing: boolean;
}

export class TableBusyError extends Error {
  constructor(code: "PLAYER_ALREADY_PLAYING" | "REFEREE_BUSY", readonly person: BusyPerson) {
    super(code);
  }
}

export class TablesRepository {
  private pool: Pool;
  private notifications: NotificationsRepository;
  private activityLog: ActivityLogRepository;
  constructor(pool?: Pool) {
    this.pool = pool ?? DB.getPool();
    this.notifications = new NotificationsRepository(this.pool);
    this.activityLog = new ActivityLogRepository(this.pool);
  }

  // Avisa a los dos jugadores que ya tienen mesa asignada — es el aviso más
  // urgente de todos (hay que ir a jugar YA), así que el frontend lo muestra
  // como modal bloqueante con vibración, no como notificación pasiva.
  private async notifyPlayersTableAssigned(params: {
    player1Id: string | null;
    player2Id: string | null;
    refereeId?: string | null;
    tableNumber: number;
    idTournament: string;
    idCategory: string | null;
    categoryLabel: string;
    idMatch: string;
    matchType: "group" | "bracket";
  }): Promise<void> {
    const { player1Id, player2Id, refereeId, tableNumber, idTournament, idCategory, categoryLabel, idMatch, matchType } = params;
    const userIds = [player1Id, player2Id].filter((id): id is string => !!id);
    if (userIds.length === 0) return;

    // El árbitro también tiene que ir a la mesa: su aviso lo lleva directo a anotar.
    if (refereeId && !userIds.includes(refereeId)) {
      await this.notifications.createForMany([refereeId], {
        type: "referee_on_table",
        title: `¡A arbitrar! Mesa ${tableNumber}`,
        message: `El partido que arbitras de ${categoryLabel} ya tiene mesa: Mesa ${tableNumber}. Ve para allá y anota el marcador desde la app.`,
        idTournament,
        idCategory,
        idMatch,
        matchType,
      });
    }

    await this.notifications.createForMany(userIds, {
      type: "match_on_table",
      title: "¡Tu mesa está lista!",
      message: `Tu partido de ${categoryLabel} ya tiene mesa: Mesa ${tableNumber}. Ve para allá.`,
      idTournament,
      idCategory,
      idMatch,
      matchType,
    });
  }

  async getNumTables(id_tournament: string): Promise<number> {
    const res = await this.pool.query<{ num_tables: number }>(
      `SELECT COALESCE(num_tables, 4) AS num_tables
       FROM tournaments WHERE id_tournament = $1`,
      [id_tournament]
    );
    return Number(res.rows[0]?.num_tables ?? 4);
  }

  async setNumTables(id_tournament: string, num_tables: number): Promise<void> {
    await this.pool.query(
      `UPDATE tournaments SET num_tables = $1 WHERE id_tournament = $2`,
      [num_tables, id_tournament]
    );
  }

  // Partidos actualmente en alguna mesa (en curso)
  async getActiveTables(id_tournament: string): Promise<TableMatch[]> {
    const [groupRes, bracketRes] = await Promise.all([
      this.pool.query<TableMatch>(
        `SELECT
           gm.id_match, 'group' AS match_type,
           tc.id_category, tc.category_type, tc.category_range,
           cg.group_name,
           NULL::int  AS round,
           NULL::text AS round_label,
           gm.match_number,
           gm.table_number,
           gm.called_out_of_order,
           gm.set_scores,
           gm.player1_id, gm.player2_id, gm.referee_id,
           COALESCE(NULLIF(TRIM(u1.first_name || ' ' || u1.last_name), ''), 'Jugador sin nombre') AS player1_name,
           COALESCE(NULLIF(TRIM(u2.first_name || ' ' || u2.last_name), ''), 'Jugador sin nombre') AS player2_name,
           ${clubSql("gm", 1)},
           ${clubSql("gm", 2)},
           cg.id_group,
           ${groupPlayersSql}
         FROM group_matches gm
         JOIN category_groups cg  ON cg.id_group    = gm.id_group
         JOIN tournament_categories tc ON tc.id_category = cg.id_category
         LEFT JOIN users u1 ON u1.id_user = gm.player1_id
         LEFT JOIN users u2 ON u2.id_user = gm.player2_id
         WHERE cg.id_tournament = $1
           AND gm.table_number IS NOT NULL`,
        [id_tournament]
      ),
      this.pool.query<TableMatch>(
        `SELECT
           bm.id_match, 'bracket' AS match_type,
           tc.id_category, tc.category_type, tc.category_range,
           NULL::text AS group_name,
           bm.round,
           NULL::text AS round_label,
           bm.match_number,
           bm.table_number,
           bm.called_out_of_order,
           bm.set_scores,
           bm.player1_id, bm.player2_id, bm.referee_id,
           COALESCE(NULLIF(TRIM(u1.first_name || ' ' || u1.last_name), ''), 'Jugador sin nombre') AS player1_name,
           COALESCE(NULLIF(TRIM(u2.first_name || ' ' || u2.last_name), ''), 'Jugador sin nombre') AS player2_name,
           ${clubSql("bm", 1)},
           ${clubSql("bm", 2)}
         FROM bracket_matches bm
         JOIN tournament_categories tc ON tc.id_category = bm.id_category
         LEFT JOIN users u1 ON u1.id_user = bm.player1_id
         LEFT JOIN users u2 ON u2.id_user = bm.player2_id
         WHERE bm.id_tournament = $1
           AND bm.table_number IS NOT NULL`,
        [id_tournament]
      ),
    ]);
    return [...groupRes.rows, ...bracketRes.rows];
  }

  // Jugadores que en este momento ya están jugando en alguna mesa (de
  // cualquier categoría del torneo). Un partido "listo" cuyo jugador esté
  // acá no puede recibir mesa: nadie juega dos partidos a la vez.
  // `client` opcional: assignTable lo pasa para leer dentro de la misma
  // transacción/lock que sostiene mientras decide, en vez de una lectura
  // suelta contra el pool que podría no ver una asignación concurrente
  // recién comprometida.
  private async getBusyPlayerIds(id_tournament: string, client?: PoolClient): Promise<Set<string>> {
    const db = client ?? this.pool;
    const [groupRes, bracketRes] = await Promise.all([
      db.query<{ player1_id: string; player2_id: string; referee_id: string | null }>(
        `SELECT gm.player1_id, gm.player2_id, gm.referee_id
         FROM group_matches gm
         JOIN category_groups cg ON cg.id_group = gm.id_group
         WHERE cg.id_tournament = $1 AND gm.table_number IS NOT NULL`,
        [id_tournament]
      ),
      db.query<{ player1_id: string | null; player2_id: string | null; referee_id: string | null }>(
        `SELECT bm.player1_id, bm.player2_id, bm.referee_id
         FROM bracket_matches bm
         WHERE bm.id_tournament = $1 AND bm.table_number IS NOT NULL`,
        [id_tournament]
      ),
    ]);

    // Ocupado = jugando en una mesa O arbitrando un partido que está en
    // mesa: en los dos casos esa persona está en una mesa y no puede ir a
    // otra (antes solo se contaban los jugadores: a un árbitro en plena
    // tarea se le podía asignar un partido para jugar, y viceversa).
    const busy = new Set<string>();
    for (const r of [...groupRes.rows, ...bracketRes.rows]) {
      if (r.player1_id) busy.add(r.player1_id);
      if (r.player2_id) busy.add(r.player2_id);
      if (r.referee_id) busy.add(r.referee_id);
    }
    return busy;
  }

  // Quién de `ids` está en una mesa, en cuál y haciendo qué. Sin contar el
  // propio partido: cambiarlo de mesa no es estar en dos a la vez.
  private async findBusy(id_tournament: string, ids: (string | null)[], id_match: string, client: PoolClient): Promise<BusyPerson | null> {
    const res = await client.query<BusyPerson>(
      `WITH on_table AS (
         SELECT gm.player1_id, gm.player2_id, gm.referee_id, gm.table_number
           FROM group_matches gm JOIN category_groups cg ON cg.id_group = gm.id_group
          WHERE cg.id_tournament = $1 AND gm.table_number IS NOT NULL AND gm.id_match != $3
         UNION ALL
         SELECT player1_id, player2_id, referee_id, table_number
           FROM bracket_matches
          WHERE id_tournament = $1 AND table_number IS NOT NULL AND id_match != $3
       )
       SELECT COALESCE(NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''), 'Un jugador') AS name,
              t.table_number,
              (t.referee_id = u.id_user AND u.id_user NOT IN (COALESCE(t.player1_id, t.referee_id), COALESCE(t.player2_id, t.referee_id))) IS TRUE AS refereeing
         FROM on_table t
         JOIN users u ON u.id_user IN (t.player1_id, t.player2_id, t.referee_id)
        WHERE u.id_user = ANY($2::uuid[])
        LIMIT 1`,
      [id_tournament, ids.filter(Boolean), id_match]
    );
    return res.rows[0] ?? null;
  }

  // Partidos sin mesa asignada, ambos jugadores definidos y sin resultado
  // todavía (sin filtrar por si algún jugador está ocupado en otra mesa —
  // eso se hace después, por separado, para poder mostrar ambos grupos).
  private async loadCandidateMatches(
    id_tournament: string
  ): Promise<{ combined: ReadyMatch[]; busyPlayers: Set<string> }> {
    const [groupRes, bracketRes, busyPlayers] = await Promise.all([
      this.pool.query<ReadyMatch>(
        `SELECT
           gm.id_match, 'group' AS match_type,
           tc.id_category, tc.category_type, tc.category_range,
           cg.group_name, NULL::int AS round, gm.match_number,
           gm.player1_id, gm.player2_id,
           COALESCE(NULLIF(TRIM(u1.first_name || ' ' || u1.last_name), ''), 'Jugador sin nombre') AS player1_name,
           COALESCE(NULLIF(TRIM(u2.first_name || ' ' || u2.last_name), ''), 'Jugador sin nombre') AS player2_name
         FROM group_matches gm
         JOIN category_groups cg  ON cg.id_group    = gm.id_group
         JOIN tournament_categories tc ON tc.id_category = cg.id_category
         LEFT JOIN users u1 ON u1.id_user = gm.player1_id
         LEFT JOIN users u2 ON u2.id_user = gm.player2_id
         WHERE cg.id_tournament = $1
           AND cg.auto_table IS NULL
           AND gm.table_number IS NULL
           AND gm.status = 'scheduled'
           AND gm.player1_id IS NOT NULL AND gm.player2_id IS NOT NULL
         ORDER BY tc.category_type, cg.sort_order, gm.match_number`,
        [id_tournament]
      ),
      this.pool.query<ReadyMatch>(
        `SELECT
           bm.id_match, 'bracket' AS match_type,
           tc.id_category, tc.category_type, tc.category_range,
           NULL::text AS group_name, bm.round, bm.match_number,
           bm.player1_id, bm.player2_id,
           COALESCE(NULLIF(TRIM(u1.first_name || ' ' || u1.last_name), ''), 'Jugador sin nombre') AS player1_name,
           COALESCE(NULLIF(TRIM(u2.first_name || ' ' || u2.last_name), ''), 'Jugador sin nombre') AS player2_name
         FROM bracket_matches bm
         JOIN tournament_categories tc ON tc.id_category = bm.id_category
         LEFT JOIN users u1 ON u1.id_user = bm.player1_id
         LEFT JOIN users u2 ON u2.id_user = bm.player2_id
         WHERE bm.id_tournament = $1
           AND bm.table_number IS NULL
           AND bm.status IN ('pending','ready')
           AND bm.player1_id IS NOT NULL AND bm.player2_id IS NOT NULL
         ORDER BY tc.category_type, bm.round, bm.match_number`,
        [id_tournament]
      ),
      this.getBusyPlayerIds(id_tournament),
    ]);

    return { combined: [...groupRes.rows, ...bracketRes.rows], busyPlayers };
  }

  // Partidos listos para jugar (sin mesa asignada, ambos jugadores definidos
  // y ninguno de los dos jugando ya en otra mesa). El orden final reparte de
  // forma justa entre categorías (ver applyFairOrder): ninguna categoría
  // puede acaparar todas las mesas mientras otra espera.
  async getReadyMatches(id_tournament: string): Promise<ReadyMatch[]> {
    const { ready } = await this.getReadyAndBlocked(id_tournament);
    return ready;
  }

  // Partidos que YA tienen a los dos jugadores definidos pero no se pueden
  // jugar todavía porque uno de los dos está en curso en otra mesa (de
  // cualquier categoría). Se muestran aparte para que la cola no "desaparezca"
  // cuando todas las mesas están ocupadas — solo cambia de sección.
  async getBlockedMatches(id_tournament: string): Promise<ReadyMatch[]> {
    const { blocked } = await this.getReadyAndBlocked(id_tournament);
    return blocked;
  }

  // Ready + blocked juntos, calculando loadCandidateMatches (3 queries) una
  // sola vez — antes getReadyMatches y getBlockedMatches lo recalculaban
  // cada uno por su cuenta, así que cualquier llamador que necesitara ambos
  // (el panel de Mesas del admin, el dashboard del jugador) terminaba
  // disparando 6 queries en vez de 3, y como los dos se sondean seguido la
  // redundancia se repetía en cada refresco, no era un costo único.
  async getReadyAndBlocked(
    id_tournament: string
  ): Promise<{ ready: ReadyMatch[]; blocked: ReadyMatch[] }> {
    const { combined, busyPlayers } = await this.loadCandidateMatches(id_tournament);
    const isBusy = (m: ReadyMatch) =>
      busyPlayers.has(m.player1_id) || busyPlayers.has(m.player2_id) || (!!m.referee_id && busyPlayers.has(m.referee_id));
    const ready = combined.filter((m) => !isBusy(m));
    const blocked = combined.filter(isBusy);
    return { ready: this.applyFairOrder(ready), blocked: this.applyFairOrder(blocked) };
  }

  // La cola real de despacho: ready ya excluye jugadores ocupados en OTRA
  // mesa existente, pero acá además hay que evitar que dos partidos de la
  // MISMA tanda (ninguno tenía mesa todavía) le den dos mesas al mismo
  // jugador — se van marcando "ocupados" a medida que se toman y se saltan
  // los partidos siguientes que los involucren. Este es el mismo orden que
  // usa el panel de Mesas para sugerir a qué mesa asignar cada partido, así
  // que refleja la cola real (aunque la asignación final la hace el admin
  // a mano, mesa por mesa, no automática).
  private buildQueue(ready: ReadyMatch[]): ReadyMatch[] {
    const busyThisBatch = new Set<string>();
    const queue: ReadyMatch[] = [];
    for (const m of ready) {
      const people = [m.player1_id, m.player2_id, ...(m.referee_id ? [m.referee_id] : [])];
      if (people.some((id) => busyThisBatch.has(id))) continue;
      queue.push(m);
      people.forEach((id) => busyThisBatch.add(id));
    }
    return queue;
  }

  async getDispatchQueue(id_tournament: string): Promise<ReadyMatch[]> {
    const { ready } = await this.getReadyAndBlocked(id_tournament);
    return this.buildQueue(ready);
  }

  // Cola + bloqueados en un solo cálculo — para los llamadores que
  // necesitan ambos (ver comentario de getReadyAndBlocked).
  async getQueueAndBlocked(
    id_tournament: string
  ): Promise<{ queue: ReadyMatch[]; blocked: ReadyMatch[] }> {
    const { ready, blocked } = await this.getReadyAndBlocked(id_tournament);
    return { queue: this.buildQueue(ready), blocked };
  }

  // Reparto justo entre categorías: agrupa los partidos listos por categoría
  // (cada grupo ya viene ordenado internamente) y los va tomando en rondas,
  // categoría por categoría, en vez de vaciar una categoría entera antes de
  // pasar a la siguiente. Ninguna categoría activa se queda sin turno.
  private applyFairOrder(matches: ReadyMatch[]): ReadyMatch[] {
    const byCategory = new Map<string, ReadyMatch[]>();
    for (const m of matches) {
      const list = byCategory.get(m.id_category);
      if (list) list.push(m);
      else byCategory.set(m.id_category, [m]);
    }

    const categoryIds = [...byCategory.keys()].sort((a, b) => {
      const first = byCategory.get(a)![0];
      const secondFirst = byCategory.get(b)![0];
      return first.category_type.localeCompare(secondFirst.category_type);
    });

    const queues = categoryIds.map((id) => byCategory.get(id)!);
    const result: ReadyMatch[] = [];
    let tookAny = true;
    while (tookAny) {
      tookAny = false;
      for (const queue of queues) {
        const next = queue.shift();
        if (next) {
          result.push(next);
          tookAny = true;
        }
      }
    }
    return result;
  }

  async assignTable(
    id_match: string,
    match_type: "group" | "bracket",
    table_number: number,
    requestedBy: string,
    opts: { scheduled?: boolean } = {}
  ): Promise<void> {
    // Nadie puede jugar dos partidos a la vez: si alguno de los dos jugadores
    // ya está en otra mesa del torneo, no se permite esta asignación.
    const table = match_type === "group" ? "group_matches" : "bracket_matches";
    type MatchRow = {
      player1_id: string | null;
      player2_id: string | null;
      referee_id: string | null;
      id_tournament: string;
      id_category: string;
      category_type: string;
      category_range: string;
      table_number: number | null;
    };

    // "Mesa libre" y "nadie juega 2 partidos a la vez" son condiciones que
    // dependen de FILAS DE OTRAS mesas (no hay una fila propia por "mesa N
    // del torneo X" para bloquear con FOR UPDATE) — antes esto se
    // comprobaba con SELECTs sueltos contra el pool y recién después el
    // UPDATE, así que dos asignaciones casi simultáneas (dos admins en un
    // evento en vivo) podían pasar las dos el chequeo antes de que
    // cualquiera escribiera, y terminar dos partidos en la misma mesa (o
    // un jugador en dos mesas). Un lock advisory por torneo serializa
    // todas las asignaciones de ESE torneo entre sí — se libera solo al
    // terminar la transacción (COMMIT o ROLLBACK), no hace falta soltarlo
    // a mano.
    let queueBefore: ReadyMatch[] = [];
    let outOfOrder = false;
    let skipped: ReadyMatch[] = [];
    const client = await this.pool.connect();
    let match: MatchRow;
    try {
      await client.query("BEGIN");

      const playersRes =
        match_type === "group"
          ? await client.query<MatchRow>(
              `SELECT gm.player1_id, gm.player2_id, gm.referee_id, gm.table_number, cg.id_tournament, tc.id_category, tc.category_type, tc.category_range
               FROM group_matches gm
               JOIN category_groups cg ON cg.id_group = gm.id_group
               JOIN tournament_categories tc ON tc.id_category = cg.id_category
               WHERE gm.id_match = $1`,
              [id_match]
            )
          : await client.query<MatchRow>(
              `SELECT bm.player1_id, bm.player2_id, bm.referee_id, bm.table_number, bm.id_tournament, tc.id_category, tc.category_type, tc.category_range
               FROM bracket_matches bm
               JOIN tournament_categories tc ON tc.id_category = bm.id_category
               WHERE bm.id_match = $1`,
              [id_match]
            );
      const found = playersRes.rows[0];
      if (!found) {
        await client.query("ROLLBACK");
        throw new Error("MATCH_NOT_FOUND");
      }
      match = found;

      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [match.id_tournament]);

      // La mesa solo puede estar "ocupada" dentro del mismo torneo — el número
      // de mesa no es un identificador global, cada torneo numera las suyas.
      const [groupOccupied, bracketOccupied] = await Promise.all([
        client.query(
          `SELECT 1 FROM group_matches gm
           JOIN category_groups cg ON cg.id_group = gm.id_group
           WHERE gm.table_number = $1 AND cg.id_tournament = $2 AND gm.id_match != $3 LIMIT 1`,
          [table_number, match.id_tournament, match_type === "group" ? id_match : "00000000-0000-0000-0000-000000000000"]
        ),
        client.query(
          `SELECT 1 FROM bracket_matches
           WHERE table_number = $1 AND id_tournament = $2 AND id_match != $3 LIMIT 1`,
          [table_number, match.id_tournament, match_type === "bracket" ? id_match : "00000000-0000-0000-0000-000000000000"]
        ),
      ]);
      if ((groupOccupied.rowCount ?? 0) > 0 || (bracketOccupied.rowCount ?? 0) > 0) {
        await client.query("ROLLBACK");
        throw new Error("TABLE_ALREADY_OCCUPIED");
      }

      const busyPlayer = await this.findBusy(match.id_tournament, [match.player1_id, match.player2_id], id_match, client);
      if (busyPlayer) {
        await client.query("ROLLBACK");
        throw new TableBusyError("PLAYER_ALREADY_PLAYING", busyPlayer);
      }
      const busyReferee = await this.findBusy(match.id_tournament, [match.referee_id], id_match, client);
      if (busyReferee) {
        await client.query("ROLLBACK");
        throw new TableBusyError("REFEREE_BUSY", busyReferee);
      }

      // ¿Se está llamando fuera del orden de la cola? (el despacho por
      // horario confirmado no cuenta: ese orden ya lo fijó el organizador).
      // Cambiar de mesa un partido ya llamado tampoco se salta a nadie.
      const moving = match.table_number !== null;
      queueBefore = opts.scheduled || moving ? [] : await this.getDispatchQueue(match.id_tournament);
      const position = queueBefore.findIndex((q) => q.id_match === id_match);
      outOfOrder = !opts.scheduled && queueBefore.length > 0 && position !== 0;
      skipped = outOfOrder ? queueBefore.slice(0, Math.min(position < 0 ? 2 : position, 2)) : [];

      await client.query(
        `UPDATE ${table}
         SET table_number = $1, called_out_of_order = $3
         WHERE id_match = $2`,
        [table_number, id_match, outOfOrder]
      );

      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        /* ignore */
      }
      throw error;
    } finally {
      client.release();
    }

    await this.notifyPlayersTableAssigned({
      player1Id: match.player1_id,
      player2Id: match.player2_id,
      refereeId: match.referee_id,
      tableNumber: table_number,
      idTournament: match.id_tournament,
      idCategory: match.id_category,
      categoryLabel: `${match.category_type} ${match.category_range}`,
      idMatch: id_match,
      matchType: match_type,
    });

    if (outOfOrder) {
      const called = [match.player1_id, match.player2_id];
      const names = await this.pool.query<{ id_user: string; name: string }>(
        `SELECT id_user, COALESCE(NULLIF(TRIM(first_name || ' ' || last_name), ''), 'Jugador sin nombre') AS name
           FROM users WHERE id_user = ANY($1::uuid[])`,
        [called.filter(Boolean)]
      );
      const label = names.rows.map((r) => r.name).join(" vs ") || "otro partido";
      for (const q of skipped) {
        for (const idUser of [q.player1_id, q.player2_id]) {
          if (!idUser || called.includes(idUser)) continue;
          await this.notifications.create({
            idUser,
            type: "queue_skipped",
            title: "Se adelantó un partido",
            message: `El organizador llamó ${label} a la mesa ${table_number} antes de su turno. Tu partido sigue en la cola, no pierdes tu lugar.`,
            idTournament: match.id_tournament,
            idCategory: q.id_category,
            idMatch: q.id_match,
            matchType: q.match_type,
          });
        }
      }
    }

    await this.activityLog.record(
      match.id_tournament,
      requestedBy,
      "table_assigned",
      `Mesa ${table_number} → ${match.category_type} ${match.category_range}`
    );
  }

  async releaseTable(
    id_match: string,
    match_type: "group" | "bracket",
    requestedBy: string
  ): Promise<void> {
    const table = match_type === "group" ? "group_matches" : "bracket_matches";

    // group_matches no tiene id_tournament propio (hay que salir por
    // category_groups); bracket_matches sí lo tiene directo — mismo join que
    // ya usa assignTable para lo mismo.
    type TournamentLookup = { id_tournament: string };
    const lookupRes =
      match_type === "group"
        ? await this.pool.query<TournamentLookup>(
            `SELECT cg.id_tournament FROM group_matches gm
             JOIN category_groups cg ON cg.id_group = gm.id_group
             WHERE gm.id_match = $1`,
            [id_match]
          )
        : await this.pool.query<TournamentLookup>(
            `SELECT id_tournament FROM bracket_matches WHERE id_match = $1`,
            [id_match]
          );
    const idTournament = lookupRes.rows[0]?.id_tournament;

    const res = await this.pool.query<{ table_number: number | null }>(
      `UPDATE ${table}
       SET table_number = NULL
       WHERE id_match = $1 AND table_number IS NOT NULL
       RETURNING table_number`,
      [id_match]
    );
    const releasedTable = res.rows[0]?.table_number;

    if (idTournament && releasedTable) {
      await this.activityLog.record(idTournament, requestedBy, "table_released", `Mesa ${releasedTable}`);
    }
  }

}
