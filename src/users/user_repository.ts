import type { Pool } from "pg";
import { randomUUID } from "crypto";
import DB from "../db/db_configuration";
import type { UserProfileDB, PlayerStatsDB, UserSearchRow, UserLookupRow, PlayerFindRow } from "./dto/user_dto";
import type { UpdateProfileDTO } from "./schema/user_schema";
import { hashPassword } from "../bcrypt/bcrypt";
import { ROLE_IDS } from "../core/constants/roles";

// Texto para buscar sin distinguir mayúsculas, tildes ni espacios de más
// (sin la extensión unaccent: translate cubre las letras del español).
const FOLD_FROM = "áéíóúüàèìòùâêîôûñç";
const FOLD_TO = "aeiouuaeiouaeiounc";
const foldSql = (expr: string) => `translate(lower(regexp_replace(${expr}, '\\s+', ' ', 'g')), '${FOLD_FROM}', '${FOLD_TO}')`;
const foldText = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\s+/g, " ")
    .trim();

export class UserRepository {
  private pool: Pool;

  constructor(pool?: Pool) {
    this.pool = pool ?? DB.getPool();
  }

  // Solo empareja clubes viejos SIN dueño (texto libre de antes del sistema
  // de solicitudes — ver clubs_repository.ts). Antes buscaba por nombre
  // contra CUALQUIER club, incluidos los que un admin ya creó y cura con
  // aprobación manual — con esto (usado por updateProfile Y
  // createQuickPlayer) un jugador o un admin dando de alta un walk-in
  // podían "entrar" directo a un club real solo escribiendo su nombre
  // exacto, sin pasar por la solicitud que el dueño tiene que aceptar. Un
  // club con dueño solo se entra vía ClubsRepository.decide() (solicitud
  // aprobada). Ya no crea clubes: el catálogo lo controla MyTTM.
  private async findLegacyClub(clubName: string): Promise<string | null> {
    const existing = await this.pool.query<{ id_club: string }>(
      `SELECT id_club FROM clubs WHERE LOWER(name) = LOWER($1) AND created_by IS NULL AND NOT is_listed LIMIT 1`,
      [clubName]
    );
    return existing.rows[0]?.id_club ?? null;
  }

  async guardianInfo(id_user: string) {
    const res = await this.pool.query<{ email: string; role: string; birth_date: string | null; guardian_status: string | null; public_profile: boolean }>(
      `SELECT u.email, r.name AS role, TO_CHAR(u.birth_date, 'YYYY-MM-DD') AS birth_date, u.guardian_status, u.public_profile
         FROM users u JOIN roles r ON r.id_role = u.id_role WHERE u.id_user = $1`,
      [id_user]
    );
    return res.rows[0] ?? null;
  }

  async updateProfile(id_user: string, input: UpdateProfileDTO): Promise<UserProfileDB | null> {
    let idClub: string | null | undefined = undefined;
    if (input.club_name === null) {
      idClub = null;
    } else if (input.club_name !== undefined) {
      idClub = await this.findLegacyClub(input.club_name);
    }

    await this.pool.query(
      `UPDATE users SET
         first_name             = COALESCE($1, first_name),
         last_name              = COALESCE($2, last_name),
         gender                 = COALESCE($3, gender),
         id_club                = CASE WHEN $4 THEN $5 ELSE id_club END,
         birth_date              = COALESCE($6, birth_date),
         country                = COALESCE($7, country),
         category               = COALESCE($8, category),
         dominant_hand          = COALESCE($9, dominant_hand),
         public_ranking_enabled = COALESCE($10, public_ranking_enabled),
         organizer_first_name   = CASE WHEN $12 THEN $13 ELSE organizer_first_name END,
         organizer_last_name    = CASE WHEN $14 THEN $15 ELSE organizer_last_name END,
         region                 = CASE WHEN $16 THEN $17 ELSE region END,
         doc_color_primary      = CASE WHEN $18 THEN $19 ELSE doc_color_primary END,
         doc_color_accent       = CASE WHEN $20 THEN $21 ELSE doc_color_accent END,
         forehand_rubber        = CASE WHEN $22 THEN $23 ELSE forehand_rubber END,
         backhand_rubber        = CASE WHEN $24 THEN $25 ELSE backhand_rubber END,
         public_profile         = COALESCE($26, public_profile)
       WHERE id_user = $11`,
      [
        input.first_name ?? null,
        input.last_name ?? null,
        input.gender ?? null,
        idClub !== undefined,
        idClub ?? null,
        input.birth_date ?? null,
        input.country ?? null,
        input.category ?? null,
        input.dominant_hand ?? null,
        input.public_ranking_enabled ?? null,
        id_user,
        input.organizer_first_name !== undefined, input.organizer_first_name ?? null,
        input.organizer_last_name !== undefined, input.organizer_last_name ?? null,
        input.region !== undefined, input.region ?? null,
        input.doc_color_primary !== undefined, input.doc_color_primary ?? null,
        input.doc_color_accent !== undefined, input.doc_color_accent ?? null,
        input.forehand_rubber !== undefined, input.forehand_rubber ?? null,
        input.backhand_rubber !== undefined, input.backhand_rubber ?? null,
        input.public_profile ?? null,
      ]
    );

    return this.findById(id_user);
  }

  // Foto de perfil (avatar) — su propia ruta, no pasa por updateProfile.
  // `url` null borra la foto.
  async setAvatarUrl(id_user: string, url: string | null): Promise<UserProfileDB | null> {
    await this.pool.query(`UPDATE users SET avatar_url = $1 WHERE id_user = $2`, [url, id_user]);
    return this.findById(id_user);
  }

  async getAvatarUrl(id_user: string): Promise<string | null> {
    const res = await this.pool.query<{ avatar_url: string | null }>(
      `SELECT avatar_url FROM users WHERE id_user = $1`,
      [id_user]
    );
    return res.rows[0]?.avatar_url ?? null;
  }

  // Marco de avatar puesto (null = sin marco). Solo se puede poner uno de los
  // que tiene ganados: si no lo tiene, no cambia nada y devuelve false.
  // extra: marcos que puede ponerse sin tenerlos ganados (superadmin).
  async setAvatarFrame(id_user: string, frame: string | null, extra: string[] = []): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE users SET avatar_frame = $1
        WHERE id_user = $2 AND ($1::text IS NULL OR $1 = ANY(avatar_frames_owned) OR $1 = ANY($3::text[]))`,
      [frame, id_user, extra]
    );
    return (res.rowCount ?? 0) > 0;
  }

  // Foto pública de ORGANIZADOR — separada de la de jugador (ver 055_organizer_avatar.sql).
  async setOrganizerAvatarUrl(id_user: string, url: string | null): Promise<UserProfileDB | null> {
    await this.pool.query(`UPDATE users SET organizer_avatar_url = $1 WHERE id_user = $2`, [url, id_user]);
    return this.findById(id_user);
  }

  async getOrganizerAvatarUrl(id_user: string): Promise<string | null> {
    const res = await this.pool.query<{ organizer_avatar_url: string | null }>(
      `SELECT organizer_avatar_url FROM users WHERE id_user = $1`,
      [id_user]
    );
    return res.rows[0]?.organizer_avatar_url ?? null;
  }

  async findById(id_user: string): Promise<UserProfileDB | null> {
    const query = `
      SELECT
        u.id_user,
        u.email,
        u.first_name,
        u.last_name,
        u.organizer_first_name,
        u.organizer_last_name,
        u.doc_color_primary,
        u.doc_color_accent,
        u.gender,
        r.name AS role,
        u.id_club,
        cl.name AS club_name,
        -- Verificado: su club tiene administrador (club verificado). Igual que
        -- el sello del catálogo de clubes.
        COALESCE(cl.created_by IS NOT NULL, FALSE) AS club_verified,
        owned.id_club AS owned_club_id,
        owned.name AS owned_club_name,
        u.birth_date::text,
        -- Google no entrega la edad: sin fecha no se sabe si necesita apoderado.
        (r.name = 'player' AND u.google_sub IS NOT NULL AND u.birth_date IS NULL) AS needs_birth_date,
        u.country,
        u.region,
        u.category,
        u.dominant_hand,
        u.demo_expires_at,
        u.trial_expires_at,
        u.forehand_rubber,
        u.backhand_rubber,
        u.created_at::text,
        u.avatar_url,
        u.organizer_avatar_url,
        u.avatar_frame,
        u.avatar_frames_owned,
        u.public_ranking_enabled,
        u.public_profile
      FROM users u
      JOIN roles r ON r.id_role = u.id_role
      LEFT JOIN clubs cl ON cl.id_club = u.id_club
      LEFT JOIN clubs owned ON owned.created_by = u.id_user
      WHERE u.id_user = $1
      LIMIT 1;
    `;

    const res = await this.pool.query<UserProfileDB>(query, [id_user]);
    return res.rows[0] ?? null;
  }

  // Búsqueda de jugadores por email/nombre — usada por el admin para inscribir manualmente.
  // forReferee: un árbitro puede ser cualquier cuenta del sistema (también un
  // organizador), pero debe poder entrar a la app: sin jugadores creados a mano.
  async searchPlayers(q: string, limit = 20, forReferee = false): Promise<UserSearchRow[]> {
    const query = `
      SELECT
        u.id_user,
        u.email,
        u.first_name,
        u.last_name,
        cl.name AS club_name
      FROM users u
      JOIN roles r ON r.id_role = u.id_role
      LEFT JOIN clubs cl ON cl.id_club = u.id_club
      WHERE (r.name = 'player' OR $3)
        AND NOT ($3 AND u.email LIKE 'sin-registro+%@myttm.local')
        -- Las cuentas de árbitro salen en la lista "Mis árbitros", no acá.
        AND r.name <> 'referee'
        AND u.is_team = false
        AND u.guardian_status IS DISTINCT FROM 'pending'
        AND (
          u.email ILIKE $1
          -- Sin distinguir mayúsculas ni tildes: "caceres" encuentra a "Cáceres".
          OR ${foldSql("TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, ''))")} LIKE $4
          OR ${foldSql("COALESCE(u.last_name, '')")} LIKE $4
        )
      ORDER BY u.last_name NULLS LAST, u.first_name NULLS LAST, u.email ASC
      LIMIT $2;
    `;

    const res = await this.pool.query<UserSearchRow>(query, [`%${q}%`, limit, forReferee, `%${foldText(q)}%`]);
    return res.rows;
  }

  // Buscador "Buscar jugador" de la app: por nombre o apellido (sin tildes ni
  // mayúsculas) o por el correo EXACTO. Nunca compara por pedazos del correo
  // ni lo devuelve, para no permitir sacar correos de otros.
  async findPlayers(q: string, limit = 25): Promise<PlayerFindRow[]> {
    const res = await this.pool.query<PlayerFindRow>(
      `SELECT u.id_user, u.first_name, u.last_name, u.avatar_url, cl.name AS club_name
       FROM users u
       JOIN roles r ON r.id_role = u.id_role
       LEFT JOIN clubs cl ON cl.id_club = u.id_club
       WHERE r.name = 'player'
         AND u.is_team = false
         AND u.guardian_status IS DISTINCT FROM 'pending'
         AND (
           LOWER(u.email) = LOWER($1)
           OR ${foldSql("TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, ''))")} LIKE $3
           OR ${foldSql("COALESCE(u.last_name, '')")} LIKE $3
         )
       ORDER BY u.first_name NULLS LAST, u.last_name NULLS LAST
       LIMIT $2`,
      [q, limit, `%${foldText(q)}%`]
    );
    return res.rows;
  }

  // Match EXACTO (sin distinguir mayúsculas) — lo usa cualquier jugador
  // logueado, así que no puede ser ILIKE '%q%': eso permitiría listar los
  // emails de todos los usuarios tecleando letras sueltas.
  async findByEmail(email: string): Promise<UserLookupRow | null> {
    const res = await this.pool.query<UserLookupRow>(
      `SELECT id_user, first_name, last_name, avatar_url
       FROM users
       WHERE LOWER(email) = LOWER($1)
         AND is_team = false
         AND guardian_status IS DISTINCT FROM 'pending'
       LIMIT 1`,
      [email]
    );
    return res.rows[0] ?? null;
  }

  // Alta rápida de un jugador sin cuenta (walk-in): genera un email y password
  // sintéticos únicos porque la tabla users los exige NOT NULL/UNIQUE, pero
  // nadie va a usarlos para loguearse — el admin lo gestiona directamente.
  async createQuickPlayer(input: {
    firstName: string;
    lastName?: string;
    gender?: "male" | "female" | "other";
    clubName?: string;
    idClub?: string;
    birthDate?: string;
    authorized?: boolean;
    addedBy: string;
  }): Promise<UserSearchRow> {
    // En un campeonato el club es de palabra: queda el que el organizador
    // elija, sin solicitud. El sello azul sí exige aceptación del club, y
    // solo lo da el dueño al sumar a alguien al suyo.
    const picked = input.idClub
      ? await this.pool.query<{ name: string; created_by: string | null }>(
          `SELECT name, created_by FROM clubs WHERE id_club = $1 AND is_listed`,
          [input.idClub]
        )
      : null;
    const club = picked?.rows[0] ?? null;
    const idClub = club
      ? input.idClub!
      : input.clubName
        ? await this.findLegacyClub(input.clubName)
        : null;
    const email = `sin-registro+${randomUUID()}@myttm.local`;
    const passwordHash = await hashPassword(randomUUID());

    const res = await this.pool.query<{
      id_user: string;
      email: string;
      first_name: string | null;
      last_name: string | null;
    }>(
      `INSERT INTO users (email, password_hash, id_role, first_name, last_name, gender, id_club, birth_date, data_authorized_at, data_authorized_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $9::uuid IS NOT NULL THEN NOW() END, $9::uuid)
       RETURNING id_user, email, first_name, last_name`,
      [email, passwordHash, ROLE_IDS.player, input.firstName, input.lastName ?? null, input.gender ?? null, idClub, input.birthDate ?? null, input.authorized ? input.addedBy : null]
    );

    const row = res.rows[0];
    if (club?.created_by === input.addedBy) {
      await this.pool.query(
        `INSERT INTO club_join_requests (id_club, id_user, status, decided_at, decided_by)
         VALUES ($1, $2, 'approved', NOW(), $3)`,
        [input.idClub, row.id_user, input.addedBy]
      );
    }
    return {
      id_user: row.id_user,
      email: row.email,
      first_name: row.first_name,
      last_name: row.last_name,
      club_name: club?.name ?? input.clubName ?? null,
    };
  }

  // Torneos (no cancelados) en los que el jugador está inscrito — cuenta
  // también los que aún no empiezan, a diferencia de contar partidos jugados.
  async countTournaments(id_user: string): Promise<number> {
    const res = await this.pool.query<{ n: number }>(
      `SELECT COUNT(DISTINCT e.id_tournament)::int AS n
       FROM enrollments e
       JOIN tournaments t ON t.id_tournament = e.id_tournament
       WHERE e.id_user = $1 AND e.status = 'active' AND t.status <> 'cancelled'`,
      [id_user]
    );
    return res.rows[0]?.n ?? 0;
  }

  async findStatsById(id_user: string): Promise<PlayerStatsDB | null> {
    const res = await this.pool.query<PlayerStatsDB>(
      `SELECT id_user, matches_played, matches_won, matches_lost,
              sets_won, sets_lost, updated_at::text
       FROM player_stats WHERE id_user = $1`,
      [id_user]
    );
    return res.rows[0] ?? null;
  }

  // Eliminar cuenta (Google Play lo exige): la fila no se borra — sus
  // partidos, llaves y rankings son también de los rivales — sino que se
  // vacía de datos personales y queda marcada con deleted_at (authRequired
  // rechaza sus tokens). Lo que es solo suyo (dispositivos, avisos,
  // solicitudes pendientes, códigos) se borra. Devuelve false si no existía.
  async anonymizeUser(id_user: string): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const res = await client.query(
        `UPDATE users SET
           email = 'eliminado+' || id_user || '@myttm.invalid',
           password_hash = NULL,
           google_sub = NULL,
           first_name = 'Jugador',
           last_name = 'eliminado',
           avatar_url = NULL,
           organizer_first_name = NULL,
           organizer_last_name = NULL,
           organizer_avatar_url = NULL,
           birth_date = NULL,
           country = NULL,
           region = NULL,
           id_document = NULL,
           category = NULL,
           dominant_hand = NULL,
           forehand_rubber = NULL,
           backhand_rubber = NULL,
           id_club = NULL,
           public_ranking_enabled = FALSE,
           public_profile = FALSE,
           guardian_status = NULL,
           deleted_at = NOW()
         WHERE id_user = $1 AND deleted_at IS NULL`,
        [id_user]
      );
      if ((res.rowCount ?? 0) === 0) {
        await client.query("ROLLBACK");
        return false;
      }
      for (const table of ["device_tokens", "notifications", "password_reset_codes", "guardian_consents"]) {
        await client.query(`DELETE FROM ${table} WHERE id_user = $1`, [id_user]);
      }
      await client.query(`DELETE FROM club_join_requests WHERE id_user = $1 AND status = 'pending'`, [id_user]);
      await client.query("COMMIT");
      return true;
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
}
