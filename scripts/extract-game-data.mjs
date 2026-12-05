/**
 * Extract farming data from genshin-db (devDependency) into a compact static
 * JSON served from public/. Re-run after each game patch:
 *
 *   npm run extract-gamedata
 */
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const db = require("genshin-db");

const outFile = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "public",
  "gamedata",
  "farming.json",
);

const GEM_SUFFIXES = [" Sliver", " Fragment", " Chunk", " Gemstone"];

function normalize(value) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function materialInfo(name) {
  const material = db.materials(name);
  if (!material) return null;
  return {
    typeText: material.typeText ?? "",
    days: material.daysOfWeek ?? null,
    domain: material.dropDomainName ?? null,
    sources: material.sources ?? [],
    rarity: material.rarity ?? null,
    icon: material.images?.filename_icon ?? null,
  };
}

function classify(name, info) {
  if (name === "Mora") return "mora";
  if (name === "Crown of Insight") return "crown";
  if (GEM_SUFFIXES.some((suffix) => name.endsWith(suffix))) return "gem";
  if (!info) return "other";
  if (info.typeText.includes("Local Specialty")) return "specialty";
  if (info.typeText.includes("Talent Material") && info.domain) return "book";
  if (info.typeText.includes("Weapon Ascension Material") && info.domain)
    return "weaponAscension";
  if (info.typeText.includes("Enhancement Material")) return "common";
  // One-off quest rewards (e.g. Pyro Traveler's "The Cornerstone of Stars and
  // Flames") — not farmable, so never a boss drop.
  if (info.sources.some((source) => /\bquests?\b/i.test(source))) return "other";
  if (info.sources.some((source) => source.includes("Challenge Reward")))
    return "weekly";
  return "boss";
}

function weeklyBossName(info) {
  for (const source of info?.sources ?? []) {
    const match = source.match(/Lv\. \d+\+ (.+?) Challenge Reward/);
    if (match) return match[1];
  }
  return null;
}

function bossSourceName(info) {
  for (const source of info?.sources ?? []) {
    const match = source.match(/Dropped by (?:Lv\. \d+\+ )?(.+)/i);
    if (match) return match[1];
  }
  return null;
}

// Boss/enemy portrait icon (served from gi.yatta.moe/assets/UI/monster/<f>.png).
// Some Challenge-Reward boss names differ from the enemy entry name in genshin-db.
const ENEMY_ALIAS = {
  "Wolf of the North": "Lupus Boreas",
};
const enemyIconCache = new Map();
function enemyIcon(name) {
  if (!name) return null;
  if (enemyIconCache.has(name)) return enemyIconCache.get(name);
  let icon = null;
  try {
    icon = db.enemy(ENEMY_ALIAS[name] ?? name)?.images?.filename_icon ?? null;
  } catch {
    icon = null;
  }
  enemyIconCache.set(name, icon);
  return icon;
}

const names = db.characters("names", { matchCategories: true });
const characters = {};
const guides = {};
// Numeric avatar id -> character basics, for mapping Enka.network profiles.
const characterIdToName = {};
const materialCache = new Map();
const skipped = [];

function skill(entry, slot) {
  if (!entry?.name) return null;
  return { slot, name: entry.name, description: entry.description ?? "" };
}

function cachedInfo(name) {
  if (!materialCache.has(name)) materialCache.set(name, materialInfo(name));
  return materialCache.get(name);
}

// One job per farming entry. Regular characters map 1:1; the Traveler becomes
// one entry per element ("Traveler (Geo)", ...): ascension costs are shared
// (Aether and Lumine are identical), while talents, book series and C3/C5
// boosts differ per element. The app resolves HoYoLAB's "Traveler" + element
// to these keys (see findFarmingCharacter).
const jobs = [];
for (const name of names) {
  if (name === "Aether" || name === "Lumine") continue; // handled below
  const character = db.characters(name);
  jobs.push({
    character,
    talent: db.talents(name),
    consName: character?.name ?? name,
    name: character?.name ?? name,
    element: character?.elementText ?? null,
    traveler: false,
  });
}
const travelerBase = db.characters("Aether");
for (const name of db
  .talents("names", { matchCategories: true })
  .filter((n) => /^Traveler \(\w+\)$/.test(n))) {
  jobs.push({
    character: travelerBase,
    talent: db.talents(name),
    consName: name,
    name,
    element: name.match(/\((\w+)\)/)[1],
    traveler: true,
  });
}

for (const job of jobs) {
  const { character, talent } = job;
  if (!character?.costs || !talent?.costs) {
    skipped.push(job.name);
    continue;
  }

  // Constellations (fetched once; reused for talent-boost detection + guides).
  let consRaw = null;
  try {
    consRaw = db.constellations(job.consName);
  } catch {
    // some entries may lack constellations
  }

  // Which combat talent each of C3/C5 boosts by +3 (Genshin only ever boosts the
  // Elemental Skill or Burst, never the Normal Attack). Detected by matching the
  // talent's name inside the constellation description.
  const detectBoost = (desc) => {
    if (!desc) return null;
    if (talent.combat2?.name && desc.includes(talent.combat2.name)) return "skill";
    if (talent.combat3?.name && desc.includes(talent.combat3.name)) return "burst";
    return null;
  };
  const talentBoosts = {
    c3: detectBoost(consRaw?.c3?.description),
    c5: detectBoost(consRaw?.c5?.description),
  };

  const costItems = (levels) =>
    Object.fromEntries(
      Object.entries(levels).map(([key, items]) => [
        key.replace(/^(lvl|ascend)/, ""),
        items.map((item) => ({ name: item.name, count: item.count })),
      ]),
    );

  // Identify signature materials from representative cost entries.
  const summary = {
    book: null,
    bookDays: null,
    bookDomain: null,
    weekly: null,
    weeklyBoss: null,
    weeklyBossIcon: null,
    boss: null,
    bossSource: null,
    bossIcon: null,
    specialty: null,
    common: null,
    gem: null,
  };
  const allItems = [
    ...Object.values(talent.costs).flat(),
    ...Object.values(character.costs).flat(),
  ];
  // Every distinct talent-book series this character uses (one for most; the
  // Traveler rotates three, mixing tiers per level), named by its 2★
  // "Teachings of" book.
  const books = [];
  for (const item of allItems) {
    const info = cachedInfo(item.name);
    const kind = classify(item.name, info);
    if (kind === "book") {
      const series = item.name.replace(
        /^(Teachings of|Guide to|Philosophies of)\s+/i,
        "",
      );
      const name = `Teachings of ${series}`;
      if (!books.some((b) => b.name === name))
        books.push({ name, days: info.days, domain: info.domain });
    }
    if (kind === "book" && !summary.book && info?.rarity === 2) {
      summary.book = item.name;
      summary.bookDays = info.days;
      summary.bookDomain = info.domain;
    } else if (kind === "weekly" && !summary.weekly) {
      summary.weekly = item.name;
      summary.weeklyBoss = weeklyBossName(info);
      summary.weeklyBossIcon = enemyIcon(summary.weeklyBoss);
    } else if (kind === "specialty" && !summary.specialty) {
      summary.specialty = item.name;
    } else if (kind === "common" && !summary.common && info?.rarity === 1) {
      summary.common = item.name;
    } else if (kind === "gem" && item.name.endsWith(" Gemstone")) {
      summary.gem = item.name.replace(" Gemstone", "");
    } else if (kind === "boss" && !summary.boss) {
      summary.boss = item.name;
      summary.bossSource = bossSourceName(info);
      summary.bossIcon = enemyIcon(summary.bossSource);
    }
  }

  // Multi-series characters can farm on any day one of their books drops.
  if (books.length > 1)
    summary.bookDays = [...new Set(books.flatMap((b) => b.days ?? []))];

  const key = normalize(job.name);
  // Enka avatar ids: the Traveler's element isn't in the avatar id, so it is
  // left out of this map (UID mode doesn't resolve the Traveler yet).
  if (character.id && !job.traveler)
    characterIdToName[character.id] = {
      name: character.name,
      element: character.elementText ?? null,
      rarity: character.rarity ?? null,
      icon: character.images?.filename_icon ?? null,
    };
  characters[key] = {
    name: job.name,
    rarity: character.rarity,
    element: job.element,
    region: character.region ?? null,
    weaponType: character.weaponText ?? null,
    icon: character.images?.filename_icon ?? null,
    ...summary,
    books,
    talentBoosts,
    talentCosts: costItems(talent.costs),
    ascensionCosts: costItems(character.costs),
  };

  // Reference guide data: skills + passives + constellations (from genshin-db).
  const constellations = ["c1", "c2", "c3", "c4", "c5", "c6"]
    .map((k, index) =>
      consRaw?.[k]?.name
        ? {
            level: index + 1,
            name: consRaw[k].name,
            description: consRaw[k].description ?? "",
          }
        : null,
    )
    .filter(Boolean);

  guides[key] = {
    name: job.name,
    rarity: character.rarity,
    element: job.element,
    region: character.region ?? null,
    weaponType: character.weaponText ?? null,
    icon: character.images?.filename_icon ?? null,
    portrait: character.images?.filename_gachaSplash ?? null,
    skills: [
      skill(talent.combat1, "normal"),
      skill(talent.combat2, "skill"),
      skill(talent.combat3, "burst"),
    ].filter(Boolean),
    passives: [
      skill(talent.passive1, "passive"),
      skill(talent.passive2, "passive"),
      skill(talent.passive3, "passive"),
    ].filter(Boolean),
    constellations,
  };
}

// All weapons: icon, rarity, type, secondary stat — for the weapon planner.
const weapons = {};
try {
  const weaponNames = db.weapons("names", { matchCategories: true });
  for (const name of weaponNames) {
    const w = db.weapon(name);
    if (!w) continue;
    // Ascension costs (keyed "1".."6") + register their materials so they land
    // in the shared materials map with icon/kind/days/domain.
    const costs = {};
    for (const [key, items] of Object.entries(w.costs ?? {})) {
      costs[key.replace(/^ascend/, "")] = items.map((it) => ({
        name: it.name,
        count: it.count,
      }));
      for (const it of items) cachedInfo(it.name);
    }
    weapons[normalize(w.name)] = {
      name: w.name,
      rarity: w.rarity ?? null,
      type: w.weaponText ?? null,
      stat: w.mainStatText ?? null,
      icon: w.images?.filename_icon ?? null,
      costs,
    };
  }
} catch (error) {
  console.log("weapon extraction failed:", error?.message);
}

// Map each artifact set to the Domain of Blessing that drops it (for "artifacts
// to farm"). Domains carry domainText="Artifacts" and list sets in rewardPreview.
const setDomain = {};
try {
  for (const dn of db.domains("names", { matchCategories: true })) {
    const d = db.domain(dn);
    if (d?.domainText !== "Artifacts") continue;
    const base = d.name
      .replace(/^Domain of Blessing:\s*/, "")
      .replace(/\s+(I|II|III|IV|V)$/, "")
      .trim();
    for (const rw of d.rewardPreview ?? []) {
      // Artifact set item ids live in the 4xxxxx range.
      if (rw?.id >= 400000 && rw.id < 500000 && rw.name) {
        const key = normalize(rw.name);
        if (!setDomain[key]) setDomain[key] = { domain: base, region: d.regionName ?? null };
      }
    }
  }
} catch (error) {
  console.log("artifact-domain mapping failed:", error?.message);
}

// All artifact sets: representative icon (flower) + top rarity — for the set planner.
const sets = {};
try {
  const setNames = db.artifacts("names", { matchCategories: true });
  for (const name of setNames) {
    const a = db.artifact(name);
    if (!a) continue;
    const rarities = a.rarityList ?? [];
    const dom = setDomain[normalize(a.name)];
    sets[normalize(a.name)] = {
      name: a.name,
      rarity: rarities.length ? Math.max(...rarities) : null,
      icon: a.images?.filename_flower ?? null,
      domain: dom?.domain ?? null,
      region: dom?.region ?? null,
    };
  }
} catch (error) {
  console.log("artifact extraction failed:", error?.message);
}

// Per-material metadata for everything referenced (kind + farming days).
const materials = {};
for (const [name, info] of materialCache) {
  materials[name] = {
    kind: classify(name, info),
    days: info?.days ?? null,
    domain: info?.domain ?? null,
    rarity: info?.rarity ?? null,
    icon: info?.icon ?? null,
  };
}

mkdirSync(dirname(outFile), { recursive: true });
const output = {
  extractedAt: new Date().toISOString(),
  characterCount: Object.keys(characters).length,
  characters,
  materials,
};
writeFileSync(outFile, JSON.stringify(output));
console.log(
  `Wrote ${Object.keys(characters).length} characters, ${Object.keys(materials).length} materials to ${outFile}`,
);

// Reference guide data (skills + constellations) — a separate file so the
// Build Guides page can lazy-load it without weighing down farming math.
const guidesFile = join(dirname(outFile), "character-guides.json");
writeFileSync(
  guidesFile,
  JSON.stringify({
    extractedAt: new Date().toISOString(),
    characterCount: Object.keys(guides).length,
    characters: guides,
  }),
);
console.log(`Wrote ${Object.keys(guides).length} character guides to ${guidesFile}`);

// Weapon + artifact-set assets (icon/rarity/stat) for the build planner pickers.
const assetsFile = join(dirname(outFile), "build-assets.json");
writeFileSync(
  assetsFile,
  JSON.stringify({
    extractedAt: new Date().toISOString(),
    weapons,
    sets,
    characterIdToName,
  }),
);
console.log(
  `Wrote ${Object.keys(weapons).length} weapons, ${Object.keys(sets).length} sets to ${assetsFile}`,
);
console.log("Skipped:", skipped.join(", ") || "none");
const missing = Object.values(characters).filter(
  // The Traveler has no boss drop by design.
  (entry) =>
    !entry.book ||
    !entry.weekly ||
    (!entry.boss && !entry.name.startsWith("Traveler (")),
);
if (missing.length)
  console.log(
    "Incomplete summaries:",
    missing.map((entry) => entry.name).join(", "),
  );
