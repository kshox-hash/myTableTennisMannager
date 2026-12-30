export type UserProfileDB = {
  id_user: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  gender: string | null;
  role: string;
  // Nombre público del organizador — separado del nombre de jugador
  // (first_name/last_name) — ver ORGANIZER_NAME_SQL en
  // public_tournament_repository.ts. null = sigue usando el de jugador.
  organizer_first_name: string | null;
  organizer_last_name: string | null;
  id_club: string | null;
  club_name: string | null;
  club_verified: boolean;
  // Club "real" que este admin administra (el de Clubes, con escudo) —
  // distinto de club_name/id_club, que es el texto suelto de este mismo
  // perfil. null para jugadores y para admins que no crearon un club.
  // Ver AdminProfilePage.tsx: cuando existe, gana sobre club_name en todo
  // lo público (organizer_club_name en tournament detail).
  owned_club_id: string | null;
  owned_club_name: string | null;
  birth_date: string | null;
  /** Cuenta de Google sin fecha de nacimiento: la web pide completar la ficha. */
  needs_birth_date?: boolean;
  country: string | null;
  region: string | null;
  category: string | null;
  dominant_hand: string | null;
  /** Cuenta demo de prospecto: cuándo se borra (null = cuenta normal). */
  demo_expires_at?: string | null;
  /** Prueba gratis de organizador: cuándo vence (null = cuenta normal). Vencida = solo lectura. */
  trial_expires_at?: string | null;
  forehand_rubber: string | null;
  backhand_rubber: string | null;
  created_at: string;
  // Foto de perfil del JUGADOR — URL pública en Cloudflare R2, null si no
  // subió ninguna (se muestra un identicon en su lugar).
  avatar_url: string | null;
  // Foto pública del ORGANIZADOR — separada de avatar_url (ver 055). null =
  // sigue usando la de jugador (ORGANIZER_AVATAR_SQL en
  // public_tournament_repository.ts).
  organizer_avatar_url: string | null;
  // Marco de avatar de regalo: el puesto (null = sin marco) y los que ganó.
  avatar_frame: string | null;
  avatar_frames_owned: string[];
  // Colores de los documentos del organizador (#rrggbb), null = por defecto.
  doc_color_primary: string | null;
  doc_color_accent: string | null;
  // Si el admin decidió mostrar su ranking privado ("Mi Ranking") también
  // en su página pública de organizador ("Comunidad") — false por defecto,
  // no cambia nada para quien no lo prende a propósito.
  public_ranking_enabled: boolean;
  public_profile: boolean;
};

export type UserSearchRow = {
  id_user: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  club_name: string | null;
};

// Resultado de buscar un jugador por email exacto (buscador de la barra) —
// sin el email: quien busca ya lo conoce, y así no se expone nada más.
export type UserLookupRow = {
  id_user: string;
  first_name: string | null;
  last_name: string | null;
  avatar_url: string | null;
};

// Buscador de jugadores por nombre (cualquier usuario logueado): solo lo que
// ya es público en inscritos y ranking — nunca el email.
export type PlayerFindRow = {
  id_user: string;
  first_name: string | null;
  last_name: string | null;
  avatar_url: string | null;
  club_name: string | null;
};

export type PlayerStatsDB = {
  id_user: string;
  matches_played: number;
  matches_won: number;
  matches_lost: number;
  sets_won: number;
  sets_lost: number;
  updated_at: string;
};
