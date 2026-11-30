(function (global) {
  "use strict";

  const brands = new Map(Object.entries({
    deepseek: "DeepSeek", kimi: "Kimi", qwen: "Qwen", glm: "GLM", gpt: "GPT",
    openai: "OpenAI", llama: "Llama", claude: "Claude", gemini: "Gemini",
  }));
  const tags = new Map(Object.entries({ economy: "经济", preview: "预览", vision: "视觉" }));
  const providers = new Map(Object.entries({
    volcengine: "火山方舟", bigmodel: "智谱", dashscope: "阿里云", moonshot: "月之暗面",
    siliconflow: "硅基流动", openrouter: "OpenRouter", vllm: "vLLM", ollama: "Ollama",
  }));

  const names = new Map(Object.entries({
    "deepseek-v4.1-flash-economy": "DeepSeek V4.1flash（经济）",
    "kimi-k3.1-pro": "Kimik3.1pro",
    "deepseek-v4.1-flash": "DeepSeek V4.1flash",
  }));
  const preferredOrder = [...names.keys()];

  function orderEntries(entries) {
    const rank = id => {
      const index = preferredOrder.indexOf(id);
      return index < 0 ? preferredOrder.length : index;
    };
    return [...entries].sort((a, b) => rank(a.id) - rank(b.id));
  }

  function describe(id) {
    if (names.has(id)) return { name: names.get(id), tags: [] };
    const raw = String(id || "");
    const parts = (raw.split("/").filter(Boolean).pop() || raw).split(/[-_\s]+/).filter(Boolean);
    const labels = [];
    const words = [];
    for (const part of parts) {
      const key = part.toLowerCase();
      if (tags.has(key)) labels.push(tags.get(key));
      else if (brands.has(key)) words.push(brands.get(key));
      else if (/^[vk]\d/.test(key)) words.push(key.toUpperCase());
      else words.push(part.charAt(0).toUpperCase() + part.slice(1));
    }
    return { name: words.join(" ") || raw, tags: labels };
  }

  function label(id, fallback) {
    return names.get(id) || fallback || describe(id).name;
  }

  function providerName(id, label) {
    return providers.get(id) || label;
  }

  global.OwoModelDisplay = Object.freeze({ describe, label, providerName, orderEntries });
})(window);
