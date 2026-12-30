import { maskNames, shortName, type Person } from "../core/http/name_privacy";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const person = (first: string, last: string | null): Person => ({
  open: false, first, last, full: [first, last].filter(Boolean).join(" "), short: shortName(first, last), members: [],
});
const hidden = new Map([[A, person("José", "Peña Soto")]]);

describe("nombre corto", () => {
  test("nombre + inicial del apellido", () => {
    expect(shortName("José", "Peña")).toEqual({ first: "José", last: "P." });
    expect(shortName("Ana María", "ñanco soto")).toEqual({ first: "Ana María", last: "Ñ." });
  });
  test("todo en un solo campo", () => {
    expect(shortName("Pedro Rojas Díaz", null)).toEqual({ first: "Pedro R.", last: null });
    expect(shortName("Pedro", null)).toEqual({ first: "Pedro", last: null });
  });
});

describe("maskNames", () => {
  test("nombre, apellido y foto junto a su id", () => {
    const d = new Date();
    const body = { players: [{ id_user: A, first_name: "José", last_name: "Peña Soto", avatar_url: "x", at: d }, { id_user: B, last_name: "Rojas" }] };
    const out = maskNames(body, hidden) as typeof body;
    expect(out.players[0]).toEqual({ id_user: A, first_name: "José", last_name: "P.", avatar_url: null, at: d });
    expect(out.players[1]!.last_name).toBe("Rojas");
    expect(body.players[0]!.last_name).toBe("Peña Soto"); // el original no cambia
  });
  test("campos con prefijo", () => {
    expect(maskNames({ player1_id: A, player1_name: "José Peña Soto", player1_last: "Peña Soto", player2_id: B, player2_name: "Luis Peña Soto" }, hidden))
      .toEqual({ player1_id: A, player1_name: "José P.", player1_last: "P.", player2_id: B, player2_name: "Luis Peña Soto" });
  });
  test("un nombre que no es de la persona no se toca", () => {
    expect(maskNames({ id_user: A, name: "Club Spin House", club_name: "Peña" }, hidden)).toEqual({ id_user: A, name: "Club Spin House", club_name: "Peña" });
  });
});
