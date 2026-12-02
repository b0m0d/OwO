import pricing from "./pricing.json" with { type: "json" };

export { pricing };
export const DAY_MS = 86_400_000;
export const CREDIT_SCALE = 100;
const WEIGHT_SCALE = 10;
const zoneOffset = pricing.utc_offset_minutes * 60_000;
const calendarYears = Object.keys(pricing.public_holidays).map(Number).sort((a, b) => a - b);
const peakBoundaries = pricing.peak_hours_local.flatMap(({ start, end }) => [start, end])
  .map(value => {
    const [hour, minute] = value.split(":").map(Number);
    return (hour * 60 + minute) * 60_000;
  })
  .sort((a, b) => a - b);

export function creditDate(at) {
  return new Date(at + zoneOffset).toISOString().slice(0, 10);
}

export function creditWindows(at) {
  const local = new Date(at + zoneOffset);
  const year = local.getUTCFullYear();
  const month = local.getUTCMonth();
  const midnight = Date.UTC(year, month, local.getUTCDate()) - zoneOffset;
  const daysSinceMonday = (local.getUTCDay() + 6) % 7;
  const monday = midnight - daysSinceMonday * DAY_MS;
  const day = creditDate(at);
  return {
    day,
    weeklyStart: creditDate(monday),
    monthlyStart: day.slice(0, 7) + "-01",
    weeklyReset: monday + 7 * DAY_MS,
    monthlyReset: Date.UTC(year, month + 1, 1) - zoneOffset,
  };
}

export function isDeepSeekPeak(at) {
  const local = new Date(at + zoneOffset);
  const weekday = local.getUTCDay();
  if (weekday === 0 || weekday === 6) return false;
  const holidays = pricing.public_holidays[local.getUTCFullYear()];
  if (!holidays) return false;
  const date = creditDate(at);
  if (holidays.some(([start, end]) => start <= date && date <= end)) return false;
  const time = local.toISOString().slice(11, 16);
  return pricing.peak_hours_local.some(({ start, end }) => start <= time && time < end);
}

function nextDeepSeekChange(at, currentPeak) {
  const local = new Date(at + zoneOffset);
  const localYear = local.getUTCFullYear();
  const midnight = Date.UTC(localYear, local.getUTCMonth(), local.getUTCDate()) - zoneOffset;
  for (const year of calendarYears) {
    if (year < localYear) continue;
    const start = Math.max(midnight, Date.UTC(year, 0, 1) - zoneOffset);
    const end = Date.UTC(year + 1, 0, 1) - zoneOffset;
    for (let day = start; day < end; day += DAY_MS) {
      for (const boundary of peakBoundaries) {
        const atBoundary = day + boundary;
        if (atBoundary > at && isDeepSeekPeak(atBoundary) !== currentPeak) {
          return new Date(atBoundary).toISOString();
        }
      }
    }
  }
  return null;
}

export function deepSeekPricing(at) {
  const peak = isDeepSeekPeak(at);
  const modelMultipliers = Object.fromEntries(Object.keys(pricing.models)
    .filter(model => model.startsWith("deepseek-"))
    .map(model => [model, usageRate(model, at).multiplier / CREDIT_SCALE]));
  return {
    period: peak ? "peak" : "off_peak",
    as_of: new Date(at).toISOString(),
    next_change_at: nextDeepSeekChange(at, peak),
    model_multipliers: modelMultipliers,
  };
}

// Each authorization keeps the rate at admission so settlement survives pricing changes.
export function usageRate(model, at) {
  const modelRate = typeof model === "string" && Object.hasOwn(pricing.models, model) && pricing.models[model];
  if (!modelRate) throw new RangeError("invalid_usage");
  const weights = pricing.weights;
  const periodMultiplier = modelRate.peak_multiplier > 1 && isDeepSeekPeak(at) ? modelRate.peak_multiplier : 1;
  return {
    uncachedWeight: Math.round(weights.uncached_input * WEIGHT_SCALE),
    cachedWeight: Math.round(weights.cached_input * WEIGHT_SCALE),
    outputWeight: Math.round(weights.output * WEIGHT_SCALE),
    multiplier: Math.round(modelRate.multiplier * CREDIT_SCALE) * periodMultiplier,
    divisor: pricing.tokens_per_credit * WEIGHT_SCALE,
    version: pricing.version,
  };
}

export function priceUsage({ prompt_tokens, cached_prompt_tokens, completion_tokens }, rate) {
  if (![prompt_tokens, cached_prompt_tokens, completion_tokens].every(
    value => Number.isSafeInteger(value) && value >= 0
  ) || cached_prompt_tokens > prompt_tokens || !Number.isSafeInteger(prompt_tokens + completion_tokens)) {
    throw new RangeError("invalid_usage");
  }

  const weighted = BigInt(prompt_tokens - cached_prompt_tokens) * BigInt(rate.uncachedWeight)
    + BigInt(cached_prompt_tokens) * BigInt(rate.cachedWeight)
    + BigInt(completion_tokens) * BigInt(rate.outputWeight);
  const units = weighted * BigInt(rate.multiplier);
  const divisor = BigInt(rate.divisor);
  const rounded = (units + divisor / 2n) / divisor;
  return Math.max(1, Number(rounded));
}
