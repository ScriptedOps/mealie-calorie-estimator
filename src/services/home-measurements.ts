import { config } from "../config.js"
import type { IngredientProvenance, MealieIngredient, MealieUnit } from "../types.js"
import { massInGrams } from "./unit-converter.js"

export interface IngredientQuantity {
  foodName: string
  unit: MealieUnit | null
  amount: number | null
  quantityMethod: IngredientProvenance["quantityMethod"]
  approximate: boolean
  input: string
}

const FRACTIONS: Record<string, string> = {
  "¼": " 1/4", "½": " 1/2", "¾": " 3/4", "⅓": " 1/3", "⅔": " 2/3",
  "⅛": " 1/8", "⅜": " 3/8", "⅝": " 5/8", "⅞": " 7/8",
}
const NUMBER = String.raw`(?:\d+\s+\d+\/\d+|\d+\/\d+|\d+(?:\.\d+)?|\.\d+)`
const APPROX = String.raw`(?:about\b|around\b|roughly\b|approximately\b|approx\.?\s|[~≈])`
const PREFIX = new RegExp(String.raw`^(${APPROX})?\s*(${NUMBER})(?:\s*(?:[–—-]|\bto\b)\s*(${NUMBER}))?(?=\s|[a-z]|$)`, "i")
const APPROX_TEXT = new RegExp(APPROX, "i")
const UNIT_PREFIX = /^(kilograms?|kg|grams?|g|millilit(?:er|re)s?|ml|lit(?:er|re)s?|l|cups?|tablespoons?|tbsp|tbs|teaspoons?|tsp|cloves?|rashers?|slices?|pieces?|pinch(?:es)?|dash(?:es)?|ounces?|oz|pounds?|lbs?)\b/i

export function normalizeFoodName(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
}

function numericAmount(value: string): number {
  const [whole, fraction] = value.includes(" ") ? value.split(/\s+/) : ["0", value]
  const [numerator, denominator] = fraction.split("/")
  return Number(whole) + Number(numerator) / (denominator === undefined ? 1 : Number(denominator))
}

function textUnit(name: string): MealieUnit {
  return { id: "", name, pluralName: null, abbreviation: null, standardQuantity: null, standardUnit: null }
}

export function readIngredient(ingredient: MealieIngredient): IngredientQuantity {
  const { food, quantity, unit } = ingredient
  const input = ingredient.originalText?.trim() || ingredient.display?.trim() || ingredient.note?.trim() || ""
  const text = input.replace(/[¼½¾⅓⅔⅛⅜⅝⅞]/g, (fraction) => FRACTIONS[fraction]).trim()
  const prefix = PREFIX.exec(text)
  const remainder = prefix ? text.slice(prefix[0].length).trim() : text
  const parsedUnit = prefix ? UNIT_PREFIX.exec(remainder)?.[0] : undefined
  const structuredName = food?.name?.trim()
  const unstructuredName = (prefix ? remainder.slice(parsedUnit?.length ?? 0) : text)
    .trim().replace(/^(?:a pinch of|a dash of)\s+/i, "").replace(/,?\s+to taste$/i, "")
  const hasStructuredAmount = typeof quantity === "number" && Number.isFinite(quantity) && quantity > 0
  let amount = hasStructuredAmount ? quantity : null
  let quantityMethod: IngredientQuantity["quantityMethod"] = hasStructuredAmount ? "structured" : "unspecified"
  const canReadCount = !structuredName || normalizeFoodName(remainder.split(",")[0]) === normalizeFoodName(structuredName)

  if (prefix && amount === null && (unit || parsedUnit || (canReadCount && remainder))) {
    const low = numericAmount(prefix[2])
    const high = prefix[3] ? numericAmount(prefix[3]) : low
    if (Number.isFinite(low) && Number.isFinite(high) && low > 0 && high >= low) {
      amount = low + (high - low) / 2
      quantityMethod = prefix[3] ? "range-midpoint" : "text"
    }
  }

  return {
    foodName: structuredName || unstructuredName,
    unit: unit ?? (parsedUnit ? textUnit(parsedUnit) : null),
    amount,
    quantityMethod,
    approximate: Boolean(prefix?.[1] || prefix?.[3]
      || APPROX_TEXT.test(ingredient.note ?? "") || APPROX_TEXT.test(ingredient.display ?? "")),
    input,
  }
}

export interface IngredientMass { grams: number; method: NonNullable<IngredientProvenance["massMethod"]> }

const VOLUME_ML: Record<string, number> = {
  ml: 1, millilitre: 1, millilitres: 1, milliliter: 1, milliliters: 1,
  l: 1000, litre: 1000, litres: 1000, liter: 1000, liters: 1000,
  teaspoon: 5, teaspoons: 5, tsp: 5,
}
const CUP = new Set(["cup", "cups"])
const TABLESPOON = new Set(["tablespoon", "tablespoons", "tbsp", "tbs"])
const PIECE = new Set(["", "piece", "pieces", "each", "whole", "unit", "units"])
const SEASONING = new Set([
  "salt", "sea salt", "table salt", "black pepper", "ground black pepper", "white pepper",
  "pepper", "paprika", "smoked paprika", "ground cumin", "cayenne pepper",
  "dried thyme", "dried oregano", "dried basil", "dried parsley", "thyme", "parsley", "chives",
])

export function isWater(name: string): boolean {
  return /^(?:(?:tap|drinking|cold|warm|hot|boiling|filtered|plain) )?water$/.test(normalizeFoodName(name))
}

const EDIBLE_WEIGHTS: Record<string, number> = {
  potato: 150, potatoes: 150, "medium potato": 150, "medium potatoes": 150,
  leek: 100, leeks: 100, "medium leek": 100, "medium leeks": 100,
  onion: 110, onions: 110, "brown onion": 110, "brown onions": 110,
  "garlic clove": 3, "garlic cloves": 3,
  carrot: 60, carrots: 60, egg: 50, eggs: 50, "large egg": 50, "large eggs": 50,
}
const DENSITY: Record<string, number> = {
  milk: 1.03, "whole milk": 1.03, "full cream milk": 1.03,
  cream: 1, "thickened cream": 1, "pouring cream": 1,
  "chicken stock": 1, "vegetable stock": 1, "chicken broth": 1, "vegetable broth": 1,
  "olive oil": 0.91, "extra virgin olive oil": 0.91, "vegetable oil": 0.92,
  butter: 0.91, "unsalted butter": 0.91, "salted butter": 0.91,
  "grated parmesan": 0.40, "parmesan cheese grated": 0.40, "grated parmesan cheese": 0.40,
  "plain flour": 0.60, "all purpose flour": 0.60, "rolled oats": 0.36,
}

function volumeMl(name: string): number | undefined {
  if (CUP.has(name)) return config.cooking.measurementSystem === "au" ? 250 : 240
  if (TABLESPOON.has(name)) return config.cooking.measurementSystem === "au" ? 20 : 15
  return VOLUME_ML[name]
}

export function estimateIngredientMass(ingredient: IngredientQuantity): IngredientMass | null {
  const { amount, unit } = ingredient
  const fullName = normalizeFoodName(ingredient.foodName)
  const food = normalizeFoodName(ingredient.foodName.split(",")[0])
  const units = [unit?.name, unit?.abbreviation]
    .filter((value): value is string => Boolean(value))
    .map(normalizeFoodName)
  const unitName = units[0] ?? ""
  const pinch = units.some((name) => /^pinch(?:es)?$|^dash(?:es)?$/.test(name))
  const unmeasuredSeasoning = !unitName && amount === null
    && (!ingredient.input || normalizeFoodName(ingredient.input) === fullName)
  const declaredSmallAmount = pinch || unmeasuredSeasoning || /\b(?:to taste|a pinch|a dash)\b/i.test(ingredient.input)
  if (SEASONING.has(food) && declaredSmallAmount && (amount === null || (pinch && amount <= 4))) {
    const grams = config.cooking.seasoningGrams * (amount ?? 1)
    if (Number.isFinite(grams) && grams > 0 && grams <= 20) return { grams, method: "seasoning-estimate" }
  }

  if (amount === null) return null

  // Honour explicit physical units for custom measures. Regional kitchen units have their own definitions.
  const kitchenVolume = units.find((name) => CUP.has(name) || TABLESPOON.has(name))
  const standardVolume = unit?.standardUnit && volumeMl(normalizeFoodName(unit.standardUnit))
  const standard = unit?.standardQuantity
  const hasStandard = standard != null && Number.isFinite(standard) && standard > 0
  const weighed = hasStandard && unit?.standardUnit
    ? massInGrams(amount * standard, unit.standardUnit)
    : null
  if (weighed !== null && Number.isFinite(weighed) && weighed > 0) return { grams: weighed, method: "weighed" }

  const useKitchenVolume = kitchenVolume && (!hasStandard || config.cooking.measurementSystem === "au")
  const ml = useKitchenVolume ? volumeMl(kitchenVolume)
    : hasStandard && standardVolume ? standardVolume * standard
    : units.map(volumeMl).find((value) => value !== undefined)

  if (ml !== undefined) {
    const density = isWater(fullName) ? 1 : DENSITY[fullName] ?? DENSITY[food]
    const grams = density ? amount * ml * density : null
    return grams !== null && Number.isFinite(grams) ? { grams, method: "food-density" } : null
  }

  const grams = units.map((name) => massInGrams(amount, name)).find((value) => value !== null)
  if (grams != null && Number.isFinite(grams) && grams > 0) return { grams, method: "weighed" }

  const weight = PIECE.has(unitName) ? EDIBLE_WEIGHTS[food]
    : /^cloves?$/.test(unitName) && /^garlic(?: cloves?)?$/.test(food) ? 3
    : /^(?:rashers?|slices?)$/.test(unitName) && /^(?:bacon|streaky bacon|middle bacon)$/.test(food) ? 25
    : undefined
  const edibleGrams = weight ? amount * weight : null
  return edibleGrams !== null && Number.isFinite(edibleGrams) ? { grams: edibleGrams, method: "average-edible-weight" } : null
}
