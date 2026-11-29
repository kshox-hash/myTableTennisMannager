import type { Request, Response, NextFunction } from "express";

/**
 * Turno para enlazar cuentas. Enlazar cambia el id del jugador en todo el
 * campeonato, y varias acciones leen a los jugadores en un paso y escriben en
 * otro (guardar un resultado, llenar la llave al terminar el grupo...). Si el
 * enlace cae en medio, escriben a la ficha vieja.
 *
 * El enlace espera a que terminen las escrituras en curso, y las que llegan
 * mientras tanto esperan a que él termine (milisegundos). Vive en memoria: el
 * servidor es un solo proceso. La verificación de assertPlayers() en la base
 * es la segunda barrera (p. ej. durante un deploy, con dos procesos a la vez).
 */
const DRAIN_MS = 5_000;

let writing = 0;
let gate: Promise<void> | null = null;
let onIdle: (() => void) | null = null;

const WATCHED = /^\/api\/v1\/(bracket|tournament)\//;
const IS_LINK = /\/account-links(\/|$)/;

export function writeGate(req: Request, res: Response, next: NextFunction) {
  if (req.method === "GET" || req.method === "OPTIONS" || req.method === "HEAD") return next();
  if (!WATCHED.test(req.path) || IS_LINK.test(req.path)) return next();
  const enter = () => {
    // Puede haber empezado otro enlace mientras esperaba.
    if (gate) return void gate.then(enter);
    writing++;
    let left = false;
    res.once("close", () => {
      if (left) return;
      left = true;
      writing--;
      if (writing === 0) onIdle?.();
    });
    next();
  };
  enter();
}

export class GateBusyError extends Error {}

/** Corre `fn` sin ninguna otra escritura de campeonatos a la par. */
export async function exclusively<T>(fn: () => Promise<T>): Promise<T> {
  while (gate) await gate;
  let open!: () => void;
  gate = new Promise<void>((r) => (open = r));
  try {
    if (writing > 0) {
      const idle = await new Promise<boolean>((resolve) => {
        const t = setTimeout(() => resolve(false), DRAIN_MS);
        onIdle = () => {
          clearTimeout(t);
          resolve(true);
        };
      });
      if (!idle) throw new GateBusyError();
    }
    return await fn();
  } finally {
    onIdle = null;
    gate = null;
    open();
  }
}
