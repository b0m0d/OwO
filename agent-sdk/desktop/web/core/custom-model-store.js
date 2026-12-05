(function (root) {
  "use strict";
  let cache = [], problem = "", initialized = false, homeModel;
  function legacyModels() { try { const value = JSON.parse(root.localStorage.getItem("owo.custom-models") || "[]"); return Array.isArray(value) ? value : []; } catch { return []; } }
  function apply(snapshot) {
    cache = Array.isArray(snapshot?.models) ? snapshot.models : [];
    if (snapshot?.homeModel === null || typeof snapshot?.homeModel === "string") homeModel = snapshot.homeModel;
    problem = snapshot?.error || (snapshot?.encryptionAvailable === false ? "credentials/encryption_unavailable" : "");
    initialized = true;
    return cache;
  }
  function bridge() { return root.owo?.customModels; }
  function legacyBuiltIn(model) {
    return Boolean(model && ["deepseek-v4.1-flash-economy", "deepseek-v4.1-flash", "kimi-k3.1-pro"].includes(model.id) &&
      (model.apiFormat || "openai") === "openai" &&
      /^https:\/\/owo\.dafeiyu\.homes\/v1(?:\/chat\/completions)?\/?$/i.test(String(model.baseUrl || "").trim()));
  }
  async function init() {
    const old = legacyModels();
    const handled = new Set();
    if (!bridge()) { cache = old.map(model => ({ ...model, migrationPending: true, hasKey: false })); initialized = true; problem = "credentials/desktop_required"; return cache; }
    try {
      apply(await bridge().list());
      if (old.length) {
        let keys; try { keys = JSON.parse(root.localStorage.getItem("owo.model-keys") || "{}"); } catch { throw Error("credentials/legacy_corrupt"); }
        const result = await bridge().migrate({ models: old.filter(model => !legacyBuiltIn(model)), keys });
        const migratedIds = [...(result.migratedIds || []), ...old.filter(legacyBuiltIn).map(model => model.id)];
        apply({ ...result, models: [...(result.models || []), ...old.filter(legacyBuiltIn).map(model => ({ ...model, disabled: true, hasKey: false, apiKeyEnv: null }))] });
        migratedIds.forEach(id => handled.add(id));
        const current = legacyModels(), currentKeys = JSON.parse(root.localStorage.getItem("owo.model-keys") || "{}");
        const cleanup = new Set(current.filter(model => handled.has(model.id) &&
          JSON.stringify(model) === JSON.stringify(old.find(item => item.id === model.id)) &&
          currentKeys[model.id] === keys[model.id]).map(model => model.id));
        for (const id of cleanup) delete currentKeys[id];
        const kept = current.filter(model => !cleanup.has(model.id));
        if (kept.length) root.localStorage.setItem("owo.custom-models", JSON.stringify(kept)); else root.localStorage.removeItem("owo.custom-models");
        if (Object.keys(currentKeys).length) root.localStorage.setItem("owo.model-keys", JSON.stringify(currentKeys)); else root.localStorage.removeItem("owo.model-keys");
        if (result.conflictedIds?.length && !problem) problem = "credentials/migration_conflict";
      }
    } catch { problem = "credentials/migration_pending"; }
    for (const model of old) if (!handled.has(model.id) && !cache.some(item => item.id === model.id)) cache.push({ ...model, migrationPending: true, hasKey: false });
    initialized = true; return cache;
  }
  async function upsert(model, apiKey, previousId) {
    if (!bridge()) throw Error("自定义模型凭据需要在桌面端配置");
    apply(await bridge().upsert({ ...model, apiKey, previousId })); return cache;
  }
  function saveErrorMessage(error) {
    const code = String(error?.message || error).match(/credentials\/[a-z_]+$/)?.[0];
    switch (code) {
      case "credentials/unlock_failed":
      case "credentials/binding_mismatch":
        return "桌面端无法解锁模型密钥，配置尚未保存。请从系统托盘退出 OwO 后重新打开，再填写密钥并保存。";
      case "credentials/encryption_unavailable":
      case "credentials/encryption_failed":
        return "系统加密存储当前不可用，密钥未保存。请退出并重新打开 OwO 后重试。";
      default:
        return "";
    }
  }
  async function remove(id) { if (!bridge()) throw Error("此操作需要桌面端"); apply(await bridge().remove(id)); return cache; }
  async function probe(input) { if (!bridge()) throw Error("此操作需要桌面端"); return bridge().probe(input); }
  root.OwoCustomModels = Object.freeze({ init, models: () => cache.slice(), homeModel: () => homeModel, upsert, remove, probe, status: () => ({ initialized, problem, desktop: Boolean(bridge()) }), saveErrorMessage });
})(typeof window !== "undefined" ? window : globalThis);
