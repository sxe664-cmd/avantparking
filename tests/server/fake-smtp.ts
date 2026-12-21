import { simpleParser, type ParsedMail } from "mailparser";
import { SMTPServer } from "smtp-server";
import { vi } from "vitest";
import { fakeMail } from "../e2e/local-stack";

export const smtpAccount = {
  login: fakeMail.login,
  address: "parking@example.com",
  senderName: "Hotel Parking",
  smtpKey: fakeMail.key,
};

export async function startFakeSmtp() {
  const messages: ParsedMail[] = [];
  const authAttempts: string[] = [];
  const state = { deliveryError: "", rejectSender: false };
  const accounts = new Map<string, string>([[smtpAccount.login, smtpAccount.smtpKey]]);
  const server = new SMTPServer({
    disabledCommands: ["STARTTLS"],
    allowInsecureAuth: true,
    onAuth(auth, _session, callback) {
      authAttempts.push(auth.username ?? "");
      if (accounts.get(auth.username ?? "") === auth.password) {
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
  vi.stubEnv("MAIL_SECRET_KEY", "synthetic mail encryption key for tests");
  return {
    state, messages, authAttempts, accounts,
    stop: () => new Promise<void>((resolve) => server.close(resolve)),
  };
}
