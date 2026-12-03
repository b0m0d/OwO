(function (root) {
  "use strict";

  function mount(panel, model) {
    const bridge = root.owo?.mobile;
    const $ = id => panel?.querySelector("#" + id);
    if (!panel) return { refresh() {} };
    const status = $("mobileStatus");
    const config = $("mobileWorkspace");
    const code = $("mobileCode");
    const confirm = $("mobileConfirm");
    const devices = $("mobileDevices");
    const keepAwake = $("mobileKeepAwake");
    const link = $("mobileLink");
    const qr = $("mobileQr");
    const share = $("mobileShare");
    const enable = $("mobileEnable");
    const disable = $("mobileDisable");
    const pick = $("mobilePick");
    const issue = $("mobileIssue");
    const allowed = $("mobileAllow");
    const denied = $("mobileDeny");
    const format = time => time ? new Date(time).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "尚未连接";
    let folder = "";
    let request = null;
    let busy = false;
    let generation = 0;

    function render(data) {
      if (!folder || data.online) folder = data.workspace || folder;
      config.textContent = folder || "未选择";
      config.title = folder;
      status.textContent = data.error || (data.online
        ? data.awake ? "已开启 · 插电保持唤醒" : "已开启 · 关窗后可在托盘运行"
        : data.enabled ? "暂不可用" : "已关闭");
      const native = $("mobileNativeStatus");
      if (native) native.textContent = data.nativeOnline
        ? "用同一个 OwO 账号登录 App，即可找到此电脑。首次连接在这里确认。"
        : data.online ? "原生 App 的设备发现服务暂未连接。"
          : "开启手机控制后，用同一个 OwO 账号在 App 中查找此电脑。";
      keepAwake.checked = data.keepAwake === true;
      enable.hidden = data.online;
      disable.hidden = !data.enabled;
      pick.disabled = data.online;
      share.hidden = !data.online;
      if (data.online) {
        link.textContent = data.link;
        if (qr.getAttribute("src") !== data.qr) qr.src = data.qr;
      }
      code.hidden = !data.pairing;
      code.textContent = data.pairing ? data.pairing.code + " · " + Math.max(0, Math.ceil((data.pairing.expiresAt - Date.now()) / 1000)) + " 秒有效" : "";
      request = data.pending?.id ?? null;
      confirm.hidden = !request;
      if (request) $("mobilePendingDevice").textContent = data.pending.name + " 请求访问 " + folder;
      devices.replaceChildren();
      for (const device of data.devices ?? []) {
        const item = document.createElement("div");
        item.className = "settings-row";
        const detail = document.createElement("div");
        detail.className = "settings-row-label";
        const title = document.createElement("strong");
        title.textContent = device.name;
        const connection = document.createElement("span");
        connection.textContent = "最近连接 · " + format(device.lastSeen);
        const remove = document.createElement("button");
        remove.type = "button";
        remove.textContent = "撤销";
        remove.setAttribute("aria-label", "撤销 " + device.name);
        remove.onclick = () => act(() => bridge.revoke(device.id));
        detail.append(title, connection);
        item.append(detail, remove);
        devices.append(item);
      }
    }

    async function refresh() {
      if (!bridge) { status.textContent = "请在 Windows 桌面端打开"; return; }
      if (busy) return;
      const current = generation;
      try {
        const next = await bridge.status();
        if (current === generation) render(next);
      } catch {
        if (current === generation) status.textContent = "无法读取手机控制状态";
      }
    }

    async function act(run) {
      if (!bridge || busy) return;
      busy = true;
      generation++;
      for (const button of [enable, disable, issue, allowed, denied]) button.disabled = true;
      $("mobileError").textContent = "";
      try {
        const next = await run();
        if (next) render(next);
      } catch (error) {
        $("mobileError").textContent = String(error.message || "操作失败").replace(/^.*Error: /, "");
      } finally {
        busy = false;
        for (const button of [enable, disable, issue, allowed, denied]) button.disabled = false;
      }
    }

    pick.onclick = () => void act(async () => {
      const chosen = await bridge.pick();
      if (chosen) { folder = chosen; config.textContent = folder; config.title = folder; }
    });
    enable.onclick = () => void act(() => {
      const selected = model();
      return bridge.enable({ folder, model: selected?.id, connection: selected?.connection, keepAwake: keepAwake.checked });
    });
    disable.onclick = () => void act(() => bridge.disable());
    keepAwake.onchange = () => void act(() => bridge.setPower(keepAwake.checked));
    issue.onclick = () => void act(() => bridge.issue());
    allowed.onclick = () => void act(() => bridge.review(request, true));
    denied.onclick = () => void act(() => bridge.review(request, false));
    $("mobileCopy").onclick = async () => {
      try { await navigator.clipboard.writeText(link.textContent); $("mobileError").textContent = "链接已复制"; }
      catch { $("mobileError").textContent = "可选中链接手动复制"; }
    };
    if (!bridge) for (const element of panel.querySelectorAll("button,input")) element.disabled = true;
    setInterval(() => {
      if (!panel.hidden && panel.getClientRects().length) void refresh();
    }, 1400);
    return { refresh };
  }

  root.OwoMobileSettings = { mount };
})(window);
