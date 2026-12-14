import type { PoolClient } from "pg";
import DB from "../db/db_configuration";
import { GIFT_FRAMES } from "./gifts_repository";

// Paletitas (migración 109): cada partido terminado da unas cuantas y se
// canjean por marcos premium. El saldo se calcula siempre (partidos + dadas por el superadmin - canjes).

/** Marcos que pueden ir a la tienda: los premium que no son libres. */
export const SHOP_FRAMES = GIFT_FRAMES.filter((f) => f !== "myttm_paletas" && f !== "gran_amistoso");

export type Wallet = { balance: number; matches: number; per_match: number; only_wins: boolean };
export type ShopItem = { frame: string; price: number; for_sale: boolean };

/** Cuentan los partidos jugados de verdad (no los W.O. ni los pases libres) de
 *  campeonatos que no son de prueba; en dobles, a los dos de la pareja. */
async function wallet(idUser: string, c: Pick<PoolClient, "query"> = DB.getPool()): Promise<Wallet> {
  const r = await c.query<{ matches: number; per_match: number; only_wins: boolean; given: number; spent: number }>(
    `WITH cfg AS (SELECT per_match, only_wins, starts_at FROM paletitas_config),
     me AS (
       SELECT $1::uuid AS id
       UNION ALL SELECT id_user FROM doubles_teams WHERE id_player_1 = $1 OR id_player_2 = $1
     ),
     m AS (
       SELECT g.id_tournament, g.winner_id FROM group_matches g, cfg
        WHERE (g.player1_id IN (SELECT id FROM me) OR g.player2_id IN (SELECT id FROM me))
          AND g.status = 'played' AND g.played_at >= cfg.starts_at
       UNION ALL
       SELECT b.id_tournament, b.winner_id FROM bracket_matches b, cfg
        WHERE (b.player1_id IN (SELECT id FROM me) OR b.player2_id IN (SELECT id FROM me))
          AND b.status = 'played' AND NOT b.is_bye AND b.played_at >= cfg.starts_at
     )
     SELECT cfg.per_match, cfg.only_wins,
            (SELECT COUNT(*)::int FROM m JOIN tournaments t ON t.id_tournament = m.id_tournament
              WHERE NOT t.is_demo AND t.status <> 'cancelled'
                AND (NOT cfg.only_wins OR m.winner_id IN (SELECT id FROM me))) AS matches,
            (SELECT COALESCE(SUM(amount), 0)::int FROM paletitas_grants WHERE id_user = $1) AS given,
            (SELECT COALESCE(SUM(price), 0)::int FROM frame_purchases WHERE id_user = $1) AS spent
       FROM cfg`,
    [idUser]
  );
  const w = r.rows[0] ?? { matches: 0, per_match: 0, only_wins: false, given: 0, spent: 0 };
  // Nunca negativo: puede quedar así si se borra un partido ya canjeado.
  return { balance: Math.max(0, w.matches * w.per_match + w.given - w.spent), matches: w.matches, per_match: w.per_match, only_wins: w.only_wins };
}

export async function getPaletitas(idUser: string) {
  const [w, shop] = await Promise.all([
    wallet(idUser),
    DB.getPool().query<{ frame: string; price: number }>(`SELECT frame, price FROM frame_shop WHERE for_sale ORDER BY price, frame`),
  ]);
  return { ...w, shop: shop.rows };
}

export type BuyError = "NOT_FOR_SALE" | "ALREADY_OWNED" | "NOT_ENOUGH";

/** Canjea un marco. La fila del jugador queda tomada mientras tanto: dos toques
 *  a la vez no gastan dos veces el mismo saldo. */
export async function buyFrame(idUser: string, frame: string): Promise<{ ok: true; balance: number } | { ok: false; error: BuyError }> {
  const c = await DB.getPool().connect();
  try {
    await c.query("BEGIN");
    const fail = async (error: BuyError) => {
      await c.query("ROLLBACK");
      return { ok: false as const, error };
    };
    const u = await c.query<{ owned: boolean }>(`SELECT $2 = ANY(avatar_frames_owned) AS owned FROM users WHERE id_user = $1 FOR UPDATE`, [idUser, frame]);
    if (u.rows[0]?.owned) return await fail("ALREADY_OWNED");
    const s = await c.query<{ price: number }>(`SELECT price FROM frame_shop WHERE frame = $1 AND for_sale`, [frame]);
    if (!u.rows[0] || !s.rows[0]) return await fail("NOT_FOR_SALE");
    const { price } = s.rows[0];
    const { balance } = await wallet(idUser, c);
    if (balance < price) return await fail("NOT_ENOUGH");
    await c.query(`INSERT INTO frame_purchases (id_user, frame, price) VALUES ($1, $2, $3)`, [idUser, frame, price]);
    await c.query(`UPDATE users SET avatar_frames_owned = array_append(avatar_frames_owned, $2) WHERE id_user = $1`, [idUser, frame]);
    await c.query("COMMIT");
    return { ok: true, balance: balance - price };
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/** Todos los que pueden venderse, estén o no en la tienda, y cuántos se canjearon. */
export async function listShop(): Promise<(ShopItem & { sold: number })[]> {
  const r = await DB.getPool().query<ShopItem & { sold: number }>(
    `SELECT f.frame, COALESCE(s.price, 15) AS price, COALESCE(s.for_sale, FALSE) AS for_sale,
            (SELECT COUNT(*)::int FROM frame_purchases p WHERE p.frame = f.frame) AS sold
       FROM unnest($1::text[]) WITH ORDINALITY AS f(frame, n) LEFT JOIN frame_shop s ON s.frame = f.frame
      ORDER BY f.n`,
    [SHOP_FRAMES]
  );
  return r.rows;
}

export async function setShopItem(item: ShopItem): Promise<void> {
  await DB.getPool().query(
    `INSERT INTO frame_shop (frame, price, for_sale) VALUES ($1, $2, $3)
     ON CONFLICT (frame) DO UPDATE SET price = EXCLUDED.price, for_sale = EXCLUDED.for_sale`,
    [item.frame, item.price, item.for_sale]
  );
}

export type Grant = { id_grant: string; amount: number; id_user: string; name: string | null; email: string; created_at: Date };

/** Las últimas paletitas que dio el superadmin. */
export async function listGrants(): Promise<Grant[]> {
  const r = await DB.getPool().query<Grant>(
    `SELECT g.id_grant, g.amount, g.id_user, g.created_at, u.email,
            NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '') AS name
       FROM paletitas_grants g JOIN users u ON u.id_user = g.id_user
      ORDER BY g.created_at DESC LIMIT 50`
  );
  return r.rows;
}

/** Da paletitas y devuelve el saldo que queda, o null si la cuenta no existe. */
export async function givePaletitas(idUser: string, amount: number, givenBy: string): Promise<number | null> {
  const r = await DB.getPool().query(
    `INSERT INTO paletitas_grants (id_user, amount, given_by)
     SELECT id_user, $2, $3 FROM users WHERE id_user = $1 AND deleted_at IS NULL AND NOT is_team`,
    [idUser, amount, givenBy]
  );
  return r.rowCount ? (await wallet(idUser)).balance : null;
}

/** Las quita. Si ya las gastó conserva el marco y su saldo queda en deuda hasta
 *  cubrirla jugando (se muestra 0). */
export async function removeGrant(id: string): Promise<boolean> {
  return !!(await DB.getPool().query(`DELETE FROM paletitas_grants WHERE id_grant = $1`, [id])).rowCount;
}
