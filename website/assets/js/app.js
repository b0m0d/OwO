/* ==========================================================================
   OwO Agent × OwOBot — Unified Choreography & Interactive Workbench Engine
   Restores old visual & scroll motion magic + preserves new product studios
   ========================================================================== */

(() => {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const clamp = (v, min = 0, max = 1) => Math.min(max, Math.max(min, v));
  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)").matches;
  const root = document.documentElement;

  root.classList.remove("no-js");
  root.classList.add("js-live");

  /* ---- 1. Intro Blur-Dissolve & Logo Stroke-Draw ----------------------- */
  requestAnimationFrame(() => {
    root.classList.add("is-ready");
    $(".logo-draw")?.classList.add("is-drawn");
  });

  const onView = (el, cb, opt = { threshold: 0.28 }) => {
    if (!el) return;
    if (!("IntersectionObserver" in window)) {
      cb(true);
      return;
    }
    new IntersectionObserver((entries) => {
      entries.forEach((entry) => cb(entry.isIntersecting));
    }, opt).observe(el);
  };

  /* ---- 2. Mobile Navigation Toggle ------------------------------------- */
  const menuBtn = $("#menuBtn");
  const mobileMenu = $("#mobileMenu");

  const setMenu = (open) => {
    if (!menuBtn || !mobileMenu) return;
    mobileMenu.hidden = !open;
    menuBtn.setAttribute("aria-expanded", String(open));
    menuBtn.setAttribute("aria-label", open ? "关闭导航" : "打开导航");
  };

  menuBtn?.addEventListener("click", () => setMenu(mobileMenu.hidden));
  mobileMenu?.addEventListener("click", (e) => {
    if (e.target.closest("a")) setMenu(false);
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && mobileMenu && !mobileMenu.hidden) {
      setMenu(false);
      menuBtn?.focus();
    }
  });
  window.addEventListener("resize", () => {
    if (window.innerWidth > 980) setMenu(false);
  });

  /* ---- 3. Fail-Safe Staggered Scroll Reveal ---------------------------- */
  const revealItems = $$("[data-reveal]");
  revealItems.forEach((el) => {
    const siblings = Array.from(el.parentElement?.children || []).filter((c) =>
      c.hasAttribute("data-reveal")
    );
    const idx = Math.max(0, siblings.indexOf(el));
    el.style.setProperty("--rd", `${(Math.min(idx, 5) * 0.08).toFixed(2)}s`);
  });

  const revealAllInTarget = (target) => {
    if (!target) return;
    if (target.hasAttribute("data-reveal")) target.classList.add("in");
    $$("[data-reveal]", target).forEach((el) => el.classList.add("in"));
  };

  if (revealItems.length) {
    if (reduceMotion || !("IntersectionObserver" in window)) {
      revealItems.forEach((el) => el.classList.add("in"));
    } else {
      const io = new IntersectionObserver(
        (entries) => {
          entries.forEach((entry) => {
            if (entry.isIntersecting) {
              entry.target.classList.add("in");
              io.unobserve(entry.target);
            }
          });
        },
        { rootMargin: "0px 0px -6% 0px", threshold: 0.04 }
      );

      const sweepReveals = () => {
        const vh = window.innerHeight || root.clientHeight;
        revealItems.forEach((el) => {
          if (el.classList.contains("in")) return;
          const r = el.getBoundingClientRect();
          if (r.top < vh * 0.96 || r.bottom < 0) {
            el.classList.add("in");
            io.unobserve(el);
          }
        });
      };

      revealItems.forEach((el) => io.observe(el));
      if (location.hash && location.hash.length > 1) {
        revealAllInTarget($(location.hash));
      }
      sweepReveals();

      let revTick = false;
      window.addEventListener(
        "scroll",
        () => {
          if (!revTick) {
            revTick = true;
            requestAnimationFrame(() => {
              revTick = false;
              sweepReveals();
            });
          }
        },
        { passive: true }
      );
      window.addEventListener("hashchange", () => {
        if (location.hash && location.hash.length > 1) {
          revealAllInTarget($(location.hash));
        }
        sweepReveals();
      });
    }
  }

  /* ---- 4. Pointer Spotlight Cards, Pill Buttons & Tilt Stages ---------- */
  if (finePointer) {
    window.addEventListener(
      "pointermove",
      (e) => {
        const target = e.target.closest?.(".card, .btn-primary");
        if (!target) return;
        const r = target.getBoundingClientRect();
        const x = e.clientX - r.left;
        const y = e.clientY - r.top;
        if (target.classList.contains("card")) {
          target.style.setProperty("--mx", `${x}px`);
          target.style.setProperty("--my", `${y}px`);
        } else {
          target.style.setProperty("--bx", `${x}px`);
          target.style.setProperty("--by", `${y}px`);
        }
      },
      { passive: true }
    );

    if (!reduceMotion) {
      $$("[data-tilt]").forEach((stage) => {
        stage.addEventListener("pointermove", (e) => {
          const r = stage.getBoundingClientRect();
          const nx = (e.clientX - r.left) / r.width - 0.5;
          const ny = (e.clientY - r.top) / r.height - 0.5;
          stage.style.setProperty("--ry", `${(nx * 3.2).toFixed(2)}deg`);
          stage.style.setProperty("--rx", `${(-ny * 2.6).toFixed(2)}deg`);
        });
        stage.addEventListener("pointerleave", () => {
          stage.style.setProperty("--ry", "0deg");
          stage.style.setProperty("--rx", "0deg");
        });
      });
    }
  }

  /* ---- 5. Hero Constellation Particle Field (canvas#field) ------------- */
  const cv = $("#field");
  const hero = $(".hero");
  if (cv && hero && !reduceMotion) {
    const ctx = cv.getContext("2d");
    let W = 0;
    let H = 0;
    let dpr = 1;
    let active = true;
    let mx = 0;
    let my = 0;
    const particles = [];

    const resizeCanvas = () => {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      W = cv.clientWidth;
      H = cv.clientHeight;
      cv.width = W * dpr;
      cv.height = H * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resizeCanvas();
    window.addEventListener("resize", resizeCanvas, { passive: true });

    const count = window.innerWidth < 700 ? 22 : 44;
    for (let i = 0; i < count; i++) {
      particles.push({
        a: Math.random() * Math.PI * 2,
        r: 0.32 + Math.random() * 0.78,
        s: (0.00005 + Math.random() * 0.00011) * (Math.random() < 0.5 ? -1 : 1),
        z: Math.random(),
      });
    }

    if (finePointer) {
      hero.addEventListener(
        "pointermove",
        (e) => {
          mx = e.clientX / window.innerWidth - 0.5;
          my = e.clientY / window.innerHeight - 0.5;
        },
        { passive: true }
      );
    }

    onView(hero, (vis) => { active = vis; }, { threshold: 0 });

    let last = performance.now();
    const renderField = (now) => {
      requestAnimationFrame(renderField);
      const dt = Math.min(50, now - last);
      last = now;
      if (!active || document.hidden) return;
      ctx.clearRect(0, 0, W, H);
      const cx = W * 0.54;
      const cy = H * 0.34;
      const rx = Math.max(W * 0.44, 360);
      const ry = rx * 0.38;
      const rot = -0.19;
      const cs = Math.cos(rot);
      const sn = Math.sin(rot);
      const pts = [];

      for (const p of particles) {
        p.a += p.s * dt;
        const x0 = Math.cos(p.a) * rx * p.r;
        const y0 = Math.sin(p.a) * ry * p.r;
        const x = cx + x0 * cs - y0 * sn + mx * 28 * (p.z + 0.3);
        const y = cy + x0 * sn + y0 * cs + my * 18 * (p.z + 0.3);
        pts.push([x, y, p.z]);
      }

      for (let i = 0; i < pts.length; i++) {
        for (let j = i + 1; j < pts.length; j++) {
          const dx = pts[i][0] - pts[j][0];
          const dy = pts[i][1] - pts[j][1];
          const dist2 = dx * dx + dy * dy;
          if (dist2 < 14000) {
            ctx.strokeStyle = `rgba(81,70,216,${(0.068 * (1 - dist2 / 14000)).toFixed(3)})`;
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(pts[i][0], pts[i][1]);
            ctx.lineTo(pts[j][0], pts[j][1]);
            ctx.stroke();
          }
        }
      }

      for (const [x, y, z] of pts) {
        ctx.fillStyle = `rgba(${z > 0.68 ? "81,70,216" : "22,21,27"},${(0.11 + z * 0.17).toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(x, y, 0.8 + z * 1.4, 0, Math.PI * 2);
        ctx.fill();
      }
    };
    requestAnimationFrame(renderField);
  }

  /* ---- 6. Interactive Experience Workbench (#heroWorkbench) ------------ */
  const heroWorkbench = $("#heroWorkbench");
  if (heroWorkbench && finePointer && !reduceMotion) {
    let raf = 0;
    heroWorkbench.addEventListener(
      "pointermove",
      (e) => {
        const r = heroWorkbench.getBoundingClientRect();
        const tx = clamp((e.clientX - (r.left + r.width / 2)) / r.width, -1, 1);
        const ty = clamp((e.clientY - (r.top + r.height / 2)) / r.height, -1, 1);
        if (!raf) {
          raf = requestAnimationFrame(() => {
            raf = 0;
            heroWorkbench.style.setProperty("--ry", `${(tx * 1.8).toFixed(2)}deg`);
            heroWorkbench.style.setProperty("--rx", `${(-ty * 1.4).toFixed(2)}deg`);
            heroWorkbench.style.setProperty("--gx", `${((tx + 1) * 50).toFixed(1)}%`);
            heroWorkbench.style.setProperty("--gy", `${((ty + 1) * 50).toFixed(1)}%`);
          });
        }
      },
      { passive: true }
    );
    heroWorkbench.addEventListener("pointerleave", () => {
      heroWorkbench.style.setProperty("--rx", "0deg");
      heroWorkbench.style.setProperty("--ry", "0deg");
    });
  }

  /* Daylight / Midnight Skin Toggle inside Workbench */
  const wbSkinToggle = $("#wbSkinToggle");
  const wbSkinLabel = $("#wbSkinLabel");
  wbSkinToggle?.addEventListener("click", () => {
    if (!heroWorkbench) return;
    const next = heroWorkbench.dataset.wbSkin === "dark" ? "light" : "dark";
    heroWorkbench.dataset.wbSkin = next;
    if (wbSkinLabel) wbSkinLabel.textContent = next === "dark" ? "浅色外观" : "深色外观";
  });

  const stageTabs = $$(".stage-tab");
  const stageScenes = $$(".wb-scene");
  const railBtns = $$("[data-rail-target]");
  const scopeBadge = $("#wbScopeBadge");
  const scopeTexts = [
    "项目协作 · owo-release",
    "Bot 私聊 · 接口顾问",
    "工作区模式 · 统一任务运行时",
  ];

  const activateStage = (idx, focusTab = false) => {
    stageTabs.forEach((t, i) => {
      const on = i === idx;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      if (on && focusTab) t.focus({ preventScroll: true });
    });
    stageScenes.forEach((s, i) => {
      s.hidden = i !== idx;
    });
    railBtns.forEach((b) => {
      const targetIdx = Number(b.dataset.railTarget);
      b.classList.toggle("is-active", idx === 2 ? targetIdx === 2 : targetIdx === 0);
    });
    if (scopeBadge && scopeTexts[idx]) scopeBadge.textContent = scopeTexts[idx];
  };

  stageTabs.forEach((tab, i) => {
    tab.addEventListener("click", () => activateStage(i, false));
    tab.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight") {
        e.preventDefault();
        activateStage((i + 1) % stageTabs.length, true);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        activateStage((i - 1 + stageTabs.length) % stageTabs.length, true);
      }
    });
  });

  railBtns.forEach((btn) => {
    btn.addEventListener("click", () => activateStage(Number(btn.dataset.railTarget), false));
  });

  /* Workbench Scene 0: Revision Diff & Apply/Reject Simulation */
  const revBtns = $$("[data-rev]");
  const heroRevMeta = $("#heroRevMeta");
  const heroReviewBox = $("#heroReviewBox");
  const heroReviewTitle = $("#heroReviewTitle");
  const heroReviewNote = $("#heroReviewNote");
  const heroDiffCode = $("#heroDiffCode");
  const heroDeliveryBadge = $("#heroDeliveryBadge");
  const heroApplyBtn = $("#heroApplyBtn");
  const heroRejectBtn = $("#heroRejectBtn");
  const heroDeliveryHint = $("#heroDeliveryHint");
  let deliveryDecided = false;

  const renderRevision = (rev) => {
    revBtns.forEach((b) => b.classList.toggle("is-active", b.dataset.rev === rev));
    if (rev === "1") {
      if (heroRevMeta) heroRevMeta.textContent = "版本 1（历史） · 2 个文件";
      heroReviewBox?.classList.add("is-rework");
      if (heroReviewTitle) heroReviewTitle.textContent = "评审要求修改 · 评审员";
      if (heroReviewNote) heroReviewNote.textContent = "第 14 行把实验阶段的输入法桥接写成了默认开启，请对照 capabilities.rs 修正后再送审。";
      if (heroDiffCode) {
        heroDiffCode.innerHTML =
          '<div class="diff-add">+ 新增输入法直连群聊默认开启</div>' +
          '<div class="diff-add">+ 新增 OwOBot 项目群聊与独立模型绑定</div>';
      }
      if (heroApplyBtn) heroApplyBtn.disabled = true;
    } else {
      if (heroRevMeta) heroRevMeta.textContent = "版本 2 · 2 个文件";
      heroReviewBox?.classList.remove("is-rework");
      if (heroReviewTitle) heroReviewTitle.textContent = "评审通过 · 评审员";
      if (heroReviewNote) heroReviewNote.textContent = "已核对 contracts/agent-ipc 变更，实验桥接项已明确标注边界，可安全落盘。";
      if (heroDiffCode) {
        heroDiffCode.innerHTML =
          '<div class="diff-del">- 输入法直连群聊已全量开放</div>' +
          '<div class="diff-add">+ 修复命名管道对端身份冒充校验 (IPC v3)</div>' +
          '<div class="diff-add">+ 新增 OwOBot 项目群聊、私聊与独立模型绑定</div>';
      }
      if (heroApplyBtn && !deliveryDecided) heroApplyBtn.disabled = false;
    }
  };

  revBtns.forEach((btn) => btn.addEventListener("click", () => renderRevision(btn.dataset.rev)));

  heroApplyBtn?.addEventListener("click", () => {
    deliveryDecided = true;
    if (heroDeliveryBadge) {
      heroDeliveryBadge.className = "badge badge--ok";
      heroDeliveryBadge.innerHTML = '<i aria-hidden="true"></i>已应用';
    }
    heroApplyBtn.innerHTML = "<span>已原子写入项目</span>";
    heroApplyBtn.disabled = true;
    if (heroRejectBtn) heroRejectBtn.innerHTML = "<span>重置演练</span>";
    if (heroDeliveryHint) {
      heroDeliveryHint.textContent = "✓ 已核对工作区基线 SHA-256 无冲突，版本 2 已原子写入并记入审计链。";
    }
  });

  heroRejectBtn?.addEventListener("click", () => {
    if (deliveryDecided) {
      deliveryDecided = false;
      if (heroDeliveryBadge) {
        heroDeliveryBadge.className = "badge badge--warn";
        heroDeliveryBadge.innerHTML = '<i aria-hidden="true"></i>待用户批准';
      }
      if (heroApplyBtn) {
        heroApplyBtn.innerHTML = "<span>批准并应用</span>";
        heroApplyBtn.disabled = false;
      }
      heroRejectBtn.innerHTML = "<span>拒绝</span>";
      if (heroDeliveryHint) {
        heroDeliveryHint.textContent = "状态已重置：可切换版本 1 / 版本 2 对照评审记录，或再次体验批准落盘。";
      }
      renderRevision("2");
      return;
    }
    deliveryDecided = true;
    if (heroDeliveryBadge) {
      heroDeliveryBadge.className = "badge badge--bad";
      heroDeliveryBadge.innerHTML = '<i aria-hidden="true"></i>已拒绝';
    }
    if (heroApplyBtn) heroApplyBtn.disabled = true;
    heroRejectBtn.innerHTML = "<span>重置演练</span>";
    if (heroDeliveryHint) {
      heroDeliveryHint.textContent = "已拒绝该版本：真实项目目录保持 0 字节改动，可在群内让组长重新安排修订。";
    }
  });

  /* Workbench Scene 2: Agent Permission Gate */
  const heroAgentAllow = $("#heroAgentAllow");
  const heroAgentDeny = $("#heroAgentDeny");
  const heroAgentBadge = $("#heroAgentBadge");
  const heroAgentStep3 = $("#heroAgentStep3");
  const heroAgentStepBadge = $("#heroAgentStepBadge");
  const heroAgentVerifyChip = $("#heroAgentVerifyChip");
  const heroAgentHint = $("#heroAgentHint");

  heroAgentAllow?.addEventListener("click", () => {
    if (heroAgentBadge) {
      heroAgentBadge.className = "badge badge--ok";
      heroAgentBadge.innerHTML = '<i aria-hidden="true"></i>Succeeded';
    }
    heroAgentStep3?.classList.remove("is-gate");
    if (heroAgentStepBadge) {
      heroAgentStepBadge.className = "badge badge--ok";
      heroAgentStepBadge.textContent = "已允许";
    }
    if (heroAgentVerifyChip) {
      heroAgentVerifyChip.className = "badge badge--ok";
      heroAgentVerifyChip.textContent = "验证通过";
    }
    heroAgentAllow.disabled = true;
    if (heroAgentHint) {
      heroAgentHint.textContent = "✓ 文件写入完成，且已通过 verification.rs 版式与非空断言校验，任务正式结项。";
    }
  });

  heroAgentDeny?.addEventListener("click", () => {
    if (heroAgentBadge) {
      heroAgentBadge.className = "badge badge--bad";
      heroAgentBadge.innerHTML = '<i aria-hidden="true"></i>Rejected';
    }
    if (heroAgentStepBadge) {
      heroAgentStepBadge.className = "badge badge--bad";
      heroAgentStepBadge.textContent = "已拒绝";
    }
    if (heroAgentAllow) heroAgentAllow.disabled = false;
    if (heroAgentHint) {
      heroAgentHint.textContent = "已拦截写入操作，工作区未发生任何文件变更；可再次点击「允许一次并验证」恢复演练。";
    }
  });

  /* ---- 7. Digital Employee Studio Configurator (#owobot) --------------- */
  const PERSONAS = {
    lead: {
      name: "组长 · 项目统筹负责人",
      duty: "理解任务与验收条件，查阅当前项目结构，按复杂度调用 owobot_delegate 分派成员并汇总结果。",
      style: "sky",
      styleLabel: "晴空",
      model: "Kimi K3.1 Pro（火山方舟）",
      modeTag: "支持群聊统筹 & 1v1 私聊",
      skill:
        "1. 先核对目标、约束与验收条件，仅在关键信息缺失时提问；\n" +
        "2. 简单任务指派单名组员，跨模块任务按职责拆分指派；\n" +
        "3. 涉及文件交付必须等待评审员独立核验后再向用户汇报。",
      knowledge:
        "已载入参考：《OwO 仓库模块边界说明.md》《发布验收清单模板.txt》\n" +
        "- 主仓库包含 agent-sdk / gateway / ime / contracts 四大独立构建边界；\n" +
        "- 交付文档须附上准确源码路径与验证依据。",
      tools: ["read_file", "list_dir", "search_files", "owobot_read_delivery", "owobot_delegate"],
    },
    worker: {
      name: "执行员 · 研发与改动专员",
      duty: "深度检索项目源码与符号定义，按组长拆解要求编写改动并提交完整暂存文件集。",
      style: "ember",
      styleLabel: "余烬",
      model: "DeepSeek V4.1（官方端点）",
      modeTag: "暂存版本提交 · 禁止直写原盘",
      skill:
        "1. 修改前使用 grep / find_symbol 核对上下游引用；\n" +
        "2. 调用 owobot_stage_delivery 提交完整 UTF-8 暂存文件集；\n" +
        "3. 若收到评审打回意见，基于最新 baseRevision 提交下一修订版。",
      knowledge:
        "已载入参考：《TypeScript 与 Rust 编码规范.md》\n" +
        "- 保持模块最小改动面，严禁混入无关格式化变更；\n" +
        "- 所有公开错误提示须使用清晰的中文状态说明。",
      tools: ["read_file", "list_dir", "search_files", "grep", "find_symbol", "owobot_read_delivery", "owobot_stage_delivery"],
    },
    reviewer: {
      name: "评审员 · 独立质量把关人",
      duty: "独立核对原始需求、工作区代码与暂存修订版本，调用 owobot_review_delivery 出具审查结论。",
      style: "grove",
      styleLabel: "松林",
      model: "Claude Sonnet（Anthropic 兼容）",
      modeTag: "强制与组长分离 · 严禁自产自审",
      skill:
        "1. 必须调用 owobot_read_delivery 读取确切修订号原文，不轻信口头摘要；\n" +
        "2. 逐项核对验收条件与安全红线，发现遗漏明确标记 approved: false；\n" +
        "3. 给出可直接落地的逐行修改建议。",
      knowledge:
        "已载入参考：《交付质量审查红线清单.md》《capabilities-maturity.txt》\n" +
        "- 严禁将 Beta / Experimental 实验特性包装为稳定上线能力；\n" +
        "- 核查配置变更是否向后兼容现有路由。",
      tools: ["read_file", "list_dir", "search_files", "grep", "owobot_read_delivery", "owobot_review_delivery"],
    },
    architect: {
      name: "契约架构师 · 自定义数字员工",
      duty: "专注核查跨语言 IPC 契约、权限策略与网关对端绑定实现，回答必附源码行号与出处。",
      style: "tide",
      styleLabel: "潮汐",
      model: "Qwen 2.5 Coder（本地 Ollama）",
      modeTag: "本地私有模型 · 适合 1v1 深度私聊",
      skill:
        "1. 核查协议问题时同步比对 contracts/ 与 Rust 实现结构体；\n" +
        "2. 输出结论按「协议定义 → 服务端校验 → 潜在边界」三段组织；\n" +
        "3. 纯内网代码审计全程使用本地 Ollama 模型不出境。",
      knowledge:
        "已载入参考：《agent-ipc-v3-schema.md》《expression-origin-capsule.txt》\n" +
        "- 命名管道 \\\\.\\pipe\\OwO.Agent.External.v1 强制校验对端进程身份；\n" +
        "- 配对令牌默认时效 1 小时，支持随时吊销。",
      tools: ["read_file", "list_dir", "search_files", "grep", "find_symbol", "owobot_read_delivery"],
    },
    writer: {
      name: "发布文档官 · 自定义数字员工",
      duty: "将工程提交与验证报告整理为结构清晰、术语统一的更新日志、README 与团队交接文档。",
      style: "bloom",
      styleLabel: "曙光",
      model: "DeepSeek V4.1（官方端点）",
      modeTag: "支持拉入任意专项群组",
      skill:
        "1. 严格对照仓库真实功能命名（如「任务中心」「产物与审批」「Bot 分组」）；\n" +
        "2. 剔除空洞形容词，用「输入 → 动作 → 交付物」说明每项能力；\n" +
        "3. 提交暂存文档前自查所有链接与命令可执行性。",
      knowledge:
        "已载入参考：《OwO 品牌术语词典.md》《文档排版规范.txt》\n" +
        "- 区分 OwO Agent 工作台能力与 OwOBot 群聊能力边界；\n" +
        "- 代码标识符、路径与命令统一使用等宽代码块标记。",
      tools: ["read_file", "list_dir", "search_files", "grep", "owobot_read_delivery", "owobot_stage_delivery"],
    },
  };

  const personaBtns = $$("[data-persona]");
  const swatchBtns = $$("[data-swatch]");
  const studioAvatar = $("#studioAvatar");
  const studioName = $("#studioName");
  const studioDuty = $("#studioDuty");
  const studioModeTag = $("#studioModeTag");
  const studioStyleName = $("#studioStyleName");
  const studioModelSelect = $("#studioModelSelect");
  const studioModelNote = $("#studioModelNote");
  const studioSkillText = $("#studioSkillText");
  const studioKnowledgeText = $("#studioKnowledgeText");
  const studioToolChips = $("#studioToolChips");

  const setSwatch = (styleId, labelText) => {
    if (studioAvatar) studioAvatar.dataset.style = styleId;
    if (studioStyleName) studioStyleName.textContent = `外观：${labelText}`;
    swatchBtns.forEach((b) => b.classList.toggle("is-active", b.dataset.swatch === styleId));
  };

  const updateModelNote = (val) => {
    if (!studioModelNote) return;
    studioModelNote.innerHTML = `当前绑定：<strong>${val}</strong> · 凭据经系统加密引用，随时可独立切换。`;
  };

  personaBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const data = PERSONAS[btn.dataset.persona];
      if (!data) return;
      personaBtns.forEach((b) => b.setAttribute("aria-selected", String(b === btn)));
      if (studioName) studioName.textContent = data.name;
      if (studioDuty) studioDuty.textContent = data.duty;
      if (studioModeTag) studioModeTag.textContent = data.modeTag;
      if (studioSkillText) studioSkillText.textContent = data.skill;
      if (studioKnowledgeText) studioKnowledgeText.textContent = data.knowledge;
      if (studioModelSelect) {
        studioModelSelect.value = data.model;
        updateModelNote(data.model);
      }
      setSwatch(data.style, data.styleLabel);
      if (studioToolChips) {
        studioToolChips.innerHTML =
          "<span>服务端每回合重建工具白名单：</span>" +
          data.tools.map((t) => `<code class="tool-chip">${t}</code>`).join("");
      }
    });
  });

  swatchBtns.forEach((btn) => {
    btn.addEventListener("click", () => setSwatch(btn.dataset.swatch, btn.dataset.swatchLabel || ""));
  });

  studioModelSelect?.addEventListener("change", () => updateModelNote(studioModelSelect.value));

  /* ---- 8. Scroll-Driven Choreography: Progress, Header, Rail, Sticky 5-Step, Apps & Trust */
  const progressBar = $("#scroll-progress");
  const siteHeader = $("#siteHeader");
  const rail = $(".rail");
  const railLinks = $$(".rail a");
  const sections = $$("[data-section]");
  const spyLinks = $$("[data-spy]");
  const spyTargets = spyLinks
    .map((a) => {
      const href = a.getAttribute("href");
      return href && href.startsWith("#") ? $(href) : null;
    })
    .filter(Boolean);

  const howTrack = $("#how-track");
  const howSteps = $$("#how-steps li");
  const howStepsList = $("#how-steps");
  const howPanels = $$(".panel", $("#how-stage") || document);
  const howIndex = $("#how-index");
  const howStage = $("#how-stage");
  const appsStage = $("#apps-stage");
  const trustWrap = $("#trust");
  const trustPanel = $("#trust-panel");

  let curHowStep = -1;
  const setHowStep = (idx) => {
    if (idx === curHowStep || !howSteps.length) return;
    curHowStep = idx;
    howSteps.forEach((li, k) => {
      li.classList.toggle("is-active", k === idx);
      li.classList.toggle("is-past", k < idx);
    });
    howPanels.forEach((p, k) => {
      p.classList.toggle("is-active", k === idx);
      p.classList.toggle("is-past", k < idx);
    });
    if (howIndex) howIndex.textContent = `0${idx + 1} / 05`;
    howStage?.style.setProperty("--sp", String((idx + 1) / 5));
  };

  const syncScrollChoreography = () => {
    const y = window.scrollY;
    const h = window.innerHeight || 800;
    const maxScroll = Math.max(1, root.scrollHeight - h);

    if (progressBar) progressBar.style.transform = `scaleX(${clamp(y / maxScroll)})`;
    siteHeader?.classList.toggle("is-stuck", y > 8);

    if (sections.length && rail) {
      let act = sections[0].id;
      for (const sec of sections) {
        if (sec.getBoundingClientRect().top <= h * 0.42) act = sec.id;
      }
      railLinks.forEach((a) => a.classList.toggle("is-active", a.dataset.rail === act));
      rail.classList.toggle("is-on", y > h * 0.45);
      rail.classList.toggle("on-dark", act === "trust");
    }

    if (spyTargets.length) {
      let activeSpy = "";
      for (const sec of spyTargets) {
        if (sec.getBoundingClientRect().top <= 110) activeSpy = sec.id;
      }
      const last = spyTargets[spyTargets.length - 1];
      if (activeSpy && last.id === activeSpy && last.getBoundingClientRect().bottom <= 140) {
        activeSpy = "";
      }
      spyLinks.forEach((a) => {
        if (activeSpy && a.dataset.spy === activeSpy) a.setAttribute("aria-current", "location");
        else a.removeAttribute("aria-current");
      });
    }

    if (window.innerWidth > 1020 && howTrack && howStepsList) {
      const r = howTrack.getBoundingClientRect();
      const p = clamp(-r.top / Math.max(1, r.height - h));
      howStepsList.style.setProperty("--hp", p.toFixed(3));
      setHowStep(Math.min(4, Math.floor(p * 5)));
    }

    if (appsStage) {
      const r = appsStage.getBoundingClientRect();
      appsStage.style.setProperty("--ad", (1 - clamp((h - r.top) / (h * 0.78))).toFixed(3));
    }

    if (trustWrap && trustPanel && window.innerWidth > 760) {
      const r = trustWrap.getBoundingClientRect();
      const p = clamp(1 - r.top / (h * 0.85));
      trustPanel.style.setProperty("--inset", `${(28 * (1 - p)).toFixed(1)}px`);
    }
  };

  let scrollQueued = false;
  window.addEventListener(
    "scroll",
    () => {
      if (!scrollQueued) {
        scrollQueued = true;
        requestAnimationFrame(() => {
          scrollQueued = false;
          syncScrollChoreography();
        });
      }
    },
    { passive: true }
  );
  window.addEventListener("resize", syncScrollChoreography, { passive: true });
  if (howSteps.length && curHowStep < 0) setHowStep(0);
  syncScrollChoreography();

  howSteps.forEach((li, i) => {
    li.querySelector("button")?.addEventListener("click", () => {
      if (!howTrack || window.innerWidth <= 1020) return;
      const r = howTrack.getBoundingClientRect();
      const top = window.scrollY + r.top + (r.height - window.innerHeight) * ((i + 0.5) / 5);
      window.scrollTo({ top, behavior: reduceMotion ? "auto" : "smooth" });
    });
  });

  /* ---- 9. Swimlane Cubic-Bezier Collaboration Threads (#collab) -------- */
  const collab = $("#collab");
  const laneGrid = $("#lane-grid");
  const threadsSvg = $("#threads");

  const drawSwimlaneThreads = () => {
    if (!laneGrid || !threadsSvg) return;
    const evs = $$(".ev", laneGrid);
    if (window.innerWidth <= 760) {
      threadsSvg.innerHTML = "";
      return;
    }
    threadsSvg.setAttribute("viewBox", `0 0 ${laneGrid.clientWidth} ${laneGrid.clientHeight}`);
    let markup = "";
    for (let i = 0; i < evs.length - 1; i++) {
      const a = evs[i];
      const b = evs[i + 1];
      const x1 = a.offsetLeft + a.offsetWidth;
      const y1 = a.offsetTop + a.offsetHeight / 2;
      const x2 = b.offsetLeft;
      const y2 = b.offsetTop + b.offsetHeight / 2;
      const dx = Math.max(16, (x2 - x1) / 2);
      markup +=
        `<path style="--i:${i}" pathLength="1" d="M${x1} ${y1} C${x1 + dx} ${y1} ${x2 - dx} ${y2} ${x2} ${y2}"/>` +
        `<circle style="--i:${i}" cx="${x2}" cy="${y2}" r="3.2"/>`;
    }
    threadsSvg.innerHTML = markup;
  };

  if (collab) {
    drawSwimlaneThreads();
    window.addEventListener("resize", drawSwimlaneThreads, { passive: true });
    window.addEventListener("load", drawSwimlaneThreads);
    if (reduceMotion) collab.classList.add("in-play");
    else onView(collab, (vis) => { if (vis) collab.classList.add("in-play"); }, { threshold: 0.3 });
  }

  /* ---- 10. Cross-App Bidirectional Hover Sync -------------------------- */
  const appCards = $$(".app-card[data-app]");
  const traceRows = $$(".trace li[data-app]");
  const highlightApp = (idx) => {
    appCards.forEach((c, k) => c.classList.toggle("hl", k === idx));
    traceRows.forEach((r, k) => r.classList.toggle("hl", k === idx));
  };
  [...appCards, ...traceRows].forEach((el) => {
    el.addEventListener("pointerenter", () => highlightApp(Number(el.dataset.app)));
    el.addEventListener("pointerleave", () => highlightApp(-1));
  });

  /* ---- 11. Sliding-Pill Workflow Switcher (#workflows) ----------------- */
  const flowTabs = $$(".flow-tabs [role=tab]");
  const flowInd = $(".ft-ind");
  const flowStage = $("#flow-stage");
  let userPickedFlow = false;
  let flowInView = false;

  const pickFlowTab = (idx, focus = false) => {
    if (!flowTabs.length || !flowStage) return;
    flowTabs.forEach((t, k) => {
      const on = k === idx;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
    });
    flowStage.dataset.focus = flowTabs[idx].dataset.focus || "reuse";
    flowStage.setAttribute("aria-labelledby", flowTabs[idx].id);
    if (flowInd) {
      flowInd.style.width = `${flowTabs[idx].offsetWidth}px`;
      flowInd.style.transform = `translateX(${flowTabs[idx].offsetLeft}px)`;
    }
    if (focus) flowTabs[idx].focus({ preventScroll: true });
  };

  if (flowTabs.length) {
    flowTabs.forEach((tab, i) => {
      tab.addEventListener("click", () => {
        userPickedFlow = true;
        pickFlowTab(i);
      });
      tab.addEventListener("keydown", (e) => {
        const dir = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
        if (dir) {
          e.preventDefault();
          userPickedFlow = true;
          pickFlowTab((i + dir + flowTabs.length) % flowTabs.length, true);
        }
      });
    });
    pickFlowTab(0);
    const resyncFlowTab = () => {
      const cur = flowTabs.findIndex((t) => t.getAttribute("aria-selected") === "true");
      pickFlowTab(Math.max(0, cur));
    };
    window.addEventListener("resize", resyncFlowTab, { passive: true });
    window.addEventListener("load", resyncFlowTab);
    document.fonts?.ready?.then(resyncFlowTab);
    onView(flowStage, (v) => { flowInView = v; });
    if (!reduceMotion) {
      setInterval(() => {
        if (flowInView && !userPickedFlow && !document.hidden) {
          const cur = flowTabs.findIndex((t) => t.getAttribute("aria-selected") === "true");
          pickFlowTab((cur + 1) % flowTabs.length);
        }
      }, 4200);
    }
  }

  /* ---- 12. Trust Trajectory Scrubber & Closing Logo Draw --------------- */
  const scrub = $("#scrub");
  const replayRows = $$("#replay li");
  let scrubTouched = false;

  const setReplay = (val) => {
    if (!scrub) return;
    replayRows.forEach((li, k) => {
      li.classList.toggle("past", k < val);
      li.classList.toggle("cur", k === val);
    });
    scrub.style.setProperty("--v", `${(val / 4) * 100}%`);
  };

  if (scrub) {
    setReplay(Number(scrub.value));
    scrub.addEventListener("input", () => {
      scrubTouched = true;
      setReplay(Number(scrub.value));
    });
    if (!reduceMotion) {
      let played = false;
      onView(
        scrub,
        (vis) => {
          if (vis && !played && !scrubTouched) {
            played = true;
            let step = 0;
            scrub.value = "0";
            setReplay(0);
            const iv = setInterval(() => {
              if (scrubTouched) {
                clearInterval(iv);
                return;
              }
              step++;
              scrub.value = String(step);
              setReplay(step);
              if (step >= 4) clearInterval(iv);
            }, 620);
          }
        },
        { threshold: 0.5 }
      );
    }
  }

  const finalLogo = $("#final-logo");
  if (finalLogo) {
    if (reduceMotion) finalLogo.classList.add("is-drawn");
    else onView(finalLogo, (vis) => { if (vis) finalLogo.classList.add("is-drawn"); }, { threshold: 0.45 });
  }

  /* ---- 13. Subpage Interactive Studios (agent.html & workflows.html) --- */
  const channelTabs = $$("[data-ctab]");
  const channelPanes = $$("[data-cpane]");
  channelTabs.forEach((tab, i) => {
    tab.addEventListener("click", () => {
      channelTabs.forEach((t, n) => t.setAttribute("aria-selected", String(n === i)));
      channelPanes.forEach((p, n) => { p.hidden = n !== i; });
    });
  });

  const SM_STATES = {
    working: {
      title: "待交付（working）",
      badge: "revision = 0",
      desc: "组长已通过 owobot_delegate 派发任务，右侧面板标题显示为「派单记录」，实时列出已接单的组员名称与派单编号前 8 位，等待组员提交首个暂存版本。",
      action: "查看接单进度，或随时中止当前执行回合。",
    },
    staged: {
      title: "待评审（staged）",
      badge: "等待 Reviewer",
      desc: "执行员已调用 owobot_stage_delivery 将完整 UTF-8 文件集写入 CAS 暂存区并生成新版本号，但尚未经过独立审查员核验，此时「批准并应用」保持锁定不开放。",
      action: "等待审查员出具独立结论，或直接点击「拒绝」终止该版本。",
    },
    changesRequested: {
      title: "需修改（changesRequested）",
      badge: "approved: false",
      desc: "审查员读取暂存版本后发现遗漏或越界问题，签发「评审要求修改」及具体改进意见；组长可继续指派执行员基于最新基线提交下一版修订。",
      action: "审阅打回意见，等待团队提交新修订版本，或点击「拒绝」。",
    },
    reviewed: {
      title: "待用户批准（reviewed）",
      badge: "approved: true",
      desc: "独立审查员核对通过并附上核验备注！右侧面板正式解锁「批准并应用」按钮，你可展开每个文件对照「修改前」与「提议内容」的精确差异。",
      action: "点击「批准并应用」原子落盘，或点击「拒绝」放弃改动。",
    },
    applying: {
      title: "应用中断（applying）",
      badge: "幂等恢复态",
      desc: "针对极端断电或请求中断设计的崩溃恢复态：配合客户端幂等键（idempotencyKey）记录写盘日志，恢复后按钮变为「继续应用」安全完成剩余落盘。",
      action: "点击「继续应用」无缝恢复同一已批准版本的落盘操作。",
    },
    applied: {
      title: "已应用（applied）",
      badge: "原子落盘完成",
      desc: "Rust 后端核实工作区涉及文件的当前哈希与暂存基线完全一致后，已完成原子写入，并将决策详情记入防篡改审计表（owobot_delivery_decision）。",
      action: "可随时通过「交付版本」下拉框回看历史修订记录。",
    },
    rejected: {
      title: "已拒绝（rejected）",
      badge: "工作区零改动",
      desc: "你已明确拒绝该暂存版本，本地真实项目目录保持原状不发生任何字节写入，历史暂存快照仍保留供复盘参考。",
      action: "在群聊中补充新要求，交由组长重新规划下一轮任务。",
    },
  };

  const smBtns = $$("[data-sm]");
  smBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const info = SM_STATES[btn.dataset.sm];
      if (!info) return;
      smBtns.forEach((b) => b.setAttribute("aria-selected", String(b === btn)));
      const t = $("#smTitleText");
      const c = $("#smCodeBadge");
      const d = $("#smDescText");
      const a = $("#smActionText");
      if (t) t.textContent = info.title;
      if (c) c.textContent = info.badge;
      if (d) d.textContent = info.desc;
      if (a) a.textContent = info.action;
    });
  });

  const WF_PRESETS = {
    release: {
      nodes: [
        { step: "STEP 01 · 采集", title: "读取提交与契约变更", desc: "扫描最近 Git 记录与 contracts 目录差异，汇总变更条目。", meta: "tools: git_log, read_file" },
        { step: "STEP 02 · 检查", title: "运行测试与边界预检", desc: "在受控终端执行定向校验脚本，收集退出码与输出证据。", meta: "tools: run_command" },
        { step: "STEP 03 · 产出", title: "更新发布说明草稿", desc: "仅允许在白名单目录写入结构化发布说明文档。", meta: "write_paths: docs/releases/**" },
        { step: "STEP 04 · 验收", title: "契约完整性断言", desc: "核对每条变更均附带真实文件路径，生成最终交付回执。", meta: "contract: release_manifest_v1" },
      ],
      json: {
        name: "版本发布核验流水线",
        expected_revision: 4,
        nodes: [
          { id: "collect", role: "collector", tools: ["git_log", "read_file"], write_paths: [] },
          { id: "verify_build", depends_on: ["collect"], role: "checker", tools: ["run_command"], write_paths: [] },
          { id: "draft_notes", depends_on: ["verify_build"], role: "writer", tools: ["whitelist_write_file"], write_paths: ["docs/releases/**"] },
          { id: "audit_gate", depends_on: ["draft_notes"], role: "verifier", deliverable_contract: "release_manifest_v1" },
        ],
      },
    },
    office: {
      nodes: [
        { step: "STEP 01 · 解析", title: "读取原始业务表格", desc: "使用 spreadsheets 技能加载本地 .xlsx / .csv 数据并检查缺失值。", meta: "skill: spreadsheets" },
        { step: "STEP 02 · 核算", title: "异常指标交叉核验", desc: "运行确定性统计脚本，标注超阈值记录与同比波动。", meta: "tools: run_command, read_file" },
        { step: "STEP 03 · 排版", title: "生成 Word 与汇总表", desc: "在受限输出目录生成带图表说明的 .docx 报告与复核表。", meta: "write_paths: output/reports/**" },
        { step: "STEP 04 · 预览", title: "版式渲染与数值断言", desc: "校验公式重算零错误并生成工作台本地预览回执。", meta: "verifier: artifact_assertions" },
      ],
      json: {
        name: "表格审计与报告生成流",
        expected_revision: 2,
        nodes: [
          { id: "load_sheet", role: "analyst", skills: ["spreadsheets"], write_paths: [] },
          { id: "check_anomalies", depends_on: ["load_sheet"], role: "auditor", tools: ["run_command"], write_paths: [] },
          { id: "render_docx", depends_on: ["check_anomalies"], role: "reporter", skills: ["documents"], write_paths: ["output/reports/**"] },
          { id: "verify_layout", depends_on: ["render_docx"], role: "verifier", deliverable_contract: "docx_non_empty_verified" },
        ],
      },
    },
    inspect: {
      nodes: [
        { step: "STEP 01 · 扫描", title: "工作区构建边界检查", desc: "只读遍历 Cargo.toml 与子工程配置，确认模块隔离约束。", meta: "tools: list_dir, read_file" },
        { step: "STEP 02 · 检索", title: "敏感配置与残留筛查", desc: "通过内置 rg 极速排查硬编码端点、废弃引用或死链接。", meta: "tools: grep, search_files" },
        { step: "STEP 03 · 汇总", title: "生成结构化巡检简报", desc: "按严重级别归类风险项并给出精确到文件行号的修复建议。", meta: "write_paths: .tmp/inspections/**" },
        { step: "STEP 04 · 归档", title: "推送至工作台任务中心", desc: "记录本次运行成功率统计，供后续一键重跑对比。", meta: "stats: /workflows/stats" },
      ],
      json: {
        name: "仓库依赖与边界检查流",
        expected_revision: 1,
        nodes: [
          { id: "scan_workspace", role: "inspector", tools: ["list_dir", "read_file"], write_paths: [] },
          { id: "grep_risks", depends_on: ["scan_workspace"], role: "scanner", tools: ["grep", "search_files"], write_paths: [] },
          { id: "write_report", depends_on: ["grep_risks"], role: "summarizer", tools: ["whitelist_write_file"], write_paths: [".tmp/inspections/**"] },
          { id: "publish_center", depends_on: ["write_report"], role: "notifier", deliverable_contract: "inspection_summary_v1" },
        ],
      },
    },
  };

  const wfPresetBtns = $$("[data-wf-preset]");
  const wfViewBtns = $$("[data-wf-view]");
  const wfNodesContainer = $("#wfNodesContainer");
  const wfVisualView = $("#wfVisualView");
  const wfJsonView = $("#wfJsonView");

  const renderWfPreset = (key) => {
    const preset = WF_PRESETS[key];
    if (!preset) return;
    if (wfNodesContainer) {
      wfNodesContainer.innerHTML = preset.nodes
        .map(
          (n) =>
            `<div class="wf-stage-node">` +
            `<small>${n.step}</small>` +
            `<strong>${n.title}</strong>` +
            `<p>${n.desc}</p>` +
            `<code>${n.meta}</code>` +
            `</div>`
        )
        .join("");
    }
    if (wfJsonView) wfJsonView.textContent = JSON.stringify(preset.json, null, 2);
  };

  if (wfPresetBtns.length) {
    renderWfPreset("release");
    wfPresetBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        wfPresetBtns.forEach((b) => b.setAttribute("aria-selected", String(b === btn)));
        renderWfPreset(btn.dataset.wfPreset);
      });
    });
  }

  wfViewBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const isJson = btn.dataset.wfView === "json";
      wfViewBtns.forEach((b) => b.setAttribute("aria-selected", String(b === btn)));
      if (wfVisualView) wfVisualView.hidden = isJson;
      if (wfJsonView) wfJsonView.hidden = !isJson;
    });
  });

  /* ---- 14. Smooth Anchor Scroll & Clone Copy --------------------------- */
  document.addEventListener("click", (e) => {
    const link = e.target.closest('a[href^="#"]');
    if (!link || e.defaultPrevented) return;
    const hash = link.getAttribute("href");
    if (!hash || hash === "#") return;
    const target = $(hash);
    if (!target) return;
    e.preventDefault();
    history.pushState(null, "", hash);
    revealAllInTarget(target);
    const top = target.id === "top" || target.id === "main"
      ? 0
      : target.getBoundingClientRect().top + window.scrollY - 74;
    window.scrollTo({ top, behavior: reduceMotion ? "auto" : "smooth" });
  });

  const copyBtn = $("#copyInstall");
  const copyLabel = $("#copyLabel");
  const cloneCmd = $("#cloneCmd");
  copyBtn?.addEventListener("click", async () => {
    const text = "git clone https://github.com/b0m0d/OwO.git";
    try {
      await navigator.clipboard.writeText(text);
      if (copyLabel) copyLabel.textContent = "已复制";
      setTimeout(() => { if (copyLabel) copyLabel.textContent = "复制"; }, 2000);
    } catch {
      if (cloneCmd) {
        const range = document.createRange();
        range.selectNodeContents(cloneCmd);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
      if (copyLabel) copyLabel.textContent = "已选中";
    }
  });
})();
