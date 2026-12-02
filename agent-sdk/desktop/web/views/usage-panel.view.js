(function (global) {
  "use strict";

  const planNames = { free: "Free", pro: "Pro", ultra: "Ultra" };
  const credits = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const tokens = new Intl.NumberFormat("zh-CN");
  const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });
  const resetTime = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "short", hourCycle: "h23",
  });
  const timeText = value => resetTime.format(new Date(value));
  const modelLabel = id => global.OwoModelDisplay?.label?.(id) ?? id;

  function quotaCard(quota, label, measured, esc) {
    const usage = measured ? credits.format(quota.used) : "—";
    const max = Number(quota.limit);
    const reserved = measured && quota.reserved > 0 ? "预留 " + credits.format(quota.reserved) + " · " : "";
    return `
      <article class="usage-card credit-quota">
        <span class="sub">${label}</span>
        <strong>${esc(usage)} <small>/ ${esc(credits.format(max))} 积分</small></strong>
        ${measured ? `<div class="credit-quota-progress">
          <progress aria-label="${label}" max="${max}" value="${Number(quota.used)}"></progress>
          <span class="sub">${esc(percent.format(Number(quota.used) / max))}</span>
        </div>` : ""}
        <span class="sub">${measured ? `剩余 ${esc(credits.format(quota.remaining))} · ` : ""}${esc(reserved)}北京时间 ${esc(timeText(quota.resets_at))} 重置</span>
      </article>`;
  }

  function renderTrend(days, esc) {
    if (!days.some(day => day.calls > 0)) return '<p class="sub credit-empty">这段时间暂无已入账用量。</p>';

    const max = Math.max(0.01, ...days.map(day => Number(day.credits)));
    const bars = days.map(day => {
      const height = (100 * Number(day.credits) / max).toFixed(2);
      const detail = `${day.date} · ${credits.format(day.credits)} 积分 · 输入 ${tokens.format(day.prompt_tokens)} · 缓存命中 ${tokens.format(day.cached_prompt_tokens)} · 输出 ${tokens.format(day.completion_tokens)} Tokens`;
      return `<div class="credit-bar" title="${esc(detail)}"><span style="height:${height}%"></span></div>`;
    });
    const marks = [days[0], days[Math.floor(days.length / 2)], days.at(-1)]
      .map(day => `<span>${esc(day.date.slice(5))}</span>`);
    const rows = days.map(day => `<tr>
      <th scope="row">${esc(day.date)}</th><td>${credits.format(day.credits)}</td>
      <td>${tokens.format(day.prompt_tokens)}</td><td>${tokens.format(day.cached_prompt_tokens)}</td>
      <td>${tokens.format(day.completion_tokens)}</td></tr>`);
    return `
      <div class="credit-chart" role="img" aria-label="近 ${days.length} 天每日积分用量">
        <div class="credit-bars">${bars.join("")}</div>
        <div class="credit-chart-marks" aria-hidden="true">${marks.join("")}</div>
      </div>
      <details class="credit-usage-details">
        <summary>每日积分和 Token 明细</summary>
        <div class="credit-table-wrap" tabindex="0" role="region" aria-label="每日用量明细">
          <table>
            <thead><tr><th scope="col">日期</th><th scope="col">积分</th><th scope="col">输入 Token</th><th scope="col">缓存命中</th><th scope="col">输出 Token</th></tr></thead>
            <tbody>${rows.join("")}</tbody>
          </table>
        </div>
      </details>`;
  }

  function renderModelUsage(models, esc) {
    if (!Array.isArray(models)) return '<p class="sub">暂时无法读取按模型用量。</p>';
    if (!models.length) return '<p class="sub">这段时间暂无已入账的模型用量。</p>';

    const rows = models.map(row => `<tr>
      <th scope="row">${esc(modelLabel(row.model))}</th>
      <td>${credits.format(row.credits)}</td><td>${tokens.format(row.calls)}</td>
      <td>${tokens.format(row.total_tokens)}</td><td>${tokens.format(row.prompt_tokens)}</td>
      <td>${tokens.format(row.cached_prompt_tokens)}</td><td>${tokens.format(row.completion_tokens)}</td></tr>`);
    return `<div class="credit-table-wrap" tabindex="0" role="region" aria-label="模型用量明细">
      <table>
        <thead><tr><th scope="col">模型</th><th scope="col">积分</th><th scope="col">调用次数</th><th scope="col">总 Token</th>
          <th scope="col">输入 Token</th><th scope="col">缓存命中</th><th scope="col">输出 Token</th></tr></thead>
        <tbody>${rows.join("")}</tbody>
      </table>
    </div>`;
  }

  function mount(root, { account, esc }) {
    if (!root) return null;
    const query = name => root.querySelector("[data-credit-" + name + "]");
    const status = query("status");
    const startTrial = root.querySelector("#credit-start-trial");
    const trialFeedback = query("trial-feedback");
    const quotas = query("quotas");
    const pricing = query("pricing");
    const period = query("period");
    const rates = query("rates");
    const range = query("range");
    const select = query("days");
    const trend = query("trend");
    const models = query("models");
    const modelRows = query("model-rows");
    let revision = 0;

    function hideAccountUsage() {
      startTrial.hidden = true;
      trialFeedback.hidden = true;
      quotas.hidden = true;
      pricing.hidden = true;
      range.hidden = true;
      models.hidden = true;
      trend.replaceChildren();
      modelRows.replaceChildren();
    }

    function showPricing(data) {
      pricing.hidden = !data || (data.period !== "peak" && data.period !== "off_peak");
      if (pricing.hidden) return;
      const peak = data.period === "peak";
      const checked = timeText(data.as_of);
      const next = data.next_change_at
        ? " · 下次切换 " + timeText(data.next_change_at)
        : "";
      period.textContent = "DeepSeek " + (peak ? "高峰" : "低峰") + " · 北京时间 " + checked + next;
      rates.textContent = Object.entries(data.model_multipliers ?? {})
        .map(([model, multiplier]) => modelLabel(model) + " " + credits.format(multiplier) + "×")
        .join(" · ");
    }

    async function refresh() {
      const requested = ++revision;
      if (!account?.usageSummary) {
        status.textContent = "在 OwO 桌面客户端登录后可查看账号积分。";
        return;
      }

      try {
        const days = Number(select.value);
        const result = await account.usageSummary(days);
        if (requested !== revision) return;
        if (result.status !== "ready") {
          if (result.status === "signed_out") {
            status.textContent = "请登录 OwO 账号查看积分。";
            hideAccountUsage();
            return;
          }
          throw new Error("account/usage_unavailable");
        }
        const data = result.usage;
        const label = planNames[data.plan];
        if (!label || data.by_day.length !== days) throw new Error("account/invalid_usage_summary");
        const trialState = data.trial.status;
        const eligible = trialState === "eligible";
        status.textContent = trialState === "active" ? "当前套餐 Pro 试用中 · 北京时间 " + timeText(data.trial.ends_at) + " 到期"
          : "当前套餐 " + label
            + (trialState === "expired" ? " · Pro 试用已结束" : eligible ? " · 可开启 14 天 Pro 试用" : "");
        startTrial.hidden = !eligible || typeof account.startTrial !== "function";
        if (!eligible) trialFeedback.hidden = true;
        showPricing(data.deepseek_pricing);
        const measured = data.metering_enabled || data.weekly.used > 0 || data.monthly.used > 0 || data.by_day.some(day => day.calls > 0);
        quotas.innerHTML = quotaCard(data.weekly, "本周已用", measured, esc) + quotaCard(data.monthly, "本月已用", measured, esc);
        quotas.hidden = false;
        range.hidden = !measured;
        trend.innerHTML = measured ? renderTrend(data.by_day, esc)
          : '<p class="sub credit-empty">账号积分用量暂未接入。</p>';
        models.hidden = !measured;
        modelRows.innerHTML = measured ? renderModelUsage(data.by_model, esc) : "";
      } catch {
        if (requested !== revision) return;
        status.textContent = "暂时无法读取账号积分。";
        hideAccountUsage();
        const retry = global.document.createElement("button");
        retry.type = "button";
        retry.textContent = "重新加载";
        retry.addEventListener("click", () => void refresh());
        trend.appendChild(retry);
      }
    }

    startTrial.addEventListener("click", async () => {
      if (startTrial.hidden || startTrial.disabled) return;
      startTrial.disabled = true;
      trialFeedback.hidden = false;
      trialFeedback.textContent = "正在开启 Pro 试用…";
      try {
        const result = await account.startTrial();
        if (result.status === "unavailable") throw new Error("account/trial_unavailable");
        trialFeedback.hidden = true;
        await refresh();
      } catch {
        if (!startTrial.hidden) {
          trialFeedback.hidden = false;
          trialFeedback.textContent = "暂时无法开启试用，请重试。";
        }
      } finally {
        startTrial.disabled = false;
      }
    });
    select.addEventListener("change", () => void refresh());
    return { refresh };
  }

  async function showTrialPrompt(dialog, { account, onActivated }) {
    if (typeof dialog?.showModal !== "function" || !account?.takeTrialPrompt || !account?.startTrial) return;
    try {
      if (!await account.takeTrialPrompt()) return;
    } catch {
      return;
    }

    const start = dialog.querySelector("#accountTrialStart");
    const later = dialog.querySelector("#accountTrialLater");
    const feedback = dialog.querySelector("#accountTrialStatus");
    dialog.querySelector("#accountTrialClose").addEventListener("click", () => dialog.close());
    later.addEventListener("click", () => dialog.close());
    start.addEventListener("click", async () => {
      if (!dialog.open || start.hidden || start.disabled) return;
      start.disabled = true;
      feedback.textContent = "正在开启 Pro 试用…";
      try {
        const { status, trial } = await account.startTrial();
        if (status !== "ready" || trial?.status !== "active" || !trial.ends_at) throw new Error("account/trial_unavailable");
        feedback.textContent = "Pro 试用已开启，北京时间 " + timeText(trial.ends_at) + " 到期";
        start.hidden = true;
        later.textContent = "关闭";
        if (dialog.open) later.focus();
      } catch {
        feedback.textContent = "暂时无法开启 Pro 试用，请重试。";
        return;
      } finally {
        start.disabled = false;
      }
      onActivated?.();
    });
    dialog.showModal();
  }

  global.OwoAccountUsage = Object.freeze({ mount, showTrialPrompt });
})(window);
