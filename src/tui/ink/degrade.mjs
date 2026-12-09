import { degradeNote } from "./app.mjs";

export async function attemptInteractive(opts) {
  const app = await opts.createApp();
  if (app.mode === "plain") {
    return { settledOn: "plain", degrade: app.degrade ?? degradeNote(app.degrade?.reason ?? "ink-unavailable"), app };
  }
  return { settledOn: "interactive", degrade: null, app };
}