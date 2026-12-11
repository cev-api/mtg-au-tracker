import { describe, expect, it } from "vitest";
import {
  extractMechanics as extract,
  normalizeOracle,
  scoreMechanics,
} from "./mechanics";

const bitterblossom =
  "At the beginning of your upkeep, you lose 1 life and create a 1/1 black Faerie Rogue creature token with flying.";
const dreadhorde =
  "At the beginning of your upkeep, you lose 1 life and amass Zombies 1.";
const score = (source: string, candidate: string) =>
  scoreMechanics(extract(source).abilities, extract(candidate).abilities).score;
describe("mechanical discovery", () => {
  it("ranks direct draw and life gain above conditional or sacrificed alternatives", () => {
    const whtz = "{3}, {T}: You draw a card and gain 1 life. This ability costs {3} less to activate if you had 200 or more cards in your starting deck.";
    const direct = "{3}{W}{U}, {T}: You draw two cards and gain 1 life.";
    const conditional = "{1}, {T}: Draw a card, then exile a card from your hand. If cards with five or more different mana values are exiled with this artifact, you gain 5 life.";
    const sacrificed = "{T}, Sacrifice this artifact: You gain 1 life and draw a card.";
    const symmetrical = "{T}: Each player may draw a card, then each player who drew a card this way gains 1 life.";
    const exhausted = "Exhaust — {3}{W}{U}, {T}: You draw two cards and gain 1 life.";
    expect(score(whtz, direct)).toBeGreaterThan(score(whtz, conditional));
    expect(scoreMechanics(extract(whtz).abilities, extract(conditional).abilities).reasons).not.toContain("gain life");
    expect(score(whtz, direct)).toBeGreaterThan(score(whtz, sacrificed));
    expect(score(whtz, direct)).toBeGreaterThan(score(whtz, symmetrical));
    expect(score(whtz, direct)).toBeGreaterThan(score(whtz, exhausted));
    expect(extract(whtz).abilities[0].attributes).not.toContain("conditional draw or life gain");
    expect(extract(conditional).abilities[0].attributes).toContain("conditional draw or life gain");
  });
  it("does not count a replaced draw as a card-drawing effect", () => {
    expect(extract("{1}: The next time you would draw a card this turn, you gain 5 life instead.").tags).not.toContain("effect:draw cards");
  });
  it("does not count abilities quoted on created tokens as the creator's own effects", () => {
    const token = extract('When this creature enters, create a Food token with "{2}, {T}, Sacrifice this token: You gain 3 life. Until end of turn, if you would draw a card, draw two cards instead."');
    expect(token.tags).not.toContain("effect:draw cards");
    expect(token.tags).not.toContain("effect:gain life");
    expect(token.tags).not.toContain("trigger:activated");
  });
  it("finds graveyard play permissions and outside-the-game wishes without confusing returns", () => {
    const holodeck =
      "Once during each of your turns, you may play a permanent card you own from outside the game or from your graveyard.";
    const source = extract(holodeck);
    expect(source.tags).toEqual(
      expect.arrayContaining([
        "effect:play from graveyard",
        "effect:play from outside the game",
        "attribute:recurring",
        "attribute:once per turn",
      ]),
    );
    const candidates = [
      "During each of your turns, you may play a land and cast a permanent spell of each permanent type from your graveyard.",
      "Once during each of your turns, you may play a land or cast a permanent spell with mana value 3 or less from your graveyard.",
      "During each of your turns, you may cast one permanent spell with mana value 2 or less from your graveyard.",
      "You may play lands and cast spells from your graveyard.",
      "During your turn, nonland permanent cards in your graveyard have retrace.",
      "You may play a card you own from outside the game this turn.",
    ];
    for (const candidate of candidates) {
      expect(score(holodeck, candidate)).toBeGreaterThan(1.5);
    }
    expect(
      scoreMechanics(source.abilities, extract(candidates[0]).abilities, "recurring").score,
    ).toBeGreaterThan(1.5);
    expect(extract(candidates[5]).tags).not.toContain("attribute:recurring");
    expect(extract("Return target card from your graveyard to your hand.").tags)
      .not.toContain("effect:play from graveyard");
    expect(extract("Whenever you cast a spell from your graveyard, draw a card.").tags)
      .not.toContain("effect:play from graveyard");
  });
  it.each([
    [
      "Phyrexian Arena",
      "At the beginning of your upkeep, you draw a card and you lose 1 life.",
      "At the beginning of your upkeep, draw a card.",
      dreadhorde,
      "Whenever another creature enters the battlefield, you gain 1 life.",
    ],
    [
      "Llanowar Elves",
      "{T}: Add {G}.",
      "{T}: Add {G}.",
      "{T}: Add one mana of any color.",
      "{T}: This creature deals 1 damage to any target.",
    ],
    [
      "Eternal Witness",
      "When Eternal Witness enters the battlefield, you may return target card from your graveyard to your hand.",
      "When Archaeomancer enters the battlefield, return target instant or sorcery card from your graveyard to your hand.",
      "Return target card from your graveyard to your hand.",
      "Return target creature to its owner's hand.",
    ],
    [
      "Mulldrifter",
      "When Mulldrifter enters the battlefield, draw two cards.",
      "When Elvish Visionary enters the battlefield, draw a card.",
      "Draw two cards.",
      "Target creature gains flying until end of turn.",
    ],
  ])(
    "orders close, partial and irrelevant templates for %s",
    (_name, source, high, partial, low) => {
      expect(score(source, high)).toBeGreaterThan(score(source, partial));
      expect(score(source, partial)).toBeGreaterThan(score(source, low));
    },
  );
  it("ranks an upkeep flying token above tribe overlap and generic triggers", () => {
    const spirit =
      "At the beginning of your upkeep, create a 1/1 white Spirit creature token with flying.";
    const combat =
      "At the beginning of combat on your turn, create a 1/1 red Goblin creature token.";
    expect(score(bitterblossom, spirit)).toBeGreaterThan(
      score(bitterblossom, combat),
    );
    expect(score(bitterblossom, combat)).toBeGreaterThan(
      score(
        bitterblossom,
        "At the beginning of your upkeep, target creature gets +1/+1.",
      ),
    );
    expect(score(bitterblossom, dreadhorde)).toBeGreaterThan(
      score(bitterblossom, "Faerie creatures you control get +1/+1."),
    );
  });
  it("keeps self life loss, opponent life loss, damage and life gain distinct", () => {
    const self = "At the beginning of your upkeep, you lose 1 life.";
    const opponent =
      "At the beginning of your upkeep, each opponent loses 1 life.";
    const damage =
      "At the beginning of your upkeep, this enchantment deals 1 damage to each opponent.";
    const gain = "At the beginning of your upkeep, you gain 1 life.";
    expect(extract(self).tags).toContain("effect:self life loss");
    expect(extract(opponent).tags).not.toContain("effect:self life loss");
    expect(extract(gain).tags).not.toContain("effect:self life loss");
    expect(score(bitterblossom, self)).toBeGreaterThan(
      score(bitterblossom, damage),
    );
    expect(score(bitterblossom, damage)).toBeGreaterThan(
      score(bitterblossom, gain),
    );
    expect(score(bitterblossom, self)).toBeGreaterThan(
      score(bitterblossom, opponent),
    );
  });
  it("does not confuse a triggering action with the resulting effect", () => {
    const m = extract("Whenever you draw a card, each opponent loses 1 life.");
    expect(m.tags).toContain("trigger:draw");
    expect(m.tags).toContain("effect:opponent life loss");
    expect(m.tags).not.toContain("effect:draw cards");
    const activated = extract("Sacrifice a creature: Draw a card.");
    expect(activated.tags).toContain("attribute:sacrifice cost");
    expect(activated.tags).not.toContain("effect:sacrifice");
  });
  it("does not classify token copying as ordinary creation", () => {
    const copy = extract("Create a token that's a copy of target creature.");
    expect(copy.tags).toContain("effect:copy");
    expect(copy.tags).not.toContain("effect:creature tokens");
  });
  it.each([
    [
      "When Mulldrifter enters the battlefield, draw two cards.",
      "When Elvish Visionary enters the battlefield, draw a card.",
      "At the beginning of combat, target creature gains haste.",
    ],
    [
      "Whenever another creature dies, draw a card.",
      "Whenever another creature dies, you draw one card.",
      "Target player gains 1 life.",
    ],
    [
      "Sacrifice a creature: Draw a card.",
      "Sacrifice an artifact: Draw one card.",
      "Creatures you control have flying.",
    ],
    [
      "Return target creature card from your graveyard to your hand.",
      "Return target creature card from your graveyard to the battlefield.",
      "Return target creature to its owner's hand.",
    ],
    ["{T}: Add {G}.", "{T}: Add {U}.", "{T}: Target creature gains flying."],
  ])("ranks important effects above generic words: %s", (source, high, low) => {
    expect(score(source, high)).toBeGreaterThan(score(source, low));
  });
  it("supports multiple abilities, modes and face separators", () => {
    const source = extract(
      "Flying\nAt the beginning of your upkeep, draw a card.\n//\nChoose one —\n• Create two 1/1 white Soldier creature tokens.\n• You gain 3 life.",
    );
    expect(source.abilities).toHaveLength(5);
    expect(source.tags).toContain("effect:draw cards");
    expect(source.tags).toContain("effect:creature tokens");
    expect(source.tags).toContain("effect:gain life");
    expect(
      scoreMechanics(
        source.abilities.slice(1, 2),
        extract("At the beginning of your upkeep, draw one card.").abilities,
      ).score,
    ).toBeGreaterThan(20);
  });
  it("carries a modal ability's trigger into each selected effect", () => {
    const m = extract(
      "At the beginning of your upkeep, choose one —\n• Create a 1/1 white Spirit creature token with flying.\n• Draw a card.",
    );
    expect(
      m.abilities.find((a) => a.effects.includes("creature tokens"))?.triggers,
    ).toContain("your upkeep");
    expect(
      m.abilities.find((a) => a.effects.includes("draw cards"))?.triggers,
    ).toContain("your upkeep");
  });
  it("normalizes numbers, self references and apostrophes while preserving meaningful parentheses", () => {
    expect(
      normalizeOracle(
        "When Test’s Card enters, draw two cards.",
        "Test's Card",
      ),
    ).toBe("when ~ enters, draw 2 cards.");
    expect(normalizeOracle("Choose a colour (except blue).")).toContain(
      "(except blue)",
    );
    expect(
      normalizeOracle(
        "Flying (This creature can't be blocked except by creatures with flying or reach.)",
      ),
    ).toBe("flying");
  });
  it("explains differences and suppresses incompatible exploration modes", () => {
    const source = extract(bitterblossom).abilities,
      other = extract(
        "At the beginning of combat, create a 1/1 white Spirit creature token with flying.",
      ).abilities;
    expect(scoreMechanics(source, other).reasons.join(" ")).toContain(
      "Different timing",
    );
    expect(scoreMechanics(source, other).reasons.join(" ")).toContain(
      "Does not match: self life loss",
    );
    expect(scoreMechanics(source, other, "triggers").score).toBe(0);
    expect(
      scoreMechanics(source, extract("Draw a card.").abilities, "tokens").score,
    ).toBe(0);
  });
});
