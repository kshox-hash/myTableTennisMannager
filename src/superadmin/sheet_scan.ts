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

const PROMPT = `Esta es la foto de una hoja de grupo de un torneo de tenis de mesa, llenada a mano. Puede venir girada o con sombra.
Arriba está el número de grupo y la mesa. Abajo hay bloques "PARTIDO N · a vs b" (3, 6 o 10 según el grupo); cada bloque tiene impresos el nombre del jugador izquierdo y del derecho, y 5 filas de set con: un círculo "GANA" por jugador (izq y der, en ese orden) y dos cajitas de "PUNTOS DEL QUE PERDIÓ". Al final del bloque hay una fila "NO SE PRESENTÓ / SE RETIRÓ" con un círculo por jugador.

Lee cada partido:
- izq / der: los nombres impresos, tal cual.
- sets: solo las filas con algo marcado o escrito, en orden; fila = el número de la fila (1 a 5).
  - gana: el lado cuyo círculo está relleno; "ambos" si están rellenos los dos; "ninguno" si ninguno.
  - perdedor: los puntos escritos en las cajitas como un número (cajita izquierda vacía = número de un dígito; "0" es un número válido). null si están vacías o no se leen.
- no_jugo: el lado cuyo círculo "NO SE PRESENTÓ / SE RETIRÓ" está relleno; "ambos" o "ninguno" igual que arriba.
- duda: si algo está tachado, corregido, rayado, fuera de su casilla o no se lee bien, descríbelo corto en español (ej. "set 2: el 7 puede ser 1"); si no, null.
Un círculo con una cruz, un visto o un rayado fuerte cuenta como relleno; uno tachado para anularlo no cuenta (anótalo en duda).
No inventes ni corrijas: copia lo que está escrito, aunque no cuadre. jugadores = los nombres de la lista de arriba si la hay, si no los de los partidos sin repetir.`;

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
        if (s.fila !== i + 1) dudas.push(`${n}: hay una fila vacía antes`);
        const loser = s.perdedor;
        if (loser != null && (loser < 0 || loser > 40)) dudas.push(`${n}: ${loser} puntos no es posible`);
        if (s.gana === "ambos") { dudas.push(`${n}: están marcados los dos círculos`); sets.push({ izq: null, der: null, gana: null }); return; }
        if (s.gana === "ninguno") {
          dudas.push(loser == null ? `${n}: no se lee nada` : `${n}: tiene puntos pero falta marcar quién ganó`);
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
      } else if (no) {
        gana = no === "izq" ? "der" : "izq";
      } else if (!sets.length) {
        dudas.push("No hay sets anotados");
      } else if (wi === wd) {
        dudas.push(`Van ${wi}-${wd} en sets: falta un set o hay uno mal marcado`);
      } else {
        gana = wi > wd ? "izq" : "der";
        // Al mejor de 3 se gana con 2 sets, al mejor de 5 con 3.
        const top = Math.max(wi, wd), bottom = Math.min(wi, wd);
        if (top < 2 || (top === 2 && bottom === 2) || top > 3) dudas.push(`${top}-${bottom} en sets no es un resultado que termine el partido`);
      }

      return {
        numero: p.numero, izq: p.izq, der: p.der, sets, gana,
        wo: no != null, no_jugo: no, duda: dudas.length ? dudas.join(" · ") : null,
      };
    }),
  };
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
  if (res.stop_reason === "refusal") throw new Error("La IA no quiso leer la imagen");
  if (res.stop_reason === "max_tokens") throw new Error("La respuesta quedó cortada");
  const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  return resolveScan(JSON.parse(text) as RawScan);
}
