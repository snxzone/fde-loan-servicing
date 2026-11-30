import { build } from "./app.ts";
const { app } = await build({
  apiKey: process.env.OPENAI_API_KEY,
  requestLogs: true,
});
const address = await app.listen({
  port: Number(process.env.PORT ?? 4318),
  host: process.env.HOST ?? "127.0.0.1",
});
console.log("Loan servicing at " + address);
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => void app.close());
