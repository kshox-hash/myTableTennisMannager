import DB from "../db/db_configuration";
import { NotificationsRepository } from "../notifications/notifications_repository";

// Regalos que manda el superadmin (migración 108): un marco de avatar que el
// jugador recibe en una caja y, al abrirla, queda en "Mis marcos".

/** Marcos que se pueden regalar (los ids de avatarFrames.tsx en la web). */
export const GIFT_FRAMES = [
  "cordillera",
  "gran_amistoso",
  "myttm_paletas",
  "myttm2",
  "diamante_fino",
  "laurel_dorado",
  "cordillera_condor",
  "neon_rosa",
  "diamante",
  "dragon",
  "gato",
  "gata",
  "gatita",
  "gatita_colgada",
  "bulldog",
  "quiltro",
  "pastor",
  "zorro",
  // Premio de campeón (Copa Oro y Copa Plata): se regalan, no se venden.
  "campeon_oro",
  "campeon_plata",
] as const;

export type PendingGift = { id_gift: string; frame: string };
export type SentGift = PendingGift & {
  id_user: string;
  name: string | null;
  email: string;
  created_at: string;
  opened_at: string | null;
};

export async function getPendingGifts(idUser: string): Promise<PendingGift[]> {
  const r = await DB.getPool().query<PendingGift>(
    `SELECT id_gift, frame FROM user_gifts WHERE id_user = $1 AND opened_at IS NULL ORDER BY created_at LIMIT 20`,
    [idUser]
  );
  return r.rows;
}

/** Abre la caja: el marco queda ganado, sin ponérselo. Se puede repetir (si la
 *  respuesta se perdió) sin duplicar nada. null si no es suyo o no existe. */
export async function openGift(idUser: string, idGift: string): Promise<{ frame: string } | null> {
  const r = await DB.getPool().query<{ frame: string }>(
    `WITH g AS (
       UPDATE user_gifts SET opened_at = COALESCE(opened_at, now())
        WHERE id_gift = $2 AND id_user = $1 RETURNING frame
     ), u AS (
       UPDATE users SET avatar_frames_owned = array_append(avatar_frames_owned, g.frame)
         FROM g WHERE id_user = $1 AND NOT (g.frame = ANY(avatar_frames_owned))
     )
     SELECT frame FROM g`,
    [idUser, idGift]
  );
  return r.rows[0] ?? null;
}

export async function listSentGifts(): Promise<SentGift[]> {
  const r = await DB.getPool().query<SentGift>(
    `SELECT g.id_gift, g.frame, g.id_user, g.created_at, g.opened_at, u.email,
            NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '') AS name
       FROM user_gifts g JOIN users u ON u.id_user = g.id_user
      ORDER BY g.created_at DESC LIMIT 100`
  );
  return r.rows;
}

/** false si esa cuenta no existe (o es una pareja de dobles, que no entra). */
export async function sendGift(idUser: string, frame: string, sentBy: string): Promise<boolean> {
  const r = await DB.getPool().query(
    `INSERT INTO user_gifts (id_user, frame, sent_by)
     SELECT id_user, $2, $3 FROM users WHERE id_user = $1 AND deleted_at IS NULL AND NOT is_team`,
    [idUser, frame, sentBy]
  );
  if (!r.rowCount) return false;
  // Aparte: si el aviso falla, el regalo igual queda y sale al entrar.
  await new NotificationsRepository()
    .create({ idUser, type: "gift_received", title: "¡Tienes un regalo!", message: "Entra a MyTTM para abrirlo." })
    .catch((err: unknown) => console.error("[regalos] no se pudo avisar:", err));
  return true;
}

/** Anula uno que todavía no abre (y su aviso, si no le queda otro por abrir). */
export async function cancelGift(idGift: string): Promise<boolean> {
  const pool = DB.getPool();
  const r = await pool.query<{ id_user: string }>(
    `DELETE FROM user_gifts WHERE id_gift = $1 AND opened_at IS NULL RETURNING id_user`,
    [idGift]
  );
  if (!r.rows[0]) return false;
  await pool.query(
    `DELETE FROM notifications WHERE id_user = $1 AND type = 'gift_received' AND NOT is_read
        AND NOT EXISTS (SELECT 1 FROM user_gifts WHERE id_user = $1 AND opened_at IS NULL)`,
    [r.rows[0].id_user]
  );
  return true;
}
