import { normalizeEmail } from "./store.mjs";

export async function registrationFromEnv(env) {
  if (env.OWO_ACCOUNT_REGISTRATION !== "1") return null;
  const {
    OWO_ACCOUNT_SMTP_HOST: host,
    OWO_ACCOUNT_SMTP_PORT: portValue = "465",
    OWO_ACCOUNT_SMTP_USER: user,
    OWO_ACCOUNT_SMTP_PASSWORD: pass,
    OWO_ACCOUNT_SMTP_FROM: fromValue = user,
    OWO_ACCOUNT_REGISTRATION_KEY: keyValue,
  } = env;
  const port = Number(portValue);
  const from = normalizeEmail(fromValue);
  if (!host || !user || !pass || !from || ![465, 587].includes(port) || !/^[a-f0-9]{64}$/i.test(keyValue || "")) {
    throw new Error("OwO 注册需要完整的 SMTP 配置和 64 位十六进制 OWO_ACCOUNT_REGISTRATION_KEY");
  }
  const { default: nodemailer } = await import("nodemailer");
  const transport = nodemailer.createTransport({
    host, port, secure: port === 465, requireTLS: port === 587, auth: { user, pass },
    connectionTimeout: 5_000, greetingTimeout: 5_000, socketTimeout: 8_000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  return {
    key: Buffer.from(keyValue, "hex"),
    sendCode: (email, code) => transport.sendMail({
      from: { name: "OwO Agent", address: from },
      to: { name: "", address: email },
      envelope: { from, to: [email] },
      subject: "OwO 注册验证码",
      text: "你的 OwO 注册验证码是 " + code + "。验证码 10 分钟内有效。若此请求由他人发起，请忽略本邮件。",
    }),
  };
}
