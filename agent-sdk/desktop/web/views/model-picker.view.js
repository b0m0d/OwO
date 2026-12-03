(function (global) {
  "use strict";

  const { escapeHtml, escapeAttribute } = global.OwoMarkdown;
  const compactQuery = "(max-width: 559px)";
  const icons = {
    check: '<path d="m3.5 8.4 3 3 6-6"/>',
    next: '<path d="m6 4 4 4-4 4"/>',
    back: '<path d="m10 4-4 4 4 4"/>',
    arrow: '<path d="M3 8h9.5m-3.7-3.7L12.5 8l-3.7 3.7"/>',
    search: '<circle cx="7" cy="7" r="4.1"/><path d="m10.2 10.2 3.2 3.2"/>',
    settings: '<path d="m6.5 2.1.5-.6h2l.5 1.2 1.1.6 1.3-.2 1 1.7-.8 1.1v1.5l.8 1.1-1 1.8-1.4-.2-1 .6-.5 1.3H7l-.5-1.3-1.1-.6-1.3.2-1-1.8.8-1.1V6l-.8-1.2 1-1.7 1.3.2 1.1-.6Z" transform="translate(0 1)"/><circle cx="8" cy="8" r="2"/>',
    selector: '<rect x="1.7" y="3" width="12.6" height="9.5" rx="1.6"/><path d="m4 9 2.3-2.5 2 2 2-2"/>',
    supported: '<circle cx="8" cy="8" r="7" fill="currentColor" stroke="none"/><path d="m5 8 2 2 4-4.3" stroke="var(--picker-surface)" stroke-width="1.5"/>',
    deepseek: '<path fill="currentColor" stroke="none" d="M1.3 6.1c1.5-1.6 3.5-1.6 6.2.1 1.5.9 2.7 1.4 4 1.1-.4-1.2-.4-2.3.1-3.4.5.8 1.2 1.4 2 1.8.8-.2 1.4-.5 2-.9-.1 1.6-.9 2.9-2.3 3.6-.9 2.8-3.2 4.4-6.2 4-2.1-.3-4.2-1.9-5-3.8-.4-.9-.6-1.7-.8-2.5Z"/><path d="M3.1 6.6c1.8.2 2.6 2.9 4.4 3.7" stroke="var(--picker-surface)" stroke-width="1.2"/><circle cx="4.8" cy="6.8" r=".65" fill="var(--picker-surface)" stroke="none"/>',
    kimi: '<path fill="currentColor" stroke="none" d="M2.2 2.4h3.1v6l5.5-6h3.5l-5.9 6.2 5.8 5H10l-4.7-4.2v4.2H2.2Z"/>',
  };

  function icon(name, className = "") {
    return '<svg class="' + className + '" width="14" height="14" viewBox="0 0 16 16" fill="none"' +
      ' stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      icons[name] + '</svg>';
  }

  function modelGlyph(id, name) {
    const family = String(id || "").split("/").pop().toLowerCase().split(/[-_]/)[0];
    return ["deepseek", "kimi"].includes(family) ? icon(family) : escapeHtml(Array.from(name || "")[0] || "·");
  }

  function render({ models, appliedId, scope, unavailableName, effortModes }) {
    const rows = models.map(({ id, name, tags = [], pricing }) => {
      const current = id === appliedId;
      const glyph = modelGlyph(id, name);
      const tagTexts = [];
      const badges = tags.map(tag => {
        const text = typeof tag === "string" ? tag : tag?.text || "";
        if (!text) return "";
        tagTexts.push(text);
        const tone = typeof tag === "object" && tag?.tone ? " is-" + escapeAttribute(tag.tone) : "";
        return '<span class="model-picker-tag' + tone + '">' + escapeHtml(text) + '</span>';
      }).join("");
      const priceHtml = pricing?.multiplierText
        ? '<span class="model-picker-price" title="' + escapeAttribute(pricing.title || "") + '">' +
          escapeHtml((pricing.referenceOnly ? "参考 " : "") + pricing.multiplierText) + '</span>'
        : "";
      return '<div class="model-picker-row">' +
        '<button type="button" class="model-picker-choice" data-model-choice data-model="' + escapeAttribute(id) + '"' +
        ' data-model-search="' + escapeAttribute([id, name, ...tagTexts, pricing?.multiplierText || ""].join(" ")) + '" aria-pressed="' + current + '">' +
        '<span class="model-picker-glyph" aria-hidden="true">' + glyph + '</span>' +
        '<span class="model-picker-choice-content"><span class="model-picker-label">' + escapeHtml(name) + '</span>' +
        badges + '</span>' + priceHtml +
        '<span class="model-picker-check-slot" aria-hidden="true">' + (current ? icon("check", "model-picker-current") : "") + '</span></button>' +
        '<button type="button" class="model-picker-icon-button model-picker-info" data-model-info aria-expanded="false"' +
        ' aria-controls="composerModelDetails" aria-label="' + escapeAttribute("查看 " + name + " 的详情") + '">' +
        icon("next") + '</button></div>';
    }).join("");
    const warning = unavailableName
      ? '<p class="model-picker-warning"><strong>当前模型不可用</strong><span>' +
        escapeHtml(unavailableName) + ' 没有可用连接，请选择下面的模型</span></p>'
      : "";
    const search = models.length >= 6
      ? '<label class="model-picker-search">' + icon("search") +
        '<input type="search" data-model-search-input aria-label="筛选模型" placeholder="搜索模型" autocomplete="off" spellcheck="false"></label>'
      : "";
    const segments = effortModes.map(({ id, label }) =>
      '<button type="button" data-effort-segment data-effort="' + escapeAttribute(id) + '" aria-pressed="false">' +
      escapeHtml(label) + '</button>'
    ).join("");
    return '<section class="model-picker-browser" aria-labelledby="composerModelPickerTitle">' +
      '<header class="model-picker-list-head">' + icon("selector") + '<h2 id="composerModelPickerTitle">选择模型</h2>' +
      '<span class="model-picker-meta">' + escapeHtml(scope) + '</span></header>' +
      search + '<div class="model-picker-list" role="region" aria-label="可用模型">' + warning + rows +
      '<p class="model-picker-empty" data-model-empty hidden>没有找到匹配的模型</p></div>' +
      '<footer class="model-picker-list-footer"><button type="button" class="model-picker-manage" data-go-settings>' +
      icon("settings") + '管理模型</button><span class="model-picker-meta">' + models.length + ' 个可用模型</span></footer>' +
      '</section>' +
      '<aside id="composerModelDetails" class="model-picker-details" tabindex="-1" data-model-effort-panel aria-label="模型详情" hidden>' +
      '<div class="model-picker-detail-body"><header class="model-picker-detail-head">' +
      '<button type="button" class="model-picker-icon-button model-picker-back" data-model-back aria-label="返回模型列表">' +
      icon("back") + '</button><h3 data-model-detail-name></h3><span class="model-picker-meta" data-model-detail-status hidden>预览</span></header>' +
      '<div class="model-picker-detail-pricing" data-model-detail-pricing hidden></div>' +
      '<div class="model-picker-capabilities" role="group" aria-label="可用功能"><strong>可用功能</strong>' +
      '<span data-model-reasoning-feature>' + icon("supported") + '深度思考</span>' +
      '<span data-model-image-feature>' + icon("supported") + '图片理解</span></div>' +
      '<section class="model-picker-effort" aria-label="思考强度" hidden>' +
      '<div class="model-picker-effort-head"><span id="composerModelEffortTitle">思考强度</span>' +
      '<span class="model-picker-meta" data-effort-desc></span></div>' +
      '<div class="model-picker-segments" role="group" aria-labelledby="composerModelEffortTitle">' + segments +
      '</div></section></div>' +
      '<footer class="model-picker-detail-footer"><button type="button" class="model-picker-apply" data-model-use>' +
      '<span data-model-use-label>使用此模型</span>' + icon("arrow") + '</button></footer></aside>';
  }

  function filterChoices(choices, query) {
    const needle = String(query || "").trim().toLocaleLowerCase();
    return choices.filter(choice => {
      const isVisible = !needle || choice.dataset.modelSearch.toLocaleLowerCase().includes(needle);
      choice.parentElement.hidden = !isVisible;
      return isVisible;
    });
  }

  function nextChoice(choices, key, currentTarget) {
    if (!choices.length) return null;
    if (key === "Home") return choices[0];
    if (key === "End") return choices.at(-1);
    const current = choices.indexOf(currentTarget);
    const up = key === "ArrowUp";
    if (current < 0) return up ? choices.at(-1) : choices[0];
    return choices[(current + (up ? -1 : 1) + choices.length) % choices.length];
  }

  function position(menu, trigger, choice) {
    const margin = 12;
    const gap = 8;
    const anchor = trigger.getBoundingClientRect();
    const navBottom = Math.max(document.getElementById("menubar").getBoundingClientRect().bottom,
      document.getElementById("modeSwitch").getBoundingClientRect().bottom);
    const topEdge = Math.max(margin, navBottom + gap);
    const viewportSpace = Math.max(0, global.innerHeight - topEdge - margin);
    const above = anchor.top - gap - topEdge;
    const below = global.innerHeight - anchor.bottom - gap - margin;
    menu.style.setProperty("--picker-space", viewportSpace + "px");
    const opensAbove = above >= menu.offsetHeight || above >= below;
    const space = Math.min(viewportSpace, Math.max(148, opensAbove ? above : below));
    menu.style.setProperty("--picker-space", space + "px");
    const height = menu.offsetHeight;
    const width = menu.offsetWidth;
    const alignedLeft = menu.dataset.layout === "compact" ? anchor.right - width : anchor.left;
    const left = Math.max(margin, Math.min(alignedLeft, global.innerWidth - width - margin));
    const targetTop = opensAbove ? anchor.top - height - gap : anchor.bottom + gap;
    const top = Math.max(topEdge, Math.min(targetTop, global.innerHeight - height - margin));
    menu.style.left = left + "px";
    menu.style.top = top + "px";
    if (menu.dataset.layout !== "split" || !choice) return;
    const details = menu.querySelector(".model-picker-details");
    const row = choice.getBoundingClientRect();
    const list = choice.parentElement.parentElement.getBoundingClientRect();
    const center = Math.max(list.top, Math.min(row.top + row.height / 2, list.bottom));
    const maxTop = global.innerHeight - margin - details.offsetHeight;
    const sideTop = Math.max(topEdge, Math.min(center - details.offsetHeight / 2, maxTop));
    details.style.setProperty("--side-offset", (sideTop - top) + "px");
    details.style.setProperty("--side-tip", (center - sideTop) + "px");
  }

  function bind(menu, {
    trigger, models, appliedId, effortModes, getCapabilities, getEffort, isEffortSaving, getAppliedModel,
    selectModel, selectEffort, close, manageModels,
  }) {
    const openedWithKeyboard = trigger.matches(":focus-visible");
    const browser = menu.querySelector(".model-picker-browser");
    const choices = [...browser.querySelectorAll("[data-model-choice]")];
    const list = browser.querySelector(".model-picker-list");
    const filter = browser.querySelector("[data-model-search-input]");
    const empty = browser.querySelector("[data-model-empty]");
    const details = menu.querySelector("[data-model-effort-panel]");
    const detailBody = details.querySelector(".model-picker-detail-body");
    const detailName = details.querySelector("[data-model-detail-name]");
    const detailStatus = details.querySelector("[data-model-detail-status]");
    const detailPricing = details.querySelector("[data-model-detail-pricing]");
    const back = details.querySelector("[data-model-back]");
    const capabilities = details.querySelector(".model-picker-capabilities");
    const reasoningFeature = details.querySelector("[data-model-reasoning-feature]");
    const imageFeature = details.querySelector("[data-model-image-feature]");
    const effortSection = details.querySelector(".model-picker-effort");
    const effortButtons = [...effortSection.querySelectorAll("[data-effort-segment]")];
    const effortDescription = effortSection.querySelector("[data-effort-desc]");
    const use = details.querySelector("[data-model-use]");
    const useLabel = use.querySelector("[data-model-use-label]");
    const modelById = new Map(models.map(model => [model.id, model]));
    const responsive = global.matchMedia(compactQuery);
    const reducedMotion = global.matchMedia("(prefers-reduced-motion: reduce)");
    let visibleChoices = choices;
    let previewed = null;
    let previewTimer = 0;
    let detailTransition;
    let choosingEffort = false;

    const cancelPreview = () => global.clearTimeout(previewTimer);
    const preferredChoice = () => visibleChoices.find(choice => choice.dataset.model === appliedId) || visibleChoices[0] || null;
    const isCompact = () => menu.dataset.layout === "compact";
    const reposition = () => position(menu, trigger, previewed);

    function closeAndRestore() {
      if (!menu.isConnected) return;
      cancelPreview();
      close();
      trigger.focus({ preventScroll: true });
    }

    function choose(choice) {
      closeAndRestore();
      selectModel(choice.dataset.model);
    }

    function renderEffort() {
      const effort = getEffort();
      for (const button of effortButtons) {
        button.setAttribute("aria-pressed", String(button.dataset.effort === effort));
        button.setAttribute("aria-disabled", String(isEffortSaving() || choosingEffort));
      }
      effortDescription.textContent = effortModes.find(mode => mode.id === effort)?.desc || "";
    }

    function preview(choice) {
      cancelPreview();
      if (previewed === choice) return false;
      if (previewed) {
        previewed.parentElement.removeAttribute("data-preview");
        previewed.nextElementSibling.setAttribute("aria-expanded", "false");
      }
      previewed = choice;
      details.hidden = !choice;
      if (!choice) {
        delete details.dataset.model;
        return true;
      }

      const model = modelById.get(choice.dataset.model);
      const isApplied = model.id === appliedId;
      const { reasoning, imageInput } = getCapabilities(model.id);
      choice.parentElement.setAttribute("data-preview", "");
      choice.nextElementSibling.setAttribute("aria-expanded", "true");
      details.dataset.model = model.id;
      detailName.textContent = model.name;
      detailStatus.hidden = isApplied;
      if (detailPricing) {
        const rate = model.pricing;
        detailPricing.hidden = !rate?.multiplierText;
        detailPricing.classList.toggle("is-discount", Boolean(rate?.offPeakDiscount && !rate?.referenceOnly));
        detailPricing.textContent = rate?.multiplierText
          ? (rate.referenceOnly
            ? rate.title
            : rate.dynamicPeak
            ? (rate.offPeakDiscount
              ? "闲时折扣 " + rate.multiplierText + "（高峰 " + rate.peakMultiplier.toFixed(2) + "x）"
              : "高峰倍率 " + rate.multiplierText + "（闲时 " + rate.offPeakMultiplier.toFixed(2) + "x）")
            : "固定消耗倍率 " + rate.multiplierText)
          : "";
      }
      reasoningFeature.hidden = !reasoning;
      imageFeature.hidden = !imageInput;
      capabilities.hidden = !reasoning && !imageInput;
      effortSection.hidden = !reasoning;
      if (reasoning) renderEffort();
      use.disabled = isApplied;
      useLabel.textContent = isApplied ? "当前已选用" : "使用此模型";
      detailBody.scrollTop = 0;
      detailTransition?.cancel();
      if (!reducedMotion.matches) {
        detailTransition = detailBody.animate({ opacity: [.78, 1] }, { duration: 140, easing: "ease-out" });
      }
      return true;
    }

    function enterDetails(choice) {
      if (isCompact()) browser.hidden = true;
      preview(choice);
      reposition();
      (isCompact() ? back : details).focus({ preventScroll: true });
    }

    function previewInSplit(choice) {
      if (!isCompact() && preview(choice)) reposition();
    }

    function returnToList(restoreFocus) {
      const previous = previewed;
      browser.hidden = false;
      preview(null);
      reposition();
      if (restoreFocus) previous?.focus({ preventScroll: true });
    }

    function layout() {
      const mode = responsive.matches ? "compact" : "split";
      if (menu.dataset.layout !== mode) {
        const focused = document.activeElement;
        menu.dataset.layout = mode;
        if (isCompact()) {
          if (details.contains(focused)) {
            browser.hidden = true;
            if (focused === details) back.focus({ preventScroll: true });
          } else {
            returnToList(false);
          }
        } else {
          browser.hidden = false;
          preview(previewed || preferredChoice());
          if (focused === back) details.focus({ preventScroll: true });
          if (focused?.matches("[data-model-info]")) focused.previousElementSibling.focus({ preventScroll: true });
        }
      }
      reposition();
    }

    menu.addEventListener("model-menu-resize", layout);
    list.addEventListener("scroll", reposition, { passive: true });
    filter?.addEventListener("input", () => {
      cancelPreview();
      visibleChoices = filterChoices(choices, filter.value);
      empty.hidden = visibleChoices.length > 0;
      if (!isCompact()) preview(preferredChoice());
      reposition();
    });
    menu.addEventListener("keydown", event => {
      const target = event.target;
      if (event.key === "Escape") {
        event.stopPropagation();
        if (event.isComposing) return;
        event.preventDefault();
        if (isCompact() && previewed) returnToList(true);
        else closeAndRestore();
        return;
      }
      if (event.isComposing) return;
      if (event.key === "ArrowLeft" && details.contains(target) && previewed) {
        event.preventDefault();
        if (isCompact()) returnToList(true);
        else previewed.focus();
        return;
      }
      if (event.key === "ArrowRight" && target.matches("[data-model-choice]")) {
        event.preventDefault();
        enterDetails(target);
        return;
      }
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      if (target === filter && ["Home", "End"].includes(event.key)) return;
      if (target !== menu && target !== filter && !target.matches("[data-model-choice]")) return;
      const choice = nextChoice(visibleChoices, event.key, target);
      if (choice) {
        event.preventDefault();
        choice.focus();
        previewInSplit(choice);
      }
    });

    for (const choice of choices) {
      const row = choice.parentElement;
      const info = choice.nextElementSibling;
      choice.addEventListener("click", () => choose(choice));
      info.addEventListener("click", () => enterDetails(choice));
      row.addEventListener("pointerenter", event => {
        if (event.pointerType === "touch" || isCompact() || choosingEffort) return;
        cancelPreview();
        if (previewed !== choice) {
          previewTimer = global.setTimeout(() => {
            if (menu.isConnected) previewInSplit(choice);
          }, 72);
        }
      });
      row.addEventListener("pointerleave", cancelPreview);
      choice.addEventListener("focus", () => previewInSplit(choice));
    }

    details.addEventListener("pointerenter", cancelPreview);
    details.addEventListener("wheel", event => {
      if (isCompact() || event.ctrlKey || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      const remaining = detailBody.scrollHeight - detailBody.clientHeight - detailBody.scrollTop;
      if (detailBody.contains(event.target) && (event.deltaY > 0 ? remaining > 1 : detailBody.scrollTop > 0)) return;
      if (list.scrollHeight <= list.clientHeight) return;
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 34
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? list.clientHeight : 1;
      list.scrollTop += event.deltaY * unit;
      event.preventDefault();
    }, { passive: false });

    for (const button of effortButtons) {
      button.addEventListener("click", async () => {
        if (effortSection.hidden || isEffortSaving() || choosingEffort || !previewed) return;
        cancelPreview();
        const id = previewed.dataset.model;
        const level = button.dataset.effort;
        choosingEffort = true;
        renderEffort();
        try {
          if (id !== getAppliedModel()) {
            if (!await selectModel(id)) return;
            closeAndRestore();
          }
          if (level !== getEffort()) await selectEffort(level);
        } finally {
          choosingEffort = false;
          renderEffort();
        }
      });
    }

    back.addEventListener("click", () => returnToList(true));
    use.addEventListener("click", () => {
      if (previewed) choose(previewed);
    });
    menu.addEventListener("focusout", event => {
      if (event.relatedTarget && event.relatedTarget !== trigger && !menu.contains(event.relatedTarget)) {
        cancelPreview();
        close();
      }
    });
    browser.querySelector("[data-go-settings]").addEventListener("click", () => {
      cancelPreview();
      close();
      manageModels();
    });

    trigger.setAttribute("aria-controls", menu.id);
    trigger.setAttribute("aria-expanded", "true");
    layout();
    const initialFocus = openedWithKeyboard ? filter || preferredChoice() || menu : menu;
    initialFocus.focus({ preventScroll: true });
  }

  global.OwoModelPickerView = { render, bind, filterChoices, nextChoice, modelGlyph };
})(window);
