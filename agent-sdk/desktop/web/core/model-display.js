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

  global.OwoModelDisplay = Object.freeze({ describe, label, providerName, orderEntries });
})(window);
