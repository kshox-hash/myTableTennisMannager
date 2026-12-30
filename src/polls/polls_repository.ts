import DB from "../db/db_configuration";

// Votaciones (migración 118): el superadmin lanza una pregunta con opciones
// (texto o jugadores) y cada jugador vota una vez; puede cambiar su voto
// mientras la votación sigue abierta.

export type PollOption = {
  id_option: string;
  label: string;
  id_user: string | null;
  avatar_url: string | null;
  avatar_frame: string | null;
  /** null cuando todavía no se pueden ver los resultados. */
  votes: number | null;
};

export type Poll = {
  id_poll: string;
  id_tournament: string;
  tournament_name: string;
  question: string;
  description: string | null;
  /** "open" mientras se puede votar; "closed" al cerrarla o pasar closes_at. */
  status: "open" | "closed";
  show_results: boolean;
  closes_at: string | null;
  created_at: string;
  total_votes: number | null;
  my_vote: string | null;
  options: PollOption[];
};

export type NewPoll = {
  id_tournament: string;
  question: string;
  description?: string | null;
  show_results: boolean;
  closes_at?: string | null;
  all_players?: boolean;
  options: { label: string; id_user?: string | null }[];
};

/** El que mira está inscrito en el campeonato de la votación (solo o en dobles). */
const ENROLLED = (param: string) =>
  `EXISTS (SELECT 1 FROM enrollments e LEFT JOIN doubles_teams t ON t.id_user = e.id_user
            WHERE e.id_tournament = p.id_tournament AND e.status = 'active'
              AND (e.id_user = ${param} OR t.id_player_1 = ${param} OR t.id_player_2 = ${param}))`;

const IS_OPEN = `(p.status = 'open' AND (p.closes_at IS NULL OR p.closes_at > now()))`;

/**
 * Votaciones con sus opciones y votos. [viewer] = quien mira (su voto y si
 * ya puede ver resultados); [admin] = el superadmin, que ve todo siempre.
 */
async function load(where: string, params: unknown[], viewer: string | null, admin: boolean): Promise<Poll[]> {
  const polls = await DB.getPool().query<Omit<Poll, "options" | "total_votes" | "my_vote"> & { total: number; mine: string | null }>(
    `SELECT p.id_poll, p.id_tournament, tr.tournament_name, p.question, p.description, p.show_results, p.closes_at, p.created_at,
            CASE WHEN ${IS_OPEN} THEN 'open' ELSE 'closed' END AS status,
            (SELECT COUNT(*)::int FROM poll_votes v WHERE v.id_poll = p.id_poll) AS total,
            ${viewer ? `(SELECT v.id_option FROM poll_votes v WHERE v.id_poll = p.id_poll AND v.id_user = $${params.length + 1})` : "NULL"} AS mine
       FROM polls p JOIN tournaments tr ON tr.id_tournament = p.id_tournament
      WHERE ${where}
      ORDER BY ${IS_OPEN} DESC, p.created_at DESC
      LIMIT 50`,
    viewer ? [...params, viewer] : params
  );
  if (!polls.rows.length) return [];

  const opts = await DB.getPool().query<Omit<PollOption, "votes"> & { id_poll: string; votes: number }>(
    `SELECT o.id_poll, o.id_option, o.label, o.id_user, u.avatar_url, u.avatar_frame,
            (SELECT COUNT(*)::int FROM poll_votes v WHERE v.id_option = o.id_option) AS votes
       FROM poll_options o LEFT JOIN users u ON u.id_user = o.id_user
      WHERE o.id_poll = ANY($1::uuid[])
      ORDER BY o.position, o.label`,
    [polls.rows.map((p) => p.id_poll)]
  );

  return polls.rows.map(({ total, mine, ...p }) => {
    // Resultados: el superadmin siempre; el jugador después de votar (si la
    // votación los muestra) o cuando ya cerró.
    const visible = admin || p.status === "closed" || (p.show_results && mine != null);
    return {
      ...p,
      total_votes: visible ? total : null,
      my_vote: mine,
      options: opts.rows
        .filter((o) => o.id_poll === p.id_poll)
        .map(({ id_poll: _, votes, ...o }) => ({ ...o, votes: visible ? votes : null })),
    };
  });
}

/** Las de sus campeonatos: abiertas y las que cerraron en los últimos 7 días. */
export function listForPlayer(idUser: string): Promise<Poll[]> {
  return load(`${ENROLLED("$1")} AND (${IS_OPEN} OR COALESCE(p.closes_at, p.created_at) > now() - interval '7 days')`, [idUser], idUser, false);
}

export function listForAdmin(): Promise<Poll[]> {
  return load("TRUE", [], null, true);
}

/** null = no existe o no es de un campeonato suyo; false = ya cerró o la opción no es de esa votación. */
export async function vote(idPoll: string, idUser: string, idOption: string): Promise<boolean | null> {
  const p = await DB.getPool().query<{ open: boolean; ok: boolean }>(
    `SELECT ${IS_OPEN} AS open,
            EXISTS (SELECT 1 FROM poll_options o WHERE o.id_option = $2 AND o.id_poll = p.id_poll) AS ok
       FROM polls p WHERE p.id_poll = $1 AND ${ENROLLED("$3")}`,
    [idPoll, idOption, idUser]
  );
  if (!p.rows.length) return null;
  if (!p.rows[0].open || !p.rows[0].ok) return false;
  await DB.getPool().query(
    `INSERT INTO poll_votes (id_poll, id_user, id_option) VALUES ($1, $2, $3)
     ON CONFLICT (id_poll, id_user) DO UPDATE SET id_option = EXCLUDED.id_option, created_at = now()`,
    [idPoll, idUser, idOption]
  );
  return true;
}

/** null = "todos los inscritos" pero el campeonato tiene menos de 2. */
export async function createPoll(data: NewPoll, createdBy: string): Promise<string | null> {
  const c = await DB.getPool().connect();
  try {
    await c.query("BEGIN");
    const r = await c.query<{ id_poll: string }>(
      `INSERT INTO polls (id_tournament, question, description, show_results, closes_at, created_by)
       VALUES ($6, $1, $2, $3, $4, $5) RETURNING id_poll`,
      [data.question, data.description || null, data.show_results, data.closes_at || null, createdBy, data.id_tournament]
    );
    const id = r.rows[0].id_poll;
    if (data.all_players) {
      // Todos los inscritos del campeonato, por nombre.
      const n = await c.query(
        `INSERT INTO poll_options (id_poll, label, id_user, position)
         SELECT $1, name, id_user, (ROW_NUMBER() OVER (ORDER BY name))::int FROM (
           SELECT DISTINCT u.id_user, COALESCE(NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''), 'Jugador') AS name
             FROM enrollments e JOIN users u ON u.id_user = e.id_user
            WHERE e.id_tournament = $2 AND e.status = 'active' AND u.deleted_at IS NULL
         ) x`,
        [id, data.id_tournament]
      );
      if ((n.rowCount ?? 0) < 2) {
        await c.query("ROLLBACK");
        return null;
      }
    }
    for (const [i, o] of data.options.entries()) {
      await c.query(`INSERT INTO poll_options (id_poll, label, id_user, position) VALUES ($1, $2, $3, $4)`, [id, o.label, o.id_user || null, i]);
    }
    await c.query("COMMIT");
    return id;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

/** Abrir (sin fecha de cierre) o cerrar ya. false si no existe. */
export async function setPollOpen(idPoll: string, open: boolean): Promise<boolean> {
  const r = await DB.getPool().query(
    open
      ? `UPDATE polls SET status = 'open', closes_at = CASE WHEN closes_at <= now() THEN NULL ELSE closes_at END WHERE id_poll = $1`
      : `UPDATE polls SET status = 'closed' WHERE id_poll = $1`,
    [idPoll]
  );
  return !!r.rowCount;
}

export async function deletePoll(idPoll: string): Promise<boolean> {
  const r = await DB.getPool().query(`DELETE FROM polls WHERE id_poll = $1`, [idPoll]);
  return !!r.rowCount;
}

/** Campeonatos para elegir al lanzar una votación: los más recientes primero, con cuántos inscritos tienen. */
export async function listTournaments(): Promise<{ id_tournament: string; tournament_name: string; event_date: string | null; players: number }[]> {
  const r = await DB.getPool().query(
    `SELECT tr.id_tournament, tr.tournament_name, tr.event_date::text AS event_date,
            (SELECT COUNT(DISTINCT e.id_user)::int FROM enrollments e WHERE e.id_tournament = tr.id_tournament AND e.status = 'active') AS players
       FROM tournaments tr
      ORDER BY tr.event_date DESC NULLS LAST, tr.tournament_name
      LIMIT 60`
  );
  return r.rows;
}

/** Inscritos de un campeonato (para sumarlos como opciones). Las parejas de dobles salen con su nombre de pareja. */
export async function tournamentPlayers(idTournament: string): Promise<{ id_user: string; name: string }[]> {
  const r = await DB.getPool().query<{ id_user: string; name: string }>(
    `SELECT DISTINCT u.id_user, COALESCE(NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), ''), 'Jugador') AS name
       FROM enrollments e JOIN users u ON u.id_user = e.id_user
      WHERE e.id_tournament = $1 AND e.status = 'active' AND u.deleted_at IS NULL
      ORDER BY name`,
    [idTournament]
  );
  return r.rows;
}
