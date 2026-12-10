import DB from "../../db/db_configuration";
import { NotificationsRepository } from "../../notifications/notifications_repository";
import { LinkError, linkAccount, planLink, type LinkPlan } from "./account_link";

/**
 * Solicitudes para enlazar a un "Sin cuenta". La mesa pone el correo y la
 * cuenta de ese correo recibe el aviso; recién cuando ESA cuenta acepta se
 * enlaza. El organizador no puede aceptar por otro.
 */

/** Veces que se le puede pedir lo mismo a una cuenta (que no sirva para molestar). */
const MAX_PER_ACCOUNT = 5;

const NAME = (a: string) => `TRIM(COALESCE(${a}.first_name, '') || ' ' || COALESCE(${a}.last_name, ''))`;

export async function requestLink(tournamentId: string, walkinId: string, accountId: string, email: string, by: string): Promise<LinkPlan> {
  const pool = DB.getPool();
  // Que esté en mesa no impide pedirlo: se revisa al aceptar.
  const plan = await planLink(pool, tournamentId, walkinId, email, { checkBusy: false });
  if (plan.account.id_user !== accountId) throw new LinkError(409, "La cuenta cambió. Vuelve a buscar el correo.");

  const c = await pool.connect();
  let tournament = "";
  try {
    await c.query("BEGIN");
    // Una a la vez por ficha (doble clic, dos mesas).
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`linkreq:${tournamentId}:${walkinId}`]);
    const prev = await c.query<{ id_account: string; status: string }>(
      `SELECT id_account, status FROM account_link_requests WHERE id_tournament = $1 AND id_walkin = $2`,
      [tournamentId, walkinId]
    );
    if (prev.rows.some((r) => r.status === "pending" && r.id_account === accountId)) {
      throw new LinkError(409, "Ya le enviaste la solicitud. Falta que la acepte.");
    }
    if (prev.rows.filter((r) => r.id_account === accountId).length >= MAX_PER_ACCOUNT) {
      throw new LinkError(409, "Ya se le envió muchas veces a esa cuenta.");
    }
    // Se corrigió el correo: la anterior ya no vale.
    await c.query(
      `UPDATE account_link_requests SET status = 'cancelled', decided_at = NOW()
        WHERE id_tournament = $1 AND id_walkin = $2 AND status = 'pending'`,
      [tournamentId, walkinId]
    );
    await c.query(
      `INSERT INTO account_link_requests (id_tournament, id_walkin, id_account, requested_by) VALUES ($1, $2, $3, $4)`,
      [tournamentId, walkinId, accountId, by]
    );
    tournament = (await c.query<{ n: string }>(`SELECT tournament_name AS n FROM tournaments WHERE id_tournament = $1`, [tournamentId])).rows[0]?.n ?? "";
    await c.query("COMMIT");
  } catch (err) {
    await c.query("ROLLBACK");
    throw err;
  } finally {
    c.release();
  }
  // Sin categoría: todavía no juega en ninguna con esta cuenta.
  await new NotificationsRepository()
    .create({
      idUser: accountId,
      type: "account_link_request",
      title: "Confirma que eres tú",
      message: `La mesa de "${tournament}" quiere enlazar a ${plan.walkin.name} con tu cuenta. Ábrela en la app o en myttm.cl para aceptar.`,
      idTournament: tournamentId,
    })
    .catch((err: unknown) => console.error("[link] no se pudo avisar:", err));
  return plan;
}

/** Para la mesa: lo pendiente, y lo rechazado si fue lo último que pasó con esa ficha. */
export async function listRequests(tournamentId: string) {
  const r = await DB.getPool().query(
    `SELECT * FROM (
       SELECT DISTINCT ON (r.id_walkin) r.id_request::text, r.id_walkin, r.status, a.email, ${NAME("a")} AS account_name
         FROM account_link_requests r JOIN users a ON a.id_user = r.id_account
        WHERE r.id_tournament = $1 ORDER BY r.id_walkin, r.id_request DESC) x
      WHERE status IN ('pending', 'rejected')`,
    [tournamentId]
  );
  return r.rows;
}

export async function cancelRequest(tournamentId: string, requestId: string): Promise<void> {
  const r = await DB.getPool().query(
    `UPDATE account_link_requests SET status = 'cancelled', decided_at = NOW()
      WHERE id_request = $1 AND id_tournament = $2 AND status = 'pending'`,
    [requestId, tournamentId]
  );
  if (!r.rowCount) throw new LinkError(409, "Esa solicitud ya fue respondida. Recarga la página.");
}

/** Para el jugador: lo que tiene por responder. */
export async function myRequests(userId: string) {
  const r = await DB.getPool().query(
    `SELECT r.id_request::text, t.tournament_name, ${NAME("w")} AS walkin_name,
            c.name AS club_name, r.id_tournament,
            (SELECT array_agg(DISTINCT TRIM(tc.category_type || ' ' || COALESCE(tc.category_range, '')))
               FROM enrollments e JOIN tournament_categories tc ON tc.id_category = e.id_category
              WHERE e.id_user = r.id_walkin AND e.id_tournament = r.id_tournament AND e.status = 'active') AS categories
       FROM account_link_requests r
       JOIN tournaments t ON t.id_tournament = r.id_tournament
       JOIN users w ON w.id_user = r.id_walkin
       LEFT JOIN clubs c ON c.id_club = w.id_club
      WHERE r.id_account = $1 AND r.status = 'pending' AND t.status <> 'cancelled'
      ORDER BY r.id_request`,
    [userId]
  );
  return r.rows;
}

/** Cómo quedó, y si ya se había respondido antes (p. ej. en otro dispositivo). */
export type LinkAnswer = { status: "accepted" | "rejected"; already: boolean; gift_frame?: string | null };

export async function respondRequest(userId: string, requestId: string, accept: boolean): Promise<LinkAnswer> {
  const pool = DB.getPool();
  // Solo la cuenta a la que se le pidió.
  const read = async () =>
    (
      await pool.query<{ id_tournament: string; id_walkin: string; requested_by: string; email: string; status: string }>(
        `SELECT r.id_tournament, r.id_walkin, r.requested_by, r.status, u.email
           FROM account_link_requests r JOIN users u ON u.id_user = r.id_account
          WHERE r.id_request = $1 AND r.id_account = $2`,
        [requestId, userId]
      )
    ).rows[0];
  // Vale la primera respuesta: la segunda solo se entera de cómo quedó.
  const settled = (status: string | undefined): LinkAnswer => {
    if (status === "accepted" || status === "rejected") return { status, already: true };
    if (status === "cancelled") throw new LinkError(409, "La mesa canceló esta solicitud.");
    throw new LinkError(404, "Esta solicitud ya no está disponible.");
  };

  const r = await read();
  if (r?.status !== "pending") return settled(r?.status);
  if (!accept) {
    const u = await pool.query(
      `UPDATE account_link_requests SET status = 'rejected', decided_at = NOW() WHERE id_request = $1 AND status = 'pending'`,
      [requestId]
    );
    return u.rowCount ? { status: "rejected", already: false } : settled((await read())?.status);
  }
  let gift_frame: string | null = null;
  try {
    // Se marca aceptada en la MISMA transacción del enlace: si algo lo impide
    // (p. ej. está en una mesa), la solicitud sigue pendiente para reintentar.
    const plan = await linkAccount(r.id_tournament, r.id_walkin, userId, r.email, r.requested_by, async (c) => {
      const u = await c.query(
        `UPDATE account_link_requests SET status = 'accepted', decided_at = NOW()
          WHERE id_request = $1 AND id_account = $2 AND status = 'pending'`,
        [requestId, userId]
      );
      if (!u.rowCount) throw new LinkError(409, "Esta solicitud ya no está disponible.");
    });
    gift_frame = plan.gift_frame ?? null;
  } catch (err) {
    // Otro dispositivo respondió mientras tanto (aquí no se cambió nada).
    const now = err instanceof LinkError ? (await read())?.status : "pending";
    if (now === "pending") throw err;
    return settled(now);
  }
  return { status: "accepted", already: false, gift_frame };
}
