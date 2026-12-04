(function (global) {
  "use strict";

  const brands = new Map(Object.entries({
    deepseek: "DeepSeek", kimi: "Kimi", qwen: "Qwen", glm: "GLM", gpt: "GPT",
    openai: "OpenAI", llama: "Llama", claude: "Claude", gemini: "Gemini",
  }));
  const tags = new Map(Object.entries({ preview: "预览", vision: "视觉" }));
  const providers = new Map(Object.entries({
    volcengine: "火山方舟", bigmodel: "智谱", dashscope: "阿里云", moonshot: "月之暗面",
    siliconflow: "硅基流动", openrouter: "OpenRouter", vllm: "vLLM", ollama: "Ollama",
  }));

  const preferredOrder = ["deepseek-v4.1-flash-economy", "kimi-k3.1-pro", "deepseek-v4.1-flash"];

  const CREDIT_ZONE_OFFSET_MS = 480 * 60_000;
  const CREDIT_PEAK_WINDOWS = [["09:00", "12:00"], ["14:00", "18:00"]];
  const CREDIT_PUBLIC_HOLIDAYS = Object.freeze({
    2026: [
      ["2026-01-01", "2026-01-03"],
      ["2026-02-15", "2026-02-23"],
      ["2026-04-04", "2026-04-06"],
      ["2026-05-01", "2026-05-05"],
      ["2026-06-19", "2026-06-21"],
      ["2026-09-25", "2026-09-27"],
      ["2026-10-01", "2026-10-07"],
    ],
    2027: [
      ["2027-01-01", "2027-01-03"],
      ["2027-02-05", "2027-02-13"],
      ["2027-04-03", "2027-04-05"],
      ["2027-05-01", "2027-05-05"],
      ["2027-06-09", "2027-06-09"],
      ["2027-09-15", "2027-09-15"],
      ["2027-10-01", "2027-10-07"],
    ],
  });
  const CREDIT_RATES = new Map(Object.entries({
    "deepseek-v4.1-flash-economy": { offPeak: 0.10, peak: 0.20, dynamicPeak: true },
    "deepseek-v4.1-flash": { offPeak: 0.15, peak: 0.30, dynamicPeak: true },
    "kimi-k3.1-pro": { offPeak: 1.00, peak: 1.00, dynamicPeak: false },
  }));

  let serverPricing = null;

  function normalizeModelKey(id) {
    const raw = String(id || "").trim().toLowerCase();
    return raw.split("/").filter(Boolean).pop() || raw;
  }

  function isDeepSeekPeakLocal(at) {
    const local = new Date(at + CREDIT_ZONE_OFFSET_MS);
    const weekday = local.getUTCDay();
    if (weekday === 0 || weekday === 6) return false;
    const holidays = CREDIT_PUBLIC_HOLIDAYS[local.getUTCFullYear()];
    if (!holidays) return false;
    const iso = local.toISOString();
    const date = iso.slice(0, 10);
    if (holidays.some(([start, end]) => start <= date && date <= end)) return false;
    const time = iso.slice(11, 16);
    return CREDIT_PEAK_WINDOWS.some(([start, end]) => start <= time && time < end);
  }

  function activeServerPricing(at) {
    if (!serverPricing || typeof serverPricing !== "object") return null;
    if (serverPricing.next_change_at) {
      const nextChange = Date.parse(serverPricing.next_change_at);
      if (Number.isFinite(nextChange) && at >= nextChange) return null;
    }
    return serverPricing;
  }

  function setServerPricing(next) {
    serverPricing = next && typeof next === "object" ? next : null;
  }

  function pricing(id, at = Date.now()) {
    const key = normalizeModelKey(id);
    const rate = CREDIT_RATES.get(key);
    if (!rate) return null;
    const server = rate.dynamicPeak ? activeServerPricing(at) : null;
    const peak = rate.dynamicPeak
      ? (server ? server.period === "peak" : isDeepSeekPeakLocal(at))
      : false;
    const serverMultiplier = Number(server?.model_multipliers?.[key]);
    const multiplier = rate.dynamicPeak && Number.isFinite(serverMultiplier) && serverMultiplier > 0
      ? serverMultiplier
      : (peak ? rate.peak : rate.offPeak);
    const multiplierText = multiplier.toFixed(2) + "x";
    const offPeakDiscount = Boolean(rate.dynamicPeak && !peak && rate.peak > rate.offPeak);
    const badgeText = offPeakDiscount ? "闲时折扣" : "";
    const periodLabel = rate.dynamicPeak ? (peak ? "高峰倍率" : "闲时折扣") : "固定倍率";
    const title = rate.dynamicPeak
      ? (peak
        ? "当前为 DeepSeek 高峰时段，积分倍率 " + multiplierText + "（闲时 " + rate.offPeak.toFixed(2) + "x）"
        : "当前为 DeepSeek 闲时折扣时段，积分倍率 " + multiplierText + "（高峰 " + rate.peak.toFixed(2) + "x）")
      : "积分消耗倍率 " + multiplierText;
    return {
      multiplier,
      multiplierText,
      offPeakDiscount,
      badgeText,
      periodLabel,
      peak,
      dynamicPeak: rate.dynamicPeak,
      offPeakMultiplier: rate.offPeak,
      peakMultiplier: rate.peak,
      title,
    };
  }

  // Price tags are informational and never change the routed model ID. Unlike
  // generic display names, a vendor-prefixed or user-named alias is not an
  // exact member of the OwO plan catalog.
  function pickerPricing(id, { custom = false, hosted = false, baseUrl = "" } = {}, at = Date.now()) {
    const canonicalId = String(id || "").trim().toLowerCase();
    if (!CREDIT_RATES.has(canonicalId)) return null;
    const rate = pricing(canonicalId, at);
    if (hosted) return { ...rate, referenceOnly: false, title: "OwO 积分倍率：" + rate.multiplierText + "。按本次对话实际用量扣除套餐积分。" };
    const managed = !custom && /^https:\/\/owo\.dafeiyu\.homes\/v1\/?$/i.test(String(baseUrl).trim());
    if (managed) return { ...rate, referenceOnly: false };
    return {
      ...rate,
      referenceOnly: true,
      title: "OwO 官方积分倍率：" + rate.multiplierText + "；个人连接按服务商计费，不是 OwO 扣费。",
    };
  }

  function orderEntries(entries) {
    const rank = id => {
      const index = preferredOrder.indexOf(id);
      return index < 0 ? preferredOrder.length : index;
    };
    return [...entries].sort((a, b) => rank(a.id) - rank(b.id));
  }

  function describe(id, alias) {
    const raw = String(id || "").trim();
    const slug = raw.split("/").filter(Boolean).pop() || raw;
    const parts = slug.split(/[-_\s]+/).filter(Boolean);
    const labels = [];
    const words = [];
    for (const part of parts) {
      const key = part.toLowerCase();
      if (tags.has(key)) labels.push(tags.get(key));
      else words.push(brands.get(key) || part.charAt(0).toUpperCase() + part.slice(1));
    }
    const displayAlias = String(alias || "").trim();
    const branded = brands.has(parts[0]?.toLowerCase());
    const name = !branded && displayAlias && displayAlias !== raw && displayAlias !== slug
      ? displayAlias
      : words.join("-") || raw;
    return { name, tags: labels };
  }

  function label(id, alias) {
    return describe(id, alias).name;
  }

  function providerName(id, label) {
    return providers.get(id) || label;
  }

  global.OwoModelDisplay = Object.freeze({
    describe,
    label,
    providerName,
    orderEntries,
    pricing,
    pickerPricing,
    setServerPricing,
  });
})(window);
