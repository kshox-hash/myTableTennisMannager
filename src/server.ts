// src/app.ts
// dotenv PRIMERO de todo: los módulos que se importan abajo (r2_client, db
// config, etc.) leen process.env en su carga — si dotenv corre después, ven
// el entorno vacío. En Render no pasa (las env vars ya están en el proceso),
// pero en local con .env el orden importa.
import "dotenv/config";
import express from "express";
import http from "http";

import config from "./config";
import router from "./router";
import { runMigrations } from "./db/run_migrations";
import DB from "./db/db_configuration";
import { loadSuperadmins } from "./core/constants/roles";
import { cleanupExpiredDemos } from "./demo/demo_seeder";
import { startMetricsRecorder } from "./core/health/metrics_recorder";

class Server {
    private app : express.Express;
    private service! : http.Server;
    private PORT : number = parseInt(process.env.PORT ?? "3000", 10)

    constructor( ){
        this.app = express()
    }

    async start(){
        await runMigrations();
        // Súper usuarios agregados desde el panel (se refresca cada minuto).
        await loadSuperadmins(DB.getPool());
        // Registro por minuto de cómo se porta el servidor (tabla server_metrics).
        startMetricsRecorder();
        setInterval(() => void loadSuperadmins(DB.getPool()), 60_000).unref();
        // Cuentas demo vencidas: se borran con todo lo que crearon (cada hora).
        const sweepDemos = () => void cleanupExpiredDemos().catch((e) => console.error("[demo] limpieza", e));
        setTimeout(sweepDemos, 30_000).unref();
        setInterval(sweepDemos, 60 * 60_000).unref();

        config(this.app);
        router(this.app);

        this.service! = this.app.listen(this.PORT,"0.0.0.0", () => {
            console.log("server up")
        })

        return this.service!
    }

    async close(){
        this.service!.close();
        console.log("server stopped")

    }
}

const server = new Server()

// Si el arranque falla (ej. una migración rota) esto antes quedaba como una
// unhandled promise rejection silenciosa — Render podía marcar el deploy
// "vivo" mientras en realidad nunca llegó a app.listen(). Ahora se loguea
// fuerte y se corta el proceso: Render lo ve como deploy fallido de una,
// no como un estado ambiguo a medio arrancar.
server.start().catch((err) => {
  console.error("[server] no se pudo arrancar:", err);
  process.exit(1);
});

export default server;




 