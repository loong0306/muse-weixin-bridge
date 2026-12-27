import fs from "node:fs";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import QRCode from "qrcode";
import { WeixinClient, DEFAULT_BASE_URL } from "./client.mjs";
import { BridgeError, checkResponse, diagnostic } from "./errors.mjs";
import { atomicWrite, file, locked, setAccount, validateAccount } from "./state.mjs";
import { runtime } from "./runtime.mjs";

async function askPin() {
  if (!process.stdin.isTTY) throw new BridgeError("本次绑定需要 PIN，请在本地交互终端运行 login");
  const output = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  const controller = new AbortController();
  rl.on("SIGINT", () => controller.abort());
  try {
    process.stderr.write("请输入手机显示的 PIN 数字：");
    const pin = (await rl.question("", { signal: controller.signal })).trim();
    if (!/^\d+$/.test(pin)) throw new BridgeError("PIN 必须为数字");
    return pin;
  } finally {
    rl.close();
    process.stderr.write("\n");
  }
}

export async function login(old) {
  const qrFile = file("login-qr.png");
  const removeQR = () => fs.rmSync(qrFile, { force: true });
  const cancel = () => { removeQR(); process.exit(130); };
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      let client = new WeixinClient();
      const qr = checkResponse("fetchQRCode", await client.fetchQRCode({
        localTokenList: old ? [old.botToken] : [],
      }));
      if (!qr.qrcode || !qr.qrcode_img_content) throw new BridgeError("获取二维码失败");
      atomicWrite(qrFile, await QRCode.toBuffer(qr.qrcode_img_content, { width: 640, margin: 2 }));
      console.log("请用微信扫码确认，二维码文件 " + qrFile);
      let verifyCode;
      let scanned = false;
      const deadline = Date.now() + 5 * 60_000;
      while (Date.now() < deadline) {
        let result;
        try {
          result = await client.pollQRStatus(qr.qrcode, verifyCode);
        } catch (e) {
          console.error("扫码状态查询失败，" + diagnostic(e));
          await delay(1000);
          continue;
        }
        const status = String(result.status ?? "");
        if (status.includes("need_verifycode")) {
          verifyCode = await askPin();
          continue;
        }
        verifyCode = undefined;
        if (status === "wait") continue;
        if (status === "scaned") {
          if (!scanned) console.log("已扫码，等待手机确认");
          scanned = true;
          continue;
        }
        if (status === "scaned_but_redirect" && result.redirect_host) {
          client = new WeixinClient({ baseUrl: "https://" + result.redirect_host });
          continue;
        }
        if (status === "binded_redirect") {
          if (!old) throw new BridgeError("Bot 已绑定，但本机无凭证，请检查微信端绑定");
          console.log("Bot 已绑定，未签发新凭证，保留原账号");
          return;
        }
        if (status === "expired" || status === "verify_code_blocked") break;
        if (status === "confirmed") {
          const next = validateAccount({
            botToken: result.bot_token, ilinkBotId: result.ilink_bot_id, ilinkUserId: result.ilink_user_id,
            baseUrl: result.baseurl || DEFAULT_BASE_URL, loginAt: new Date().toISOString(),
          });
          new WeixinClient({ baseUrl: next.baseUrl }); // validate before replacing credentials
          await locked(() => {
            const current = runtime();
            if (current.role !== "login" || current.pid !== process.pid) throw new BridgeError("登录进程已失效");
            setAccount(next);
          });
          console.log("登录成功，凭证已保存。运行 start 启动队列监听");
          return;
        }
        await delay(1000);
      }
      removeQR();
    }
    throw new BridgeError("二维码多次过期或验证失败，请稍后再试");
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    removeQR();
  }
}
