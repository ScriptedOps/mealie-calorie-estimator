import crypto from "node:crypto"
import type {
  MealieRecipe, MealieIngredient, IngredientMatch, EstimateResult, NutritionPatch,
  NutrientSet, MealieNutrition, EstimateStatus, NutrientSource, IngredientProvenance,
} from "../types.js"
import { config } from "../config.js"
import { estimateIngredientMass, isWater, readIngredient, normalizeFoodName } from "./home-measurements.js"
import { findAustralianFood } from "./australian-foods.js"
import { lookupNutrients } from "./off-client.js"
import { estimateGrams, estimateNutrients } from "./llm-estimator.js"
import { logger } from "../utils/logger.js"

export function computeIngredientHash(recipe: MealieRecipe): string {
  const parts: string[] = []

  for (const ingredient of recipe.recipeIngredient) {
    const { amount, approximate, unit, foodName, input } = readIngredient(ingredient)
    parts.push(JSON.stringify([
      amount, approximate, unit?.name, unit?.abbreviation, unit?.standardQuantity, unit?.standardUnit,
      foodName, input, ingredient.note, ingredient.referencedRecipe?.slug, ingredient.referencedRecipe?.name,
    ]))
  }

  parts.push(JSON.stringify(config.cooking))
  parts.sort()
  parts.push(`servings:${recipe.recipeServings ?? ""}`)
  parts.push(`yieldQuantity:${recipe.recipeYieldQuantity ?? ""}`)
  const hash = crypto.createHash("sha256").update(parts.join(",")).digest("hex")
  return hash
}

export function shouldEstimate(recipe: MealieRecipe): boolean {
  if (config.estimate.strategy === "all") return true
  const tagName = config.estimate.tag.toLowerCase()
  return (recipe.tags || []).some(t => t.slug === tagName || t.name.toLowerCase() === tagName)
}


function emptyNutrients(): NutrientSet {
  return {
    kcalPer100g: null,
    proteinPer100g: null,
    carbsPer100g: null,
    fatPer100g: null,
    saturatedFatPer100g: null,
    transFatPer100g: null,
    unsaturatedFatPer100g: null,
    fiberPer100g: null,
    sugarPer100g: null,
    sodiumPer100g: null,
    cholesterolPer100g: null,
  }
}

function addToTotal(total: NutrientSet, nutrients: NutrientSet, grams: number): NutrientSet {
  const factor = grams / 100
  const add = (a: number | null, b: number | null): number | null => {
    if (a === null || b === null) return null
    const sum = a + b * factor
    return Number.isFinite(sum) ? sum : null
  }

  return {
    kcalPer100g: add(total.kcalPer100g, nutrients.kcalPer100g),
    proteinPer100g: add(total.proteinPer100g, nutrients.proteinPer100g),
    carbsPer100g: add(total.carbsPer100g, nutrients.carbsPer100g),
    fatPer100g: add(total.fatPer100g, nutrients.fatPer100g),
    saturatedFatPer100g: add(total.saturatedFatPer100g, nutrients.saturatedFatPer100g),
    transFatPer100g: add(total.transFatPer100g, nutrients.transFatPer100g),
    unsaturatedFatPer100g: add(total.unsaturatedFatPer100g, nutrients.unsaturatedFatPer100g),
    fiberPer100g: add(total.fiberPer100g, nutrients.fiberPer100g),
    sugarPer100g: add(total.sugarPer100g, nutrients.sugarPer100g),
    sodiumPer100g: add(total.sodiumPer100g, nutrients.sodiumPer100g),
    cholesterolPer100g: add(total.cholesterolPer100g, nutrients.cholesterolPer100g),
  }
}

function positiveOrNull(value: number | null | undefined): number | null {
  return value != null && Number.isFinite(value) && value > 0 ? value : null
}

function divideByServings(total: NutrientSet, servings: number): NutrientSet {
  const div = (v: number | null): number | null => (v !== null ? Math.round(v / servings) : null)
  return {
    kcalPer100g: div(total.kcalPer100g),
    proteinPer100g: div(total.proteinPer100g),
    carbsPer100g: div(total.carbsPer100g),
    fatPer100g: div(total.fatPer100g),
    saturatedFatPer100g: div(total.saturatedFatPer100g),
    transFatPer100g: div(total.transFatPer100g),
    unsaturatedFatPer100g: div(total.unsaturatedFatPer100g),
    fiberPer100g: div(total.fiberPer100g),
    sugarPer100g: div(total.sugarPer100g),
    sodiumPer100g: div(total.sodiumPer100g),
    cholesterolPer100g: div(total.cholesterolPer100g),
  }
}

async function evaluateIngredient(ingredient: MealieIngredient): Promise<IngredientMatch | null> {
  const measure = readIngredient(ingredient)
  const name = measure.foodName || measure.input || ingredient.referencedRecipe?.name
  if (ingredient.referencedRecipe) {
    return { name: name || "Referenced recipe", grams: null, matched: false, nutrients: null }
  }
  if (!name || (ingredient.title && !ingredient.food && !ingredient.note && !ingredient.originalText
    && (!ingredient.display || ingredient.display === ingredient.title))) return null

  let mass = estimateIngredientMass(measure)
  const water = isWater(measure.foodName)
  if (!mass && !water && measure.amount !== null && measure.foodName) {
    const grams = await estimateGrams(measure.amount, measure.unit?.name || "piece", measure.foodName)
    if (grams !== null && Number.isFinite(grams) && grams > 0) mass = { grams, method: "llm" }
  }

  const resolved = water
    ? { nutrients: zeroNutrients(), source: "water" as const, foodRecord: "Plain water" }
    : mass && measure.foodName ? await resolveNutrients(measure.foodName, measure.unit?.name) : null

  const provenance: IngredientProvenance = {
    input: measure.input,
    quantity: measure.amount,
    quantityMethod: measure.quantityMethod,
    approximateQuantity: measure.approximate,
    massMethod: mass?.method ?? null,
    nutrientSource: resolved?.source ?? null,
    foodRecord: resolved?.foodRecord,
    approximateFoodMatch: resolved?.approximateFoodMatch,
  }

  return {
    name,
    grams: mass?.grams ?? null,
    matched: resolved !== null,
    nutrients: resolved?.nutrients ?? null,
    llmEstimated: mass?.method === "llm" || resolved?.source === "LLM",
    provenance,
  }
}

function zeroNutrients(): NutrientSet {
  return Object.fromEntries(Object.keys(emptyNutrients()).map((key) => [key, 0])) as unknown as NutrientSet
}

interface ResolvedNutrients {
  nutrients: NutrientSet
  source: NutrientSource
  foodRecord?: string
  approximateFoodMatch?: boolean
}

function fromAustralianDataset(foodName: string): ResolvedNutrients | null {
  for (const source of ["AFCD", "AUSNUT"] as const) {
    const match = findAustralianFood(source, foodName)
    if (match) {
      return {
        nutrients: match.food.nutrients,
        source,
        foodRecord: `${match.food.id}: ${match.food.name}`,
        approximateFoodMatch: match.approximate,
      }
    }
  }
  return null
}

async function fromOpenFoodFacts(foodName: string, unitName?: string): Promise<ResolvedNutrients | null> {
  const result = await lookupNutrients(foodName, unitName, true)
  if (!result.matched || result.nutrients === null) return null
  return {
    nutrients: result.nutrients,
    source: "Open Food Facts",
    foodRecord: result.productName ?? undefined,
    approximateFoodMatch: result.productName !== null
      && normalizeFoodName(result.productName) !== normalizeFoodName(foodName),
  }
}

async function fromLlm(foodName: string): Promise<ResolvedNutrients | null> {
  const nutrients = await estimateNutrients(foodName)
  if (nutrients?.kcalPer100g == null || !Number.isFinite(nutrients.kcalPer100g)
    || nutrients.kcalPer100g < 0 || nutrients.kcalPer100g > 900) return null
  return { nutrients, source: "LLM" }
}

type NutrientProvider = (foodName: string, unitName?: string) => Promise<ResolvedNutrients | null>

async function resolveNutrients(foodName: string, unitName?: string): Promise<ResolvedNutrients | null> {
  const australianMatch = fromAustralianDataset(foodName)
  if (australianMatch) return australianMatch

  const providers: NutrientProvider[] = config.estimate.nutrientSource === "llm"
    ? [fromLlm, fromOpenFoodFacts]
    : [fromOpenFoodFacts, fromLlm]
  for (const provider of providers) {
    const result = await provider(foodName, unitName)
    if (result) return result
  }
  return null
}

export async function estimateRecipe(recipe: MealieRecipe): Promise<EstimateResult> {
  const outcomes = await Promise.all(recipe.recipeIngredient.map(evaluateIngredient))
  const matchedIngredients = outcomes.filter((outcome): outcome is IngredientMatch => outcome !== null)
  const unmatchedNames = matchedIngredients.filter((ingredient) => !ingredient.matched).map((ingredient) => ingredient.name)
  const incomplete = unmatchedNames.length > 0 || matchedIngredients.length === 0
  const isEstimated = matchedIngredients.some(({ provenance, llmEstimated }) => {
    if (llmEstimated || provenance?.approximateQuantity || provenance?.approximateFoodMatch) return true
    return provenance?.nutrientSource !== "water" && provenance?.massMethod !== "weighed"
  })

  const totalNutrients = incomplete ? emptyNutrients() : matchedIngredients.reduce((total, ingredient) => {
    if (ingredient.nutrients === null) return emptyNutrients()
    return addToTotal(total, ingredient.nutrients, ingredient.grams ?? 0)
  }, zeroNutrients())

  const status: EstimateStatus = totalNutrients.kcalPer100g === null
    ? "incomplete" : isEstimated ? "estimated" : "complete"
  const servings = positiveOrNull(recipe.recipeServings) ?? positiveOrNull(recipe.recipeYieldQuantity) ?? 1
  const perServingNutrients = divideByServings(totalNutrients, servings)

  const result: EstimateResult = {
    status,
    slug: recipe.slug,
    servings,
    totalNutrients,
    perServingNutrients,
    matchedCount: matchedIngredients.filter((i) => i.matched).length,
    unmatchedCount: unmatchedNames.length,
    unmatchedIngredients: unmatchedNames,
    matchedIngredients,
  }

  logger.info(
    {
      slug: recipe.slug,
      servings,
      totalKcal: totalNutrients.kcalPer100g,
      kcalPerServing: perServingNutrients.kcalPer100g,
      status,
      matched: result.matchedCount,
      unmatched: result.unmatchedCount,
    },
    "Estimated nutrition for recipe",
  )

  return result
}

export function hasManualCalories(recipe: MealieRecipe): boolean {
  const values = Object.entries(recipe.nutrition ?? {}).filter(([, value]) => typeof value === "string" && value.trim())
  if (values.length === 0) return false
  const extras = recipe.extras
  if (!extras?.calorie_estimator_hash || extras.calorie_estimator_note?.startsWith("Manual —")) return true

  if (extras.calorie_estimator_written_nutrition) {
    try {
      const written = JSON.parse(extras.calorie_estimator_written_nutrition) as Partial<MealieNutrition>
      return values.some(([name, value]) => written?.[name as keyof MealieNutrition] !== value)
    } catch {
      return true
    }
  }

  return false
}

export function buildManualAckPatch(recipe: MealieRecipe, hash: string): NutritionPatch {
  const {
    calorie_estimator_llm_ingredients: _llmIngredients,
    calorie_estimator_provenance: _provenance,
    calorie_estimator_status: _status,
    calorie_estimator_total_kcal: _total,
    calorie_estimator_written_nutrition: _written,
    calorie_estimator_yield: _yield,
    ...extras
  } = recipe.extras ?? {}
  return {
    extras: {
      ...extras,
      calorie_estimator_hash: hash,
      calorie_estimator_unmatched: JSON.stringify([]),
      calorie_estimator_note: "Manual — preserved existing calorie entry",
    },
  }
}

export function buildNutritionPatch(
  result: EstimateResult,
  hash: string,
): NutritionPatch {
  const llmIngredients = result.matchedIngredients
    .filter((i) => i.llmEstimated)
    .map((i) => i.name)

  const extras: Record<string, string> = {
    calorie_estimator_hash: hash,
    calorie_estimator_status: result.status,
    calorie_estimator_unmatched: JSON.stringify(result.unmatchedIngredients),
    calorie_estimator_provenance: JSON.stringify(result.matchedIngredients.map(({ name, grams, matched, provenance }) => ({
      name, grams, matched, ...provenance,
    }))),
  }

  if (llmIngredients.length > 0) {
    extras.calorie_estimator_llm_ingredients = JSON.stringify(llmIngredients)
  }

  const incomplete = result.status === "incomplete" || result.unmatchedCount > 0
  const p = incomplete ? emptyNutrients() : result.perServingNutrients
  const totalKcal = incomplete ? null : result.totalNutrients.kcalPer100g
  if (totalKcal !== null && totalKcal > 0) {
    extras.calorie_estimator_total_kcal = totalKcal.toString()
  }

  if (result.servings !== null) {
    extras.calorie_estimator_yield = result.servings.toString()
  }

  const nutrition: Partial<MealieNutrition> = {}
  const add = (key: keyof MealieNutrition, value: number | null) => {
    if (incomplete || result.servings !== null || value !== null) nutrition[key] = value?.toString() ?? null
  }

  add("calories", p.kcalPer100g)
  add("proteinContent", p.proteinPer100g)
  add("carbohydrateContent", p.carbsPer100g)
  add("fatContent", p.fatPer100g)
  add("saturatedFatContent", p.saturatedFatPer100g)
  add("transFatContent", p.transFatPer100g)
  add("unsaturatedFatContent", p.unsaturatedFatPer100g)
  add("fiberContent", p.fiberPer100g)
  add("sugarContent", p.sugarPer100g)
  add("sodiumContent", p.sodiumPer100g)
  add("cholesterolContent", p.cholesterolPer100g)

  extras.calorie_estimator_written_nutrition = JSON.stringify(nutrition)
  return { nutrition, extras }
}
