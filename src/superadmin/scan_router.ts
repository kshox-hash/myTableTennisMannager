import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../middlewares/wrap_async_middleware";
import { authRequired } from "../middlewares/auth_required_middleware";
import DB from "../db/db_configuration";
import { scanConfigured, scanErrorMessage, scanSheet, type SheetScan } from "./sheet_scan";

// Escáner de hojas de grupo: por ahora solo para estas cuentas (sin importar el rol).
export const SCAN_EMAILS = ["josepenacurihual@gmail.com"];

const router = Router();

router.use(authRequired, (req, res, next) => {
  DB.getPool()
    .query<{ email: string }>(`SELECT email FROM users WHERE id_user = $1 AND deleted_at IS NULL`, [req.user!.id_user])
    .then((r) => {
      const email = (r.rows[0]?.email ?? "").trim().toLowerCase();
      if (!SCAN_EMAILS.includes(email)) return res.status(403).json({ ok: false, message: "Acceso denegado" });
      return next();
    })
    .catch(next);
});

// POST /api/v1/scan/scan-sheet { image: base64, mediaType }
// Solo lee y devuelve; no guarda resultados.
const scanSchema = z.object({
  image: z.string().min(100).max(12_000_000),
  mediaType: z.enum(["image/jpeg", "image/png", "image/webp"]).default("image/jpeg"),
});
router.post(
  "/scan-sheet",
  asyncHandler(async (req, res) => {
    if (!scanConfigured()) {
      res.status(503).json({ ok: false, message: "Falta ANTHROPIC_API_KEY en el servidor" });
      return;
    }
    const body = scanSchema.parse(req.body);
    const t0 = Date.now();
    let data: SheetScan;
    try {
      data = await scanSheet(body.image, body.mediaType);
    } catch (e) {
      const message = scanErrorMessage(e);
      if (!message) throw e;
      console.error("[scan-sheet]", e);
      res.status(502).json({ ok: false, message });
      return;
    }
    res.json({ ok: true, data, ms: Date.now() - t0 });
  })
);

export default router;
