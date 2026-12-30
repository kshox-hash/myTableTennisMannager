import { needsGuardian } from "../auth/guardian";

describe("permiso del apoderado — menores de 14", () => {
  const today = new Date(2026, 11, 30);

  it("lo pide hasta el día antes de cumplir 14", () => {
    expect(needsGuardian("2012-12-31", today)).toBe(true);
    expect(needsGuardian("2018-01-01", today)).toBe(true);
  });

  it("no lo pide desde el día en que cumple 14", () => {
    expect(needsGuardian("2012-12-30", today)).toBe(false);
    expect(needsGuardian("1990-05-05", today)).toBe(false);
  });

  it("sin fecha o con una que no se entiende, no lo pide", () => {
    expect(needsGuardian(undefined, today)).toBe(false);
    expect(needsGuardian("31/12/15", today)).toBe(false);
  });
});
