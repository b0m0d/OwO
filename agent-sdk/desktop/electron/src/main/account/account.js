"use strict";

const statusLine = document.getElementById("login-status");
const login = document.getElementById("login");
const retry = document.getElementById("retry");
const account = window.owo.account;

const copy = {
  checking: "正在检查登录状态…",
  signed_out: "使用 OwO 账号登录后进入桌面工作台。",
  waiting: "请在系统浏览器中完成登录，登录后会回到此窗口。",
  verifying: "正在验证登录…",
  signed_in: "登录成功，正在打开工作台…",
  unavailable: "暂时无法连接 OwO 登录服务，请重试。",
  storage_error: "无法使用系统加密存储。请检查当前 Windows 用户环境后重试。",
  browser_error: "无法打开系统浏览器。请确认默认浏览器后重试。",
  invalid_callback: "登录链接已过期或与此客户端不匹配，请重新发起登录。",
};

function render({ phase }) {
  statusLine.textContent = copy[phase] || copy.signed_out;
  login.disabled = ["checking", "verifying", "signed_in"].includes(phase);
  retry.hidden = phase !== "unavailable" && phase !== "storage_error";
}

login.addEventListener("click", () => { login.disabled = true; void account.login(); });
retry.addEventListener("click", () => { retry.hidden = true; void account.resume(); });
account.onStatus(render);
void account.status().then(render);
