// Diseño común de los correos de MyTTM: el del área del jugador — fondo negro,
// la arena arriba con el cartel del partido, líneas en vez de tarjetas y el
// degradado lima → celeste de los botones.
//
// ── Para cambiar cómo se ven los correos, edita BRAND (abajo). ──
//   - heroUrl / logoUrl: imágenes JPG/PNG públicas (los correos no muestran
//     SVG ni webp). Viven en myttmi-web/public/email/, servidas por la web.
//   - colores, nombre, links del pie, redes, etc.
// Los correos usan tablas y estilos en línea a propósito: Gmail, Outlook y
// Apple Mail ignoran casi todo el CSS moderno (<style>, flex, grid). Donde el
// degradado no existe (Outlook) queda el color liso.

export const WEB_URL = (process.env.WEB_URL ?? "https://www.myttm.cl").replace(/\/+$/, "");

export const BRAND = {
  name: "MYTTM",
  tagline: "Campeonatos de tenis de mesa, de la inscripción a la final",
  heroUrl: `${WEB_URL}/email/hero.jpg`,
  heroAlt: "MYTTM · Tú vs. Rival · Mesa 3",
  // Colores (los de la web).
  lime: "#a6d32d",
  cyan: "#00b4d8",
  gradient: "linear-gradient(90deg,#b5e22e 0%,#00b4d8 100%)",
  onAccent: "#07130c", // texto sobre el degradado
  bg: "#030506", // fondo exterior
  panel: "#07090c",
  line: "#1b2128",
  title: "#ffffff",
  text: "#c3ccd6",
  muted: "#8a96a3",
  font: "Montserrat,'Segoe UI',Arial,Helvetica,sans-serif",
  // Pie de página.
  footerLinks: [
    { label: WEB_URL.replace(/^https?:\/\/(www\.)?/, ""), url: WEB_URL },
    { label: "Instagram", url: "https://www.instagram.com/mytabletennismanager" },
    { label: "Ayuda", url: "mailto:myttmadmin@gmail.com" },
  ],
  contactEmail: "myttmadmin@gmail.com",
  country: "Hecho en Chile",
  footerNote: "Recibes este correo porque se creó una cuenta de MYTTM con esta dirección.",
};

export const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Párrafo con el estilo de los correos. `html` ya escapado. */
export const p = (html: string) =>
  `<p style="margin:0 0 14px;font-size:15px;line-height:1.65;color:${BRAND.text}">${html}</p>`;

/** Título de sección: celeste y en mayúsculas, como en el Inicio del jugador. */
export const label = (text: string) =>
  `<p style="margin:30px 0 6px;font-size:13px;font-weight:800;letter-spacing:1px;text-transform:uppercase;color:${BRAND.cyan}">${esc(text)}</p>`;

/** Filas con número grande en cursiva (como el número de mesa), separadas por líneas. */
export function steps(items: { title: string; text: string }[]): string {
  const b = BRAND;
  const rows = items
    .map(
      (s, i) => `<tr>
        <td width="46" valign="top" style="padding:16px 0;border-bottom:1px solid ${b.line};font-size:32px;line-height:34px;font-weight:800;font-style:italic;color:${b.lime}">${i + 1}</td>
        <td valign="top" style="padding:16px 0;border-bottom:1px solid ${b.line};font-size:14px;line-height:1.55;color:${b.muted}">
          <strong style="font-size:15px;color:${b.title}">${esc(s.title)}</strong><br>${esc(s.text)}
        </td>
      </tr>`
    )
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px">${rows}</table>`;
}

/** Aviso: solo una línea celeste a la izquierda. `html` ya escapado. */
export const callout = (html: string) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 20px"><tr>
     <td style="border-left:2px solid ${BRAND.cyan};padding:4px 0 4px 16px;font-size:14px;line-height:1.6;color:${BRAND.text}">${html}</td>
   </tr></table>`;

export function emailLayout(opts: {
  /** Texto corto que muestran las bandejas junto al asunto. */
  preheader: string;
  /** Etiqueta pequeña sobre el título (p. ej. "Cuenta demo"). */
  eyebrow?: string;
  title: string;
  /** Contenido (HTML ya escapado), va entre el título y el botón. */
  body: string;
  cta?: { label: string; url: string };
  /** Contenido extra bajo el botón (HTML ya escapado). */
  after?: string;
}): string {
  const b = BRAND;
  const year = new Date().getFullYear();
  const button = opts.cta
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:26px 0 8px"><tr>
         <td align="center" bgcolor="${b.lime}" style="border-radius:999px;background-color:${b.lime};background-image:${b.gradient}">
           <a href="${esc(opts.cta.url)}" style="display:block;padding:16px 24px;font-family:${b.font};font-size:15px;font-weight:800;letter-spacing:0.6px;text-transform:uppercase;color:${b.onAccent};text-decoration:none">${esc(opts.cta.label)}</a>
         </td></tr></table>`
    : "";
  const links = b.footerLinks
    .map((l) => `<a href="${esc(l.url)}" style="color:${b.title};text-decoration:none;font-weight:bold">${esc(l.label)}</a>`)
    .join(`<span style="color:${b.line}">&nbsp;&nbsp;|&nbsp;&nbsp;</span>`);
  const eyebrow = opts.eyebrow
    ? `<p style="margin:0 0 8px;font-size:12px;font-weight:800;letter-spacing:2px;text-transform:uppercase;color:${b.lime}">${esc(opts.eyebrow)}</p>`
    : "";

  return `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>${esc(opts.title)}</title>
<link href="https://fonts.googleapis.com/css2?family=Montserrat:ital,wght@0,400;0,600;0,800;1,800&display=swap" rel="stylesheet"></head>
<body style="margin:0;padding:0;background:${b.bg}" bgcolor="${b.bg}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(opts.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${b.bg}" style="background:${b.bg}"><tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${b.panel}" style="max-width:600px;background:${b.panel};font-family:${b.font}">

    <!-- Cabecera: la arena con el cartel del partido -->
    <tr><td bgcolor="${b.lime}" style="height:3px;line-height:3px;font-size:0;background-color:${b.lime};background-image:${b.gradient}">&nbsp;</td></tr>
    <tr><td style="font-size:16px;font-weight:bold;color:#ffffff;text-align:center">
      <a href="${esc(WEB_URL)}" style="color:#ffffff;text-decoration:none"><img src="${esc(b.heroUrl)}" width="600" alt="${esc(b.heroAlt)}" style="display:block;width:100%;max-width:600px;height:auto;border:0"></a>
    </td></tr>

    <!-- Contenido -->
    <tr><td style="padding:26px 24px 12px">
      ${eyebrow}
      <h1 style="margin:0 0 18px;font-size:32px;line-height:1.12;font-weight:800;letter-spacing:-0.5px;color:${b.title}">${esc(opts.title)}</h1>
      ${opts.body}
      ${button}
      ${opts.after ?? ""}
    </td></tr>

    <!-- Pie -->
    <tr><td style="padding:0 24px 30px;font-size:12px;line-height:1.65;color:${b.muted}">
      <div style="border-top:1px solid ${b.line};line-height:1px;font-size:0;margin:0 0 22px">&nbsp;</div>
      <p style="margin:0 0 2px;font-size:15px;font-weight:800;color:${b.title}">${esc(b.name)}</p>
      <p style="margin:0 0 14px">${esc(b.tagline)}</p>
      <p style="margin:0 0 14px;font-size:13px">${links}</p>
      <p style="margin:0 0 4px">¿Dudas? Escríbenos a <a href="mailto:${esc(b.contactEmail)}" style="color:${b.lime};text-decoration:none">${esc(b.contactEmail)}</a></p>
      <p style="margin:0 0 4px">${esc(b.footerNote)}</p>
      <p style="margin:0">© ${year} ${esc(b.name)} · ${esc(b.country)}</p>
    </td></tr>

  </table>
</td></tr></table>
</body></html>`;
}
