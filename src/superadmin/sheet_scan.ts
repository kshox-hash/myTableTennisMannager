import Anthropic from "@anthropic-ai/sdk";

// Prueba (solo superadmin): lee la foto de una hoja de grupo llenada a mano y
// devuelve los partidos. No guarda nada: el resultado solo se muestra.
//
// Formato de la hoja: por set el árbitro rellena el círculo del que ganó y
// escribe solo los puntos del que perdió. Los puntos del ganador se calculan
// acá (11, o 2 más que el perdedor si pasó de 10). Abajo de cada partido hay
// un círculo por jugador "No se presentó / se retiró".

const SIDE = { type: "string", enum: ["izq", "der", "ninguno", "ambos"] } as const;

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["grupo", "mesa", "jugadores", "partidos"],
  properties: {
    grupo: { type: ["string", "null"] },
    mesa: { type: ["string", "null"] },
    jugadores: { type: "array", items: { type: "string" } },
    partidos: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["numero", "izq", "der", "sets", "no_jugo", "duda"],
        properties: {
          numero: { type: "integer" },
          izq: { type: "string" },
          der: { type: "string" },
          sets: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["fila", "gana", "perdedor"],
              properties: {
                fila: { type: "integer" },
                gana: SIDE,
                perdedor: { type: ["integer", "null"] },
              },
            },
          },
          no_jugo: SIDE,
          duda: { type: ["string", "null"] },
        },
      },
    },
  },
} as const;

const PROMPT = `Esta es la foto de la zona de partidos de una hoja de grupo de un torneo de tenis de mesa, llenada a mano. Puede venir girada o con sombra. Los jugadores van solo por número (los nombres no salen en la foto).
Hay hasta 6 bloques "PARTIDO N" (algunos lugares pueden estar vacíos); debajo de ese título dice "a v/s b". Cada bloque tiene una fila por set (3, 5 o 7): el círculo "GANA a" a la izquierda, el número del set al centro, el círculo "GANA b" a la derecha y, al final de la fila, dos cajitas de "PUNTOS DEL QUE PERDIÓ". Después viene una fila marcada con "X" ("NO VINO O SE RETIRÓ") con un círculo por jugador, y al final una línea "GANA EL" donde el árbitro puede escribir a mano el número del ganador.

Devuelve TODOS los bloques impresos, también los que están sin llenar (sets vacío, no_jugo "ninguno", duda null). Si en la foto sale más de una hoja, devuelve los bloques de todas aunque se repita el número.

Lee cada partido:
- izq / der: los números impresos en "a v/s b" (izq = a, der = b), como texto.
- numero: el N impreso en "PARTIDO N".
- sets: solo las filas con algo marcado o escrito, en orden; fila = el número de la fila (1 a 7).
  - gana: el lado cuyo círculo está relleno; "ambos" si están rellenos los dos; "ninguno" si ninguno.
  - perdedor: los puntos escritos en las cajitas como un número (cajita izquierda vacía = número de un dígito; "0" es un número válido). null si están vacías o no se leen.
- no_jugo: el lado cuyo círculo de la fila "X" (NO VINO O SE RETIRÓ) está relleno; "ambos" o "ninguno" igual que arriba.
- duda: si el número escrito en "GANA EL" no coincide con los círculos, dilo (ej. "GANA EL dice 4 pero los círculos dan al 1"); si escribieron "GANA EL" pero no hay ningún círculo marcado, dilo también. Si algo está tachado, corregido, rayado, fuera de su casilla o no se lee bien, descríbelo corto en español (ej. "set 2: el 7 puede ser 1"); si no, null.
Un círculo con una cruz, un visto o un rayado fuerte cuenta como relleno; uno tachado para anularlo no cuenta (anótalo en duda).
No inventes ni corrijas: copia lo que está escrito, aunque no cuadre. grupo: lo impreso después de "GRUPO" arriba de la zona (sin la mesa); mesa: el número después de "MESA"; null si no aparecen. jugadores: lista vacía.`;

type Side = "izq" | "der" | null;

export type SheetScan = {
  grupo: string | null;
  mesa: string | null;
  jugadores: string[];
  partidos: {
    numero: number; izq: string; der: string;
    sets: { izq: number | null; der: number | null; gana: Side }[];
    gana: Side; wo: boolean; no_jugo: Side | "ambos"; duda: string | null;
  }[];
};

type RawSide = "izq" | "der" | "ninguno" | "ambos";
type RawScan = {
  grupo: string | null;
  mesa: string | null;
  jugadores: string[];
  partidos: {
    numero: number; izq: string; der: string;
    sets: { fila: number; gana: RawSide; perdedor: number | null }[];
    no_jugo: RawSide; duda: string | null;
  }[];
};

/** Puntos del ganador de un set sabiendo los del que perdió. */
export function winnerPoints(loser: number): number {
  return loser >= 10 ? loser + 2 : 11;
}

/** Pasa lo leído (círculo + puntos del perdedor) a sets completos, ganador del partido y dudas. */
export function resolveScan(raw: RawScan): SheetScan {
  return {
    grupo: raw.grupo,
    mesa: raw.mesa,
    jugadores: raw.jugadores,
    partidos: raw.partidos.map((p) => {
      const dudas: string[] = p.duda ? [p.duda] : [];
      const sets: SheetScan["partidos"][number]["sets"] = [];
      let wi = 0, wd = 0;
      const rows = [...p.sets].sort((a, b) => a.fila - b.fila);
      rows.forEach((s, i) => {
        const n = `Set ${s.fila}`;
        if (s.fila !== i + 1) dudas.push(`${n}: el set anterior quedó vacío`);
        const loser = s.perdedor;
        if (loser != null && (loser < 0 || loser > 40)) dudas.push(`${n}: ${loser} puntos no es un resultado posible`);
        if (s.gana === "ambos") { dudas.push(`${n}: hay dos ganadores marcados`); sets.push({ izq: null, der: null, gana: null }); return; }
        if (s.gana === "ninguno") {
          dudas.push(loser == null ? `${n}: no se lee nada` : `${n}: falta marcar quién ganó`);
          sets.push({ izq: null, der: null, gana: null });
          return;
        }
        if (loser == null) dudas.push(`${n}: falta anotar los puntos del que perdió`);
        const win = loser == null ? null : winnerPoints(loser);
        if (s.gana === "izq") { wi++; sets.push({ izq: win, der: loser, gana: "izq" }); }
        else { wd++; sets.push({ izq: loser, der: win, gana: "der" }); }
      });

      let gana: Side = null;
      const no = p.no_jugo === "ninguno" ? null : p.no_jugo;
      if (no === "ambos") {
        // Doble W.O.: nadie gana.
        dudas.splice(p.duda ? 1 : 0);
      } else if (no) {
        gana = no === "izq" ? "der" : "izq";
        // Se retiró a mitad de partido: es normal que un set quede incompleto.
        dudas.splice(p.duda ? 1 : 0);
      } else if (!sets.length) {
        if (!dudas.length) dudas.push("Sin anotar");
      } else if (wi === wd) {
        dudas.push(`Quedó ${wi} - ${wd} en sets: nadie ganó el partido`);
      } else {
        gana = wi > wd ? "izq" : "der";
        // El "mejor de" lo revisa la web con el formato real del partido.
      }

      return {
        numero: p.numero, izq: p.izq, der: p.der, sets, gana,
        wo: no != null, no_jugo: no, duda: dudas.length ? dudas.join(" · ") : null,
      };
    }),
  };
}

/** Falla de lectura con un mensaje que se puede mostrar tal cual. */
export class ScanError extends Error {}

/** Error de la IA → qué decirle a la mesa. null = no es de la IA. */
export function scanErrorMessage(e: unknown): string | null {
  if (e instanceof ScanError) return e.message;
  if (e instanceof SyntaxError) return "La IA respondió algo que no se entiende. Saca la foto de nuevo.";
  if (e instanceof Anthropic.APIConnectionError) return "No se pudo conectar con la IA. Inténtalo de nuevo.";
  if (e instanceof Anthropic.APIError) {
    if (/credit balance/i.test(e.message)) return "Se acabó el saldo de la cuenta de IA.";
    if (e.status === 401 || e.status === 403) return "La clave de la IA no es válida.";
    if (e.status === 429 || (e.status ?? 0) >= 500) return "La IA está ocupada. Espera unos segundos e inténtalo de nuevo.";
    return "La IA no pudo leer esta foto. Saca otra.";
  }
  return null;
}

let client: Anthropic | null = null;

export function scanConfigured(): boolean {
  return !!process.env.ANTHROPIC_API_KEY;
}

export async function scanSheet(imageBase64: string, mediaType: "image/jpeg" | "image/png" | "image/webp"): Promise<SheetScan> {
  client ??= new Anthropic();
  const res = await client.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA as unknown as Record<string, unknown> } },
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: mediaType, data: imageBase64 } },
        { type: "text", text: PROMPT },
      ],
    }],
  });
  if (res.stop_reason === "refusal") throw new ScanError("La IA no quiso leer la imagen. Saca otra foto.");
  if (res.stop_reason === "max_tokens") throw new ScanError("La lectura quedó cortada. Saca la foto de nuevo.");
  const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  return resolveScan(JSON.parse(text) as RawScan);
}
