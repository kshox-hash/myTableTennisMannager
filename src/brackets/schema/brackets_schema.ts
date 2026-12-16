import { z } from "zod";

export const generateGroupsSchema = z
  .object({
    best_of_sets: z.union([z.literal(1), z.literal(3), z.literal(5), z.literal(7)]).optional(),
    // "1 set a 21 puntos": solo tiene sentido junto con best_of_sets=1, pero
    // no se valida la combinación acá — el default (11) cubre todo lo demás.
    points_per_set: z.union([z.literal(11), z.literal(21)]).optional(),
    split_fours: z.array(z.number().int().min(0)).max(64).optional(),
    // Cómo armar los grupos: "normal" (prioriza grupos de 3, el de siempre)
    // o "fours" (prioriza grupos de 4). Sin este campo, las categorías Oro
    // (ver silver_category_id) arman de a 4 y el resto usa "normal".
    group_size_mode: z.enum(["normal", "fours"]).optional(),
  })
  .strict();

const setScoreSchema = z.object({
  p1: z.number().int().min(0).max(99),
  p2: z.number().int().min(0).max(99),
});

export const matchResultSchema = z
  .object({
    // Falta solo con "double_no_show": no se presentó ninguno y no hay ganador.
    winner_id: z.string().uuid("winner_id inválido").optional(),
    sets_player1: z.number().int().min(0).max(7),
    sets_player2: z.number().int().min(0).max(7),
    walkover: z.boolean().optional(),
    set_scores: z.array(setScoreSchema).max(7).optional(),
    // Motivo de un resultado no jugado (lesión, abandono, no se presentó,
    // descalificación, no se presentó ninguno) — ver 060 y 088. Implica walkover.
    result_reason: z.enum(["no_show", "injury", "retired", "disqualified", "double_no_show"]).optional(),
  })
  .strict()
  .refine((r) => r.result_reason === "double_no_show" || !!r.winner_id, {
    message: "Falta el ganador del partido",
    path: ["winner_id"],
  });

// Marcador parcial "en vivo": los sets jugados hasta ahora, sin cerrar el
// partido (no hay ganador todavía). El último set puede ir a medias.
export const liveScoreSchema = z
  .object({
    set_scores: z.array(setScoreSchema).max(7),
    // Tarjetas del partido (amarilla, amarilla+roja 1 y 2 puntos, roja).
    cards: z
      .array(
        z
          .object({
            player: z.union([z.literal(1), z.literal(2)]),
            kind: z.enum(["yellow", "yr1", "yr2", "red"]),
            set: z.number().int().min(1).max(7),
          })
          .strict(),
      )
      .max(20)
      .optional(),
    // Tiempo muerto en curso (null = terminó); se muestra en vivo.
    // También el peloteo antes de empezar ({ kind: "warmup" }): lo usa la transmisión.
    timeout: z
      .union([
        z.object({ player: z.union([z.literal(1), z.literal(2)]), ends_at: z.string().max(40) }).strict(),
        z.object({ kind: z.literal("warmup"), ends_at: z.string().max(40) }).strict(),
      ])
      .nullable()
      .optional(),
  })
  .strict();

export const generateBracketSchema = z
  .object({
    best_of_sets: z.union([z.literal(1), z.literal(3), z.literal(5), z.literal(7)]).optional(),
    points_per_set: z.union([z.literal(11), z.literal(21)]).optional(),
    bracket_size: z.number().int().positive().optional(),
  })
  .strict();

export const updateGroupQualifiersSchema = z
  .object({
    qualifiers_per_group: z.number().int().min(1).max(4),
  })
  .strict();

// Corregir el formato de los partidos que faltan por jugar.
export const setMatchesBestOfSchema = z
  .object({
    best_of_sets: z.union([z.literal(3), z.literal(5), z.literal(7)]),
  })
  .strict();

export const setMatchRefereeSchema = z
  .object({
    referee_id: z.string().uuid("referee_id inválido").nullable(),
  })
  .strict();

export const setGroupsManualSchema = z
  .object({
    groups: z.array(z.array(z.string().uuid()).min(2).max(4)).min(1),
    best_of_sets: z.union([z.literal(1), z.literal(3), z.literal(5), z.literal(7)]).optional(),
    points_per_set: z.union([z.literal(11), z.literal(21)]).optional(),
  })
  .strict();

export const addPlayerToGroupSchema = z
  .object({
    id_user: z.string().uuid("id_user inválido"),
  })
  .strict();

// Crear un grupo NUEVO manual, aparte de los que ya existen — para sumar
// jugadores que llegaron después del sorteo sin tocar los grupos que ya
// están jugando. A diferencia de los grupos automáticos (2 a 4, todos-
// contra-todos), un grupo manual puede arrancar vacío (0) y crecer a
// cualquier cantidad después, uno a la vez, vía POST /groups/:id/members —
// no tiene el tope de 4 que sí tienen los grupos automáticos.
export const createManualGroupSchema = z
  .object({
    member_user_ids: z.array(z.string().uuid()).max(200),
  })
  .strict();

// Postergar a un jugador YA sembrado en la ronda 1 a una pre-llave nueva
// (ronda 0), para liberar su lugar y poder sumar ahí a alguien que llegó
// tarde — mismo "crear una llave" que pidió el usuario, análogo a crear un
// grupo manual nuevo. Solo el id del jugador a postergar: el partido de
// ronda 1 y el cupo (1 o 2) se resuelven solos en el repositorio.
export const createBracketPreRoundMatchSchema = z
  .object({
    pull_user_id: z.string().uuid("pull_user_id inválido"),
  })
  .strict();

// Llenar el cupo vacío de una pre-llave manual ya creada — análogo a
// addPlayerToGroupSchema.
export const addPlayerToBracketMatchSchema = z
  .object({
    id_user: z.string().uuid("id_user inválido"),
  })
  .strict();

// Intercambiar dos jugadores de grupos distintos (cada uno toma el lugar del otro).
export const swapGroupMembersSchema = z
  .object({
    id_user_a: z.string().uuid("id_user_a inválido"),
    id_user_b: z.string().uuid("id_user_b inválido"),
  })
  .strict();

export const moveGroupMemberSchema = z
  .object({
    id_user: z.string().uuid("id_user inválido"),
    id_group_to: z.string().uuid("id_group_to inválido"),
  })
  .strict();

export type GenerateGroupsInput   = z.infer<typeof generateGroupsSchema>;
export type MatchResultInput      = z.infer<typeof matchResultSchema>;
export type GenerateBracketInput  = z.infer<typeof generateBracketSchema>;
export type UpdateGroupQualifiersInput = z.infer<typeof updateGroupQualifiersSchema>;
export type SetMatchRefereeInput = z.infer<typeof setMatchRefereeSchema>;
export type MoveGroupMemberBody = z.infer<typeof moveGroupMemberSchema>;
export type SetGroupsManualBody = z.infer<typeof setGroupsManualSchema>;
export type AddPlayerToGroupBody = z.infer<typeof addPlayerToGroupSchema>;
export type CreateManualGroupBody = z.infer<typeof createManualGroupSchema>;
export type CreateBracketPreRoundMatchBody = z.infer<typeof createBracketPreRoundMatchSchema>;
export type AddPlayerToBracketMatchBody = z.infer<typeof addPlayerToBracketMatchSchema>;
