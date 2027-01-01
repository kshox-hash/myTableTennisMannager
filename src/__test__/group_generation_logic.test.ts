import {
  calculateGroupPlan,
  calculateGroupPlanPreferFours,
  sortPlayersForGrouping,
  buildSerpentineGroupOrder,
  assignPlayersToGroups,
  generateRoundRobinMatches,
  roundRobinOrder,
  generateGroupsFromPlayers,
  nextManualGroupName,
  CompositionMismatchError,
  type CompetitionPlayerInput,
} from "../group_generation_logic";

function player(id: string, overrides: Partial<CompetitionPlayerInput> = {}): CompetitionPlayerInput {
  return {
    id_user: id,
    ranking_points: null,
    ranking_position: null,
    seed_number: null,
    club_name: null,
    qualification_type: "group",
    ...overrides,
  };
}

describe("calculateGroupPlan", () => {
  it("rechaza menos de 2 jugadores", () => {
    expect(() => calculateGroupPlan(1)).toThrow();
  });

  it("casos mínimos", () => {
    expect(calculateGroupPlan(2)).toEqual([2]);
    expect(calculateGroupPlan(3)).toEqual([3]);
    expect(calculateGroupPlan(4)).toEqual([4]);
  });

  it("sin resto -> todos de 3", () => {
    expect(calculateGroupPlan(6)).toEqual([3, 3]);
    expect(calculateGroupPlan(12)).toEqual([3, 3, 3, 3]);
  });

  it("resto 1 -> el ÚLTIMO grupo pasa a 4", () => {
    expect(calculateGroupPlan(10)).toEqual([3, 3, 4]);
  });

  it("resto 2 -> grupo de 2 aparte (prioridad a los grupos de 3)", () => {
    expect(calculateGroupPlan(11)).toEqual([3, 3, 3, 2]);
    expect(calculateGroupPlan(14)).toEqual([3, 3, 3, 3, 2]);
  });

  it("resto 2 con un solo grupo base (5 jugadores) -> grupo nuevo de 2, no hay 'últimos dos' para agrandar", () => {
    expect(calculateGroupPlan(5)).toEqual([3, 2]);
  });
});

describe("calculateGroupPlanPreferFours (categorías Oro)", () => {
  it("rechaza menos de 2 jugadores", () => {
    expect(() => calculateGroupPlanPreferFours(1)).toThrow();
  });

  it("casos mínimos", () => {
    expect(calculateGroupPlanPreferFours(2)).toEqual([2]);
    expect(calculateGroupPlanPreferFours(3)).toEqual([3]);
    expect(calculateGroupPlanPreferFours(4)).toEqual([4]);
  });

  it("sin resto -> todos de 4", () => {
    expect(calculateGroupPlanPreferFours(8)).toEqual([4, 4]);
    expect(calculateGroupPlanPreferFours(16)).toEqual([4, 4, 4, 4]);
  });

  it("resto 1 -> un 4 menos, más un 3 y un 2 (3+2 = 4+1)", () => {
    expect(calculateGroupPlanPreferFours(5)).toEqual([3, 2]);
    expect(calculateGroupPlanPreferFours(9)).toEqual([4, 3, 2]);
    expect(calculateGroupPlanPreferFours(13)).toEqual([4, 4, 3, 2]);
  });

  it("resto 2 -> grupo de 2 aparte", () => {
    expect(calculateGroupPlanPreferFours(6)).toEqual([4, 2]);
    expect(calculateGroupPlanPreferFours(10)).toEqual([4, 4, 2]);
  });

  it("resto 3 -> grupo de 3 aparte", () => {
    expect(calculateGroupPlanPreferFours(7)).toEqual([4, 3]);
    expect(calculateGroupPlanPreferFours(11)).toEqual([4, 4, 3]);
  });
});

describe("sortPlayersForGrouping", () => {
  it("ordena por ranking_points desc, luego ranking_position asc, luego seed asc, luego id_user", () => {
    const players = [
      player("b", { ranking_points: 100 }),
      player("a", { ranking_points: 200 }),
      player("c", { ranking_points: 200, ranking_position: 1 }),
    ];
    const sorted = sortPlayersForGrouping(players);
    expect(sorted.map((p) => p.id_user)).toEqual(["c", "a", "b"]);
  });

  it("el sembrado del organizador manda sobre el ranking (cabezas de serie elegidos a mano)", () => {
    const players = [
      player("top", { ranking_points: 900, seed_number: 3 }),
      player("medio", { ranking_points: 500, seed_number: 1 }),
      player("bajo", { ranking_points: 10, seed_number: 2 }),
      player("sinSiembra", { ranking_points: 1000 }),
    ];
    const sorted = sortPlayersForGrouping(players);
    expect(sorted.map((p) => p.id_user)).toEqual(["medio", "bajo", "top", "sinSiembra"]);
  });

  it("el organizador puede hacer cabeza de serie a otro jugador", () => {
    // 8 jugadores → 2 grupos de 4: cabezas = sembrado 1 y 2. Por ranking
    // serían p0 y p1; el organizador sube a p7 al puesto 1.
    const players = Array.from({ length: 8 }, (_, i) =>
      player(`p${i}`, { ranking_points: 1000 - i * 10, seed_number: i === 7 ? 1 : i + 2 })
    );
    const result = generateGroupsFromPlayers(players);
    const heads = result.members.filter((m) => m.group_position === 1).map((m) => m.id_user);
    expect(heads).toContain("p7");
  });

  it("deja los null al final de cada criterio", () => {
    const players = [
      player("a", { ranking_points: null }),
      player("b", { ranking_points: 50 }),
    ];
    const sorted = sortPlayersForGrouping(players);
    expect(sorted.map((p) => p.id_user)).toEqual(["b", "a"]);
  });
});

describe("buildSerpentineGroupOrder", () => {
  it("hace zigzag entre los grupos", () => {
    expect(buildSerpentineGroupOrder(4, 10)).toEqual([0, 1, 2, 3, 3, 2, 1, 0, 0, 1]);
  });
});

describe("assignPlayersToGroups", () => {
  it("respeta el tamaño objetivo de cada grupo", () => {
    const players = Array.from({ length: 10 }, (_, i) => player(`p${i}`));
    const plan = calculateGroupPlan(players.length);
    const buckets = assignPlayersToGroups(players, plan);
    expect(buckets.map((b) => b.players.length)).toEqual(plan);
  });

  it("evita juntar jugadores del mismo club cuando es posible", () => {
    const players = [
      player("p1", { club_name: "Club A" }),
      player("p2", { club_name: "Club A" }),
      player("p3", { club_name: "Club B" }),
      player("p4", { club_name: "Club B" }),
      player("p5", { club_name: null }),
      player("p6", { club_name: null }),
    ];
    const plan = calculateGroupPlan(players.length); // [3, 3]
    const buckets = assignPlayersToGroups(players, plan);

    for (const group of buckets) {
      const clubs = group.players.map((p) => p.club_name).filter(Boolean);
      expect(new Set(clubs).size).toBe(clubs.length);
    }
  });
});

describe("generateRoundRobinMatches", () => {
  it("genera el número correcto de partidos por tamaño de grupo", () => {
    const sizes: Array<[2 | 3 | 4, number]> = [[2, 1], [3, 3], [4, 6]];
    for (const [size, expectedMatches] of sizes) {
      const bucket = {
        temp_group_id: "g1",
        group_name: "A",
        target_size: size,
        sort_order: 1,
        status: "draft" as const,
        group_kind: "normal" as const,
        players: Array.from({ length: size }, (_, i) => player(`p${i}`)),
      };
      const matches = generateRoundRobinMatches(bucket, 0, 3);
      expect(matches).toHaveLength(expectedMatches);
    }
  });
});

describe("roundRobinOrder", () => {
  const seguidos = (seq: Array<[number, number]>) =>
    seq.slice(1).filter(([a, b], k) => seq[k].includes(a) || seq[k].includes(b)).length;

  it("grupo de 4: orden de la hoja de Interclubes (1v3, 2v4, 1v2, 3v4, 1v4, 2v3)", () => {
    expect(roundRobinOrder(4)).toEqual([[0, 2], [1, 3], [0, 1], [2, 3], [0, 3], [1, 2]]);
  });

  it("el cabeza de serie juega siempre el partido 1 (también con N impar)", () => {
    for (let n = 2; n <= 24; n++) {
      expect(roundRobinOrder(n)[0][0]).toBe(0);
    }
  });

  it("grupo de 3: el orden de siempre", () => {
    expect(roundRobinOrder(3)).toEqual([[0, 2], [0, 1], [1, 2]]);
  });

  it("con 5 o más nadie juega dos partidos seguidos, y están todos los cruces una vez", () => {
    for (let n = 5; n <= 24; n++) {
      const seq = roundRobinOrder(n);
      expect(seq).toHaveLength((n * (n - 1)) / 2);
      expect(new Set(seq.map(([a, b]) => `${a}|${b}`)).size).toBe(seq.length);
      expect(seq.every(([a, b]) => a < b)).toBe(true);
      expect(seguidos(seq)).toBe(0);
    }
  });
});

describe("generateGroupsFromPlayers", () => {
  it("rechaza menos de 2 jugadores", () => {
    expect(() => generateGroupsFromPlayers([player("a")])).toThrow();
  });

  it("grupo único: todos en un grupo y todos contra todos", () => {
    const players = Array.from({ length: 7 }, (_, i) => player(`p${i}`));
    const result = generateGroupsFromPlayers(players, { singleGroup: true });

    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].target_size).toBe(7);
    expect(result.members).toHaveLength(7);
    // 7 jugadores → 7·6/2 = 21 partidos, sin repetir cruces
    expect(result.matches).toHaveLength(21);
    const pairs = new Set(result.matches.map((m) => [m.player1_id, m.player2_id].sort().join("|")));
    expect(pairs.size).toBe(21);
  });

  it("arma grupos, standings en cero y partidos todos-contra-todos", () => {
    const players = Array.from({ length: 7 }, (_, i) =>
      player(`p${i}`, { ranking_points: 100 - i })
    );
    const result = generateGroupsFromPlayers(players);

    expect(result.groups.map((g) => g.target_size)).toEqual([3, 4]);
    expect(result.members).toHaveLength(7);
    expect(result.standings.every((s) => s.played === 0 && !s.qualified_to_bracket)).toBe(true);

    const matchesByGroup = new Map<string, number>();
    for (const m of result.matches) {
      matchesByGroup.set(m.temp_group_id, (matchesByGroup.get(m.temp_group_id) ?? 0) + 1);
    }
    expect(matchesByGroup.get("group_1")).toBe(3); // grupo de 3
    expect(matchesByGroup.get("group_2")).toBe(6); // grupo de 4
  });

  it("preferFours sin resto -> todos de 4, sin pase directo", () => {
    const players = Array.from({ length: 8 }, (_, i) => player(`p${i}`, { ranking_points: 100 - i }));
    const result = generateGroupsFromPlayers(players, { preferFours: true });

    expect(result.groups.map((g) => g.target_size)).toEqual([4, 4]);
    expect(result.members).toHaveLength(8);
    expect(result.directAdvancePlayers).toEqual([]);
  });

  it("preferFours con resto 1 (9 jugadores) -> 4,4 + el peor ubicado pasa directo a la llave", () => {
    const players = Array.from({ length: 9 }, (_, i) => player(`p${i}`, { ranking_points: 100 - i }));
    const result = generateGroupsFromPlayers(players, { preferFours: true });

    expect(result.groups.map((g) => g.target_size)).toEqual([4, 4]);
    expect(result.members).toHaveLength(8);
    expect(result.directAdvancePlayers).toEqual(["p8"]); // peor ranking_points del lote
  });
});

describe("nextManualGroupName", () => {
  it("sin grupos existentes -> GR-1", () => {
    expect(nextManualGroupName([])).toBe("GR-1");
  });

  it("secuencia normal -> sigue del último", () => {
    expect(nextManualGroupName(["GR-1", "GR-2", "GR-3"])).toBe("GR-4");
  });

  it("no importa el orden en que vengan los nombres", () => {
    expect(nextManualGroupName(["GR-3", "GR-1", "GR-2"])).toBe("GR-4");
  });

  it("con un hueco (GR-2 no existe) -> sigue del máximo, no rellena el hueco", () => {
    expect(nextManualGroupName(["GR-1", "GR-3"])).toBe("GR-4");
  });

  it("un solo grupo manual creado antes -> GR-2", () => {
    expect(nextManualGroupName(["GR-1"])).toBe("GR-2");
  });

  it("ignora nombres que no matchean el patrón GR-N (defensivo, no debería pasar en la práctica)", () => {
    expect(nextManualGroupName(["GR-1", "Grupo raro", "GR-5", ""])).toBe("GR-6");
  });

  it("números de dos o más dígitos se comparan numéricamente, no como texto", () => {
    // "GR-9" < "GR-10" numéricamente, pero como string "GR-10" < "GR-9" —
    // confirma que se compara el número extraído, no el string entero.
    expect(nextManualGroupName(["GR-9", "GR-10"])).toBe("GR-11");
  });
});

describe("generateGroupsFromPlayers con los grupos que eligió el admin (composition)", () => {
  // 12 jugadores de 3 clubes: con el reparto automático, cambiar a dos mueve a otros.
  const players = Array.from({ length: 12 }, (_, i) =>
    player(`p${i + 1}`, { seed_number: i + 1, club_name: `Club ${(i * i) % 3}` })
  );
  const compositionOf = (r: ReturnType<typeof generateGroupsFromPlayers>) =>
    r.groups.map((g) => r.members.filter((m) => m.temp_group_id === g.temp_group_id).map((m) => m.id_user));
  const swap = (groups: string[][], a: string, b: string) =>
    groups.map((g) => g.map((id) => (id === a ? b : id === b ? a : id)));

  it("respeta cada intercambio: nadie más cambia de lugar, aunque junte a dos del mismo club", () => {
    const shown = compositionOf(generateGroupsFromPlayers(players));
    for (const a of players) {
      for (const b of players) {
        if (a.id_user >= b.id_user) continue;
        const composition = swap(shown, a.id_user, b.id_user);
        const r = generateGroupsFromPlayers(players, { composition });
        expect(compositionOf(r)).toEqual(composition);
      }
    }
  });

  it("los partidos y los puestos salen de la composición", () => {
    const composition = swap(compositionOf(generateGroupsFromPlayers(players)), "p1", "p12");
    const r = generateGroupsFromPlayers(players, { composition });
    const groupOfP12 = r.members.find((m) => m.id_user === "p12")!;
    expect(groupOfP12.group_position).toBe(1);
    const rivals = r.matches
      .filter((m) => m.player1_id === "p12" || m.player2_id === "p12")
      .map((m) => (m.player1_id === "p12" ? m.player2_id : m.player1_id));
    expect(rivals.sort()).toEqual(composition[0].filter((id) => id !== "p12").sort());
  });

  it("grupos de 4 con uno que sobra: se puede cambiar a quien pasa directo", () => {
    const nine = players.slice(0, 9);
    const auto = generateGroupsFromPlayers(nine, { preferFours: true });
    expect(auto.directAdvancePlayers).toEqual(["p9"]);
    const composition = compositionOf(auto).map((g) => g.map((id) => (id === "p3" ? "p9" : id)));
    const r = generateGroupsFromPlayers(nine, { preferFours: true, composition });
    expect(r.directAdvancePlayers).toEqual(["p3"]);
    expect(compositionOf(r)).toEqual(composition);
  });

  it("rechaza una composición que no cuadra con los inscritos o los cupos", () => {
    const ok = compositionOf(generateGroupsFromPlayers(players));
    const bad = [
      ok.slice(1), // falta un grupo
      ok.map((g, i) => (i === 0 ? g.slice(1) : g)), // falta un jugador
      ok.map((g, i) => (i === 0 ? [ok[1][0], ...g.slice(1)] : g)), // repetido
      ok.map((g, i) => (i === 0 ? ["otro", ...g.slice(1)] : g)), // no está inscrito
      [[...ok[0], ok[1][0]], ok[1].slice(1), ...ok.slice(2)], // cupos cambiados
    ];
    for (const composition of bad) {
      expect(() => generateGroupsFromPlayers(players, { composition })).toThrow(CompositionMismatchError);
    }
  });
});
