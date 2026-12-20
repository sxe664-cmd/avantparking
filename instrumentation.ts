import type { Instrumentation } from "next";

export const onRequestError: Instrumentation.onRequestError = async (error) => {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { reportIncident } = await import("./lib/server/incidents");
    await reportIncident({ kind: "unexpected_request_error", error });
  }
};
