import type { Pool, PoolClient } from "pg";
import DB from "../../db/db_configuration";
import { ActivityLogRepository } from "../../activity/activity_log_repository";
import { exclusively, GateBusyError } from "../../middlewares/write_gate";
import { NotificationsRepository } from "../../notifications/notifications_repository";

/**
 * Enlazar un inscrito "Sin cuenta" con la cuenta real del jugador, en
 * cualquier momento del campeonato (también con partidos jugados, en mesa o en
 * la llave). Todo lo de la ficha EN ESTE CAMPEONATO pasa a la cuenta, en una
 * sola transacción. Revertir es el mismo traspaso al revés: se puede porque
 * la cuenta no podía tener nada antes en esas categorías.
 */

const WALK_IN = /^sin-registro\+[0-9a-f-]+@myttm\.local$/i;

export class LinkError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

type Db = Pool | PoolClient;

/** Categorías del campeonato donde la persona está de verdad (sola o en pareja). */
async function presence(db: Db, tournamentId: string, userId: string): Promise<string[]> {
  const r = await db.query<{ id_category: string }>(
    `SELECT id_category FROM enrollments WHERE id_tournament = $1 AND id_user = $2 AND status = 'active'
     UNION SELECT cg.id_category FROM group_members m JOIN category_groups cg ON cg.id_group = m.id_group
            WHERE cg.id_tournament = $1 AND m.id_user = $2
     UNION SELECT cg.id_category FROM group_matches gm JOIN category_groups cg ON cg.id_group = gm.id_group
            WHERE cg.id_tournament = $1 AND $2 IN (gm.player1_id, gm.player2_id)
     UNION SELECT id_category FROM bracket_matches WHERE id_tournament = $1 AND $2 IN (player1_id, player2_id)
     UNION SELECT dt.id_category FROM doubles_teams dt JOIN tournament_categories tc ON tc.id_category = dt.id_category
            WHERE tc.id_tournament = $1 AND $2 IN (dt.id_player_1, dt.id_player_2)`,
    [tournamentId, userId]
  );
  return r.rows.map((x) => x.id_category);
}

/** Tiene un partido en mesa o con puntos anotados (solo o en pareja), o está arbitrando uno. */
async function busyNow(db: Db, tournamentId: string, userId: string): Promise<boolean> {
  const r = await db.query(
    `WITH p AS (SELECT $1::uuid AS id UNION SELECT id_user FROM doubles_teams WHERE $1::uuid IN (id_player_1, id_player_2)),
     m AS (
       SELECT player1_id, player2_id, referee_id, table_number, set_scores FROM group_matches
        WHERE id_tournament = $2 AND status NOT IN ('played', 'walkover')
       UNION ALL
       SELECT player1_id, player2_id, referee_id, table_number, set_scores FROM bracket_matches
        WHERE id_tournament = $2 AND status NOT IN ('played', 'walkover', 'bye'))
     SELECT 1 FROM m
      WHERE (table_number IS NOT NULL AND referee_id = $1::uuid)
         OR ((table_number IS NOT NULL OR set_scores IS NOT NULL)
             AND (player1_id IN (SELECT id FROM p) OR player2_id IN (SELECT id FROM p)))
      LIMIT 1`,
    [userId, tournamentId]
  );
  return (r.rowCount ?? 0) > 0;
}

const fullName = (u?: { first_name: string | null; last_name: string | null }) =>
  [u?.first_name, u?.last_name].filter(Boolean).join(" ").trim();

export type LinkPlan = {
  walkin: { id_user: string; name: string; id_club: string | null };
  account: { id_user: string; name: string; email: string; club_name: string | null; id_club: string | null };
  categories: string[];
  /** Marco de regalo que se ganó al vincular (para festejarlo), o null. */
  gift_frame?: string | null;
};

type PersonRow = { id_user: string; email: string; first_name: string | null; last_name: string | null; id_club: string | null; club_name: string | null };

/** Revisa que se pueda enlazar y devuelve a quién con quién (no cambia nada). */
export async function planLink(db: Db, tournamentId: string, walkinId: string, rawEmail: string, opts: { checkBusy: boolean } = { checkBusy: true }): Promise<LinkPlan> {
  const people = `SELECT u.id_user, u.email, u.first_name, u.last_name, u.id_club, c.name AS club_name
                    FROM users u LEFT JOIN clubs c ON c.id_club = u.id_club WHERE NOT u.is_team`;
  const w = (await db.query<PersonRow>(`${people} AND u.id_user = $1`, [walkinId])).rows[0];
  const categories = w ? await presence(db, tournamentId, walkinId) : [];
  if (!w || !categories.length) throw new LinkError(404, "Ese jugador no está en este campeonato.");
  if (!WALK_IN.test(w.email)) throw new LinkError(409, "Ese jugador ya tiene cuenta.");

  const email = rawEmail.trim().toLowerCase();
  const a = WALK_IN.test(email) ? undefined : (await db.query<PersonRow>(`${people} AND LOWER(u.email) = $1`, [email])).rows[0];
  if (!a) throw new LinkError(404, "Ese correo no tiene cuenta en MyTTM. Primero tiene que registrarse.");

  // Misma categoría = dos personas distintas (o un error): no se mezclan.
  const mine = new Set(await presence(db, tournamentId, a.id_user));
  const clash = categories.filter((c) => mine.has(c));
  if (clash.length) {
    const r = await db.query<{ n: string }>(
      `SELECT TRIM(category_type || ' ' || COALESCE(category_range, '')) AS n FROM tournament_categories WHERE id_category = ANY($1::uuid[])`,
      [clash]
    );
    throw new LinkError(409, `Esa cuenta ya está inscrita en ${r.rows.map((x) => x.n).join(", ")}. Saca una de las dos inscripciones.`);
  }
  if (opts.checkBusy && (await busyNow(db, tournamentId, walkinId))) throw new LinkError(409, "Ese jugador tiene un partido en mesa. Se puede enlazar apenas termine.");
  if (opts.checkBusy && (await busyNow(db, tournamentId, a.id_user))) throw new LinkError(409, "Esa cuenta está jugando o arbitrando en una mesa. Se puede enlazar apenas termine.");
  return {
    walkin: { id_user: walkinId, name: fullName(w), id_club: w.id_club },
    account: { id_user: a.id_user, name: fullName(a) || a.email, email: a.email, club_name: a.club_name, id_club: a.id_club },
    categories,
  };
}

/** Pasa todo lo de `from` a `to` en esas categorías. Dentro de una transacción. */
async function move(c: PoolClient, tournamentId: string, from: string, to: string, cats: string[]): Promise<void> {
  // Lo que esos partidos le sumaron a su acumulado (mismo criterio que
  // contributions() de undo_history): se resta de uno y se suma al otro.
  const d = (
    await c.query<{ played: number; won: number; lost: number; sw: number; sl: number }>(
      `WITH p AS (SELECT $1::uuid AS id UNION
                  SELECT id_user FROM doubles_teams WHERE $1::uuid IN (id_player_1, id_player_2) AND id_category = ANY($2::uuid[])),
       m AS (
         SELECT gm.player1_id, gm.player2_id, gm.winner_id, gm.sets_player1 s1, gm.sets_player2 s2
           FROM group_matches gm JOIN category_groups cg ON cg.id_group = gm.id_group
          WHERE cg.id_category = ANY($2::uuid[]) AND gm.status IN ('played', 'walkover')
         UNION ALL
         SELECT player1_id, player2_id, winner_id, sets_player1, sets_player2 FROM bracket_matches
          WHERE id_category = ANY($2::uuid[]) AND status IN ('played', 'walkover') AND NOT COALESCE(is_bye, false)),
       x AS (SELECT m.*, p.id, m.player1_id = p.id AS is_first FROM m JOIN p ON p.id IN (m.player1_id, m.player2_id)
              WHERE m.player1_id IS NOT NULL AND m.player2_id IS NOT NULL)
       SELECT COUNT(*)::int AS played,
              (COUNT(*) FILTER (WHERE winner_id = id))::int AS won,
              (COUNT(*) FILTER (WHERE winner_id IS DISTINCT FROM id))::int AS lost,
              COALESCE(SUM(CASE WHEN winner_id IS NULL THEN 0 WHEN is_first THEN s1 ELSE s2 END), 0)::int AS sw,
              COALESCE(SUM(CASE WHEN winner_id IS NULL THEN 0 WHEN is_first THEN s2 ELSE s1 END), 0)::int AS sl
         FROM x`,
      [from, cats]
    )
  ).rows[0];

  // Inscripción vieja (cancelada) del destino en la misma categoría: estorba
  // por la clave única y no tiene nada más colgando (ya se revisó).
  await c.query(`DELETE FROM enrollments WHERE id_user = $1 AND id_category = ANY($2::uuid[])`, [to, cats]);
  await c.query(`UPDATE enrollments SET id_user = $2 WHERE id_user = $1 AND id_category = ANY($3::uuid[])`, [from, to, cats]);
  const groups = `(SELECT id_group FROM category_groups WHERE id_category = ANY($3::uuid[]))`;
  await c.query(`UPDATE group_members SET id_user = $2 WHERE id_user = $1 AND id_group IN ${groups}`, [from, to, cats]);
  await c.query(`UPDATE group_standings SET id_user = $2 WHERE id_user = $1 AND id_group IN ${groups}`, [from, to, cats]);
  for (const [table, scope] of [
    ["group_matches", `id_group IN ${groups}`],
    ["bracket_matches", `id_category = ANY($3::uuid[])`],
  ]) {
    await c.query(
      `UPDATE ${table} SET
         player1_id = CASE WHEN player1_id = $1::uuid THEN $2::uuid ELSE player1_id END,
         player2_id = CASE WHEN player2_id = $1::uuid THEN $2::uuid ELSE player2_id END,
         winner_id  = CASE WHEN winner_id  = $1::uuid THEN $2::uuid ELSE winner_id END,
         -- Nadie arbitra su propio partido: si iba a hacerlo, queda sin árbitro.
         referee_id = CASE WHEN referee_id = $2::uuid AND status NOT IN ('played', 'walkover') THEN NULL ELSE referee_id END
       WHERE $1::uuid IN (player1_id, player2_id, winner_id) AND ${scope}`,
      [from, to, cats]
    );
  }
  await c.query(
    `UPDATE doubles_teams SET
       id_player_1 = CASE WHEN id_player_1 = $1::uuid THEN $2::uuid ELSE id_player_1 END,
       id_player_2 = CASE WHEN id_player_2 = $1::uuid THEN $2::uuid ELSE id_player_2 END
     WHERE $1::uuid IN (id_player_1, id_player_2) AND id_category = ANY($3::uuid[])`,
    [from, to, cats]
  );

  if (d.played > 0) {
    const v = [d.played, d.won, d.lost, d.sw, d.sl];
    await c.query(
      `UPDATE player_stats SET matches_played = GREATEST(0, matches_played - $2), matches_won = GREATEST(0, matches_won - $3),
              matches_lost = GREATEST(0, matches_lost - $4), sets_won = GREATEST(0, sets_won - $5),
              sets_lost = GREATEST(0, sets_lost - $6), updated_at = NOW()
        WHERE id_user = $1`,
      [from, ...v]
    );
    await c.query(
      `INSERT INTO player_stats (id_user, matches_played, matches_won, matches_lost, sets_won, sets_lost)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id_user) DO UPDATE SET
         matches_played = player_stats.matches_played + EXCLUDED.matches_played,
         matches_won = player_stats.matches_won + EXCLUDED.matches_won,
         matches_lost = player_stats.matches_lost + EXCLUDED.matches_lost,
         sets_won = player_stats.sets_won + EXCLUDED.sets_won,
         sets_lost = player_stats.sets_lost + EXCLUDED.sets_lost, updated_at = NOW()`,
      [to, ...v]
    );
  }

  // Las fotos de "Deshacer" guardan al jugador por dentro: sin esto, deshacer
  // un paso devolvería los partidos a la ficha vieja. Una foto donde estaban
  // los dos en la misma categoría no se puede unir: se descarta.
  await c.query(
    `DELETE FROM undo_points p WHERE p.id_tournament = $1 AND EXISTS (
       SELECT 1 FROM jsonb_each(p.snapshot) s
        WHERE s.key = ANY($4::text[])
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(s.value->'enrollments') e WHERE e->>'id_user' = $2::text)
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(s.value->'enrollments') e WHERE e->>'id_user' = $3::text))`,
    [tournamentId, from, to, cats]
  );
  await c.query(
    `UPDATE undo_points p SET snapshot = (
       SELECT jsonb_object_agg(s.key, CASE WHEN s.key = ANY($4::text[]) THEN replace(s.value::text, $2::text, $3::text)::jsonb ELSE s.value END)
         FROM jsonb_each(p.snapshot) s)
     WHERE p.id_tournament = $1 AND p.snapshot::text LIKE '%' || $2::text || '%'`,
    [tournamentId, from, to, cats]
  );
}

/** Todo o nada, y sin ninguna otra escritura de campeonatos a la par. */
async function inTransaction<T>(tournamentId: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  try {
    return await exclusively(() => runTransaction(tournamentId, fn));
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    // Otra acción lo está ocupando: no se cambió nada, se puede reintentar.
    if (err instanceof GateBusyError || code === "55P03" || code === "57014" || code === "40P01") {
      throw new LinkError(409, "Se está guardando otra cosa en este momento. Espera unos segundos y vuelve a intentarlo.");
    }
    throw err;
  }
}

async function runTransaction<T>(tournamentId: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await DB.getPool().connect();
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL lock_timeout = '4s'");
    await c.query("SET LOCAL statement_timeout = '10s'");
    // El mismo turno de "asignar mesa": que no lo manden a una mesa justo ahora.
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [tournamentId]);
    // Uno a la vez por campeonato, y nunca a la par de un "Deshacer".
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`undo:${tournamentId}`]);
    await c.query(`SELECT 1 FROM tournament_categories WHERE id_tournament = $1 ORDER BY id_category FOR NO KEY UPDATE`, [tournamentId]);
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (err) {
    await c.query("ROLLBACK");
    throw err;
  } finally {
    c.release();
  }
}

/** Espera a que termine cualquier resultado que se esté cargando de esa persona. */
async function lockMatches(c: PoolClient, tournamentId: string, userId: string) {
  for (const t of ["group_matches", "bracket_matches"]) {
    await c.query(
      `SELECT 1 FROM ${t} WHERE id_tournament = $1 AND $2::uuid IN (player1_id, player2_id) ORDER BY id_match FOR UPDATE`,
      [tournamentId, userId]
    );
  }
}

/** Regalo del campeonato al vincular: el marco queda en
 *  "Mis marcos"; se lo pone el jugador cuando quiera. */
async function giveGiftFrame(c: PoolClient, tournamentId: string, accountId: string): Promise<string | null> {
  const r = await c.query<{ frame: string }>(
    `UPDATE users u
        SET avatar_frames_owned = array_append(u.avatar_frames_owned, t.gift_avatar_frame)
       FROM tournaments t
      WHERE t.id_tournament = $1 AND t.gift_avatar_frame IS NOT NULL
        AND u.id_user = $2 AND NOT (t.gift_avatar_frame = ANY(u.avatar_frames_owned))
      RETURNING t.gift_avatar_frame AS frame`,
    [tournamentId, accountId]
  );
  return r.rows[0]?.frame ?? null;
}

/** Desenlace (la mesa se equivocó de persona): se quita el regalo, salvo que
 *  lo tenga por otro enlace vigente en un campeonato con el mismo marco o se
 *  lo haya mandado el superadmin. */
async function takeGiftFrame(c: PoolClient, tournamentId: string, accountId: string): Promise<void> {
  await c.query(
    `UPDATE users u
        SET avatar_frames_owned = array_remove(u.avatar_frames_owned, t.gift_avatar_frame),
            avatar_frame = NULLIF(u.avatar_frame, t.gift_avatar_frame)
       FROM tournaments t
      WHERE t.id_tournament = $1 AND t.gift_avatar_frame IS NOT NULL AND u.id_user = $2
        AND NOT EXISTS (
          SELECT 1 FROM account_links l JOIN tournaments t2 ON t2.id_tournament = l.id_tournament
           WHERE l.id_account = $2 AND l.undone_at IS NULL AND l.id_tournament <> $1
             AND t2.gift_avatar_frame = t.gift_avatar_frame)
        AND NOT EXISTS (
          SELECT 1 FROM user_gifts g
           WHERE g.id_user = $2 AND g.opened_at IS NOT NULL AND g.frame = t.gift_avatar_frame)
        AND NOT EXISTS (
          SELECT 1 FROM frame_purchases p WHERE p.id_user = $2 AND p.frame = t.gift_avatar_frame)`,
    [tournamentId, accountId]
  );
}

export async function linkAccount(tournamentId: string, walkinId: string, accountId: string, email: string, by: string, also?: (c: PoolClient) => Promise<void>): Promise<LinkPlan> {
  const plan = await inTransaction(tournamentId, async (c) => {
    await lockMatches(c, tournamentId, walkinId);
    const p = await planLink(c, tournamentId, walkinId, email);
    // Se enlaza exactamente la cuenta que la mesa vio y confirmó.
    if (p.account.id_user !== accountId) throw new LinkError(409, "La cuenta cambió. Vuelve a buscar el correo.");
    await also?.(c);
    await move(c, tournamentId, walkinId, accountId, p.categories);
    // Conserva el club con que estaba inscrito, si es distinto al de la cuenta.
    let clubCats: string[] = [];
    if (p.walkin.id_club && p.walkin.id_club !== p.account.id_club) {
      const r = await c.query<{ id_category: string }>(
        `UPDATE enrollments SET club_override = $3
          WHERE id_user = $1 AND id_category = ANY($2::uuid[]) AND club_override IS NULL RETURNING id_category`,
        [accountId, p.categories, p.walkin.id_club]
      );
      clubCats = r.rows.map((x) => x.id_category);
    }
    await c.query(
      `INSERT INTO account_links (id_tournament, id_walkin, id_account, category_ids, club_category_ids, linked_by)
       VALUES ($1, $2, $3, $4::uuid[], $5::uuid[], $6)`,
      [tournamentId, walkinId, accountId, p.categories, clubCats, by]
    );
    const gift_frame = await giveGiftFrame(c, tournamentId, accountId);
    await new ActivityLogRepository().record(tournamentId, by, "account_linked", `${p.walkin.name} → ${p.account.name} (${p.account.email})`, c);
    return { ...p, gift_frame };
  });
  // Aparte: si el aviso falla, el enlace ya quedó hecho igual.
  await new NotificationsRepository()
    .create({
      idUser: accountId,
      type: "groups_started",
      title: "Tu inscripción quedó enlazada",
      message: "Ya puedes ver tu grupo y tus partidos de este campeonato desde tu cuenta.",
      idTournament: tournamentId,
      idCategory: plan.categories[0],
    })
    .catch((err: unknown) => console.error("[link] no se pudo avisar:", err));
  return plan;
}

/** Inscritos que entraron por un enlace vigente (para poder desenlazarlos). */
export async function listLinks(tournamentId: string) {
  const r = await DB.getPool().query(
    `SELECT l.id_link::text, l.id_account, l.category_ids::text[] AS category_ids,
            TRIM(COALESCE(w.first_name, '') || ' ' || COALESCE(w.last_name, '')) AS walkin_name
       FROM account_links l JOIN users w ON w.id_user = l.id_walkin
      WHERE l.id_tournament = $1 AND l.undone_at IS NULL ORDER BY l.id_link DESC`,
    [tournamentId]
  );
  return r.rows;
}

export async function unlinkAccount(tournamentId: string, linkId: string, by: string): Promise<void> {
  await inTransaction(tournamentId, async (c) => {
    const l = (
      await c.query<{ id_walkin: string; id_account: string; category_ids: string[]; club_category_ids: string[] }>(
        `SELECT id_walkin, id_account, category_ids::text[] AS category_ids, club_category_ids::text[] AS club_category_ids
           FROM account_links WHERE id_link = $1 AND id_tournament = $2 AND undone_at IS NULL FOR UPDATE`,
        [linkId, tournamentId]
      )
    ).rows[0];
    if (!l) throw new LinkError(404, "Ese enlace ya no existe.");
    await lockMatches(c, tournamentId, l.id_account);
    if (await busyNow(c, tournamentId, l.id_account)) {
      throw new LinkError(409, "Está jugando o arbitrando en una mesa. Desenlázalo apenas termine.");
    }
    // Las categorías de ahora: pudo entrar a la Plata después de enlazarse,
    // pero ahí la ficha sigue a la misma persona solo si su Oro se enlazó.
    const now = await presence(c, tournamentId, l.id_account);
    const silver = await c.query<{ id: string }>(
      `SELECT silver_category_id::text AS id FROM tournament_categories
        WHERE id_category = ANY($1::uuid[]) AND silver_category_id IS NOT NULL`,
      [l.category_ids]
    );
    const scope = new Set([...l.category_ids, ...silver.rows.map((x) => x.id)]);
    const cats = now.filter((x) => scope.has(x));
    if (!cats.length) throw new LinkError(409, "Esa cuenta ya no está en esas categorías: no hay nada que desenlazar.");
    const busy = new Set(await presence(c, tournamentId, l.id_walkin));
    if (cats.some((x) => busy.has(x))) {
      throw new LinkError(409, "La ficha sin cuenta volvió a estar en esa categoría: no se puede desenlazar.");
    }
    if (l.club_category_ids.length) {
      await c.query(`UPDATE enrollments SET club_override = NULL WHERE id_user = $1 AND id_category = ANY($2::uuid[])`, [
        l.id_account,
        l.club_category_ids,
      ]);
    }
    await move(c, tournamentId, l.id_account, l.id_walkin, cats);
    await c.query(`UPDATE account_links SET undone_at = NOW(), undone_by = $2 WHERE id_link = $1`, [linkId, by]);
    await takeGiftFrame(c, tournamentId, l.id_account);
    const names = await c.query<{ id_user: string; first_name: string | null; last_name: string | null }>(
      `SELECT id_user, first_name, last_name FROM users WHERE id_user = ANY($1::uuid[])`,
      [[l.id_walkin, l.id_account]]
    );
    const nm = (id: string) => fullName(names.rows.find((x) => x.id_user === id));
    await new ActivityLogRepository().record(tournamentId, by, "account_unlinked", `${nm(l.id_account)} → ${nm(l.id_walkin)}`, c);
  });
}
