import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { config } from "../src/config.js"
import { buildNutritionPatch, computeIngredientHash, estimateRecipe, hasManualCalories } from "../src/services/estimator.js"
import { initCache } from "../src/utils/cache.js"
import type { MealieIngredient, MealieRecipe, NutrientSet } from "../src/types.js"
import type { AustralianFood } from "../src/services/australian-foods.js"

const directory = mkdtempSync(join(tmpdir(), "home-cooking-test-"))
const originalConfig = { ...config.cooking }
const testNutrients: NutrientSet = {
  kcalPer100g: null, proteinPer100g: 2, carbsPer100g: 10, fatPer100g: 1,
  saturatedFatPer100g: 0.3, transFatPer100g: null, unsaturatedFatPer100g: null,
  fiberPer100g: 1, sugarPer100g: 0.4, sodiumPer100g: 10, cholesterolPer100g: null,
}

// Representative workbook records for deterministic tests; these values are fixtures.
function food(id: string, name: string, kcal: number, nutrients: Partial<NutrientSet> = {}): AustralianFood {
  return { id, name, nutrients: { ...testNutrients, kcalPer100g: kcal, ...nutrients } }
}

beforeAll(async () => {
  await initCache()
  config.cooking.measurementSystem = "au"
  config.cooking.seasoningGrams = 0.5
  config.cooking.afcdPath = join(directory, "afcd.json")
  config.cooking.ausnutPath = join(directory, "ausnut.json")
  writeFileSync(config.cooking.afcdPath, JSON.stringify([
    food("F007247", "Potato, coliban, peeled, raw", 75),
    food("F005164", "Leek, fresh, raw", 31),
    food("F000228", "Bacon, middle rasher, untrimmed, raw", 290),
    food("F002478", "Cheese, parmesan, dried, finely grated", 420),
    food("F006618", "Pepper, black, ground", 250),
    food("garlic", "Garlic, peeled, raw", 150),
    food("oil", "Oil, olive", 884),
    food("butter", "Butter, unsalted", 717),
    food("salt", "Salt, table", 0, { sodiumPer100g: 38758 }),
    food("milk", "Milk, cow, fluid, regular fat", 65),
    food("F003270", "Cream, thickened, regular fat", 340),
    food("onion", "Onion, brown, peeled, raw", 40),
  ]))
  writeFileSync(config.cooking.ausnutPath, JSON.stringify([
    food("stock", "Stock, chicken, liquid", 6, { proteinPer100g: null }),
    food("thyme", "Thyme, dried", 276),
    food("shadow", "Leek, fresh, raw", 90),
  ]))
})

afterEach(() => {
  vi.restoreAllMocks()
  config.cooking.seasoningGrams = 0.5
  config.cooking.measurementSystem = "au"
})

afterAll(() => {
  Object.assign(config.cooking, originalConfig)
  rmSync(directory, { recursive: true, force: true })
})

function ingredient(
  name: string, quantity: number | null, unit: string | null, input?: string, note: string | null = null,
): MealieIngredient {
  return {
    quantity,
    unit: unit ? { id: unit, name: unit, pluralName: null, abbreviation: null, standardQuantity: null, standardUnit: null } : null,
    food: { id: name, name, pluralName: null, aliases: [] },
    title: null,
    originalText: input ?? null,
    display: input ?? [quantity, unit, name].filter((value) => value != null).join(" "),
    note,
    referenceId: name,
  }
}

function recipe(recipeIngredient: MealieIngredient[]): MealieRecipe {
  return {
    slug: "potato-leek-bacon-parmesan-soup", name: "Potato, leek, bacon and parmesan soup",
    recipeIngredient, recipeServings: 6, recipeYieldQuantity: null, recipeYield: null,
    nutrition: null, extras: null, tags: [],
  }
}

const soup = () => recipe([
  ingredient("potatoes", null, "g", "roughly 500–600 g potatoes"),
  ingredient("leeks", 2, null, "about 2 leeks"),
  ingredient("bacon", 3, "rashers"),
  ingredient("grated parmesan", 0.5, "cup", "½ cup grated parmesan"),
  ingredient("garlic", 2, "cloves"),
  ingredient("olive oil", 1, "tbsp"),
  ingredient("unsalted butter", 15, "g"),
  ingredient("chicken stock", 2, "cups"),
  ingredient("tap water", 0.75, "litre"),
  ingredient("black pepper", null, null, "black pepper to taste", "to taste"),
  ingredient("salt", null, "pinch", "a pinch of salt"),
  ingredient("dried thyme", 1, "pinch"),
  ingredient("full cream milk", 0.5, "cup"),
  ingredient("thickened cream", 100, "mL", "about 100 mL thickened cream"),
  ingredient("brown onion", 1, "each"),
])

describe("home-cooked recipes", () => {
  it("calculates a 15-ingredient soup with Australian measures and traceable estimates", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ hits: [] }))
    const result = await estimateRecipe(soup())

    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.status).toBe("estimated")
    expect(result.matchedCount).toBe(15)
    expect(result.unmatchedIngredients).toEqual([])
    expect(result.matchedIngredients.map(({ grams }) => grams)).toEqual([
      550, 200, 75, 50, 6, 18.2, 15, 500, 750, 0.5, 0.5, 0.5, 128.75, 100, 110,
    ])
    expect(result.matchedIngredients[0].provenance).toMatchObject({
      input: "roughly 500–600 g potatoes", quantity: 550, quantityMethod: "range-midpoint", approximateQuantity: true,
      massMethod: "weighed", nutrientSource: "AFCD", foodRecord: expect.stringContaining("F007247"),
    })
    expect(result.matchedIngredients[1].provenance).toMatchObject({
      massMethod: "average-edible-weight", nutrientSource: "AFCD", approximateQuantity: true,
    })
    expect(result.matchedIngredients[7].provenance).toMatchObject({ nutrientSource: "AUSNUT" })
    expect(result.matchedIngredients[8].provenance).toMatchObject({ nutrientSource: "water" })
    expect(result.matchedIngredients[8].nutrients?.kcalPer100g).toBe(0)
    expect(result.matchedIngredients[9].provenance).toMatchObject({ massMethod: "seasoning-estimate" })
    expect(result.perServingNutrients.kcalPer100g).toBe(280)
    expect(result.perServingNutrients.proteinPer100g).toBeNull()
    expect(result.perServingNutrients.sodiumPer100g).toBeGreaterThan(0)
    const patch = buildNutritionPatch(result, "hash")
    expect(patch.nutrition).toMatchObject({ calories: "280", proteinContent: null, cholesterolContent: null })
    expect(patch.extras.calorie_estimator_status).toBe("estimated")
    expect(JSON.parse(patch.extras.calorie_estimator_provenance)).toHaveLength(15)
  })

  it("withholds recipe totals for a significant food when the only search hit is unrelated", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      hits: [{ product_name: "Potato crisps", nutriments: { "energy-kcal_100g": 550 } }],
    }))
    const input = soup()
    input.recipeIngredient.push(ingredient("Chicken thighs", 500, "g"))
    const result = await estimateRecipe(input)

    expect(result.status).toBe("incomplete")
    expect(result.unmatchedIngredients).toEqual(["Chicken thighs"])
    expect(result.perServingNutrients.kcalPer100g).toBeNull()
    expect(buildNutritionPatch(result, "hash").extras.calorie_estimator_total_kcal).toBeUndefined()
  })

  it("supports exact weighed foods and water without a measurement", async () => {
    const result = await estimateRecipe(recipe([
      ingredient("Leek, fresh, raw", 100, "g"),
      ingredient("water", null, null),
    ]))
    expect(result.status).toBe("complete")
    expect(result.totalNutrients.kcalPer100g).toBe(31)
    expect(result.totalNutrients.transFatPer100g).toBeNull()
    expect(result.matchedIngredients[1]).toMatchObject({ matched: true, grams: null })
  })

  it("uses and caches Open Food Facts for a labelled product", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      hits: [{ product_name: "Nutella Hazelnut Spread", nutriments: { "energy-kcal_100g": 539 } }],
    }))
    const input = recipe([ingredient("Nutella", 100, "g")])
    const first = await estimateRecipe(input)
    const second = await estimateRecipe(input)

    expect(first.matchedIngredients[0].provenance).toMatchObject({
      nutrientSource: "Open Food Facts", foodRecord: "Nutella Hazelnut Spread",
    })
    expect(second.matchedIngredients).toEqual(first.matchedIngredients)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("recognises branded product names split across the search label and brand", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
      hits: [{ product_name: "Parmesan", brands: "Example Brand", nutriments: { "energy-kcal_100g": 400 } }],
    }))
    const result = await estimateRecipe(recipe([ingredient("Example Brand Parmesan", 100, "g")]))
    expect(result.matchedIngredients[0].provenance).toMatchObject({
      nutrientSource: "Open Food Facts", foodRecord: "Example Brand Parmesan",
    })
  })

  it("leaves an ingredient unresolved when its volume or small-amount assumption is unavailable", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ hits: [] }))
    config.cooking.seasoningGrams = 0
    const input = recipe([
      ingredient("bacon", 1, "cup"),
      ingredient("black pepper", null, "pinch"),
      ingredient("potatoes", null, null, "about 2 handfuls of potatoes"),
    ])
    const result = await estimateRecipe(input)
    expect(result.status).toBe("incomplete")
    expect(result.unmatchedIngredients).toEqual(["bacon", "black pepper", "potatoes"])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("recalculates when approximation text or seasoning configuration changes", async () => {
    const input = soup()
    const hash = computeIngredientHash(input)
    input.recipeIngredient[0].originalText = "about 600 g potatoes"
    const newHash = computeIngredientHash(input)
    expect(newHash).not.toBe(hash)

    config.cooking.seasoningGrams = 0.75
    expect(computeIngredientHash(input)).not.toBe(newHash)
    const result = await estimateRecipe(input)
    expect(result.matchedIngredients[9].grams).toBe(0.75)
  })

  it("recognises manual nutrient fields and edits to previously written nutrition", () => {
    const nutrition = { calories: null, proteinContent: "4" } as MealieRecipe["nutrition"]
    expect(hasManualCalories({ ...soup(), nutrition })).toBe(true)
    const extras = {
      calorie_estimator_hash: "prior",
      calorie_estimator_written_nutrition: JSON.stringify(nutrition),
    }
    expect(hasManualCalories({ ...soup(), nutrition, extras })).toBe(false)
    expect(hasManualCalories({
      ...soup(), nutrition: { ...nutrition!, proteinContent: "9" }, extras,
    })).toBe(true)
  })
})
