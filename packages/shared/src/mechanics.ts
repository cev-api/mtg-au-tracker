/** Versioned, deterministic Oracle ability extraction. Original rules are never rewritten. */
export const MECHANICS_VERSION = 1;
export type Ability = {
  text: string;
  normalized: string;
  triggers: string[];
  effects: string[];
  attributes: string[];
};
export type Mechanics = {
  version: number;
  tags: string[];
  abilities: Ability[];
};

const triggers: [string, RegExp][] = [
  ["your upkeep", /beginning of your upkeep/],
  ["each upkeep", /beginning of (?:each|every) upkeep/],
  [
    "opponent upkeep",
    /beginning of (?:each |an? |target )?opponent'?s? upkeep/,
  ],
  ["end step", /beginning of .*end step/],
  ["combat", /beginning of .*combat/],
  ["enters", /(?:when|whenever) .*enters(?: the battlefield)?/],
  ["attacks", /(?:when|whenever) .*attacks/],
  ["combat damage", /(?:when|whenever) .*deals combat damage/],
  ["another dies", /(?:when|whenever) another .*die(?:s)?/],
  ["dies", /(?:when|whenever) .*die(?:s)?/],
  ["cast", /(?:when|whenever) .*cast/],
  ["draw", /(?:when|whenever) .*draw/],
  ["tapped", /(?:when|whenever) .*becomes? tapped/],
  ["activated", /^[^.!]*:/],
  ["replacement", /\binstead\b/],
];
const effects: [string, RegExp][] = [
  ["creature tokens", /\bcreate\b[^.!]*\bcreature tokens?\b/],
  [
    "artifact tokens",
    /\bcreate\b[^.!]*(?:artifact|treasure|food|clue|blood|map|powerstone) tokens?\b/,
  ],
  ["copy", /\b(?:copy|copies)\b/],
  ["draw cards", /\bdraw(?:s)? (?:\d+|x|that many|a) cards?\b/],
  ["discard", /\bdiscard/],
  ["gain life", /\bgain(?:s)? (?:\d+|x|that much) life/],
  ["self life loss", /\byou lose (?:\d+|x|that much|half your) life/],
  ["opponent life loss", /\b(?:opponent|opponents)[^.!]*\blose(?:s)? .*life/],
  ["target life loss", /target player loses .*life/],
  ["damage", /\bdeals? .*damage/],
  ["destroy", /\bdestroy\b/],
  ["exile", /\bexile\b/],
  [
    "graveyard return",
    /\breturn\b[^.!]*\b(?:from|in) (?:your |a |target player'?s? )?graveyard/,
  ],
  ["bounce", /\breturn\b[^.!]*(?:owner'?s?|their) hand/],
  ["mana", /\badd (?:\{|.*mana)/],
  ["counters", /\b(?:put|remove)\b[^.!]*counters?\b/],
  ["search", /\bsearch\b[^.!]*library/],
  ["cost reduction", /cost[^.!]*less to cast/],
  [
    "grant abilities",
    /\b(?:gain|gains|have|has) (?:flying|haste|trample|lifelink|deathtouch|vigilance|hexproof)/,
  ],
  ["prevent damage", /prevent[^.!]*damage/],
  ["sacrifice", /\bsacrifice/],
];
const numbers = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
];
export function normalizeOracle(text: string, name = ""): string {
  let value = text.toLowerCase().replace(/[’‘]/g, "'").replace(/[—–]/g, "-");
  // Only recognizable reminder templates are omitted. Meaningful parentheses survive.
  value = value.replace(
    /\((?:this (?:creature|spell|permanent)|a creature with|reminder:)[^()]*\)/g,
    "",
  );
  for (const face of name.toLowerCase().split(" // ").filter(Boolean))
    value = value.split(face).join("~");
  value = value.replace(
    /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten)\b/g,
    (n) => String(numbers.indexOf(n)),
  );
  return value.replace(/\s+/g, " ").trim();
}
export function extractMechanics(text: string | null, name = ""): Mechanics {
  // Keep sentences in one ability together: costs and associated effects belong together.
  let modalHeader = "";
  const abilities = (text ?? "")
    .split(/\n|\s*\/\/\s*|(?=[•●])/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((raw): Ability => {
      const isMode = /^[•●]/.test(raw);
      const text = isMode
        ? modalHeader.replace(/choose[^—–]*[—–-]\s*$/i, "") +
          raw.replace(/^[•●]\s*/, "")
        : raw;
      if (!isMode)
        modalHeader =
          /choose (?:one|two|three|one or more|two or more|\d+).*?[—–-]\s*$/i.test(
            raw,
          )
            ? raw
            : "";
      const normalized = normalizeOracle(text, name).replace(
        /^[a-z ]+ - (?=when|whenever|at the beginning)/,
        "",
      );
      const foundTriggers = triggers
        .filter(([, re]) => re.test(normalized))
        .map(([tag]) => tag);
      const effectText = /^(?:at the beginning|when|whenever)\b/.test(
        normalized,
      )
        ? normalized.replace(/^[^,]+,\s*/, "")
        : normalized.includes(":")
          ? normalized.slice(normalized.indexOf(":") + 1)
          : normalized;
      const foundEffects = effects
        .filter(([, re]) => re.test(effectText))
        .map(([tag]) => tag);
      for (const keyword of [
        "flying",
        "haste",
        "trample",
        "lifelink",
        "deathtouch",
        "vigilance",
        "reach",
        "hexproof",
        "menace",
        "first strike",
        "double strike",
        "indestructible",
      ]) {
        if (effectText.split(/[,.;]/).some((part) => part.trim() === keyword))
          foundEffects.push(keyword);
      }
      // Creating a copy is not ordinary token creation.
      if (/\bcreate\b[^.!]*\b(?:copy|copies)\b/.test(normalized)) {
        for (const tag of ["creature tokens", "artifact tokens"]) {
          const i = foundEffects.indexOf(tag);
          if (i >= 0) foundEffects.splice(i, 1);
        }
      }
      const attributes: string[] = [];
      if (/\bsacrifice\b[^:]*:/.test(normalized))
        attributes.push("sacrifice cost");
      if (/\beach opponent\b/.test(effectText))
        attributes.push("recipient: each opponent");
      else if (/\btarget opponent\b/.test(effectText))
        attributes.push("recipient: opponent");
      else if (/\btarget player\b/.test(effectText))
        attributes.push("recipient: target player");
      else if (
        /\byou (?:draw|gain|lose|create|discard)|^(?:draw|gain|create|discard)\b/.test(
          effectText,
        )
      )
        attributes.push("recipient: controller");
      if (
        /\b(?:your upkeep|each upkeep|end step|combat|whenever)\b/.test(
          normalized,
        ) ||
        (normalized.includes(":") &&
          !/(?:sacrifice|exile) (?:~|this (?:creature|artifact|permanent))/.test(
            normalized,
          ))
      )
        attributes.push("recurring");
      for (const m of effectText.matchAll(
        /\b(?:draw|draws|gain|gains|lose|loses|deal|deals|create) (a|an|\d+|x)\b/g,
      )) {
        attributes.push(`magnitude:${/^(a|an)$/.test(m[1]) ? "1" : m[1]}`);
      }
      if (/\byou may\b/.test(normalized)) attributes.push("optional");
      if (/\bif\b|\bas long as\b/.test(normalized))
        attributes.push("conditional");
      if (/only once each turn|only once per turn/.test(normalized))
        attributes.push("once per turn");
      if (/\b(?:pay|sacrifice)\b[^.]*:|\bunless you pay\b/.test(normalized))
        attributes.push("additional cost");
      if (/each opponent/.test(normalized)) attributes.push("each opponent");
      if (/target opponent/.test(normalized)) attributes.push("one opponent");
      if (foundEffects.includes("creature tokens")) {
        const tokenText = [...effectText.matchAll(/\bcreate\b[^.!]*/g)]
          .map((m) => m[0])
          .join(" ");
        for (const match of tokenText.matchAll(
          /\b(\d+\/\d+|white|blue|black|red|green|colorless|flying|faerie|spirit|rogue|soldier|zombie|goblin|saproling)\b/g,
        ))
          attributes.push(`token ${match[1]}`);
      }
      return {
        text,
        normalized,
        triggers: foundTriggers,
        effects: foundEffects,
        attributes: [...new Set(attributes)],
      };
    });
  return {
    version: MECHANICS_VERSION,
    abilities,
    tags: [
      ...new Set(
        abilities.flatMap((a) => [
          ...a.triggers.map((t) => `trigger:${t}`),
          ...a.effects.map((t) => `effect:${t}`),
          ...a.attributes.map((t) => `attribute:${t}`),
        ]),
      ),
    ],
  };
}
export type SimilarityMode =
  "all" | "closest" | "triggers" | "effects" | "tokens" | "recurring";
export function scoreMechanics(
  source: Ability[],
  candidate: Ability[],
  mode: SimilarityMode = "all",
) {
  const matches = source
    .map(
      (a) =>
        candidate
          .map((b) => {
            const sharedEffects = a.effects.filter((e) =>
              b.effects.includes(e),
            );
            const sharedTriggers = a.triggers.filter((t) =>
              b.triggers.includes(t),
            );
            const sharedAttributes = a.attributes.filter((t) =>
              b.attributes.includes(t),
            );
            if (
              mode === "tokens" &&
              !sharedEffects.some((e) => e.endsWith("tokens"))
            )
              return { score: 0, reasons: [] as string[], text: b.text };
            if (mode === "recurring" && !sharedAttributes.includes("recurring"))
              return { score: 0, reasons: [] as string[], text: b.text };
            // A trigger alone cannot outweigh a substantive effect. Lexical support is bounded.
            const words = (s: string) =>
              new Set(
                s
                  .split(/\W+/)
                  .filter(
                    (w) =>
                      w.length > 4 &&
                      ![
                        "target",
                        "beginning",
                        "creature",
                        "permanent",
                      ].includes(w),
                  ),
              );
            const aw = words(a.normalized),
              bw = words(b.normalized);
            const lexical =
              [...aw].filter((w) => bw.has(w)).length /
              Math.max(1, aw.size + bw.size);
            let score =
              sharedEffects.length * 12 +
              sharedTriggers.length * (sharedEffects.length ? 9 : 1);
            if (sharedEffects.length)
              score +=
                sharedAttributes.length * 2 +
                lexical * 3 +
                (a.normalized === b.normalized ? 20 : 0);
            // Related but deliberately not identical.
            const lifeRelated =
              a.effects.some((e) => e.includes("life loss")) &&
              b.effects.includes("damage");
            if (lifeRelated) score += 2;
            if (
              (mode === "triggers" && !sharedTriggers.length) ||
              (mode === "effects" && !sharedEffects.length)
            )
              score = 0;
            const reasons = [
              ...sharedEffects,
              ...sharedTriggers.map((t) => `${t} trigger`),
              ...(sharedEffects.length ? sharedAttributes : []),
            ];
            if (lifeRelated)
              reasons.push(
                "Related damage effect; damage differs from life loss",
              );
            if (
              sharedEffects.length &&
              !sharedTriggers.length &&
              (a.triggers.length || b.triggers.length)
            )
              reasons.push(
                `Different timing: ${b.triggers.join(", ") || "static or spell effect"}`,
              );
            const sourceRole = a.attributes.find((t) =>
              t.startsWith("recipient:"),
            );
            const otherRole = b.attributes.find((t) =>
              t.startsWith("recipient:"),
            );
            if (
              sharedEffects.length &&
              sourceRole &&
              otherRole &&
              sourceRole !== otherRole
            ) {
              score = Math.max(0, score - 4);
              reasons.push(`Different ${otherRole}`);
            }
            const differences = a.effects.filter((e) => !b.effects.includes(e));
            if (sharedEffects.length && differences.length)
              reasons.push(`Does not match: ${differences.join(", ")}`);
            return { score, reasons, text: b.text };
          })
          .sort((a, b) => b.score - a.score)[0],
    )
    .filter((m) => m && m.score > 0);
  const best = [...matches].sort((a, b) => b.score - a.score)[0];
  return {
    score: (best?.score ?? 0) + matches.reduce((s, m) => s + m.score, 0) * 0.15,
    reasons: [...new Set(matches.flatMap((m) => m.reasons))],
    text: best?.text ?? "",
  };
}
