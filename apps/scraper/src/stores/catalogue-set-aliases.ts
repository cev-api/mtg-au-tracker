/**
 * Verified Scryfall set-code conversions for Australian catalogue vocabulary.
 *
 * Every key below was checked against `api.scryfall.com/sets`; the values are the
 * exact Scryfall set codes. Applied only to stores that opt in through
 * `setAliases`, so a label no other store uses cannot change their matching.
 */
export const CATALOGUE_SET_ALIASES: Readonly<Record<string, string>> = {
  "Secret Lair Drop Series": "sld",
  "Secret Lair Series": "slu",
  "Secret Lair Showdown": "slp",
  "Secret Lair: 30th Anniversary Countdown Kit": "slc",
  "Special Occasion": "hho",
  "Magic 2010 (M10)": "m10",
  "Universes Beyond: Assassin's Creed": "acr",
  "Universes Beyond: Doctor Who": "who",
  "Universes Beyond: Fallout": "pip",
  "Commander: The Lord of the Rings: Tales of Middle-earth": "ltc",
  "Universes Beyond: The Lord of the Rings: Tales of Middle-earth": "ltr",
  "Universes Beyond: Warhammer 40,000": "40k",
  "Strixhaven: Mystical Archives": "sta",
  "Marvel Universe Eternal-Legal": "mar",
  "Commander: Innistrad: Midnight Hunt": "mic",
  "Commander: The Lost Caverns of Ixalan": "lcc",
  "Commander: Kamigawa: Neon Dynasty": "nec",
  "Commander: Darkhold Destiny": "mdc",
  "Commander: Nauctis: The Sunken Realm": "nac",
  "Commander: Star Trek": "trc",
  "Commander: Reality Fracture": "frc",
  "Commander: Marvel Super Heroes": "msc",
  "Commander: Secrets of Strixhaven": "soc",
  "Commander: Lorwyn Eclipsed": "ecc",
  "Commander: Edge of Eternities": "eoc",
  "Commander: Final Fantasy": "fic",
  "Commander: Tarkir: Dragonstorm": "tdc",
  "Commander: Aetherdrift": "drc",
  "Commander: Foundations": "fdc",
  "Commander: Duskmourn: House of Horror": "dsc",
  "Commander: Bloomburrow": "blc",
  "Commander: Modern Horizons 3": "m3c",
  "Commander: Outlaws of Thunder Junction": "otc",
  "Commander: Murders at Karlov Manor": "mkc",
  "Commander: Wilds of Eldraine": "woc",
  "Commander: Tales of Middle-earth": "ltc",
  "Commander: March of the Machine": "moc",
  "Commander: Phyrexia: All Will Be One": "onc",
  "Commander: The Brothers' War": "brc",
  "Commander: Warhammer 40,000": "40k",
  "Commander: Dominaria United": "dmc",
  "Commander: New Capenna": "ncc",
  "Commander: Neon Dynasty": "nec",
  "Commander: Crimson Vow": "voc",
  "Commander: Midnight Hunt": "mic",
  "Commander: Forgotten Realms": "afc",
  "Commander: Kaldheim": "khc",
  "Commander: Zendikar Rising": "znc",
  "The Hobbit": "hob",
  "The Hobbit: Eternal-Legal": "hoc",
};

/** Kept so existing Good Games registrations read unchanged. */
export const GOOD_GAMES_SET_ALIASES = CATALOGUE_SET_ALIASES;
