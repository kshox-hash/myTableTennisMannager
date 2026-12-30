import { forgetPerson } from "../core/http/name_privacy";
import { UserRepository } from "./user_repository";
import type { UserProfileDB, PlayerStatsDB, UserSearchRow, UserLookupRow, PlayerFindRow } from "./dto/user_dto";
import type { UpdateProfileDTO, QuickCreatePlayerDTO } from "./schema/user_schema";
import { type Result, ok, fail } from "../core/constants/result";
import { needsGuardian, requestGuardian, type GuardianPending } from "../auth/guardian";
import {
  r2Configured,
  presignPutUrl,
  headObject,
  deleteObject,
  setCacheControl,
  publicUrlFor,
} from "../media/r2_client";

const AVATAR_CONTENT_TYPES = ["image/webp", "image/jpeg", "image/png"];
// El cliente manda un webp de 256px (~15 KB). 500 KB es un techo generoso
// que solo se cruza si alguien hace un PUT directo a la URL firmada con
// basura — ahí se borra y se rechaza.
const MAX_AVATAR_BYTES = 500 * 1024;
// Marcos libres: todos los jugadores los ven en "Mis marcos" y se los pueden
// poner sin que se los regalen.
const CLUB_FRAMES = [
  "club_asociacion_cordillera",
  "club_halcones",
  "club_independencia",
  "club_la_casona",
  "club_la_crew",
  "club_la_legua",
  "club_la_pintana",
  "club_la_reina",
  "club_macul",
  "club_match_point",
  "club_myttm_team",
  "club_nido_condor",
  "club_nusibell",
  "club_paleta_barrio",
  "club_penalolen",
  "club_san_miguel",
  "club_santiago",
  "club_spin_maipu",
  "club_spinhouse",
  "club_tdm_pro",
  "club_union_san_bernardo",
  "club_walter_diaz",
  "club_zero",
];
// CLUB_FRAMES: los básicos de cada club (sin efectos).
const FREE_FRAMES = ["myttm_paletas", "gran_amistoso", ...CLUB_FRAMES];
// Marcos que solo las cuentas superadmin ven (para probarlos en vivo antes
// de soltarlos).
const STAFF_FRAMES: string[] = [];
const extraFrames = (superadmin: boolean) => (superadmin ? [...FREE_FRAMES, ...STAFF_FRAMES] : FREE_FRAMES);
// Un key fijo por usuario: subir de nuevo pisa la foto anterior, sin
// acumular basura en el bucket. La extensión .webp calza con lo que manda
// el navegador (canvas.toBlob a webp).
const avatarKey = (id_user: string) => `avatars/${id_user}.webp`;
// Key propio para la foto de organizador — mismo bucket, prefijo distinto,
// así subir una no pisa la otra.
const organizerAvatarKey = (id_user: string) => `avatars/${id_user}-organizer.webp`;

export class UserService {
  constructor(private repo: UserRepository) {}

  async getProfile(id_user: string, superadmin = false): Promise<Result<UserProfileDB, "USER_NOT_FOUND">> {
    const user = await this.repo.findById(id_user);
    if (!user) return fail("USER_NOT_FOUND");
    const owned = user.avatar_frames_owned ?? [];
    user.avatar_frames_owned = [...owned, ...extraFrames(superadmin).filter((f) => !owned.includes(f))];
    return ok(user);
  }

  // Ponerse o sacarse el marco de avatar (uno de los que tiene ganados, los
  // libres, y para los superadmin también los STAFF_FRAMES).
  async setAvatarFrame(id_user: string, frame: string | null, superadmin = false): Promise<Result<{ avatar_frame: string | null }, "FRAME_NOT_OWNED">> {
    const done = await this.repo.setAvatarFrame(id_user, frame, extraFrames(superadmin));
    if (!done) return fail("FRAME_NOT_OWNED");
    return ok({ avatar_frame: frame });
  }

  async updateProfile(
    id_user: string,
    input: UpdateProfileDTO
  ): Promise<
    Result<UserProfileDB | { guardian: GuardianPending }, "USER_NOT_FOUND" | "GUARDIAN_REQUIRED" | "GUARDIAN_SAME_EMAIL" | "PUBLIC_PROFILE_MINOR">
  > {
    // Pasa a tener menos de 14 con este cambio (ficha nueva de Google o fecha
    // corregida): necesita el permiso del apoderado. Las cuentas que ya tenían
    // esa fecha guardada no se bloquean por editar otra cosa.
    let askGuardian = false;
    if (needsGuardian(input.birth_date)) {
      const g = await this.repo.guardianInfo(id_user);
      askGuardian = !!g && g.role === "player" && g.guardian_status === null && !needsGuardian(g.birth_date);
      if (askGuardian && !input.guardian_email) return fail("GUARDIAN_REQUIRED");
      if (askGuardian && input.guardian_email === g!.email.toLowerCase()) return fail("GUARDIAN_SAME_EMAIL");
      // El perfil público de un menor de 14 lo decide el apoderado.
      if (askGuardian) input = { ...input, public_profile: false };
    }
    if (input.public_profile) {
      const g = await this.repo.guardianInfo(id_user);
      if (g && !g.public_profile && needsGuardian(input.birth_date ?? g.birth_date)) return fail("PUBLIC_PROFILE_MINOR");
    }

    const user = await this.repo.updateProfile(id_user, input);
    if (!user) return fail("USER_NOT_FOUND");
    forgetPerson();
    if (askGuardian) return ok({ guardian: await requestGuardian(id_user, input.guardian_email!) });
    return ok(user);
  }

  // Ficha pública de un jugador — visible para cualquier usuario logueado
  // (clickeando su nombre en llaves/grupos/inscritos), no solo para sí mismo.
  // No expone el email, a diferencia de getProfile (usado en "mi perfil").
  async getPublicProfile(id_user: string) {
    const user = await this.repo.findById(id_user);
    if (!user) return fail("USER_NOT_FOUND" as const);

    const [stats, tournamentsCount] = await Promise.all([
      this.repo.findStatsById(id_user),
      this.repo.countTournaments(id_user),
    ]);
    return ok({
      id_user: user.id_user,
      tournaments_count: tournamentsCount,
      first_name: user.first_name,
      last_name: user.last_name,
      club_name: user.club_name,
      club_verified: user.club_verified,
      gender: user.gender,
      // Ya es público (la ficha sin login también lo muestra) — para la
      // bandera junto al nombre en la ficha del jugador.
      country: user.country ?? null,
      avatar_url: user.avatar_url,
      // Marco de avatar de regalo que lleva puesto (null = sin marco).
      avatar_frame: user.avatar_frame ?? null,
      // Datos de presentación para la ficha (sin fecha de nacimiento ni contacto).
      dominant_hand: user.dominant_hand ?? null,
      forehand_rubber: user.forehand_rubber ?? null,
      backhand_rubber: user.backhand_rubber ?? null,
      region: user.region ?? null,
      member_since: user.created_at ?? null,
      stats: stats ?? {
        matches_played: 0,
        matches_won: 0,
        matches_lost: 0,
        sets_won: 0,
        sets_lost: 0,
      },
    });
  }

  // Ficha mínima de un jugador, sin exigir sesión — usada por las páginas
  // públicas del sitio (sin login), a diferencia de getPublicProfile (que sí
  // exige estar logueado y además trae estadísticas de partidos). Expone
  // solo lo pensado para mostrarse en una tarjeta pública: nombre, club,
  // mano dominante y país. Nunca la fecha de nacimiento, la edad ni el
  // email: hay menores de edad (ley 21.719).
  async getPublicCard(id_user: string) {
    const user = await this.repo.findById(id_user);
    if (!user) return fail("USER_NOT_FOUND" as const);

    return ok({
      id_user: user.id_user,
      first_name: user.first_name,
      last_name: user.last_name,
      club_name: user.club_name,
      club_verified: user.club_verified,
      dominant_hand: user.dominant_hand,
      forehand_rubber: user.forehand_rubber,
      backhand_rubber: user.backhand_rubber,
      country: user.country,
      avatar_url: user.avatar_url,
      // Marco de regalo que lleva puesto (la ficha lo muestra animado).
      avatar_frame: user.avatar_frame ?? null,
    });
  }

  // Búsqueda de jugadores (admin) — para inscribirlos manualmente en una categoría.
  async searchPlayers(q: string, forReferee = false): Promise<Result<UserSearchRow[], "QUERY_TOO_SHORT">> {
    const trimmed = q.trim();
    if (trimmed.length < 2) return fail("QUERY_TOO_SHORT");

    const data = await this.repo.searchPlayers(trimmed, 20, forReferee);
    return ok(data);
  }

  // Buscar jugador (cualquier usuario logueado): por nombre o correo exacto.
  async findPlayers(q: string): Promise<Result<PlayerFindRow[], "QUERY_TOO_SHORT">> {
    const trimmed = q.trim().slice(0, 80);
    if (trimmed.length < 2) return fail("QUERY_TOO_SHORT");
    return ok(await this.repo.findPlayers(trimmed));
  }

  async lookupByEmail(email: string): Promise<Result<UserLookupRow, "INVALID_EMAIL" | "NOT_FOUND">> {
    const trimmed = email.trim();
    if (!trimmed.includes("@") || trimmed.length > 254) return fail("INVALID_EMAIL");

    const row = await this.repo.findByEmail(trimmed);
    if (!row) return fail("NOT_FOUND");
    return ok(row);
  }

  // Crea un jugador sin cuenta (walk-in) y lo devuelve listo para inscribir.
  async createQuickPlayer(input: QuickCreatePlayerDTO, addedBy: string): Promise<Result<UserSearchRow, never>> {
    const data = await this.repo.createQuickPlayer({
      firstName: input.first_name,
      lastName: input.last_name,
      gender: input.gender,
      clubName: input.club_name,
      idClub: input.id_club,
      birthDate: input.birth_date,
      authorized: input.authorized === true,
      addedBy,
    });
    return ok(data);
  }

  // --- Avatar (foto de perfil del organizador) ---
  // Flujo presigned: el navegador pide una URL firmada, sube el archivo
  // DIRECTO a R2 (no pasa por Render), y después confirma.

  async getAvatarUploadUrl(
    id_user: string,
    contentType: string,
  ): Promise<Result<
    { uploadUrl: string; key: string; publicUrl: string },
    "R2_NOT_CONFIGURED" | "BAD_CONTENT_TYPE"
  >> {
    if (!r2Configured) return fail("R2_NOT_CONFIGURED");
    if (!AVATAR_CONTENT_TYPES.includes(contentType)) return fail("BAD_CONTENT_TYPE");

    const key = avatarKey(id_user);
    const uploadUrl = await presignPutUrl(key, contentType);
    return ok({ uploadUrl, key, publicUrl: publicUrlFor(key) });
  }

  async confirmAvatar(
    id_user: string,
    key: string,
  ): Promise<Result<UserProfileDB, "R2_NOT_CONFIGURED" | "BAD_KEY" | "UPLOAD_NOT_FOUND" | "BAD_FILE" | "USER_NOT_FOUND">> {
    if (!r2Configured) return fail("R2_NOT_CONFIGURED");
    // El key SIEMPRE tiene que ser el de este usuario — no se acepta uno arbitrario.
    if (key !== avatarKey(id_user)) return fail("BAD_KEY");

    const meta = await headObject(key);
    if (!meta) return fail("UPLOAD_NOT_FOUND");
    // Defensa server-side: si el objeto subido no es una imagen chica, se
    // borra y se rechaza (el cliente nunca manda esto, pero la URL firmada
    // acepta cualquier PUT hasta que expira).
    if (meta.size > MAX_AVATAR_BYTES || !meta.contentType.startsWith("image/")) {
      await deleteObject(key).catch(() => {});
      return fail("BAD_FILE");
    }

    // Cache-Control largo para que el navegador/CDN no vuelva a pedir la
    // imagen (la URL pública lleva ?v=, cambia sola al reemplazarla).
    await setCacheControl(key, meta.contentType).catch(() => {});

    // ?v=<ts> para que el navegador no muestre la foto vieja cacheada al
    // reemplazarla (el key es fijo, la URL sin query sería idéntica).
    const url = `${publicUrlFor(key)}?v=${Date.now()}`;
    const user = await this.repo.setAvatarUrl(id_user, url);
    if (!user) return fail("USER_NOT_FOUND");
    return ok(user);
  }

  async removeAvatar(
    id_user: string,
  ): Promise<Result<UserProfileDB, "R2_NOT_CONFIGURED" | "USER_NOT_FOUND">> {
    if (!r2Configured) return fail("R2_NOT_CONFIGURED");
    const current = await this.repo.getAvatarUrl(id_user);
    if (current) {
      try {
        await deleteObject(avatarKey(id_user));
      } catch {
        // el archivo pudo haberse borrado ya; igual limpiamos la columna
      }
    }
    const user = await this.repo.setAvatarUrl(id_user, null);
    if (!user) return fail("USER_NOT_FOUND");
    return ok(user);
  }

  // --- Foto de organizador — mismo flujo presigned que el avatar de
  // jugador de arriba, columna y key de R2 separados (organizer_avatar_url,
  // avatars/<id>-organizer.webp). Ver 055_organizer_avatar.sql: antes
  // AdminProfilePage.tsx subía/mostraba avatar_url, el mismo campo que
  // Mi perfil (jugador) — cambiar la foto en uno cambiaba el otro.

  async getOrganizerAvatarUploadUrl(
    id_user: string,
    contentType: string,
  ): Promise<Result<
    { uploadUrl: string; key: string; publicUrl: string },
    "R2_NOT_CONFIGURED" | "BAD_CONTENT_TYPE"
  >> {
    if (!r2Configured) return fail("R2_NOT_CONFIGURED");
    if (!AVATAR_CONTENT_TYPES.includes(contentType)) return fail("BAD_CONTENT_TYPE");

    const key = organizerAvatarKey(id_user);
    const uploadUrl = await presignPutUrl(key, contentType);
    return ok({ uploadUrl, key, publicUrl: publicUrlFor(key) });
  }

  async confirmOrganizerAvatar(
    id_user: string,
    key: string,
  ): Promise<Result<UserProfileDB, "R2_NOT_CONFIGURED" | "BAD_KEY" | "UPLOAD_NOT_FOUND" | "BAD_FILE" | "USER_NOT_FOUND">> {
    if (!r2Configured) return fail("R2_NOT_CONFIGURED");
    if (key !== organizerAvatarKey(id_user)) return fail("BAD_KEY");

    const meta = await headObject(key);
    if (!meta) return fail("UPLOAD_NOT_FOUND");
    if (meta.size > MAX_AVATAR_BYTES || !meta.contentType.startsWith("image/")) {
      await deleteObject(key).catch(() => {});
      return fail("BAD_FILE");
    }

    await setCacheControl(key, meta.contentType).catch(() => {});

    const url = `${publicUrlFor(key)}?v=${Date.now()}`;
    const user = await this.repo.setOrganizerAvatarUrl(id_user, url);
    if (!user) return fail("USER_NOT_FOUND");
    return ok(user);
  }

  async removeOrganizerAvatar(
    id_user: string,
  ): Promise<Result<UserProfileDB, "R2_NOT_CONFIGURED" | "USER_NOT_FOUND">> {
    if (!r2Configured) return fail("R2_NOT_CONFIGURED");
    const current = await this.repo.getOrganizerAvatarUrl(id_user);
    if (current) {
      try {
        await deleteObject(organizerAvatarKey(id_user));
      } catch {
        // el archivo pudo haberse borrado ya; igual limpiamos la columna
      }
    }
    const user = await this.repo.setOrganizerAvatarUrl(id_user, null);
    if (!user) return fail("USER_NOT_FOUND");
    return ok(user);
  }

  async getStats(id_user: string): Promise<Result<PlayerStatsDB, never>> {
    const stats = await this.repo.findStatsById(id_user);

    // Si aún no tiene partidos, devolvemos ceros en lugar de 404
    return ok(stats ?? {
      id_user,
      matches_played: 0,
      matches_won: 0,
      matches_lost: 0,
      sets_won: 0,
      sets_lost: 0,
      updated_at: new Date().toISOString(),
    });
  }

  // DELETE /users/me — ver UserRepository.anonymizeUser. Las fotos se
  // borran del bucket antes (si falla R2, la cuenta igual se elimina).
  async deleteAccount(id_user: string): Promise<Result<true, "USER_NOT_FOUND">> {
    if (r2Configured) {
      for (const key of [avatarKey(id_user), organizerAvatarKey(id_user)]) {
        try {
          await deleteObject(key);
        } catch {
          // puede no existir; no frena la eliminación
        }
      }
    }
    const done = await this.repo.anonymizeUser(id_user);
    if (!done) return fail("USER_NOT_FOUND");
    return ok(true);
  }
}
