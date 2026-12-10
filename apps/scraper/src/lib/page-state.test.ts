import { describe, expect, it } from "vitest";
import {
  decideRefresh,
  assessRefreshBudget,
  type PageHistory,
  type PageObservation,
  type PageScheduleConfig,
} from "./page-state.js";

const config: PageScheduleConfig = {
  changedHours: 24,
  stableHours: 48,
  emptyHours: 168,
  maxAgeHours: 72,
  failureRetryMinutes: 30,
  restockHours: 48,
  demandHours: 24,
};

const now = new Date("2026-12-10T00:00:00.000Z");
const HOUR = 3_600_000;

function observation(overrides: Partial<PageObservation> = {}): PageObservation {
  return {
    pageKey: "https://gamelocker.co/cards/magic-the-gathering/lci/card",
    pageUrl: "https://gamelocker.co/cards/magic-the-gathering/lci/card",
    verified: true,
    offers: 3,
    fingerprint: "fp-a",
    priceFingerprint: "price-a",
    stockFingerprint: "stock-a",
    ...overrides,
  };
}

function history(overrides: Partial<PageHistory> = {}): PageHistory {
  return {
    contentFingerprint: "fp-a",
    priceFingerprint: "price-a",
    stockFingerprint: "stock-a",
    offerCount: 3,
    verifications: 1,
    priceChanges: 0,
    stockChanges: 0,
    restocks: 0,
    consecutiveUnchanged: 1,
    consecutiveFailures: 0,
    lastVerifiedAt: new Date(now.getTime() - HOUR),
    lastChangedAt: new Date(now.getTime() - 24 * HOUR),
    lastStockChangeAt: null,
    priority: 0,
    ...overrides,
  };
}

const hoursUntil = (date: Date) => (date.getTime() - now.getTime()) / HOUR;

describe("Game Locker page refresh decisions", () => {
  it("schedules a never-seen page on the short interval and calls it new", () => {
    const decision = decideRefresh(null, observation(), now, config);
    expect(decision.classification).toBe("new");
    expect(hoursUntil(decision.nextDueAt)).toBe(24);
    expect(decision.lastVerifiedAt).toEqual(now);
    // Nothing has changed yet, so there is no change timestamp to report.
    expect(decision.lastChangedAt).toBeNull();
    expect(decision.verifications).toBe(1);
  });

  it("keeps an unchanged page on the stable interval and counts the repeats", () => {
    const decision = decideRefresh(history({ consecutiveUnchanged: 2 }), observation(), now, config);
    expect(decision.classification).toBe("stable");
    expect(hoursUntil(decision.nextDueAt)).toBe(48);
    expect(decision.consecutiveUnchanged).toBe(3);
    // A no-op verification does not move the change timestamp.
    expect(decision.lastChangedAt).toEqual(new Date(now.getTime() - 24 * HOUR));
  });

  it("shortens the interval as soon as the offers change", () => {
    const decision = decideRefresh(
      history({ contentFingerprint: "fp-old", consecutiveUnchanged: 9 }),
      observation({ fingerprint: "fp-b" }),
      now,
      config,
    );
    expect(decision.classification).toBe("active");
    expect(hoursUntil(decision.nextDueAt)).toBe(24);
    expect(decision.consecutiveUnchanged).toBe(0);
    expect(decision.lastChangedAt).toEqual(now);
  });

  it("counts price and stock changes separately and treats a repeat mover as volatile", () => {
    const first = decideRefresh(
      history({ priceFingerprint: "price-old" }),
      observation({ priceFingerprint: "price-new" }),
      now,
      config,
    );
    expect(first.classification).toBe("active");
    expect(first.priceChanges).toBe(1);
    expect(first.stockChanges).toBe(0);

    // Two of three verifications moved: at the volatility threshold.
    const volatile = decideRefresh(
      history({ verifications: 2, priceChanges: 1, stockChanges: 1, priceFingerprint: "price-old" }),
      observation({ priceFingerprint: "price-new-2" }),
      now,
      config,
    );
    expect(volatile.classification).toBe("volatile");
    expect(hoursUntil(volatile.nextDueAt)).toBe(24);
  });

  it("records a restock and revisits a formerly empty page sooner", () => {
    const restocked = decideRefresh(
      history({ offerCount: 0, contentFingerprint: "empty", priceFingerprint: "empty", stockFingerprint: "empty" }),
      observation({ offers: 2, fingerprint: "fp-a", priceFingerprint: "price-a", stockFingerprint: "stock-a" }),
      now,
      config,
    );
    expect(restocked.restocks).toBe(1);

    // A verified-empty page that has restocked before is revisited on the restock
    // interval rather than the full empty interval.
    const emptyAgain = decideRefresh(
      history({ offerCount: 0, restocks: 1, contentFingerprint: "empty", priceFingerprint: "empty", stockFingerprint: "empty" }),
      observation({ offers: 0, fingerprint: "empty", priceFingerprint: "empty", stockFingerprint: "empty" }),
      now,
      config,
    );
    expect(emptyAgain.classification).toBe("empty");
    expect(hoursUntil(emptyAgain.nextDueAt)).toBe(48);
  });

  it("lets a never-stocked page wait the full empty interval", () => {
    const decision = decideRefresh(
      history({ offerCount: 0, contentFingerprint: "empty", priceFingerprint: "empty", stockFingerprint: "empty" }),
      observation({ offers: 0, fingerprint: "empty", priceFingerprint: "empty", stockFingerprint: "empty" }),
      now,
      config,
    );
    expect(decision.classification).toBe("empty");
    expect(hoursUntil(decision.nextDueAt)).toBe(168);
  });

  it("never schedules an offer-bearing page beyond the maximum verification age", () => {
    const slowStable: PageScheduleConfig = { ...config, stableHours: 96, changedHours: 96 };
    const unchanged = decideRefresh(history(), observation(), now, slowStable);
    expect(hoursUntil(unchanged.nextDueAt)).toBe(72);
    const changed = decideRefresh(history({ contentFingerprint: "old" }), observation(), now, slowStable);
    expect(hoursUntil(changed.nextDueAt)).toBe(72);
  });

  it("brings a page with demand forward but never pushes one back", () => {
    const demanded = decideRefresh(history(), observation({ priority: 1 }), now, config);
    expect(hoursUntil(demanded.nextDueAt)).toBe(24); // demand 24h beats stable 48h
    // Demand on an already-short page changes nothing.
    const alreadyShort = decideRefresh(
      history({ contentFingerprint: "old" }),
      observation({ priority: 1 }),
      now,
      config,
    );
    expect(hoursUntil(alreadyShort.nextDueAt)).toBe(24);
    // Demand is sticky on the row: an observation without it keeps the stored value.
    const sticky = decideRefresh(history({ priority: 1 }), observation(), now, config);
    expect(sticky.priority).toBe(1);
  });

  it("backs a failing page off exponentially, capped at one day", () => {
    const first = decideRefresh(null, observation({ verified: false, offers: 0, fingerprint: null }), now, config);
    expect(first.classification).toBe("failed");
    expect(hoursUntil(first.nextDueAt) * 60).toBe(30);
    expect(first.consecutiveFailures).toBe(1);

    const fourth = decideRefresh(
      history({ consecutiveFailures: 3 }),
      observation({ verified: false, offers: 0, fingerprint: null }),
      now,
      config,
    );
    expect(hoursUntil(fourth.nextDueAt)).toBe(4);
    const many = decideRefresh(
      history({ consecutiveFailures: 9 }),
      observation({ verified: false, offers: 0, fingerprint: null }),
      now,
      config,
    );
    expect(hoursUntil(many.nextDueAt)).toBe(24);
  });

  it("does not let a failure erase what was last verified or when it changed", () => {
    const lastVerifiedAt = new Date(now.getTime() - 12 * HOUR);
    const lastChangedAt = new Date(now.getTime() - 36 * HOUR);
    const decision = decideRefresh(
      history({ lastVerifiedAt, lastChangedAt }),
      observation({ verified: false, offers: 0, fingerprint: null, error: "timeout" }),
      now,
      config,
    );
    expect(decision.lastVerifiedAt).toEqual(lastVerifiedAt);
    expect(decision.lastChangedAt).toEqual(lastChangedAt);
    expect(decision.contentFingerprint).toBe("fp-a");
    // A failed verification is not a verified one.
    expect(decision.verifications).toBe(1);
  });
});

describe("refresh budget", () => {
  const base = {
    knownPages: 100_000,
    offerBearingPages: 60_000,
    duePages: 5000,
    maxPagesPerRun: 40_000,
    pagesPerSecond: 4,
    maxRunMinutes: 120,
    runsPerDay: 6,
    maxAgeHours: 72,
    emptyHours: 168,
    restockHours: 48,
    demandHours: 24,
  };

  it("reports the achievable capacity and steady-state demand", () => {
    const assessment = assessRefreshBudget(base);
    // 4 pages/s * 60 * 120 min = 28,800, below the 40,000 page cap.
    expect(assessment.capacityPerRun).toBe(28_800);
    expect(assessment.capacityPerDay).toBe(172_800);
    expect(assessment.achievable).toBe(true);
  });

  it("warns when the configured intervals cannot be met with the request budget", () => {
    const assessment = assessRefreshBudget({
      ...base,
      runsPerDay: 1,
      maxRunMinutes: 30,
      pagesPerSecond: 2,
    });
    expect(assessment.achievable).toBe(false);
    expect(assessment.warnings.join(" ")).toContain("exceeds capacity");
  });

  it("warns when this run's backlog exceeds one run's capacity", () => {
    const assessment = assessRefreshBudget({ ...base, duePages: 50_000 });
    expect(assessment.achievable).toBe(false);
    expect(assessment.warnings.join(" ")).toContain("backlog");
  });
});


