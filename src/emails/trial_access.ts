// Correo con el acceso a la cuenta demo.
// Los textos se editan acá; el logo, colores, cabecera y pie en ./layout.ts.
import { BRAND, WEB_URL, callout, emailLayout, esc, label, p, steps } from "./layout";

export function trialAccessEmail(opts: { name?: string | null; email: string; password: string }) {
  const loginUrl = `${WEB_URL}/login`;
  const hello = opts.name ? `Hola ${esc(opts.name)},` : "Hola,";

  const subject = "Tu demo de MyTTM está lista";

  // El correo va dentro de un link propio (sin subrayado) para que Gmail no
  // lo convierta en un link azul.
  const access = `
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:4px 0 20px;background:${BRAND.soft};border:1px solid #e2e8f0;border-radius:12px">
      <tr><td style="padding:16px 18px 6px;font-size:12px;color:${BRAND.muted}">Correo</td></tr>
      <tr><td style="padding:0 18px 12px;font-size:15px;font-weight:bold">
        <a href="${esc(loginUrl)}" style="color:${BRAND.ink};text-decoration:none">${esc(opts.email)}</a>
      </td></tr>
      <tr><td style="padding:0 18px"><div style="border-top:1px solid #e2e8f0;line-height:1px;font-size:0">&nbsp;</div></td></tr>
      <tr><td style="padding:12px 18px 6px;font-size:12px;color:${BRAND.muted}">Contraseña</td></tr>
      <tr><td style="padding:0 18px 16px;font-family:Consolas,Menlo,monospace;font-size:17px;font-weight:bold;letter-spacing:1px;color:${BRAND.ink}">${esc(opts.password)}</td></tr>
    </table>`;

  const html = emailLayout({
    preheader: "Arma un campeonato de práctica y recorre todo el programa.",
    eyebrow: "Cuenta demo",
    title: "Tu demo está lista",
    body:
      p(hello) +
      p(
        `Ya tienes una cuenta demo de <strong>MyTTM</strong> para conocer el programa por dentro. ` +
          `Es cerrada: los campeonatos que crees son privados y solo tú los ves.`
      ) +
      label("Tus datos para entrar") +
      access,
    cta: { label: "Entrar a MyTTM", url: loginUrl },
    after:
      label("Qué puedes hacer") +
      steps([
        { title: "Arma un campeonato de práctica", text: "Se crea solo, con jugadores ficticios, grupos y llaves ya en juego." },
        { title: "Maneja la mesa de control", text: "Inscripción, grupos, llave, mesas y resultados, todo desde un lugar." },
        { title: "Prueba el marcador del árbitro", text: "Desde una tablet o celular, punto a punto y en vivo." },
      ]) +
      p("Al entrar te mostramos un recorrido corto por todo esto.") +
      callout(
        `<strong style="color:${BRAND.ink}">Recuerda que esta es una demo.</strong> Puedes solicitar el programa completo: ` +
          `responde este correo o escríbenos a <a href="mailto:${esc(BRAND.contactEmail)}" style="color:${BRAND.ink};font-weight:bold">${esc(BRAND.contactEmail)}</a>.`
      ) +
      `<p style="margin:0 0 14px;font-size:13px;line-height:1.6;color:${BRAND.muted}">Te recomendamos cambiar la contraseña desde tu perfil.</p>`,
  });

  const text = [
    hello,
    "",
    "Ya tienes una cuenta demo de MyTTM. Es cerrada: los campeonatos que crees son privados y solo tú los ves.",
    "",
    `Entra en: ${loginUrl}`,
    `Correo: ${opts.email}`,
    `Contraseña: ${opts.password}`,
    "",
    "Qué puedes hacer:",
    "1. Arma un campeonato de práctica: se crea solo, con jugadores ficticios.",
    "2. Maneja la mesa de control: inscripción, grupos, llave, mesas y resultados.",
    "3. Prueba el marcador del árbitro desde una tablet o celular.",
    "",
    "Recuerda que esta es una demo. Puedes solicitar el programa completo: responde este correo.",
    "",
    `¿Dudas? Escríbenos a ${BRAND.contactEmail}`,
  ].join("\n");

  return { subject, html, text };
}
