import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../middlewares/wrap_async_middleware";
import { authRequired } from "../middlewares/auth_required_middleware";
import { requireRole } from "../middlewares/require_role_middleware";
import { createPoll, deletePoll, listForAdmin, listForPlayer, listTournaments, setPollOpen, tournamentPlayers, vote } from "./polls_repository";

// /api/v1/polls — votaciones de un campeonato: solo sus inscritos las ven y
// votan. Las de /admin son solo del superadmin.
const router = Router();

// GET /api/v1/polls — las abiertas y las que cerraron hace poco.
router.get(
  "/",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => res.json({ ok: true, data: await listForPlayer(req.user!.id_user) }))
);

// POST /api/v1/polls/:id/vote — body { id_option }. Se puede cambiar mientras está abierta.
router.post(
  "/:id/vote",
  authRequired,
  requireRole(["admin", "player"]),
  asyncHandler(async (req, res) => {
    const p = z.object({ id: z.string().uuid(), id_option: z.string().uuid() }).safeParse({ ...req.body, id: req.params.id });
    if (!p.success) return res.status(400).json({ ok: false, message: "Elige una opción" });
    const r = await vote(p.data.id, req.user!.id_user, p.data.id_option);
    if (r === null) return res.status(404).json({ ok: false, message: "Esta votación ya no existe" });
    if (!r) return res.status(409).json({ ok: false, message: "Esta votación ya cerró" });
    return res.json({ ok: true });
  })
);

const admin = [authRequired, requireRole("superadmin")];

// GET /api/v1/polls/admin — todas, con los votos.
router.get("/admin", ...admin, asyncHandler(async (_req, res) => res.json({ ok: true, data: await listForAdmin() })));

// POST /api/v1/polls/admin — lanzar una votación.
router.post(
  "/admin",
  ...admin,
  asyncHandler(async (req, res) => {
    const p = z
      .object({
        id_tournament: z.string().uuid(),
        question: z.string().trim().min(3).max(200),
        description: z.string().trim().max(500).nullish(),
        show_results: z.boolean().default(true),
        closes_at: z.string().datetime({ offset: true }).nullish(),
        // true = las opciones son todos los inscritos del campeonato (no hay que escribirlas).
        all_players: z.boolean().default(false),
        options: z
          .array(z.object({ label: z.string().trim().min(1).max(120), id_user: z.string().uuid().nullish() }))
          .max(30)
          .default([]),
      })
      .refine((d) => d.all_players || d.options.length >= 2)
      .safeParse(req.body);
    if (!p.success) return res.status(400).json({ ok: false, message: "Elige el campeonato, escribe la pregunta y al menos 2 opciones" });
    const id = await createPoll(p.data, req.user!.id_user);
    if (!id) return res.status(400).json({ ok: false, message: "Este campeonato tiene menos de 2 inscritos" });
    return res.status(201).json({ ok: true, data: { id_poll: id } });
  })
);

// GET /api/v1/polls/admin/tournaments — para elegir de qué campeonato es.
router.get("/admin/tournaments", ...admin, asyncHandler(async (_req, res) => res.json({ ok: true, data: await listTournaments() })));

// GET /api/v1/polls/admin/tournaments/:id/players — sus inscritos, para sumarlos como opciones.
router.get(
  "/admin/tournaments/:id/players",
  ...admin,
  asyncHandler(async (req, res) => {
    const p = z.string().uuid().safeParse(req.params.id);
    if (!p.success) return res.status(400).json({ ok: false, message: "Campeonato inválido" });
    return res.json({ ok: true, data: await tournamentPlayers(p.data) });
  })
);

// PATCH /api/v1/polls/admin/:id — body { open }: reabrir o cerrar.
router.patch(
  "/admin/:id",
  ...admin,
  asyncHandler(async (req, res) => {
    const p = z.object({ id: z.string().uuid(), open: z.boolean() }).safeParse({ ...req.body, id: req.params.id });
    if (!p.success) return res.status(400).json({ ok: false, message: "Datos inválidos" });
    if (!(await setPollOpen(p.data.id, p.data.open))) return res.status(404).json({ ok: false, message: "Esta votación ya no existe" });
    return res.json({ ok: true });
  })
);

// DELETE /api/v1/polls/admin/:id — borrarla con sus votos.
router.delete(
  "/admin/:id",
  ...admin,
  asyncHandler(async (req, res) => {
    const p = z.string().uuid().safeParse(req.params.id);
    if (!p.success || !(await deletePoll(p.data))) return res.status(404).json({ ok: false, message: "Esta votación ya no existe" });
    return res.json({ ok: true });
  })
);

export default router;
