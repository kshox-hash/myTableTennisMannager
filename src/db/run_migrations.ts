import fs   from "fs";
import path from "path";
import DB   from "./db_configuration";

const MIGRATIONS_DIR = path.join(__dirname, "migrations");

// Migraciones incrementales (seguras de re-ejecutar con IF NOT EXISTS).
// 000 se excluye porque tiene DROP TABLE CASCADE.
const INCREMENTAL = [
  "002_brackets.sql",
  "003_bracket_and_qualification.sql",
  "004_tournament_phases.sql",
  "005_checkin.sql",
  "006_enrollment_seed.sql",
  "007_tables.sql",
  "008_notifications.sql",
  "009_tournament_status.sql",
  "010_drop_checkin.sql",
  "011_match_set_scores.sql",
  "012_qualifiers_per_group.sql",
  "013_real_points_tiebreak.sql",
  "014_table_priority.sql",
  "015_played_table_number.sql",
  "016_match_referee.sql",
  "017_bracket_dead_slot.sql",
  "018_bracket_seed.sql",
  "019_group_position.sql",
  "020_group_match_schedule.sql",
  "021_ranking_points.sql",
  "022_drop_group_match_schedule.sql",
  "023_dispatch_priority.sql",
  "024_revert_dispatch_priority.sql",
  "025_drop_table_priority.sql",
  "026_user_active.sql",
  "027_tournament_organizers.sql",
  "028_activity_log.sql",
  "029_drop_user_active.sql",
  "030_checkin.sql",
  "031_player_registration_fields.sql",
  "032_dominant_hand.sql",
  "033_schedule_persist.sql",
  "034_match_player_indexes.sql",
  "035_tournaments_list_index.sql",
  "036_group_members_index.sql",
  "037_group_matches_tournament_index.sql",
  "038_tournament_visibility_category_priority.sql",
  "039_tournament_default_best_of_sets.sql",
  "040_public_filters_index.sql",
  "041_tournament_is_ranked.sql",
  "042_organizer_role.sql",
  "043_public_organizer_profile.sql",
  "044_doubles_categories.sql",
  "045_leagues.sql",
  "046_user_avatar.sql",
  "047_google_auth.sql",
  "048_manual_group_any_size.sql",
  "049_clubs.sql",
  "050_one_club_per_admin.sql",
  "051_club_admin.sql",
  "052_club_fee_frequency.sql",
  "053_category_seeding_in_progress.sql",
  "054_organizer_name.sql",
  "055_organizer_avatar.sql",
  "056_owner_not_member.sql",
  "057_notification_match.sql",
  "058_user_region.sql",
  "059_performance_indexes.sql",
  "060_match_result_reason.sql",
  "061_category_competition_format.sql",
  "062_device_tokens.sql",
  "063_called_out_of_order.sql",
  "064_enrollment_paid.sql",
  "065_referee_tokens.sql",
  "066_category_finished_early.sql",
  "067_tournament_contact_phone.sql",
  "068_tournament_ranking_level.sql",
  "069_tournament_days.sql",
  "070_club_flexible_dues.sql",
  "071_celebrations.sql",
  "072_doc_colors.sql",
  "073_account_deletion_password_reset.sql",
  "074_close_started_categories.sql",
  "075_repair_stuck_phases.sql",
  "076_enrollment_payment_method.sql",
  "077_gold_silver_categories.sql",
  "078_points_per_set.sql",
  "079_club_catalog.sql",
  "080_player_rubbers.sql",
  "081_enrollment_club_override.sql",
  "082_enrollment_attendance.sql",
  "083_bracket_group_slots.sql",
  "084_normalize_text_nfc.sql",
  "085_rankings.sql",
  "086_tournament_followers.sql",
  "087_app_downloads.sql",
  "088_double_no_show.sql",
  "089_bracket_slot_filled_at.sql",
  "090_bracket_slot_confirm.sql",
  "091_undo_points.sql",
  "092_undo_points_redo.sql",
  "093_demo_requests.sql",
  "094_ranking_log.sql",
  "095_superadmins.sql",
  "096_demo_accounts.sql",
  "097_community_hidden.sql",
  "098_demo_never_public.sql",
  "099_trial_accounts.sql",
  "100_trial_sent_to.sql",
  "101_match_cards.sql",
  "102_match_live_timeout.sql",
  "103_tournament_counts_myttm.sql",
  "104_account_links.sql",
  "105_account_link_requests.sql",
  "106_server_metrics.sql",
  "107_avatar_frames.sql",
  "108_user_gifts.sql",
  "109_paletitas.sql",
  "110_paletitas_grants.sql",
  "111_paletitas_news.sql",
  "112_shop_animals.sql",
  "113_shop_classics.sql",
  "114_referees.sql",
  "115_group_auto_referee.sql",
  "116_ranking_player_aliases.sql",
  "117_shop_free_animals.sql",
  "118_polls.sql",
  "119_trial_closed_demo.sql",
  "120_guardian_consent.sql",
  "121_public_profile.sql",
  "122_group_schedule.sql",
];

export async function runMigrations(): Promise<void> {
  const pool = DB.getPool();
  const client = await pool.connect();

  try {
    // Tabla de control (una sola vez)
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        migration VARCHAR(120) PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    for (const file of INCREMENTAL) {
      const { rows } = await client.query(
        "SELECT 1 FROM schema_migrations WHERE migration = $1",
        [file]
      );
      if (rows.length > 0) continue; // ya aplicada

      const filePath = path.join(MIGRATIONS_DIR, file);
      if (!fs.existsSync(filePath)) {
        // Antes esto era un warning y seguía de largo — en producción el
        // build no copiaba los .sql a dist/ y todas las migraciones se
        // saltaban en silencio sin que el server nunca se enterara.
        throw new Error(`[migrations] archivo no encontrado: ${file} (¿el build copió src/db/migrations a dist/?)`);
      }

      const sql = fs.readFileSync(filePath, "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (migration) VALUES ($1)",
          [file]
        );
        await client.query("COMMIT");
        console.log(`[migrations] ✓ ${file}`);
      } catch (err) {
        await client.query("ROLLBACK");
        console.error(`[migrations] ✗ ${file}:`, err);
        throw err;
      }
    }
  } finally {
    client.release();
  }
}
