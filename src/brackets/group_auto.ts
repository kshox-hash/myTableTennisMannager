import DB from "../db/db_configuration";
import { TablesRepository } from "../tournament/tables/tables_repository";
import { notifyRefereeAssigned } from "./referee";

/**
 * Árbitro (y mesa, opcional) de un grupo completo.
 *
 * La mesa de control elige una vez el árbitro del grupo (y, si quiere, una
 * mesa fija). Desde ahí el grupo avanza solo, en el orden de la papeleta
 * (match_number): el partido que toca queda con ese árbitro (su tablet lo
 * abre sola) y, con mesa del grupo, entra solo a esa mesa. Al cargarse el
 * resultado se pasa al siguiente. Un partido "para después" (no se presentó
 * un jugador) se juega al final del grupo.
 *
 * Nada de esto es obligatorio: la mesa de control puede seguir cambiando el
 * árbitro o la mesa de un partido suelto a mano.
 */

const pool = () => DB.getPool();
const tables = () => new TablesRepository(pool());

type GroupAuto = { id_group: string; id_tournament: string; auto_referee_id: string | null; auto_table: number | null; owner: string };
type PendingMatch = { id_match: string; player1_id: string; player2_id: string; table_number: number | null; referee_id: string | null };

async function loadGroup(groupId: string): Promise<GroupAuto | null> {
  const r = await pool().query<GroupAuto>(
    `SELECT cg.id_group, cg.id_tournament, cg.auto_referee_id, cg.auto_table, t.created_by AS owner
       FROM category_groups cg JOIN tournaments t ON t.id_tournament = cg.id_tournament
      WHERE cg.id_group = $1`,
    [groupId]
  );
  return r.rows[0] ?? null;
}

/** Partidos del grupo por jugar, en el orden de la papeleta (los "para después" al final). */
async function pendingMatches(groupId: string): Promise<PendingMatch[]> {
  const r = await pool().query<PendingMatch>(
    `SELECT id_match, player1_id, player2_id, table_number, referee_id
       FROM group_matches
      WHERE id_group = $1 AND status = 'scheduled'
        AND player1_id IS NOT NULL AND player2_id IS NOT NULL
      ORDER BY deferred_at ASC NULLS FIRST, match_number ASC`,
    [groupId]
  );
  return r.rows;
}

/**
 * Pone en marcha el partido que toca del grupo (si tiene árbitro o mesa del
 * grupo). No hace nada si ya hay uno de este grupo en juego. Devuelve el
 * partido que quedó en marcha (o null).
 */
export async function advanceGroupAuto(groupId: string, skipMatchId?: string): Promise<string | null> {
  try {
    const g = await loadGroup(groupId);
    if (!g || (!g.auto_referee_id && g.auto_table == null)) return null;
    // Recién dejado "para después": no vuelve de inmediato (vuelve con el
    // próximo resultado, cuando ya no quede otro).
    const pending = (await pendingMatches(groupId)).filter((m) => m.id_match !== skipMatchId);
    if (pending.length === 0) return null;

    // Ya hay uno de este grupo en una mesa: se sigue con ese.
    const live = pending.find((m) => m.table_number != null);
    let chosen: PendingMatch | null = live ?? null;

    if (!chosen && g.auto_table != null) {
      // Con mesa del grupo: el primero (en orden) que pueda entrar a la mesa
      // (si un jugador está jugando en otra mesa, se prueba con el siguiente).
      for (const m of pending) {
        try {
          await tables().assignTable(m.id_match, "group", g.auto_table, g.owner, { scheduled: true });
          chosen = m;
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : "";
          if (msg === "TABLE_ALREADY_OCCUPIED") break; // la mesa la tiene otro partido: se espera
          if (msg === "PLAYER_ALREADY_PLAYING" || msg === "REFEREE_BUSY") continue;
          throw err;
        }
      }
    }
    if (!chosen && g.auto_table == null) chosen = pending[0];
    if (!chosen) return null;

    if (g.auto_referee_id) {
      // Solo el partido en marcha queda con el árbitro del grupo (así su
      // tablet abre ese y no otro); los demás del grupo que lo tenían, sin.
      await pool().query(
        `UPDATE group_matches SET referee_id = NULL
          WHERE id_group = $1 AND status = 'scheduled' AND referee_id = $2 AND id_match <> $3`,
        [groupId, g.auto_referee_id, chosen.id_match]
      );
      if (chosen.referee_id !== g.auto_referee_id) {
        await pool().query(`UPDATE group_matches SET referee_id = $2 WHERE id_match = $1`, [chosen.id_match, g.auto_referee_id]);
        await notifyRefereeAssigned("group", chosen.id_match, g.auto_referee_id);
      }
    }
    return chosen.id_match;
  } catch (err) {
    console.error("[advanceGroupAuto]", err);
    return null;
  }
}

/** La mesa de control elige (o quita) el árbitro y la mesa del grupo. */
export async function setGroupAuto(
  groupId: string,
  refereeId: string | null,
  table: number | null
): Promise<{ ok: true } | { ok: false; message: string }> {
  const before = await loadGroup(groupId);
  if (!before) return { ok: false, message: "Grupo no encontrado" };
  // Un árbitro por mesa: el mismo árbitro (o la misma mesa) no puede estar en
  // dos grupos que aún tienen partidos por jugar. Al terminar un grupo quedan libres.
  const busy = await pool().query<{ kind: "referee" | "table"; group_name: string; category: string; ref_name: string | null }>(
    `SELECT CASE WHEN $3::uuid IS NOT NULL AND cg.auto_referee_id = $3::uuid THEN 'referee' ELSE 'table' END AS kind,
            cg.group_name,
            TRIM(tc.category_type || ' ' || COALESCE(tc.category_range, '')) AS category,
            NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), '') AS ref_name
       FROM category_groups cg
       JOIN tournament_categories tc ON tc.id_category = cg.id_category
       LEFT JOIN users u ON u.id_user = $3::uuid
      WHERE cg.id_tournament = $1 AND cg.id_group <> $2
        AND (($3::uuid IS NOT NULL AND cg.auto_referee_id = $3::uuid) OR ($4::int IS NOT NULL AND cg.auto_table = $4::int))
        AND EXISTS (SELECT 1 FROM group_matches x WHERE x.id_group = cg.id_group AND x.status = 'scheduled')
      ORDER BY 1
      LIMIT 1`,
    [before.id_tournament, groupId, refereeId, table]
  );
  const b = busy.rows[0];
  if (b) {
    const where = `el Grupo ${b.group_name.replace(/^GR-?/i, "")} (${b.category})`;
    return {
      ok: false,
      message: b.kind === "referee"
        ? `${b.ref_name ?? "Ese árbitro"} ya arbitra ${where}. Un árbitro por mesa: quítalo de ese grupo primero.`
        : `La mesa ${table} ya es del ${where.slice(3)}. Elige otra mesa.`,
    };
  }
  await pool().query(`UPDATE category_groups SET auto_referee_id = $2, auto_table = $3 WHERE id_group = $1`, [groupId, refereeId, table]);
  // Si cambió o se quitó el árbitro del grupo, el anterior deja los partidos
  // pendientes de este grupo (los jugados quedan como estaban).
  if (before?.auto_referee_id && before.auto_referee_id !== refereeId) {
    await pool().query(
      `UPDATE group_matches SET referee_id = NULL WHERE id_group = $1 AND status = 'scheduled' AND referee_id = $2`,
      [groupId, before.auto_referee_id]
    );
  }
  await advanceGroupAuto(groupId);
  return { ok: true };
}

/**
 * "Jugar después": el árbitro deja el partido para el final del grupo (no se
 * presentó un jugador). Se libera la mesa y se pasa al siguiente.
 */
export async function deferGroupMatch(matchId: string): Promise<{ groupId: string } | null> {
  const r = await pool().query<{ id_group: string }>(
    `UPDATE group_matches SET deferred_at = NOW(), table_number = NULL, referee_id = NULL
      WHERE id_match = $1 AND status = 'scheduled'
      RETURNING id_group`,
    [matchId]
  );
  const groupId = r.rows[0]?.id_group;
  if (!groupId) return null;
  await advanceGroupAuto(groupId, matchId);
  return { groupId };
}

/**
 * Tras cualquier resultado de grupo: además del grupo propio, los otros
 * grupos con árbitro o mesa propia que estaban esperando (un jugador suyo
 * estaba en otra mesa) pueden seguir.
 */
export async function advanceTournamentAutoGroups(tournamentId: string, firstGroupId?: string): Promise<void> {
  if (firstGroupId) await advanceGroupAuto(firstGroupId);
  const r = await pool().query<{ id_group: string }>(
    `SELECT id_group FROM category_groups
      WHERE id_tournament = $1 AND (auto_referee_id IS NOT NULL OR auto_table IS NOT NULL)
      ORDER BY sort_order`,
    [tournamentId]
  );
  for (const g of r.rows) if (g.id_group !== firstGroupId) await advanceGroupAuto(g.id_group);
}

/**
 * Grupos que ve el árbitro: los que arbitra completos (árbitro del grupo) y,
 * si viene un partido suyo, el grupo de ese partido. Cada uno con todos sus
 * partidos en el orden de juego (como la papeleta).
 */
export async function refereeGroups(idUser: string, matchId?: string) {
  const g = await pool().query<{ id_group: string; group_name: string; category: string; auto_table: number | null; is_auto: boolean }>(
    `SELECT cg.id_group, cg.group_name, cg.auto_table,
            TRIM(tc.category_type || ' ' || COALESCE(tc.category_range, '')) AS category,
            (cg.auto_referee_id = $1) AS is_auto
       FROM category_groups cg
       JOIN tournament_categories tc ON tc.id_category = cg.id_category
       JOIN tournaments t ON t.id_tournament = cg.id_tournament
      WHERE t.status <> 'cancelled'
        AND (cg.auto_referee_id = $1
             OR cg.id_group IN (SELECT id_group FROM group_matches WHERE id_match = $2::uuid AND referee_id = $1))
        AND EXISTS (SELECT 1 FROM group_matches x WHERE x.id_group = cg.id_group AND x.status = 'scheduled')
      ORDER BY cg.sort_order`,
    [idUser, matchId ?? null]
  );
  if (g.rows.length === 0) return [];
  const m = await pool().query(
    `SELECT gm.id_group, gm.id_match, gm.match_number, gm.status, gm.winner_id,
            gm.sets_player1, gm.sets_player2, gm.table_number, gm.deferred_at,
            gm.player1_id, gm.player2_id, (gm.referee_id = $2) AS is_mine,
            COALESCE(NULLIF(TRIM(u1.first_name || ' ' || u1.last_name), ''), 'Jugador sin nombre') AS player1_name,
            COALESCE(NULLIF(TRIM(u2.first_name || ' ' || u2.last_name), ''), 'Jugador sin nombre') AS player2_name
       FROM group_matches gm
       LEFT JOIN users u1 ON u1.id_user = gm.player1_id
       LEFT JOIN users u2 ON u2.id_user = gm.player2_id
      WHERE gm.id_group = ANY($1::uuid[])
      ORDER BY gm.deferred_at ASC NULLS FIRST, gm.match_number`,
    [g.rows.map((r) => r.id_group), idUser]
  );
  // Integrantes (para la presentación del grupo): nombre, foto y club.
  const mem = await pool().query(
    `SELECT gm.id_group, u.id_user, u.avatar_url, cl.name AS club_name,
            COALESCE(NULLIF(TRIM(u.first_name || ' ' || u.last_name), ''), 'Jugador sin nombre') AS name
       FROM group_members gm
       JOIN users u ON u.id_user = gm.id_user
       LEFT JOIN clubs cl ON cl.id_club = u.id_club
      WHERE gm.id_group = ANY($1::uuid[])
      ORDER BY gm.seed NULLS LAST, u.first_name`,
    [g.rows.map((r) => r.id_group)]
  );
  return g.rows.map((r) => ({
    ...r,
    matches: m.rows.filter((x) => x.id_group === r.id_group),
    members: mem.rows.filter((x) => x.id_group === r.id_group),
  }));
}
