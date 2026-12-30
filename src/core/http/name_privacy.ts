import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import DB from "../../db/db_configuration";
import { resolveEffectiveRole, type DbRole } from "../constants/roles";

// Nombre de los jugadores con perfil privado (ver 121_public_profile.sql).
//
// Un solo filtro a la salida del servidor, en vez de acordarse en cada
// consulta: toda respuesta JSON pasa por acá y, si quien pregunta no puede ver
// el nombre completo de alguien, sale "José P." y sin foto.
//
// Ven el nombre completo: organizadores, árbitros y súper usuarios; el propio
// jugador; y los jugadores que comparten un campeonato con él.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TTL_MS = 30_000;

// ---------- El nombre corto ----------

const initial = (s: string) => `${[...s][0]!.toUpperCase()}.`;

/** "José Ignacio" + "Peña Soto" → "José Ignacio" + "P." */
export function shortName(first: string | null, last: string | null): { first: string | null; last: string | null } {
  const f = (first ?? "").trim();
  const l = (last ?? "").trim();
  if (f && l) return { first: f, last: initial(l) };
  // Todo escrito en un solo campo: primera palabra + inicial de la segunda.
  const words = (f || l).split(/\s+/).filter(Boolean);
  if (words.length < 2) return { first, last };
  const short = `${words[0]} ${initial(words[1]!)}`;
  return f ? { first: short, last } : { first, last: short };
}

const join = (p: { first: string | null; last: string | null }) =>
  [p.first, p.last].map((s) => (s ?? "").trim()).filter(Boolean).join(" ");

// ---------- Quién es cada id ----------

export type Person = {
  /** Se puede mostrar completo a cualquiera. */
  open: boolean;
  first: string | null;
  last: string | null;
  full: string;
  short: { first: string | null; last: string | null };
  /** Pareja de dobles: sus dos jugadores. */
  members: string[];
};

const people = new Map<string, { at: number; person: Person | null }>();

export function forgetPerson() {
  people.clear();
}

type PersonRow = {
  id_user: string; first_name: string | null; last_name: string | null; is_team: boolean; role: DbRole;
  public_profile: boolean; deleted: boolean;
  id_1: string | null; f1: string | null; l1: string | null; open1: boolean | null;
  id_2: string | null; f2: string | null; l2: string | null; open2: boolean | null;
};

async function loadPeople(ids: Iterable<string>): Promise<Map<string, Person>> {
  const now = Date.now();
  if (people.size > 50_000) people.clear();
  const missing: string[] = [];
  const out = new Map<string, Person>();
  for (const id of ids) {
    const c = people.get(id);
    if (c && now - c.at < TTL_MS) { if (c.person) out.set(id, c.person); }
    else missing.push(id);
  }
  if (missing.length === 0) return out;
  // Solo se protegen las cuentas de jugador: el organizador es público por su rol.
  const open = (a: string, r: string) => `(${r}.name <> 'player' OR ${a}.public_profile OR ${a}.deleted_at IS NOT NULL)`;
  const res = await DB.getPool().query<PersonRow>(
    `SELECT u.id_user, u.first_name, u.last_name, u.is_team, r.name AS role, u.public_profile,
            u.deleted_at IS NOT NULL AS deleted,
            a.id_user AS id_1, a.first_name AS f1, a.last_name AS l1, ${open("a", "ra")} AS open1,
            b.id_user AS id_2, b.first_name AS f2, b.last_name AS l2, ${open("b", "rb")} AS open2
       FROM users u
       JOIN roles r ON r.id_role = u.id_role
       LEFT JOIN doubles_teams dt ON dt.id_user = u.id_user
       LEFT JOIN users a ON a.id_user = dt.id_player_1 LEFT JOIN roles ra ON ra.id_role = a.id_role
       LEFT JOIN users b ON b.id_user = dt.id_player_2 LEFT JOIN roles rb ON rb.id_role = b.id_role
      WHERE u.id_user = ANY($1::uuid[])`,
    [missing]
  );
  for (const id of missing) people.set(id, { at: now, person: null });
  for (const u of res.rows) {
    let short = shortName(u.first_name, u.last_name);
    let isOpen = u.role !== "player" || u.public_profile || u.deleted;
    if (u.is_team) {
      if (u.id_1 && u.id_2) {
        isOpen = !!u.open1 && !!u.open2;
        const one = (f: string | null, l: string | null, o: boolean | null) => join(o ? { first: f, last: l } : shortName(f, l));
        short = { first: `${one(u.f1, u.l1, u.open1)} / ${one(u.f2, u.l2, u.open2)}`, last: null };
      } else {
        // Equipo de liga: el nombre es del equipo ("Pérez / Soto"), no de una persona.
        isOpen = true;
      }
    }
    const person: Person = {
      open: isOpen,
      first: u.first_name,
      last: u.last_name,
      full: join({ first: u.first_name, last: u.last_name }),
      short,
      members: [u.id_1, u.id_2].filter((x): x is string => !!x),
    };
    people.set(u.id_user, { at: now, person });
    out.set(u.id_user, person);
  }
  return out;
}

// ---------- Quién pregunta ----------

export type Viewer = { id: string | null; full: boolean; tournaments: Set<string>; visible: Set<string> };
const VISITOR: Viewer = { id: null, full: false, tournaments: new Set(), visible: new Set() };
const viewers = new Map<string, { at: number; viewer: Viewer }>();

async function loadViewer(id: string): Promise<Viewer> {
  const pool = DB.getPool();
  const u = await pool.query<{ email: string; role: DbRole; guardian_status: string | null }>(
    `SELECT u.email, u.guardian_status, r.name AS role FROM users u JOIN roles r ON r.id_role = u.id_role
      WHERE u.id_user = $1 AND u.deleted_at IS NULL`,
    [id]
  );
  const row = u.rows[0];
  if (!row || row.guardian_status === "pending") return VISITOR;
  if (resolveEffectiveRole(row.email, row.role) !== "player") {
    return { id, full: true, tournaments: new Set(), visible: new Set() };
  }
  const t = await pool.query<{ id: string }>(
    `WITH me AS (
       SELECT $1::uuid AS id_user
       UNION SELECT id_user FROM doubles_teams WHERE id_player_1 = $1 OR id_player_2 = $1
     )
     SELECT id_tournament AS id FROM enrollments WHERE id_user IN (SELECT id_user FROM me) AND status = 'active'
     UNION SELECT id_tournament FROM tournaments WHERE created_by = $1
     UNION SELECT id_tournament FROM tournament_organizers WHERE id_user = $1
     UNION SELECT id_tournament FROM group_matches WHERE referee_id = $1
     UNION SELECT id_tournament FROM bracket_matches WHERE referee_id = $1`,
    [id]
  );
  const tournaments = t.rows.map((r) => r.id);
  const v = tournaments.length
    ? await pool.query<{ id: string }>(
        `WITH e AS (SELECT DISTINCT id_user FROM enrollments WHERE id_tournament = ANY($1::uuid[]))
         SELECT id_user AS id FROM e
         UNION SELECT id_player_1 FROM doubles_teams JOIN e USING (id_user)
         UNION SELECT id_player_2 FROM doubles_teams JOIN e USING (id_user)`,
        [tournaments]
      )
    : { rows: [] as { id: string }[] };
  return { id, full: false, tournaments: new Set(tournaments), visible: new Set([id, ...v.rows.map((r) => r.id)]) };
}

function sessionId(req: Request): string | null {
  const [type, token] = (req.headers.authorization ?? "").split(" ");
  if (type !== "Bearer" || !token || !process.env.JWT_SECRET) return null;
  try {
    const id = (jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] }) as { id_user?: string }).id_user;
    return id && UUID.test(id) ? id : null;
  } catch {
    return null;
  }
}

async function viewerOf(req: Request, fresh: boolean): Promise<Viewer> {
  const id = sessionId(req);
  if (!id) return VISITOR;
  const c = viewers.get(id);
  if (!fresh && c && Date.now() - c.at < TTL_MS) return c.viewer;
  if (viewers.size > 20_000) viewers.clear();
  const viewer = await loadViewer(id);
  viewers.set(id, { at: Date.now(), viewer });
  return viewer;
}

/** El campeonato de la dirección pedida (.../tournament/:id/..., .../tournaments/:id/...). */
function tournamentInUrl(req: Request): string | null {
  const path = req.originalUrl.split("?")[0]!;
  return /\/tournaments?\/([0-9a-f]{8}-[0-9a-f-]{27})(?:\/|$)/i.exec(path)?.[1]?.toLowerCase() ?? null;
}

const seesAll = (v: Viewer, tournament: string | null) => v.full || (!!tournament && v.tournaments.has(tournament));

/** Para que las copias compartidas (shared_cache) no mezclen nombres completos y cortos. */
export function privacyCacheKey(req: Request): string {
  const v = req.viewer ?? VISITOR;
  if (seesAll(v, tournamentInUrl(req))) return "#completo";
  return v.id ? `#${v.id}` : "";
}

/** ¿Puede ver el nombre completo y la ficha de este jugador? */
export async function canSeePlayer(req: Request, id: string): Promise<boolean> {
  const v = req.viewer ?? VISITOR;
  if (v.full || v.visible.has(id)) return true;
  if (!UUID.test(id)) return true;
  const p = (await loadPeople([id])).get(id);
  return !p || p.open;
}

/** El nombre que se le puede mostrar a cualquiera (avisos a seguidores). */
export async function publicNameOf(id: string): Promise<string | null> {
  const p = (await loadPeople([id])).get(id);
  if (!p) return null;
  return (p.open ? p.full : join(p.short)) || null;
}

// ---------- El recorrido de la respuesta ----------

type Obj = Record<string, unknown>;
const OWN_IDS = ["id_user", "user_id", "id_player", "player_id", "id"];
const PREFIXED = /^(.+?)_(first_name|last_name|full_name|name|first|last|avatar_url|avatar)$/;
const OWN_FIELD: Record<string, "first" | "last" | "full" | "photo"> = {
  first_name: "first", last_name: "last", name: "full", full_name: "full", display_name: "full", avatar_url: "photo",
};
const FIELD: Record<string, "first" | "last" | "full" | "photo"> = {
  first_name: "first", first: "first", last_name: "last", last: "last", name: "full", full_name: "full",
  avatar_url: "photo", avatar: "photo",
};
const asId = (v: unknown) => (typeof v === "string" && UUID.test(v) ? v : null);
const isPlain = (v: unknown): v is Obj =>
  !!v && typeof v === "object" && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/** De quién es el dato de esta llave (y si es nombre, apellido, nombre entero o foto). */
function ownerOf(o: Obj, key: string): { id: string; field: "first" | "last" | "full" | "photo" } | null {
  const own = OWN_FIELD[key];
  if (own) {
    for (const k of OWN_IDS) { const id = asId(o[k]); if (id) return { id, field: own }; }
    return null;
  }
  const m = PREFIXED.exec(key);
  if (!m) return null;
  const [, prefix, suffix] = m as unknown as [string, string, string];
  const id = asId(o[`${prefix}_id`]) ?? asId(o[`id_${prefix}`]) ?? asId(o[`${prefix}_id_user`]) ??
    (prefix === "player" || prefix === "user" ? asId(o.id_user) : null);
  return id ? { id, field: FIELD[suffix]! } : null;
}

function collect(v: unknown, ids: Set<string>) {
  if (Array.isArray(v)) { for (const x of v) collect(x, ids); return; }
  if (!isPlain(v)) return;
  for (const k of Object.keys(v)) {
    const x = v[k];
    if (typeof x === "string") { const w = ownerOf(v, k); if (w) ids.add(w.id); }
    else if (x && typeof x === "object") collect(x, ids);
  }
}

const norm = (s: string) => s.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();

function shortFull(value: string, p: Person): string {
  // Un "name" que no es el de la persona (p. ej. el de su club) no se toca.
  const last = norm(p.last ?? "");
  if (norm(value) === norm(p.full) || (last && norm(value).includes(last))) return join(p.short);
  return value;
}

/** Copia de la respuesta con los nombres cortos donde corresponde. No modifica el original. */
export function maskNames(v: unknown, hidden: Map<string, Person>): unknown {
  if (Array.isArray(v)) return v.map((x) => maskNames(x, hidden));
  if (!isPlain(v)) return v;
  const out: Obj = {};
  for (const k of Object.keys(v)) {
    const x = v[k];
    if (typeof x !== "string") { out[k] = x && typeof x === "object" ? maskNames(x, hidden) : x; continue; }
    const w = ownerOf(v, k);
    const p = w && hidden.get(w.id);
    out[k] = !p ? x
      : w!.field === "photo" ? null
      : w!.field === "first" ? p.short.first
      : w!.field === "last" ? p.short.last
      : shortFull(x, p);
  }
  return out;
}

async function filterBody(body: unknown, v: Viewer): Promise<unknown> {
  const ids = new Set<string>();
  collect(body, ids);
  for (const id of ids) if (v.visible.has(id)) ids.delete(id);
  if (ids.size === 0) return body;
  const hidden = new Map<string, Person>();
  for (const [id, p] of await loadPeople(ids)) if (!p.open) hidden.set(id, p);
  return hidden.size ? maskNames(body, hidden) : body;
}

declare global {
  namespace Express {
    interface Request { viewer?: Viewer }
  }
}

/** Middleware global: va antes que las rutas. */
export function namePrivacy(req: Request, res: Response, next: NextFunction) {
  // Registro, inicio de sesión y permiso del apoderado: cada uno recibe solo lo suyo.
  if (req.path.startsWith("/api/v1/auth/")) return next();
  viewerOf(req, false)
    .then((viewer) => {
      req.viewer = viewer;
      const json = res.json.bind(res);
      const isRead = req.method === "GET" || req.method === "HEAD";
      res.json = ((body?: unknown) => {
        if (viewer.full || !body || typeof body !== "object") return json(body);
        if (seesAll(viewer, tournamentInUrl(req))) return json(body);
        // Un cambio puede dar acceso (inscribirse, tomar un partido como árbitro).
        void (isRead ? Promise.resolve(viewer) : viewerOf(req, true))
          .then((v) => (v.full ? body : filterBody(body, v)))
          .then(
            (b) => json(b),
            (err) => {
              // Ante la duda no sale ningún nombre.
              console.error("[name_privacy]", err);
              if (!res.headersSent) { res.status(500); json({ ok: false, message: "Error interno del servidor" }); }
            }
          );
        return res;
      }) as Response["json"];
      next();
    })
    .catch(next);
}
