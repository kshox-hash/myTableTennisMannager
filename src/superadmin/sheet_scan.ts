import Anthropic from "@anthropic-ai/sdk";

// Prueba (solo superadmin): lee la foto de una hoja de grupo llenada a mano y
// devuelve los partidos. No guarda nada: el resultado solo se muestra.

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
        required: ["numero", "izq", "der", "sets", "gana", "wo", "duda"],
        properties: {
          numero: { type: "integer" },
          izq: { type: "string" },
          der: { type: "string" },
          sets: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["izq", "der", "gana"],
              properties: {
                izq: { type: ["integer", "null"] },
                der: { type: ["integer", "null"] },
                gana: { type: "string", enum: ["izq", "der", "ninguno"] },
              },
            },
          },
          gana: { type: "string", enum: ["izq", "der", "ninguno"] },
          wo: { type: "boolean" },
          duda: { type: ["string", "null"] },
        },
      },
    },
  },
} as const;

const PROMPT = `Esta es la foto de una hoja de grupo de un torneo de tenis de mesa, llenada a mano.
Arriba está el número de grupo y al lado la mesa. Abajo hay 6 bloques "PARTIDO N · a vs b"; cada bloque tiene impresos los nombres del jugador izquierdo y derecho, 5 filas de set (dos cajitas de dígitos y un círculo por jugador), una fila "GANA EL PARTIDO" con un círculo por jugador y un círculo W.O.

Lee cada partido:
- izq / der: los nombres impresos, tal cual.
- sets: solo las filas con algo escrito, en orden. Junta las dos cajitas en un número (una cajita vacía a la izquierda = número de un dígito). gana = el lado cuyo círculo del set está relleno, o "ninguno".
- gana: el círculo relleno en "GANA EL PARTIDO", o "ninguno".
- wo: true si el círculo W.O. está relleno.
- duda: si un número o círculo no se lee bien, o algo está tachado o corregido, descríbelo corto en español; si no, null.
No inventes: lo que no se lea va en null. jugadores = los nombres de la lista de arriba si la hay, si no los de los partidos sin repetir.`;

export type SheetScan = {
  grupo: string | null;
  mesa: string | null;
  jugadores: string[];
  partidos: {
    numero: number; izq: string; der: string;
    sets: { izq: number | null; der: number | null; gana: "izq" | "der" | null }[];
    gana: "izq" | "der" | null; wo: boolean; duda: string | null;
  }[];
};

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
  const raw = JSON.parse(text) as SheetScan;
  // "ninguno" → null (el esquema no usa null en los enums).
  const side = (v: unknown) => (v === "izq" || v === "der" ? v : null);
  for (const p of raw.partidos) {
    p.gana = side(p.gana);
    for (const st of p.sets) st.gana = side(st.gana);
  }
  return raw;
}
