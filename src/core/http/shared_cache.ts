import crypto from "crypto";
import zlib from "zlib";
import type { NextFunction, Request, Response } from "express";
import { privacyCacheKey } from "./name_privacy";

// Respuesta compartida por unos segundos para las lecturas que no dependen de
// quién las pide (páginas públicas de un campeonato, partidos de un torneo).
// Durante un campeonato cada pantalla abierta pregunta cada 4 s: sin esto, si
// 100 personas miran el mismo torneo, el servidor arma la misma respuesta 100
// veces. Con esto la arma una vez cada ~2 s y al resto le entrega esa copia.
//
// - Si llegan varias a la vez y no hay copia, la primera la arma y las demás
//   esperan esa misma respuesta (no la arma cada una).
// - Cualquier cambio (POST/PATCH/PUT/DELETE que salió bien) borra todas las
//   copias, salvo el marcador punto a punto del árbitro: ese llega igual en
//   ~2 s y si no, con 16 mesas arbitrando, las copias no durarían nada.
// - Solo vive en la memoria de este servidor (hay uno solo).

// gz y etag se calculan una vez por copia (no en cada entrega).
type Entry = { at: number; type: string | undefined; body: string | Buffer; etag?: string; gz?: Buffer };

const store = new Map<string, Entry>();
const waiting = new Map<string, Array<() => void>>();
const MAX_ENTRIES = 2000;
let generation = 0;
let lastSweep = 0;

export const sharedCacheStats = { hits: 0, misses: 0, shared: 0 };

export function clearSharedCache() {
  generation++;
  store.clear();
}

function sweep(now: number) {
  if (now - lastSweep < 10_000 && store.size < MAX_ENTRIES) return;
  lastSweep = now;
  for (const [k, e] of store) if (now - e.at > 30_000) store.delete(k);
  if (store.size >= MAX_ENTRIES) store.clear();
}

function replay(req: Request, res: Response, e: Entry) {
  if (e.type) res.set("Content-Type", e.type);
  e.etag ??= `W/"${Buffer.byteLength(e.body).toString(16)}-${crypto.createHash("sha1").update(e.body).digest("base64").slice(0, 27)}"`;
  res.set("ETag", e.etag);
  res.vary("Accept-Encoding");
  // Ya comprimida (se comprime una vez por copia, no para cada persona). Con
  // Content-Encoding puesto, el middleware de compresión no la vuelve a tocar.
  // send() contesta 304 si el navegador ya tiene esta versión (mismo ETag).
  if (/\bgzip\b/.test(String(req.headers["accept-encoding"] ?? "")) && Buffer.byteLength(e.body) >= 1024) {
    e.gz ??= zlib.gzipSync(e.body, { level: 6 });
    res.set("Content-Encoding", "gzip");
    return res.status(200).send(e.gz);
  }
  res.status(200).send(e.body);
}

/** ttlMs: cuánto dura la copia. Ponerlo DESPUÉS de los chequeos de permisos de la ruta. */
export function sharedCache(ttlMs: number | ((req: Request) => number)) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "GET" || process.env.SHARED_CACHE === "0") return next();
    const key = req.originalUrl + privacyCacheKey(req);
    const ttl = typeof ttlMs === "function" ? ttlMs(req) : ttlMs;
    const now = Date.now();
    sweep(now);

    const hit = store.get(key);
    if (hit && now - hit.at < ttl) {
      sharedCacheStats.hits++;
      return replay(req, res, hit);
    }

    const queue = waiting.get(key);
    if (queue) {
      sharedCacheStats.shared++;
      queue.push(() => {
        const e = store.get(key);
        if (e && Date.now() - e.at < ttl + 5_000) replay(req, res, e);
        else next(); // la primera falló: esta la arma por su cuenta
      });
      return;
    }

    sharedCacheStats.misses++;
    waiting.set(key, []);
    const gen = generation;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const list = waiting.get(key) ?? [];
      waiting.delete(key);
      for (const f of list) f();
    };
    const send = res.send.bind(res);
    res.send = ((body?: unknown) => {
      // Si hubo un cambio mientras se armaba, esta respuesta puede ser vieja: no se guarda.
      if (res.statusCode === 200 && gen === generation && (typeof body === "string" || Buffer.isBuffer(body))) {
        store.set(key, { at: Date.now(), type: res.get("Content-Type"), body });
      }
      const out = send(body);
      release();
      return out;
    }) as Response["send"];
    res.on("finish", release);
    res.on("close", release);
    next();
  };
}

/** Middleware global: un cambio que salió bien borra las copias. */
export function clearSharedCacheOnWrite(req: Request, res: Response, next: NextFunction) {
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    res.on("finish", () => {
      if (res.statusCode < 400 && !req.path.endsWith("/live-score")) clearSharedCache();
    });
  }
  next();
}
