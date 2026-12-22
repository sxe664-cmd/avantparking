import { simpleParser, type ParsedMail } from "mailparser";
import { SMTPServer } from "smtp-server";
import { vi } from "vitest";
import { fakeMail } from "../e2e/local-stack";

export const smtpAccount = {
  login: fakeMail.login,
  address: fakeMail.address,
  smtpKey: fakeMail.key,
};

export async function startFakeSmtp() {
  const messages: ParsedMail[] = [];
  const authAttempts: string[] = [];
  const state = { deliveryError: "", rejectSender: false };
  const server = new SMTPServer({
    disabledCommands: ["STARTTLS"],
    allowInsecureAuth: true,
    onAuth(auth, _session, callback) {
      authAttempts.push(auth.username ?? "");
      if (auth.username === smtpAccount.login && auth.password === smtpAccount.smtpKey) {
        callback(null, { user: auth.username });
      } else {
        callback(new Error("Synthetic SMTP authentication rejection"));
      }
    },
    onMailFrom(_address, _session, callback) {
      if (state.rejectSender) callback(Object.assign(new Error("Sender not verified"), { responseCode: 553 }));
      else callback();
    },
    onData(stream, _session, callback) {
      void simpleParser(stream).then((message) => {
        if (state.deliveryError) {
          callback(new Error(state.deliveryError));
        } else {
          messages.push(message);
          callback(null);
        }
      }, callback);
    },
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.server.address();
  if (!address || typeof address === "string") throw new Error("Fake SMTP server has no TCP port.");
  vi.stubEnv("SMTP_HOST", "127.0.0.1");
  vi.stubEnv("SMTP_PORT", String(address.port));
  vi.stubEnv("SMTP_LOGIN", smtpAccount.login);
  vi.stubEnv("SMTP_KEY", smtpAccount.smtpKey);
  vi.stubEnv("MAIL_FROM", smtpAccount.address);
  vi.stubEnv("MAIL_SECRET_KEY", "synthetic mail encryption key for tests");
  return {
    state, messages, authAttempts,
    stop: () => new Promise<void>((resolve) => server.close(resolve)),
  };
}
