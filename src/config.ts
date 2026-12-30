import express from "express";
import { normalizeTextBody } from "./middlewares/normalize_text_middleware";
import helmet  from "helmet";
import cors from "cors";
import compression from "compression";
import { requestMonitor } from "./core/health/system_monitor";
import { clearSharedCacheOnWrite } from "./core/http/shared_cache";
import { namePrivacy } from "./core/http/name_privacy";
import { writeGate } from "./middlewares/write_gate";

export default (app : express.Express) => {
    app.disable("x-powered-by");

    // Render (y cualquier PaaS) mete un proxy adelante que agrega el header
    // X-Forwarded-For con la IP real del cliente. Sin "trust proxy",
    // express-rate-limit ve la IP del proxy (una sola para TODOS) y además
    // tira ERR_ERL_UNEXPECTED_X_FORWARDED_FOR. `1` = confiar en 1 salto
    // (el load balancer de Render), no en toda la cadena.
    app.set("trust proxy", 1);

    // Tráfico para "Estado del sistema" (súper usuario): cuenta cada
    // petición, cuánto tardó y si fue error del servidor. Solo en memoria.
    app.use(requestMonitor);
    // Un cambio que salió bien borra las respuestas compartidas (ver shared_cache).
    app.use(clearSharedCacheOnWrite);

    // gzip de las respuestas JSON: antes ninguna iba comprimida (ej. los
    // partidos de un torneo, 85 KB → ~10 KB). Lo que más se nota en el
    // celular con datos móviles. threshold: no vale la pena bajo 1 KB.
    app.use(compression({ threshold: 1024 }));

    // La foto de la hoja escaneada llega en base64: necesita más
    // que el límite normal de 100 KB. Solo esa ruta.
    const bigJson = express.json({ limit: "12mb" });
    const json = express.json();
    app.use((req, res, next) => (req.path === "/api/v1/scan/scan-sheet" ? bigJson : json)(req, res, next));
    app.use(express.urlencoded({ extended : true}));
    // Todo texto entrante en forma compuesta (Ñ y tildes): ver normalize_text_middleware.
    app.use(normalizeTextBody);

    // Antes cors() sin opciones reflejaba CUALQUIER origen (Access-Control-Allow-Origin: *
    // efectivo). No era explotable para robar el token porque la API es
    // Bearer-only (nunca usa cookies), pero sí dejaba que cualquier sitio
    // hiciera fetch() directo a la API desde el navegador de un usuario
    // logueado si de algún otro modo conseguía el token (ej. XSS en un
    // sitio de terceros). Restringido al/los origen(es) real(es) del frontend.
    //
    // Los dominios conocidos viven acá. Para agregar otros SIN tocar código
    // (ej. un dominio de la Federación más adelante) hay dos variables de
    // entorno, ambas OPCIONALES y ADITIVAS (se suman a esta lista, no la
    // reemplazan) — se aceptan las dos con el mismo formato:
    //   CORS_ORIGINS       = https://uno.cl,https://dos.cl
    //   ALLOWED_ORIGINS    = https://uno.cl,https://dos.cl   (alias histórico)
    // Formato de cada valor: origen completo con esquema, separados por coma,
    // SIN barra final y SIN ruta. Ej: "https://www.myttm.cl" (no
    // "https://www.myttm.cl/" ni "www.myttm.cl").
    const defaultOrigins = [
        "https://www.my-ttm.com",           // producción (dominio propio)
        "https://my-ttm.com",               // producción (dominio propio, sin www)
        "https://www.myttm.cl",             // producción (dominio .cl)
        "https://myttm.cl",                 // producción (dominio .cl, sin www)
        "http://localhost:5173",            // Vite dev server
        "http://localhost:4173",            // vite preview
    ];
    const parseOriginList = (raw: string | undefined): string[] =>
        (raw ?? "")
            .split(",")
            .map((o) => o.trim().replace(/\/+$/, "")) // saca barra(s) final(es)
            .filter(Boolean);

    const allowedOrigins = Array.from(new Set([
        ...defaultOrigins,
        ...parseOriginList(process.env.CORS_ORIGINS),
        ...parseOriginList(process.env.ALLOWED_ORIGINS),
    ]));

    app.use(cors({
        // El permiso (OPTIONS) se recuerda 2 horas: sin esto el navegador lo pedía
        // de nuevo cada 5 segundos, un viaje extra por cada consulta.
        maxAge: 7200,
        // La app (versión web) necesita leer la huella de la respuesta para
        // preguntar "¿cambió?" (304) y abrir pantallas al instante; el
        // navegador la esconde si no se permite acá.
        exposedHeaders: ["ETag"],
        origin(origin, callback) {
            // Sin header Origin (curl, apps móviles, server-to-server) — permitir.
            if (!origin || allowedOrigins.includes(origin.replace(/\/+$/, ""))) {
                return callback(null, true);
            }
            return callback(new Error("Origen no permitido por CORS"));
        },
    }));
    app.use(helmet());
    // Nombre corto y sin foto para los jugadores con perfil privado (ver name_privacy).
    app.use(namePrivacy);
    // Turno para enlazar cuentas (ver write_gate).
    app.use(writeGate);
}
