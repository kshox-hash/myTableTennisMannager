import { createHash, randomBytes } from "crypto";
import jwt from "jsonwebtoken";
import DB from "../db/db_configuration";
import { sendMail } from "../core/mailer";
import { forgetPerson } from "../core/http/name_privacy";
import { BRAND, WEB_URL, callout, emailLayout, esc, p } from "../emails/layout";

// Permiso del apoderado para menores de 14 años (ver 120_guardian_consent.sql).
// La cuenta queda 'pending' y no puede entrar (auth_required_middleware) hasta
// que la madre, padre o apoderado acepte desde el enlace que le llega al correo.

export const GUARDIAN_AGE = 14;
const LINK_DAYS = 30;
const RESEND_WAIT_MS = 60_000;
const MAX_SENDS_PER_DAY = 5;

// Hasta 160 letras: la app no muestra mensajes más largos.
export const GUARDIAN_REQUIRED_MESSAGE =
  "Eres menor de 14 años: crea tu cuenta en www.myttm.cl con el correo de tu mamá, papá o apoderado.";
export const GUARDIAN_PENDING_MESSAGE =
  "Falta que tu mamá, papá o apoderado autorice tu cuenta desde el correo que le enviamos.";
export const GUARDIAN_SAME_EMAIL_MESSAGE = "El correo del apoderado debe ser distinto al de tu cuenta.";

export function needsGuardian(birthDate: string | Date | null | undefined, today = new Date()): boolean {
  if (!birthDate) return false;
  const iso = birthDate instanceof Date ? birthDate.toISOString() : birthDate;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  let age = today.getFullYear() - y;
  const month = today.getMonth() + 1;
  if (month < mo || (month === mo && today.getDate() < d)) age -= 1;
  return age < GUARDIAN_AGE;
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

// Pase corto para reenviar el correo o corregirlo sin haber iniciado sesión.
// No sirve como sesión: no lleva id_user.
function signTicket(id_user: string): string {
  return jwt.sign({ guardian_for: id_user }, process.env.JWT_SECRET!, { expiresIn: "1h" });
}
function readTicket(ticket: string): string | null {
  try {
    const data = jwt.verify(ticket, process.env.JWT_SECRET!, { algorithms: ["HS256"] }) as { guardian_for?: string };
    return data.guardian_for ?? null;
  } catch {
    return null;
  }
}

export type GuardianPending = { ticket: string; guardian_email: string | null };

/** Si la cuenta espera el permiso, lo que la web necesita para reenviarlo; si no, null. */
export async function pendingGuardian(id_user: string): Promise<GuardianPending | null> {
  const res = await DB.getPool().query<{ guardian_email: string | null }>(
    `SELECT g.guardian_email FROM users u LEFT JOIN guardian_consents g ON g.id_user = u.id_user
      WHERE u.id_user = $1 AND u.guardian_status = 'pending'`,
    [id_user]
  );
  const row = res.rows[0];
  return row ? { ticket: signTicket(id_user), guardian_email: row.guardian_email } : null;
}

/** Deja la cuenta en espera y manda el correo al apoderado. */
export async function requestGuardian(id_user: string, guardianEmail: string): Promise<GuardianPending> {
  const token = randomBytes(32).toString("hex");
  const client = await DB.getPool().connect();
  let name: string;
  try {
    await client.query("BEGIN");
    const u = await client.query<{ name: string }>(
      `UPDATE users SET guardian_status = 'pending' WHERE id_user = $1
       RETURNING TRIM(COALESCE(first_name, '') || ' ' || COALESCE(last_name, '')) AS name`,
      [id_user]
    );
    name = u.rows[0]?.name || "Un jugador";
    await client.query(
      `INSERT INTO guardian_consents (id_user, guardian_email, token_hash, expires_at)
       VALUES ($1, $2, $3, NOW() + make_interval(days => $4))
       ON CONFLICT (id_user) DO UPDATE SET
         guardian_email = EXCLUDED.guardian_email,
         token_hash = EXCLUDED.token_hash,
         expires_at = EXCLUDED.expires_at,
         approved_at = NULL,
         sent_count = CASE WHEN guardian_consents.last_sent_at < NOW() - INTERVAL '1 day'
                           THEN 1 ELSE guardian_consents.sent_count + 1 END,
         last_sent_at = NOW()`,
      [id_user, guardianEmail, hash(token), LINK_DAYS]
    );
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }

  const url = `${WEB_URL}/autorizar/${token}`;
  const html = emailLayout({
    preheader: `${name} quiere usar MYTTM y necesita tu permiso.`,
    eyebrow: "Permiso del apoderado",
    title: `${name} necesita tu permiso`,
    body:
      p(`${esc(name)} quiere crear una cuenta en MYTTM para jugar campeonatos de tenis de mesa y nos dio este correo como el de su madre, padre o apoderado.`) +
      p("Como tiene menos de 14 años, la cuenta no se puede usar hasta que la autorices.") +
      callout(`En el enlace ves qué datos usamos y eliges si autorizas o no. Si no autorizas, borramos sus datos.`),
    cta: { label: "Revisar y decidir", url },
    after: p(`El enlace dura ${LINK_DAYS} días. Si no conoces a esta persona, elige "No autorizo" o ignora este correo.`),
  }).replace(BRAND.footerNote, "Recibes este correo porque un jugador indicó esta dirección como la de su apoderado.");
  // Sin esperar: el registro no depende de lo que tarde el correo.
  void sendMail(
    guardianEmail,
    `${name} necesita tu permiso para usar MYTTM`,
    html,
    `${name} quiere usar MYTTM y tiene menos de 14 años. Revisa y decide aquí: ${url} (dura ${LINK_DAYS} días).`
  );
  return { ticket: signTicket(id_user), guardian_email: guardianEmail };
}

export type GuardianError = { status: number; message: string };

/** Reenviar el correo, o mandarlo a otra dirección si estaba mal escrita. */
export async function resendGuardian(ticket: string, email?: string): Promise<GuardianPending | GuardianError> {
  const id_user = readTicket(ticket);
  if (!id_user) return { status: 401, message: "Vuelve a iniciar sesión para reenviar el correo." };
  const res = await DB.getPool().query<{
    email: string;
    guardian_email: string | null;
    sent_count: number | null;
    last_sent_at: Date | null;
  }>(
    `SELECT u.email, g.guardian_email, g.sent_count, g.last_sent_at
       FROM users u LEFT JOIN guardian_consents g ON g.id_user = u.id_user
      WHERE u.id_user = $1 AND u.guardian_status = 'pending' AND u.deleted_at IS NULL`,
    [id_user]
  );
  const row = res.rows[0];
  if (!row) return { status: 409, message: "Tu cuenta ya no está en espera. Inicia sesión." };
  const target = email ?? row.guardian_email;
  if (!target) return { status: 400, message: "Escribe el correo de tu apoderado." };
  if (target === row.email.toLowerCase()) return { status: 400, message: GUARDIAN_SAME_EMAIL_MESSAGE };
  if (row.last_sent_at) {
    const since = Date.now() - new Date(row.last_sent_at).getTime();
    if (since < RESEND_WAIT_MS) return { status: 429, message: "Espera un minuto antes de reenviar el correo." };
    if ((row.sent_count ?? 0) >= MAX_SENDS_PER_DAY && since < 86_400_000) {
      return { status: 429, message: "Ya enviamos varios correos hoy. Inténtalo de nuevo mañana." };
    }
  }
  return requestGuardian(id_user, target);
}

type ConsentRow = { id_user: string; email: string; first_name: string | null; last_name: string | null };

/** La cuenta que espera la decisión de este enlace (null = vencido, usado o inventado). */
export async function findConsent(token: string): Promise<ConsentRow | null> {
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const res = await DB.getPool().query<ConsentRow>(
    `SELECT u.id_user, u.email, u.first_name, u.last_name
       FROM guardian_consents g JOIN users u ON u.id_user = g.id_user
      WHERE g.token_hash = $1 AND g.expires_at > NOW()
        AND u.guardian_status = 'pending' AND u.deleted_at IS NULL`,
    [hash(token)]
  );
  return res.rows[0] ?? null;
}

export async function approveConsent(row: ConsentRow, token: string, publicProfile = false): Promise<boolean> {
  // Las dos tablas en una sola orden: la constancia y el estado van juntos.
  const res = await DB.getPool().query(
    `WITH g AS (
       UPDATE guardian_consents SET approved_at = NOW(), token_hash = NULL
        WHERE token_hash = $1 RETURNING id_user
     )
     UPDATE users u SET guardian_status = 'approved', public_profile = $2 FROM g WHERE u.id_user = g.id_user`,
    [hash(token), publicProfile]
  );
  if (!res.rowCount) return false;
  forgetPerson();
  void sendMail(
    row.email,
    "Tu cuenta de MYTTM ya está autorizada",
    emailLayout({
      preheader: "Ya puedes entrar a MYTTM.",
      eyebrow: "Cuenta autorizada",
      title: "Ya puedes entrar",
      body: p("Tu apoderado autorizó tu cuenta. Inicia sesión y busca tu próximo campeonato."),
      cta: { label: "Iniciar sesión", url: `${WEB_URL}/login` },
    }),
    `Tu apoderado autorizó tu cuenta de MYTTM. Ya puedes entrar: ${WEB_URL}/login`
  );
  return true;
}
