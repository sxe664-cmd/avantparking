import { simpleParser, type ParsedMail } from "mailparser";
import { SMTPServer } from "smtp-server";
import { vi } from "vitest";

export const smtpAccount = {
  address: "parking@example.com",
  senderName: "Hotel Parking",
  appPassword: "abcdefghijklmnop",
};

export async function startFakeSmtp() {
  const messages: ParsedMail[] = [];
  const authAttempts: string[] = [];
  const state = { rejectDelivery: false };
  const server = new SMTPServer({
    disabledCommands: ["STARTTLS"],
    allowInsecureAuth: true,
    onAuth(auth, _session, callback) {
      authAttempts.push(auth.username ?? "");
      if (auth.username === smtpAccount.address && auth.password === smtpAccount.appPassword) {
        callback(null, { user: auth.username });
      } else {
        callback(new Error("Synthetic SMTP authentication rejection"));
      }
    },
    onData(stream, _session, callback) {
      void simpleParser(stream).then((message) => {
        if (state.rejectDelivery) {
          callback(new Error("Synthetic SMTP delivery rejection"));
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
    state, messages, authAttempts,
    stop: () => new Promise<void>((resolve) => server.close(resolve)),
  };
}
