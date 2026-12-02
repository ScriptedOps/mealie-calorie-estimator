import { config } from "../config.js"
import { logger } from "../utils/logger.js"
import { getCachedProductNutrition, setCachedNutrients } from "../utils/cache.js"
import { waitForRateLimit, RateLimitType } from "../utils/rate-limiter.js"
import type { OffProduct, OffSearchResult, OffProductResult, NutrientSet } from "../types.js"

export interface OffLookupResult {
  nutrients: NutrientSet | null
  matched: boolean
  productName: string | null
}

const OFF_NUTRIENT_FIELDS = ["code", "product_name", "brands", "nutriments", "no_nutrition_data"].join(",")

const MAX_CANDIDATES = 5

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504])

async function fetchWithRetry(url: string, query: string, rateLimit: RateLimitType): Promise<Response | null> {
  const { maxRetries, retryBackoffMs, userAgent } = config.openFoodFacts
  let lastResponse: Response | null = null

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      const delay = retryBackoffMs * 2 ** (attempt - 1)
      logger.debug({ query, attempt, delay }, "Retrying OFF request after backoff")
      await new Promise((resolve) => setTimeout(resolve, delay))
    }

    await waitForRateLimit(rateLimit)
    try {
      const res = await fetch(url, { headers: { "User-Agent": userAgent } })
      if (res.ok || !RETRYABLE_STATUS.has(res.status)) {
        return res
      }
      lastResponse = res
      logger.debug({ query, attempt, status: res.status }, "OFF request returned retryable status")
    } catch (err) {
      lastResponse = null
      logger.debug({ query, attempt, err: (err as Error).message }, "OFF request failed")
    }
  }

  return lastResponse
}

function gramsToMg(value: number | null): number | null {
  return value === null ? null : Math.round(value * 1000 * 10) / 10
}

function readAmount(value: unknown, max: number): number | null {
  const amount = typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())
    ? Number(value)
    : value
  return typeof amount === "number" && Number.isFinite(amount) && amount >= 0 && amount <= max
    ? amount
    : null
}

function extractNutrients(product: OffProduct): NutrientSet | null {
  if (product.no_nutrition_data === true || product.no_nutrition_data === "on") return null
  const n = product.nutriments
  if (!n || typeof n !== "object" || Array.isArray(n)) return null

  const kj = readAmount(n["energy-kj_100g"], 900 * 4.184)
  const kcal = readAmount(n["energy-kcal_100g"], 900) ?? (kj === null ? null : kj / 4.184)
  if (kcal === null) return null

  const grams = (key: string) => readAmount(n[key], 100)
  const fat = grams("fat_100g")
  const saturated = grams("saturated-fat_100g")
  const trans = grams("trans-fat_100g")
  const unsaturated = fat !== null && saturated !== null && trans !== null && fat >= saturated + trans
    ? Math.round((fat - saturated - trans) * 10) / 10
    : null

  return {
    kcalPer100g: kcal,
    proteinPer100g: grams("proteins_100g"),
    carbsPer100g: grams("carbohydrates_100g"),
    fatPer100g: fat,
    saturatedFatPer100g: saturated,
    transFatPer100g: trans,
    unsaturatedFatPer100g: unsaturated,
    fiberPer100g: grams("fiber_100g"),
    sugarPer100g: grams("sugars_100g"),
    sodiumPer100g: gramsToMg(grams("sodium_100g")),
    cholesterolPer100g: gramsToMg(grams("cholesterol_100g")),
  }
}

async function fetchJson<T>(url: string, query: string, rateLimit: RateLimitType): Promise<T | null> {
  const res = await fetchWithRetry(url, query, rateLimit)
  if (!res?.ok) {
    logger.warn({ status: res?.status, query, rateLimit }, "OFF request failed after retries or returned an error")
    return null
  }

  try {
    return await res.json() as T
  } catch {
    logger.warn({ query, rateLimit }, "OFF returned non-JSON response")
    return null
  }
}

async function searchProducts(query: string): Promise<OffProduct[]> {
  const params = new URLSearchParams({
    q: query,
    langs: config.openFoodFacts.language,
    page_size: String(MAX_CANDIDATES),
    fields: OFF_NUTRIENT_FIELDS,
  })
  const url = `${config.openFoodFacts.searchBaseUrl}/search?${params}`
  const data = await fetchJson<OffSearchResult>(url, query, RateLimitType.Search)
  return Array.isArray(data?.hits) ? data.hits.slice(0, MAX_CANDIDATES).filter(Boolean) : []
}

async function fetchProduct(code: string): Promise<OffProduct | null> {
  const params = new URLSearchParams({ fields: OFF_NUTRIENT_FIELDS })
  const url = `${config.openFoodFacts.baseUrl}/api/v2/product/${code}.json?${params}`
  const data = await fetchJson<OffProductResult>(url, code, RateLimitType.Product)
  return data?.status === 1 ? data.product ?? null : null
}

function hasMacronutrients(nutrients: NutrientSet): boolean {
  return nutrients.proteinPer100g !== null && nutrients.carbsPer100g !== null && nutrients.fatPer100g !== null
}

function normalizeName(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
}

export async function lookupNutrients(
  foodName: string, unitName?: string, requireRelevantName = false,
): Promise<OffLookupResult> {
  let searchTerm = foodName.trim()
  const unit = unitName?.trim().toLowerCase()
  if (unit && searchTerm.toLowerCase().startsWith(`${unit} `)) {
    searchTerm = searchTerm.slice(unit.length).trim()
  }

  const normalizedTerm = normalizeName(searchTerm)
  const relevant = (name: string | null | undefined): boolean => {
    if (!requireRelevantName) return true
    return typeof name === "string" && Boolean(normalizedTerm)
      && ` ${normalizeName(name)} `.includes(` ${normalizedTerm} `)
  }

  const matchingName = (product: OffProduct): string | null => {
    const name = typeof product.product_name === "string" ? product.product_name : null
    if (relevant(name)) return name
    if (!name || typeof product.brands !== "string") return null
    return product.brands.split(",").map((brand) => `${brand.trim()} ${name}`).find(relevant) ?? null
  }

  const cached = getCachedProductNutrition(foodName)
  const nutrientData = cached?.nutrients
  if (nutrientData && relevant(cached?.productName) && typeof nutrientData.kcalPer100g === "number"
    && nutrientData.kcalPer100g <= 900
    && Object.values(nutrientData).every((value) => value === null || (Number.isFinite(value) && value >= 0))) {
    logger.debug({ foodName }, "Cache hit for food")
    return { nutrients: nutrientData, matched: true, productName: cached?.productName ?? foodName }
  }

  const candidates = searchTerm ? await searchProducts(searchTerm) : []
  const exact = (product: OffProduct) => typeof product.product_name === "string"
    && normalizeName(product.product_name) === normalizedTerm
  candidates.sort((a, b) => Number(exact(b)) - Number(exact(a)))

  const fetchedCodes = new Set<string>()
  for (const candidate of candidates) {
    let productName = matchingName(candidate)
    if (candidate.product_name && !relevant(productName)) continue
    let nutrients = extractNutrients(candidate)
    const code = candidate.code
    if ((!nutrients || !hasMacronutrients(nutrients)) && typeof code === "string"
      && /^\d+$/.test(code) && !fetchedCodes.has(code)) {
      fetchedCodes.add(code)
      const product = await fetchProduct(code)
      if (product) {
        nutrients = extractNutrients(product)
        productName = product.product_name ? matchingName(product) : productName
      }
    }

    if (nutrients && relevant(productName)) {
      logger.debug({ foodName, product: productName }, "OFF match found")
      setCachedNutrients(foodName, nutrients, productName)
      return { nutrients, matched: true, productName }
    }
  }

  logger.debug({ foodName, candidates: candidates.length }, "No OFF match with usable nutrition")
  return { nutrients: null, matched: false, productName: candidates[0]?.product_name ?? null }
}
