// Correo con el acceso a la cuenta demo.
// Los textos se editan acá; el logo, colores, cabecera y pie en ./layout.ts.
import { BRAND, WEB_URL, callout, emailLayout, esc, label, p, steps } from "./layout";

export function trialAccessEmail(opts: { name?: string | null; email: string; password: string }) {
  const loginUrl = `${WEB_URL}/login`;
  const hello = opts.name ? `Hola ${esc(opts.name)},` : "Hola,";

  const subject = "Tu demo de MYTTM está lista";

  // El correo va dentro de un link propio (sin subrayado) para que Gmail no
  // lo convierta en un link azul.
  const row = (name: string, value: string) => `
      <tr><td style="padding:14px 0 2px;font-size:12px;color:${BRAND.muted}">${name}</td></tr>
      <tr><td style="padding:0 0 14px;border-bottom:1px solid ${BRAND.line};font-weight:bold;color:${BRAND.title}">${value}</td></tr>`;
  const access = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
      ${row("Correo", `<a href="${esc(loginUrl)}" style="font-size:17px;color:${BRAND.title};text-decoration:none;word-break:break-all">${esc(opts.email)}</a>`)}
      ${row("Contraseña", `<span style="font-family:Consolas,Menlo,monospace;font-size:22px;letter-spacing:1.5px;color:${BRAND.lime}">${esc(opts.password)}</span>`)}
    </table>`;

  const html = emailLayout({
    preheader: "Arma un campeonato de práctica y recorre todo el programa.",
    eyebrow: "Cuenta demo",
    title: "Tu demo está lista. A la mesa.",
    body:
      p(hello) +
      p(
        `Ya tienes una cuenta demo de <strong style="color:${BRAND.title}">MYTTM</strong> para conocer el programa por dentro. ` +
          `Es cerrada: los campeonatos que crees son privados y solo tú los ves.`
      ) +
      label("Tus datos para entrar") +
      access,
    cta: { label: "Entrar a jugar", url: loginUrl },
    after:
      label("Qué puedes hacer") +
      steps([
        { title: "Arma un campeonato de práctica", text: "Se crea solo, con jugadores ficticios, grupos y llaves ya en juego." },
        { title: "Maneja la mesa de control", text: "Inscripción, grupos, llave, mesas y resultados, todo desde un lugar." },
        { title: "Míralo como jugador", text: "Estás inscrito: ves tu próximo partido, tu mesa, tu grupo y la llave." },
        { title: "Prueba el marcador del árbitro", text: "Desde una tablet o celular, punto a punto y en vivo." },
      ]) +
      p("Al entrar te mostramos un recorrido corto por todo esto.") +
      callout(
        `<strong style="color:${BRAND.title}">Recuerda que esta es una demo.</strong> Puedes solicitar el programa completo: ` +
          `responde este correo o escríbenos a <a href="mailto:${esc(BRAND.contactEmail)}" style="color:${BRAND.title};font-weight:bold">${esc(BRAND.contactEmail)}</a>.`
      ) +
      `<p style="margin:0 0 14px;font-size:13px;line-height:1.6;color:${BRAND.muted}">Te recomendamos cambiar la contraseña desde tu perfil.</p>`,
  });

  const text = [
    hello,
    "",
    "Ya tienes una cuenta demo de MYTTM. Es cerrada: los campeonatos que crees son privados y solo tú los ves.",
    "",
    `Entra en: ${loginUrl}`,
    `Correo: ${opts.email}`,
    `Contraseña: ${opts.password}`,
    "",
    "Qué puedes hacer:",
    "1. Arma un campeonato de práctica: se crea solo, con jugadores ficticios.",
    "2. Maneja la mesa de control: inscripción, grupos, llave, mesas y resultados.",
    "3. Míralo como jugador: tu próximo partido, tu mesa, tu grupo y la llave.",
    "4. Prueba el marcador del árbitro desde una tablet o celular.",
    "",
    "Recuerda que esta es una demo. Puedes solicitar el programa completo: responde este correo.",
    "",
    `¿Dudas? Escríbenos a ${BRAND.contactEmail}`,
  ].join("\n");

  return { subject, html, text };
}
