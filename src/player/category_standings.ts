import DB from "../db/db_configuration";
import { ITTF_POINTS, SILVER_GENERAL_DIVISOR, type RankingLevel } from "../ranking/ittf_points";
import { PlayerRepository } from "./player_repository";

const repo = new PlayerRepository();

// Posiciones finales de una categoría con los puntos de ranking de cada
// puesto, igual que la pestaña Ranking del admin: tabla ITTF del nivel del
// campeonato; la Plata vale un cuarto; no puntuable = 0. La usan la ruta del
// jugador y la pública (Comunidad).
export async function categoryStandingsWithPoints(id_tournament: string, id_category: string) {
  const data = await repo.getCategoryStandings(id_tournament, id_category);
  const info = await DB.getPool().query<{ ranking_level: RankingLevel; is_ranked: boolean; is_silver: boolean }>(
    `SELECT t.ranking_level, t.is_ranked,
            EXISTS (SELECT 1 FROM tournament_categories g WHERE g.silver_category_id = tc.id_category) AS is_silver
       FROM tournament_categories tc JOIN tournaments t ON t.id_tournament = tc.id_tournament
      WHERE tc.id_category = $1`,
    [id_category]
  );
  const meta = info.rows[0];
  const table = meta ? ITTF_POINTS[meta.ranking_level] ?? ITTF_POINTS.local : ITTF_POINTS.local;
  const pointsFor = (position: number) => {
    if (!meta?.is_ranked) return 0;
    const size = position <= 2 ? position : Math.pow(2, Math.ceil(Math.log2(position)));
    const pts = (table as Record<number, number>)[size] ?? 0;
    return meta.is_silver ? Math.round(pts / SILVER_GENERAL_DIVISOR) : pts;
  };
  const standings = data.standings.map((r: any) => ({ ...r, points: pointsFor(Number(r.position)) }));
  return { ...data, standings };
}
