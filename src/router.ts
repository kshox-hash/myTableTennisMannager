import type { Express } from "express";

import authRouter        from "./auth/router/auth_router";
import tournamentRouter  from "./tournament/router/tournament_router";
import enrollmentsRouter from "./enrollment/router/enrollment_router";
import calendarRouter    from "./routes/calendar_router";
import userRouter        from "./routes/user_router";
import bracketsRouter    from "./brackets/router/brackets_router";
import phaseRouter       from "./tournament/phases/tournament_phase_router";
import dashboardRouter   from "./tournament/dashboard/tournament_dashboard_router";
import tablesRouter      from "./tournament/tables/tables_router";
import scheduleRouter    from "./tournament/schedule/schedule_router";
import publicTournamentRouter from "./tournament/public/public_tournament_router";
import playerRouter      from "./player/player_router";
import matchesRouter    from "./brackets/matches/matches_router";
import seedingRouter    from "./brackets/seeding/seeding_router";
import notificationsRouter from "./notifications/notifications_router";
import rankingRouter        from "./ranking/ranking_router";
import organizersRouter     from "./tournament/organizers/tournament_organizers_router";
import doublesRouter         from "./tournament/doubles/doubles_router";
import leaguesRouter         from "./leagues/leagues_router";
import appVersionRouter      from "./routes/app_version_router";
import clubsRouter           from "./clubs/clubs_router";
import superadminRouter      from "./superadmin/superadmin_router";
import scanRouter            from "./superadmin/scan_router";
import demoRouter            from "./demo/demo_router";
import practiceRouter        from "./demo/practice_router";
import refereesRouter        from "./referees/referees_router";
import pollsRouter           from "./polls/polls_router";

import { errorMiddleware } from "./middlewares/error_middleware";
import { startPhaseScheduler } from "./tournament/phases/phase_scheduler";
import { startTableScheduleScheduler } from "./tournament/schedule/table_schedule_scheduler";
import { startQueueNoticeScheduler } from "./tournament/schedule/queue_notice_scheduler";
import { startTournamentReminderScheduler } from "./tournament/schedule/tournament_reminder_scheduler";
import { followersRouter } from "./notifications/followers";

const path    = "api";
const version = "v1";

export default function registerRoutes(app: Express) {
  app.use(`/${path}/${version}/auth`,        authRouter);
  // Seguir un campeonato como visita: antes que el resto de /tournament para
  // que "/me/following" no lo capture una ruta genérica "/:id/...".
  app.use(`/${path}/${version}/tournament`,  followersRouter);
  app.use(`/${path}/${version}/tournament`,  tournamentRouter);
  app.use(`/${path}/${version}/enrollments`, enrollmentsRouter);
  app.use(`/${path}/${version}/calendar`,    calendarRouter);
  app.use(`/${path}/${version}/users`,       userRouter);
  app.use(`/${path}/${version}/bracket`,     bracketsRouter);
  app.use(`/${path}/${version}/tournament`,  phaseRouter);
  app.use(`/${path}/${version}/tournament`,  dashboardRouter);
  app.use(`/${path}/${version}/tournament`,  tablesRouter);
  app.use(`/${path}/${version}/tournament`,  scheduleRouter);
  app.use(`/${path}/${version}/tournament`,  publicTournamentRouter);
  app.use(`/${path}/${version}/player`,      playerRouter);
  app.use(`/${path}/${version}/bracket`,     matchesRouter);
  app.use(`/${path}/${version}/bracket`,     seedingRouter);
  app.use(`/${path}/${version}/notifications`, notificationsRouter);
  app.use(`/${path}/${version}/ranking`,     rankingRouter);
  app.use(`/${path}/${version}/tournament`,  organizersRouter);
  app.use(`/${path}/${version}/tournament`,  doublesRouter);
  app.use(`/${path}/${version}/leagues`,     leaguesRouter);
  app.use(`/${path}/${version}/clubs`,       clubsRouter);
  app.use(`/${path}/${version}/superadmin`,  superadminRouter);
  app.use(`/${path}/${version}/scan`,        scanRouter);
  app.use(`/${path}/${version}/app`,         appVersionRouter);
  app.use(`/${path}/${version}/demo-requests`, demoRouter);
  app.use(`/${path}/${version}/practice`,  practiceRouter);
  app.use(`/${path}/${version}/referees`,  refereesRouter);
  app.use(`/${path}/${version}/polls`,     pollsRouter);

  // Scheduler: revisa cada 30s si hay torneos programados para iniciar
  startPhaseScheduler();
  // Scheduler: revisa cada 30s si hay partidos con horario confirmado
  // (SchedulePanel → "Confirmar y guardar") que ya deban activarse en mesa
  startTableScheduleScheduler();
  startQueueNoticeScheduler();
  startTournamentReminderScheduler();

  // Debe ir después de todas las rutas
  app.use(errorMiddleware);
}
