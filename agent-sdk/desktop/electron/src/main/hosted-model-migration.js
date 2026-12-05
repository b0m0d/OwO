"use strict";
const IDS = new Set(["deepseek-v4.1-flash-economy", "deepseek-v4.1-flash", "kimi-k3.1-pro"]);
function isLegacyBuiltIn(model) {
  return Boolean(model && IDS.has(model.id) && (model.apiFormat || "openai") === "openai" &&
    /^https:\/\/owo\.dafeiyu\.homes\/v1(?:\/chat\/completions)?\/?$/i.test(String(model.baseUrl || "").trim()));
}
module.exports = { isLegacyBuiltIn };
