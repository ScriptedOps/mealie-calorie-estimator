import { readFileSync } from "node:fs"
import { config } from "../config.js"
import type { NutrientSet } from "../types.js"
import { logger } from "../utils/logger.js"
import { normalizeFoodName } from "./home-measurements.js"

export interface AustralianFood {
  id: string
  name: string
  nutrients: NutrientSet
}

type Dataset = "AFCD" | "AUSNUT"

const NUTRIENT_KEYS = {
  kcalPer100g: 900, proteinPer100g: 100, carbsPer100g: 100, fatPer100g: 100,
  saturatedFatPer100g: 100, transFatPer100g: 100, unsaturatedFatPer100g: 100,
  fiberPer100g: 100, sugarPer100g: 100, sodiumPer100g: 100000, cholesterolPer100g: 100000,
} satisfies Record<keyof NutrientSet, number>

interface Catalogue {
  byName: Map<string, AustralianFood | null>
  byId: Map<string, AustralianFood>
}

const catalogues = new Map<string, Catalogue>()

function createCatalogue(path: string, source: Dataset): Catalogue {
  const byName = new Map<string, AustralianFood | null>()
  const byId = new Map<string, AustralianFood>()
  if (!path) return { byName, byId }

  try {
    const records: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (!Array.isArray(records)) throw new Error("Expected an array of food records")
    for (const value of records) {
      if (typeof value?.id !== "string" || typeof value?.name !== "string" || !value.nutrients) continue
      const name = normalizeFoodName(value.name)
      if (!name || !value.id || byId.has(value.id)) continue
      const nutrients = Object.fromEntries(Object.entries(NUTRIENT_KEYS).map(([key, max]) => {
        const amount = value.nutrients[key]
        return [key, typeof amount === "number" && Number.isFinite(amount) && amount >= 0 && amount <= max ? amount : null]
      })) as unknown as NutrientSet
      if (nutrients.kcalPer100g === null) continue
      const food = { id: value.id, name: value.name, nutrients }
      byName.set(name, byName.has(name) ? null : food)
      byId.set(food.id, food)
    }
    if (byId.size === 0) throw new Error("No usable food records")
    logger.info({ source, foods: byId.size }, "Loaded Australian nutrition catalogue")
  } catch (err) {
    logger.warn({ source, path, err }, "Failed to load Australian nutrition catalogue")
  }

  return { byName, byId }
}

interface GenericFood {
  afcdId?: string
  names: string[]
  aliases: string[]
}

// Match specific food forms. A modified name is only resolved through an explicitly reviewed alias.
const GENERIC_FOODS: GenericFood[] = [
  { afcdId: "F007247", names: ["Potato, coliban, peeled, raw", "Potato, peeled, raw", "Potato, peeled, fresh, raw"],
    aliases: ["potato", "potatoes", "medium potato", "medium potatoes", "peeled potato", "peeled potatoes"] },
  { afcdId: "F005164", names: ["Leek, fresh, raw", "Leek, raw"],
    aliases: ["leek", "leeks", "medium leek", "medium leeks"] },
  { afcdId: "F000228", names: ["Bacon, middle rasher, untrimmed, raw", "Bacon, middle rasher, raw"],
    aliases: ["bacon", "bacon rasher", "bacon rashers", "middle bacon"] },
  { afcdId: "F002479", names: ["Cheese, parmesan", "Cheese, parmesan, fresh"], aliases: ["parmesan", "parmesan cheese"] },
  { afcdId: "F002478", names: ["Cheese, parmesan, dried, finely grated", "Cheese, parmesan, grated"],
    aliases: ["grated parmesan", "grated parmesan cheese", "parmesan cheese grated"] },
  { afcdId: "F006618", names: ["Pepper, black, ground"], aliases: ["black pepper", "ground black pepper"] },
  { names: ["Garlic, fresh, raw", "Garlic, peeled, raw", "Garlic, raw"], aliases: ["garlic", "garlic clove", "garlic cloves"] },
  { names: ["Onion, brown, peeled, raw", "Onion, brown, fresh, raw", "Onion, peeled, raw"],
    aliases: ["onion", "onions", "brown onion", "brown onions"] },
  { names: ["Carrot, peeled, fresh, raw", "Carrot, peeled, raw", "Carrot, raw"], aliases: ["carrot", "carrots"] },
  { names: ["Egg, chicken, whole, raw", "Egg, chicken, raw"], aliases: ["egg", "eggs", "large egg", "large eggs"] },
  { names: ["Oil, olive", "Oil, olive, extra virgin"], aliases: ["olive oil", "extra virgin olive oil"] },
  { names: ["Milk, cow, fluid, regular fat", "Milk, cow, fluid, full fat"], aliases: ["milk", "whole milk", "full cream milk"] },
  { afcdId: "F003270", names: ["Cream, thickened, regular fat"], aliases: ["thickened cream"] },
  { names: ["Salt, table", "Salt, table, iodised"], aliases: ["salt", "table salt"] },
  { names: ["Thyme, dried", "Herb, thyme, dried"], aliases: ["dried thyme"] },
  { names: ["Oregano, dried", "Herb, oregano, dried"], aliases: ["dried oregano"] },
  { names: ["Thyme, fresh, raw", "Herb, thyme, fresh"], aliases: ["thyme", "fresh thyme"] },
  { names: ["Parsley, fresh, raw", "Herb, parsley, fresh"], aliases: ["parsley", "fresh parsley"] },
  { names: ["Chives, fresh, raw", "Herb, chives, fresh"], aliases: ["chives", "fresh chives"] },
  { names: ["Paprika, ground", "Spice, paprika, ground"], aliases: ["paprika"] },
  { names: ["Stock, chicken, liquid", "Stock, chicken, ready to use"], aliases: ["chicken stock", "chicken broth"] },
  { names: ["Stock, vegetable, liquid", "Stock, vegetable, ready to use"], aliases: ["vegetable stock", "vegetable broth"] },
  { names: ["Butter, without added salt", "Butter, unsalted"], aliases: ["unsalted butter"] },
]
const aliases = new Map(GENERIC_FOODS.flatMap((food) => food.aliases.map((alias) => [alias, food] as const)))

export function findAustralianFood(
  source: Dataset, foodName: string,
): { food: AustralianFood; approximate: boolean } | null {
  const path = source === "AFCD" ? config.cooking.afcdPath : config.cooking.ausnutPath
  if (!path) return null
  const key = `${source}:${path}`
  let catalogue = catalogues.get(key)
  if (!catalogue) {
    catalogue = createCatalogue(path, source)
    catalogues.set(key, catalogue)
  }

  const name = normalizeFoodName(foodName)
  const direct = catalogue.byName.get(name)
  if (direct) return { food: direct, approximate: false }

  // Structured food names sometimes include chopping instructions after a comma.
  const preparedName = foodName.replace(/,\s*(?:finely |roughly )?(?:chopped|diced|sliced|minced)\s*$/i, "")
  const preparedKey = normalizeFoodName(preparedName)
  const prepared = catalogue.byName.get(preparedKey)
  if (prepared) return { food: prepared, approximate: false }
  const alias = aliases.get(preparedKey)
  if (!alias) return null
  const byId = source === "AFCD" && alias.afcdId ? catalogue.byId.get(alias.afcdId) : undefined
  const food = byId ?? alias.names.map((candidate) => catalogue.byName.get(normalizeFoodName(candidate))).find(Boolean)
  return food ? { food, approximate: true } : null
}
