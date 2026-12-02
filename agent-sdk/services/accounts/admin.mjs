import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { AccountStore, normalizeEmail } from "./store.mjs";

const email = normalizeEmail(process.argv[2]);
const database = process.env.OWO_ACCOUNT_DB;
if (!email || !database || !stdin.isTTY || !stdout.isTTY) {
  console.error("在交互式终端设置 OWO_ACCOUNT_DB 后运行 node admin.mjs 用户邮箱");
  process.exit(1);
}

process.umask(0o077);
const hidden = new Writable({ write(_chunk, _encoding, done) { done(); } });
const reader = createInterface({ input: stdin, output: hidden, terminal: true });
reader.once("SIGINT", () => { reader.close(); stdout.write("\n"); process.exit(130); });
async function password(prompt) {
  stdout.write(prompt);
  const answer = await reader.question("");
  stdout.write("\n");
  return answer;
}

let store;
try {
  const entered = await password("设置密码（15–128 字符） ");
  if (entered !== await password("再次输入密码 ")) throw new Error("两次输入的密码不一致");
  store = new AccountStore(database);
  await store.setAccount(email, entered);
  console.log("账号已保存。该账号的旧登录会话已撤销。");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  reader.close();
  store?.close();
}
