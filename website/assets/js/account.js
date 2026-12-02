(() => {
  "use strict";

  const byId = id => document.getElementById(id);
  const title = byId("account-title");
  const description = byId("account-description");
  const form = byId("login-form");
  const login = byId("login-button");
  const registerForm = byId("register-form");
  const register = byId("register-button");
  const registerEmail = byId("register-email");
  const registerCode = byId("register-code");
  const registerPassword = byId("register-password");
  const mode = byId("account-mode");
  const send = byId("send-code");
  const registrationStatus = byId("register-status");
  let registrationEnabled = false;
  let registering = false;
  let resendUntil = 0;
  const signedIn = byId("signed-in");
  const openApp = byId("open-app");
  const continueApp = byId("continue-app");
  const signOut = byId("sign-out");
  const retry = byId("retry");
  const error = byId("account-error");
  const plan = byId("account-plan");
  const planName = byId("account-plan-name");
  const planStatus = byId("account-plan-status");
  const planLimits = byId("account-plan-limits");
  const retryPlan = byId("retry-plan");
  const planStartTrial = byId("account-plan-start-trial");
  const trialDialog = byId("trial-ready");
  const trialRegistered = byId("trial-ready-registered");
  const trialStart = byId("trial-ready-start");
  const trialLater = byId("trial-ready-later");
  const trialStatus = byId("trial-ready-status");
  let signedInUser = null;
  let trialHandoffPending = false;
  let planRequest = 0;
  const planNames = { free: "Free", pro: "Pro", ultra: "Ultra" };
  const trialEligibilityText = "已获得 14 天 Pro 试用资格。";
  const creditCount = new Intl.NumberFormat("zh-CN");
  const shanghaiDate = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "short", hourCycle: "h23",
  });
  const params = new URLSearchParams(window.location.search);
  const token = /^[a-zA-Z0-9_-]{43}$/;
  const state = params.get("state");
  const challenge = params.get("code_challenge");
  const handoff = token.test(state) && token.test(challenge) ? { state, code_challenge: challenge } : null;
  const invalidHandoff = !handoff && (params.has("state") || params.has("code_challenge"));

  function showError(message = "") {
    error.textContent = message;
    error.hidden = !message;
  }

  async function api(path, { method = "GET", body, signal } = {}) {
    const response = await fetch("/account/api/" + path, {
      method,
      signal,
      credentials: "same-origin",
      cache: "no-store",
      ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({}));
      throw Object.assign(new Error(), { status: response.status, code: failure.error });
    }
    return response.json();
  }

  const shell = document.querySelector(".account-shell");
  const overview = byId("account-overview");
  const usage = byId("account-usage");
  const usageState = byId("usage-state");
  const usagePeriod = byId("usage-period");
  const usageMetrics = byId("usage-metrics");
  const usageRetry = byId("retry-usage");
  const periodButtons = new Map([[7, byId("usage-week")], [30, byId("usage-month")]]);
  let usageDays = 7;
  let usageRequest = 0;
  let usageController;
  const usageNumber = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 });

  function clearUsage() {
    usageRequest += 1;
    usageController?.abort();
    for (const id of ["usage-credits", "usage-input", "usage-output", "usage-cached"]) byId(id).textContent = "";
    usagePeriod.textContent = "";
    usagePeriod.hidden = true;
    usageMetrics.hidden = true;
    usageRetry.hidden = true;
    usageState.textContent = "";
    usage.removeAttribute("aria-busy");
  }

  function usageValue(rows, key) {
    if (!rows.every(row => typeof row?.[key] === "number" && Number.isFinite(row[key]) && row[key] >= 0)) return "未提供";
    return usageNumber.format(rows.reduce((total, row) => total + row[key], 0));
  }

  function showUsage(data) {
    if (!Array.isArray(data.by_day)) throw new Error("invalid_usage_summary");
    const rows = data.by_day;
    if ([rows[0]?.date, rows.at(-1)?.date].every(date => typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date))) {
      usagePeriod.textContent = rows[0].date + " 至 " + rows.at(-1).date + " · " +
        (data.timezone === "Asia/Shanghai" ? "北京时间" : (data.timezone || "按服务器日期"));
      usagePeriod.hidden = false;
    }
    const hasRecords = rows.some(row => typeof row?.calls === "number" && row.calls > 0);
    if (!hasRecords) {
      usageState.textContent = data.metering_enabled === false ? "用量计量尚未启用，暂无可显示的记录。"
        : data.metering_enabled === true ? "这段时间没有已记录的用量。" : "当前无法确认用量计量状态。";
      return;
    }
    const booked = rows.filter(row => typeof row?.calls === "number" && row.calls > 0);
    for (const [id, metric] of [
      ["usage-credits", "credits"], ["usage-input", "prompt_tokens"],
      ["usage-output", "completion_tokens"], ["usage-cached", "cached_prompt_tokens"],
    ]) byId(id).textContent = usageValue(booked, metric);
    usageMetrics.hidden = false;
    usageState.textContent = data.metering_enabled === false ? "当前计量未启用；以下只显示已记录的历史用量。"
      : "仅统计 OwO 已记录的用量。缓存命中包含在输入 Token 内，不另外累加。";
  }

  async function loadUsage(days = usageDays) {
    if (!signedInUser || usage.hidden) return;
    clearUsage();
    const request = usageRequest;
    usageDays = days;
    usageController = new AbortController();
    for (const [period, button] of periodButtons) button.setAttribute("aria-pressed", String(period === days));
    usageState.textContent = "正在加载用量…";
    usage.setAttribute("aria-busy", "true");
    try {
      const data = await api("usage/summary?days=" + days, { signal: usageController.signal });
      if (request === usageRequest) showUsage(data);
    } catch (failure) {
      if (request !== usageRequest) return;
      if (failure.status === 401) {
        render(null);
        showError("网页登录已过期，请重新登录。");
      } else {
        usageState.textContent = failure.status === 404 ? "当前服务器暂未提供用量明细。" : "暂时无法加载用量，请重试。";
        usageRetry.hidden = false;
      }
    } finally {
      if (request === usageRequest) usage.removeAttribute("aria-busy");
    }
  }

  function showPlan(data) {
    const trial = data.trial;
    planName.textContent = trial.status === "active" ? "Pro 试用中" : planNames[data.plan];
    planName.hidden = false;
    byId("account-weekly").textContent = creditCount.format(data.weekly.limit) + " 积分";
    byId("account-monthly").textContent = creditCount.format(data.monthly.limit) + " 积分";
    planLimits.hidden = false;
    planStartTrial.hidden = trial.status !== "eligible";
    planStatus.textContent = trial.status === "active"
      ? "将于北京时间 " + shanghaiDate.format(new Date(trial.ends_at)) + " 到期。"
      : trial.status === "eligible" ? trialEligibilityText
        : trial.status === "expired" ? "Pro 试用已结束。" : "";
  }

  async function loadPlan() {
    const request = ++planRequest;
    retryPlan.hidden = true;
    planName.hidden = true;
    planLimits.hidden = true;
    planStartTrial.hidden = true;
    planStatus.textContent = "正在加载套餐…";
    try {
      const data = await api("plan");
      if (request === planRequest) showPlan(data);
    } catch (failure) {
      if (request !== planRequest) return;
      if (failure.status === 401) {
        render(null);
        showError("网页登录已过期，请重新登录。");
      } else {
        planStatus.textContent = "暂时无法加载套餐。";
        retryPlan.hidden = false;
      }
    }
  }

  function render(user) {
    signedInUser = user;
    const showOverview = Boolean(user) && !handoff;
    shell.classList.toggle("account-shell--overview", showOverview);
    clearUsage();
    overview.hidden = usage.hidden = !showOverview;
    byId("account-email").textContent = showOverview ? user.email : "";
    if (showOverview) void loadUsage(7);
    planRequest += 1;
    if (!user) {
      trialHandoffPending = false;
      if (trialDialog.open) trialDialog.close();
    }
    plan.hidden = !user || Boolean(handoff);
    if (!plan.hidden) void loadPlan();
    retry.hidden = true;
    form.hidden = Boolean(user) || registering;
    registerForm.hidden = Boolean(user) || !registering;
    mode.hidden = Boolean(user) || !registrationEnabled;
    mode.textContent = registering ? "已有账号？去登录" : "注册账号";
    if (user || !registering) registrationStatus.hidden = true;
    signedIn.hidden = !user;
    title.textContent = registering && !user ? "注册 OwO" : user ? (handoff ? "已登录 OwO" : "账户中心") : "登录 OwO";
    description.textContent = user
      ? (handoff ? user.email : "查看个人资料、用量与当前套餐。")
      : registering ? "验证邮箱后设置密码。" : handoff
        ? "登录后继续使用 OwO 桌面客户端。"
        : "使用你的 OwO 账号登录。";
    login.textContent = handoff ? "登录并打开 OwO" : "登录";
    register.textContent = handoff ? "注册并打开 OwO" : "注册";
    openApp.hidden = Boolean(handoff);
    continueApp.hidden = !handoff;
    continueApp.className = "account-button";
    continueApp.textContent = "继续在 OwO 客户端登录";
    if (invalidHandoff) showError("桌面登录链接无效。请回到客户端重新发起登录。");
  }

  async function authorizeDesktop() {
    continueApp.disabled = true;
    showError();
    try {
      const { redirect } = await api("desktop/authorize", { method: "POST", body: handoff });
      const target = new URL(redirect);
      if (target.protocol !== "homes.dafeiyu.owo:" || target.host !== "auth" ||
          target.pathname !== "/callback" || target.searchParams.get("state") !== state ||
          !token.test(target.searchParams.get("code"))) throw new Error();
      description.textContent = "请在浏览器提示中选择打开 OwO。";
      openApp.href = target.href;
      openApp.hidden = false;
      continueApp.className = "account-secondary";
      continueApp.textContent = "重新生成打开链接";
      continueApp.hidden = false;
      window.location.assign(target.href);
    } catch (failure) {
      if (failure.status === 401) render(null);
      showError("无法打开客户端。请重试，或从 OwO 重新发起登录。");
    } finally {
      continueApp.disabled = false;
    }
  }

  function offerTrial(registered = false) {
    if (trialDialog.open || trialStart.disabled || typeof trialDialog.showModal !== "function") return false;
    trialRegistered.hidden = !registered;
    trialStart.hidden = false;
    trialLater.textContent = "暂不需要";
    trialStatus.textContent = "";
    trialHandoffPending = Boolean(registered && handoff);
    trialDialog.showModal();
    return true;
  }

  function finishTrialHandoff() {
    if (!trialHandoffPending) return;
    trialHandoffPending = false;
    return authorizeDesktop();
  }

  async function startTrial() {
    if (!trialDialog.open || trialStart.hidden || trialStart.disabled) return;
    const user = signedInUser;
    trialStart.disabled = true;
    trialStatus.textContent = "正在开启 Pro 试用…";
    try {
      const data = await api("trial/start", { method: "POST" });
      if (user !== signedInUser) return;
      if (data.trial?.status !== "active" || !data.trial.ends_at) throw new Error();
      const expiration = shanghaiDate.format(new Date(data.trial.ends_at));
      if (!plan.hidden) {
        planRequest += 1;
        retryPlan.hidden = true;
        showPlan(data);
      }
      trialStatus.textContent = "Pro 试用已开启，北京时间 " + expiration + " 到期";
      trialStart.hidden = true;
      trialLater.textContent = "关闭";
      if (trialDialog.open) trialLater.focus();
      await finishTrialHandoff();
    } catch (failure) {
      if (user === signedInUser) {
        trialStatus.textContent = failure.status === 401 ? "网页登录已过期，请重新登录后重试。"
          : "暂时无法开启 Pro 试用，请重试。";
      }
    } finally {
      trialStart.disabled = false;
      if (!trialDialog.open && user === signedInUser) await finishTrialHandoff();
    }
  }

  async function loadSession() {
    showError();
    retry.hidden = true;
    try {
      const { user, registrationEnabled: enabled } = await api("session");
      registrationEnabled = enabled === true;
      registering = registrationEnabled && !handoff && (params.get("mode") === "register" || params.get("trial") === "pro");
      render(user);
    } catch {
      description.textContent = "暂时无法连接登录服务。";
      retry.hidden = false;
    }
  }

  form.addEventListener("submit", async event => {
    event.preventDefault();
    login.disabled = true;
    mode.disabled = true;
    showError();
    const email = byId("email");
    const password = byId("password");
    try {
      const { user } = await api("login", {
        method: "POST",
        body: { email: email.value, password: password.value },
      });
      password.value = "";
      render(user);
      if (handoff) await authorizeDesktop();
    } catch (failure) {
      showError(failure.status === 429 ? "尝试次数过多，请稍后重试。"
        : failure.status === 401 || failure.status === 400 ? "邮箱或密码不正确。"
          : "暂时无法连接登录服务，请重试。");
    } finally {
      login.disabled = false;
      mode.disabled = false;
    }
  });

  mode.addEventListener("click", () => {
    showError();
    registering = !registering;
    if (registering && !registerEmail.value) registerEmail.value = byId("email").value;
    render(null);
    (registering ? registerEmail : byId("email")).focus();
  });

  function updateResend() {
    const seconds = Math.ceil((resendUntil - Date.now()) / 1000);
    send.disabled = seconds > 0;
    send.textContent = seconds > 0 ? seconds + " 秒后重发" : "发送验证码";
    if (seconds > 0) setTimeout(updateResend, 1000);
  }

  send.addEventListener("click", async () => {
    if (!registerEmail.reportValidity()) return;
    send.disabled = true;
    registrationStatus.hidden = true;
    showError();
    try {
      await api("register/code", { method: "POST", body: { email: registerEmail.value } });
      resendUntil = Date.now() + 60_000;
      registrationStatus.textContent = "如果该邮箱可以注册，验证码将发送到邮箱。也可以检查垃圾邮件。";
      registrationStatus.hidden = !registering;
      if (registering) registerCode.focus();
    } catch (failure) {
      if (registering) showError(failure.status === 429 ? "发送请求太频繁，请稍后再试。"
        : failure.code === "invalid_email" ? "请输入有效的邮箱地址。" : "暂时无法发送验证码，请重试。");
    } finally {
      updateResend();
    }
  });

  registerForm.addEventListener("submit", async event => {
    event.preventDefault();
    register.disabled = true;
    mode.disabled = true;
    showError();
    try {
      const { user, trial } = await api("register", {
        method: "POST",
        body: { email: registerEmail.value, code: registerCode.value, password: registerPassword.value },
      });
      registering = false;
      registerForm.reset();
      render(user);
      const offered = trial?.status === "eligible" && offerTrial(true);
      if (handoff && !offered) await authorizeDesktop();
    } catch (failure) {
      showError(failure.status === 429 ? "尝试次数过多，请稍后再试。"
        : failure.code === "invalid_code" ? "验证码错误或已失效，请核对后重试。"
          : failure.status === 400 ? "请核对邮箱、验证码和密码长度。" : "暂时无法注册，请重试。");
    } finally {
      register.disabled = false;
      mode.disabled = false;
    }
  });

  byId("trial-ready-close").addEventListener("click", () => trialDialog.close());
  trialLater.addEventListener("click", () => trialDialog.close());
  trialStart.addEventListener("click", startTrial);
  planStartTrial.addEventListener("click", () => offerTrial());
  trialDialog.addEventListener("close", async () => {
    if (!trialStart.disabled) await finishTrialHandoff();
    if (!signedIn.hidden && !openApp.hidden) openApp.focus();
  });
  continueApp.addEventListener("click", authorizeDesktop);
  signOut.addEventListener("click", async () => {
    signOut.disabled = true;
    showError();
    try {
      await api("logout", { method: "POST" });
      openApp.href = "homes.dafeiyu.owo://auth/open";
      render(null);
      byId("email").focus();
    } catch {
      showError("退出失败，请重试。");
    } finally {
      signOut.disabled = false;
    }
  });
  for (const [days, button] of periodButtons) button.addEventListener("click", () => void loadUsage(days));
  usageRetry.addEventListener("click", () => void loadUsage());
  retryPlan.addEventListener("click", () => void loadPlan());
  retry.addEventListener("click", loadSession);
  void loadSession();
})();
