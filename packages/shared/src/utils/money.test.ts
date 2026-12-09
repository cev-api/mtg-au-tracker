import { expect, it } from "vitest";
import { audCents, centsToAud } from "./money.js";
it("compares decimal money exactly, including beyond floating-point precision", () => {
  expect(audCents("0.1") + audCents("0.20")).toBe(30n);
  expect(audCents("900719925474099.11") - audCents("900719925474099.10")).toBe(
    1n,
  );
  expect(audCents("0")).toBe(0n);
  expect(centsToAud(30n)).toBe("0.30");
  expect(centsToAud(-5n)).toBe("-0.05");
  expect(() => audCents("1.001")).toThrow();
});
