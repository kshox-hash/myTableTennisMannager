import { Router } from "express";
import { asyncHandler } from "../middlewares/wrap_async_middleware";
import { authRequired } from "../middlewares/auth_required_middleware";
import { requireRole } from "../middlewares/require_role_middleware";
import { createPracticeTournament, deletePracticeTournament, findPracticeTournament, isPlayingPractice } from "./demo_seeder";

// /api/v1/practice — campeonato de práctica del recorrido guiado (ver
// createPracticeTournament en demo_seeder.ts). Solo organizadores.
const router = Router();
router.use(authRequired, requireRole("admin"));

// GET — el campeonato de práctica de la cuenta, si tiene.
router.get(
  "/",
  asyncHandler(async (req, res) => {
    const id = await findPracticeTournament(req.user!.id_user);
    return res.json({ ok: true, data: { id_tournament: id, playing: !!id && (await isPlayingPractice(req.user!.id_user, id)) } });
  })
);

// POST — lo arma (unos segundos); si ya existe, devuelve ese. Con { renew: true }
// borra el que había y lo arma de nuevo (los viejos no inscribían al dueño).
router.post(
  "/",
  asyncHandler(async (req, res) => {
    if (req.body?.renew === true) await deletePracticeTournament(req.user!.id_user);
    const id = await createPracticeTournament(req.user!.id_user);
    return res.status(201).json({ ok: true, data: { id_tournament: id } });
  })
);

// DELETE — lo borra con sus jugadores ficticios.
router.delete(
  "/",
  asyncHandler(async (req, res) => {
    await deletePracticeTournament(req.user!.id_user);
    return res.json({ ok: true });
  })
);

export default router;
