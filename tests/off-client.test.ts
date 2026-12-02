import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest"
import { lookupNutrients } from "../src/services/off-client.js"
import { initCache, setCachedNutrients } from "../src/utils/cache.js"
import { config } from "../src/config.js"
import { RateLimitType, waitForRateLimit } from "../src/utils/rate-limiter.js"

vi.mock("../src/utils/rate-limiter.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../src/utils/rate-limiter.js")>(),
  waitForRateLimit: vi.fn(async () => {}),
}))

beforeAll(async () => {
  await initCache()
  config.openFoodFacts.retryBackoffMs = 1
})

beforeEach(() => {
  vi.restoreAllMocks()
  vi.mocked(waitForRateLimit).mockClear()
})

function hitsResponse(nutriments: Record<string, number>, productName = "Milch") {
  return new Response(JSON.stringify({ hits: [{ product_name: productName, nutriments }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

const MILK_NUTRIMENTS = {
  "energy-kcal_100g": 48,
  "proteins_100g": 3.5,
  "carbohydrates_100g": 5,
  "fat_100g": 1.5,
  "saturated-fat_100g": 1,
}

describe("lookupNutrients", () => {
  it("returns cached value without calling API", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
    setCachedNutrients("flour", {
      kcalPer100g: 364, proteinPer100g: 10, carbsPer100g: 76, fatPer100g: 1,
      saturatedFatPer100g: 0.2, transFatPer100g: 0, unsaturatedFatPer100g: 0.8,
      fiberPer100g: 2.7, sugarPer100g: 0.4, sodiumPer100g: 2, cholesterolPer100g: 0,
    })
    const result = await lookupNutrients("flour")
    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.nutrients?.kcalPer100g).toBe(364)
    expect(result.matched).toBe(true)
  })

  it("queries the search API and parses hits", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(hitsResponse(MILK_NUTRIMENTS))

    const result = await lookupNutrients("Milch")

    expect(result.matched).toBe(true)
    expect(result.nutrients?.kcalPer100g).toBe(48)
    const calledUrl = fetchMock.mock.calls[0][0] as string
    expect(calledUrl).toContain("/search?")
    expect(calledUrl).toContain("q=Milch")
    expect(calledUrl).toContain("langs=de")
  })

  it("converts sodium and cholesterol from grams to milligrams", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      hitsResponse({ ...MILK_NUTRIMENTS, "sodium_100g": 1.1, "cholesterol_100g": 0.089 }, "Feta"),
    )

    const result = await lookupNutrients("Feta")

    expect(result.nutrients?.sodiumPer100g).toBe(1100)
    expect(result.nutrients?.cholesterolPer100g).toBe(89)
  })

  it.each([
    ["rolled oats", "9300000000001", 375],
    ["peanut butter", "9300000000002", 588],
    ["Nutella", "3017620422003", 539],
  ])("fetches the barcode for a sparse %s hit and caches the result", async (name, barcode, kcal) => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ hits: [
        { product_name: name, code: "9300000000000" },
        { product_name: name, code: barcode },
      ] }))
      .mockResolvedValueOnce(Response.json({ status: 0 }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ status: 1, product: {
        code: barcode,
        product_name: name,
        nutriments: { ...MILK_NUTRIMENTS, "energy-kcal_100g": kcal },
      } }))

    const result = await lookupNutrients(name)

    expect(result).toMatchObject({ matched: true, productName: name, nutrients: { kcalPer100g: kcal } })
    const search = new URL(String(fetchMock.mock.calls[0][0]))
    expect(search.searchParams.get("page_size")).toBe("5")
    expect(search.searchParams.get("fields")?.split(",")).toContain("code")
    const detail = new URL(String(fetchMock.mock.calls[2][0]))
    expect(detail.pathname).toBe(`/api/v2/product/${barcode}.json`)
    expect(detail.origin).toBe(new URL(config.openFoodFacts.baseUrl).origin)
    expect(fetchMock.mock.calls[2][1]?.headers).toEqual({ "User-Agent": config.openFoodFacts.userAgent })
    expect(vi.mocked(waitForRateLimit).mock.calls).toEqual([
      [RateLimitType.Search], [RateLimitType.Product], [RateLimitType.Product],
    ])
    expect((await lookupNutrients(name)).nutrients).toEqual(result.nutrients)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("skips invalid and serving-only nutrition, and normalizes valid values", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ hits: [
      { product_name: "Olive oil", nutriments: { "energy-kcal_100g": " " } },
      { product_name: "Olive oil", nutriments: { "energy-kcal_100g": -1 } },
      { product_name: "Olive oil", nutriments: { "energy-kcal_serving": 120 } },
      { product_name: "Olive oil", nutriments: { "energy-kcal_100g": 901 } },
      { product_name: "Olive oil", nutriments: { "energy-kj_100g": "3765.6", "fat_100g": 100,
        "proteins_100g": 0, "carbohydrates_100g": 0, "sodium_100g": -1, "fiber_100g": "invalid" } },
    ] }))

    const result = await lookupNutrients("Olive oil")

    expect(result.matched).toBe(true)
    expect(result.nutrients?.kcalPer100g).toBeCloseTo(900)
    expect(result.nutrients).toMatchObject({ proteinPer100g: 0, sodiumPer100g: null, fiberPer100g: null })
  })

  it("prefers an exact name with valid inline nutrition", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ hits: [
      { product_name: "Oat cookies", code: "123", nutriments: MILK_NUTRIMENTS },
      { product_name: "Oats", code: "456", nutriments: MILK_NUTRIMENTS },
    ] }))

    expect(await lookupNutrients("oats")).toMatchObject({ matched: true, productName: "Oats" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("retries barcode requests and leaves unusable results uncached", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ hits: [{ product_name: "Missing nutrition", code: "123" }] }))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ status: 1, product: { nutriments: {} } }))
      .mockResolvedValueOnce(hitsResponse({ "energy-kcal_100g": 0 }, "Missing nutrition"))

    expect(await lookupNutrients("Missing nutrition")).toMatchObject({ matched: false, nutrients: null })
    expect(vi.mocked(waitForRateLimit).mock.calls).toEqual([
      [RateLimitType.Search], [RateLimitType.Product], [RateLimitType.Product],
    ])
    expect(await lookupNutrients("Missing nutrition")).toMatchObject({
      matched: true, nutrients: { kcalPer100g: 0 },
    })
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it("retries on a 503 and succeeds on a later attempt", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(hitsResponse(MILK_NUTRIMENTS))

    const result = await lookupNutrients("Wasser")

    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(result.matched).toBe(true)
    expect(result.nutrients?.kcalPer100g).toBe(48)
  })

  it("gives up after exhausting retries on persistent 503", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("unavailable", { status: 503 }))

    const result = await lookupNutrients("Saft")

    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(result.matched).toBe(false)
    expect(result.nutrients).toBeNull()
  })
})
