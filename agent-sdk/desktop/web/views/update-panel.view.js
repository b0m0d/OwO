(function (global) {
  "use strict";

  function formatMb(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return "0 MB";
    return (n / (1024 * 1024)).toFixed(1) + " MB";
  }

  function formatCheckedAt(iso) {
    if (!iso) return "";
    try {
      return new Intl.DateTimeFormat("zh-CN", {
        timeZone: "Asia/Shanghai",
        dateStyle: "short",
        timeStyle: "short",
        hourCycle: "h23",
      }).format(new Date(iso));
    } catch {
      return "";
    }
  }

  function statusSummary(state, hasBridge) {
    if (!hasBridge || !state) return "仅在 OwO 桌面客户端内支持自动检查更新。";
    const latestVer = state.latest?.version ? "v" + state.latest.version : "";
    switch (state.phase) {
      case "checking":
        return "正在检查新版本…";
      case "up_to_date": {
        const at = formatCheckedAt(state.checkedAt);
        return "已是最新版本" + (at ? "（检查于 " + at + "）" : "");
      }
      case "available":
        return "发现新版本 " + latestVer;
      case "downloading": {
        const pct = Number(state.progress?.percent || 0);
        return "正在下载 " + latestVer + "（" + pct + "%）";
      }
      case "downloaded":
        return latestVer + " 已就绪，点击安装并重启客户端";
      case "installing":
        return "正在启动安装程序…";
      case "error":
        return state.error || "检查更新失败，请重试";
      default:
        return "点击「检查更新」获取最新版本";
    }
  }

  function mount({ updater, openSettings, esc = v => String(v ?? "") } = {}) {
    const doc = global.document;
    const container = doc?.querySelector?.('[data-settings-tab="general"] .settings-card-list');
    if (!doc || !container) return null;

    let currentState = null;
    let dismissedVersion = "";
    let unsubscribe = null;

    const card = doc.createElement("section");
    card.className = "update-card";
    card.id = "softwareUpdateCard";
    card.setAttribute("aria-label", "软件更新");
    card.innerHTML =
      '<div class="update-card-head">' +
        '<div class="update-card-title"><strong>软件更新</strong>' +
        '<span class="update-version-pill" data-update-version>v—</span></div>' +
        '<button type="button" class="update-btn-ghost" data-update-check>检查更新</button>' +
      '</div>' +
      '<p class="sub update-status-text" data-update-status role="status">正在读取版本信息…</p>' +
      '<div class="update-progress" data-update-progress hidden>' +
        '<progress max="100" value="0" data-update-bar></progress>' +
        '<span class="sub" data-update-progress-text>0%</span>' +
      '</div>' +
      '<ul class="update-notes" data-update-notes hidden></ul>' +
      '<div class="update-actions" data-update-actions hidden>' +
        '<button type="button" class="update-btn-primary" data-update-primary></button>' +
        '<button type="button" class="update-btn-ghost" data-update-manual>浏览器手动下载</button>' +
      '</div>' +
      '<div class="settings-row update-auto-row">' +
        '<div class="settings-row-label"><strong>启动时自动检查更新</strong><span>后台检测正式版发布并在有更新时提醒</span></div>' +
        '<div class="settings-row-control">' +
          '<button type="button" class="toggle" data-update-auto role="switch" aria-checked="true">' +
            '<span class="toggle-knob"></span>' +
          '</button>' +
        '</div>' +
      '</div>';
    container.appendChild(card);

    let toast = null;
    function ensureToast() {
      if (toast) return toast;
      if (!doc.body) return null;
      toast = doc.createElement("aside");
      toast.className = "update-toast";
      toast.hidden = true;
      toast.setAttribute("role", "status");
      toast.setAttribute("aria-label", "新版本提示");
      toast.innerHTML =
        '<div class="update-toast-body">' +
          '<strong data-update-toast-title>发现新版本</strong>' +
          '<span class="sub" data-update-toast-desc></span>' +
        '</div>' +
        '<div class="update-toast-actions">' +
          '<button type="button" class="update-btn-primary" data-update-toast-view>查看更新</button>' +
          '<button type="button" class="update-btn-ghost" data-update-toast-close aria-label="稍后提醒">稍后</button>' +
        '</div>';
      toast.querySelector("[data-update-toast-view]")?.addEventListener("click", () => {
        toast.hidden = true;
        openSettings?.("general");
        card.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
      });
      toast.querySelector("[data-update-toast-close]")?.addEventListener("click", () => {
        dismissedVersion = currentState?.latest?.version || dismissedVersion;
        toast.hidden = true;
      });
      doc.body.appendChild(toast);
      return toast;
    }

    const versionEl = card.querySelector("[data-update-version]");
    const statusEl = card.querySelector("[data-update-status]");
    const checkBtn = card.querySelector("[data-update-check]");
    const autoBtn = card.querySelector("[data-update-auto]");
    const progressWrap = card.querySelector("[data-update-progress]");
    const progressBar = card.querySelector("[data-update-bar]");
    const progressText = card.querySelector("[data-update-progress-text]");
    const notesEl = card.querySelector("[data-update-notes]");
    const actionsEl = card.querySelector("[data-update-actions]");
    const primaryBtn = card.querySelector("[data-update-primary]");
    const manualBtn = card.querySelector("[data-update-manual]");

    function render(state) {
      currentState = state || null;
      const hasBridge = Boolean(updater && typeof updater.check === "function");
      versionEl.textContent = state?.currentVersion ? "v" + state.currentVersion : "v0.1.1";
      statusEl.textContent = statusSummary(state, hasBridge);
      statusEl.dataset.phase = state?.phase || "idle";

      const busy = state?.phase === "checking" || state?.phase === "downloading" || state?.phase === "installing";
      checkBtn.disabled = !hasBridge || busy;
      checkBtn.textContent = state?.phase === "checking" ? "检查中…" : "检查更新";

      const autoOn = state?.autoCheck !== false;
      autoBtn.disabled = !hasBridge;
      autoBtn.setAttribute("aria-checked", String(autoOn));
      autoBtn.classList?.toggle?.("is-on", autoOn);

      const downloading = state?.phase === "downloading";
      progressWrap.hidden = !downloading;
      if (downloading) {
        const pct = Number(state.progress?.percent || 0);
        progressBar.value = pct;
        progressText.textContent = state.progress?.total > 0
          ? pct + "% · " + formatMb(state.progress.transferred) + " / " + formatMb(state.progress.total)
          : pct + "%";
      }

      const notes = state?.latest?.notes || [];
      const showLatest = Boolean(state?.latest && ["available", "downloading", "downloaded", "installing", "error"].includes(state.phase));
      notesEl.hidden = !showLatest || notes.length === 0;
      if (!notesEl.hidden) {
        notesEl.innerHTML = notes.map(item => "<li>" + esc(item) + "</li>").join("");
      } else {
        notesEl.innerHTML = "";
      }

      actionsEl.hidden = !hasBridge || !showLatest;
      if (!actionsEl.hidden) {
        if (state.phase === "downloaded") {
          primaryBtn.hidden = false;
          primaryBtn.disabled = false;
          primaryBtn.dataset.action = "install";
          primaryBtn.textContent = "立即安装并重启";
        } else if (state.phase === "downloading") {
          primaryBtn.hidden = false;
          primaryBtn.disabled = true;
          primaryBtn.dataset.action = "downloading";
          primaryBtn.textContent = "正在下载…";
        } else if (state.phase === "installing") {
          primaryBtn.hidden = false;
          primaryBtn.disabled = true;
          primaryBtn.dataset.action = "installing";
          primaryBtn.textContent = "正在安装…";
        } else {
          primaryBtn.hidden = false;
          primaryBtn.disabled = false;
          primaryBtn.dataset.action = "download";
          primaryBtn.textContent = state.phase === "error" ? "重新下载更新" : "立即下载更新";
        }
      }

      const shouldToast = Boolean(
        hasBridge &&
        state?.latest?.version &&
        (state.phase === "available" || state.phase === "downloaded") &&
        dismissedVersion !== state.latest.version
      );
      if (shouldToast) {
        const banner = ensureToast();
        if (banner) {
          banner.querySelector("[data-update-toast-title]").textContent =
            state.phase === "downloaded"
              ? "OwO Agent v" + state.latest.version + " 已下载完成"
              : "发现新版本 v" + state.latest.version;
          banner.querySelector("[data-update-toast-desc]").textContent =
            state.phase === "downloaded" ? "点击查看并安装重启客户端。" : "点击查看更新日志并一键下载安装。";
          banner.hidden = false;
        }
      } else if (toast) {
        toast.hidden = true;
      }
    }

    checkBtn.addEventListener("click", () => {
      if (updater?.check) void updater.check().then(render).catch(() => {});
    });

    autoBtn.addEventListener("click", () => {
      if (!updater?.setAutoCheck) return;
      const next = autoBtn.getAttribute("aria-checked") !== "true";
      void updater.setAutoCheck(next).then(render).catch(() => {});
    });

    primaryBtn.addEventListener("click", () => {
      const action = primaryBtn.dataset.action;
      if (action === "install") void updater?.install?.().then(render).catch(() => {});
      else if (action === "download") void updater?.download?.().then(render).catch(() => {});
    });

    manualBtn.addEventListener("click", () => {
      void updater?.openDownload?.();
    });

    render(null);
    if (updater?.onStatus) unsubscribe = updater.onStatus(render);
    if (updater?.status) {
      void Promise.resolve(updater.status()).then(render).catch(() => {});
    }

    return {
      render,
      destroy() {
        unsubscribe?.();
      },
    };
  }

  global.OwoUpdatePanel = Object.freeze({ mount });
})(window);
