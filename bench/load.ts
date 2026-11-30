import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { mkdir, writeFile } from "node:fs/promises";
import { build } from "../server/app.ts";

const mockProfile =
  process.env.LOAD_PROFILE === "intermittent"
    ? { seed: 4318, baseMs: 35, jitterMs: 60, readErrorRate: 0.02 }
    : undefined;
const { app, db } = await build({ mockProfile });
const origin = await app.listen({ port: 0, host: "127.0.0.1" });
const sizes = (process.env.LOAD_SIZES ?? "1,25,100,500,1000")
  .split(",")
  .map(Number);
const cadence = Number(process.env.CADENCE_MS ?? 20000);
const rounds = 2;
const levelResults = [];
const percentile = (a: number[], p: number) =>
  a.slice().sort((x, y) => x - y)[Math.ceil(a.length * p) - 1] ?? null;
try {
  for (const size of sizes) {
    const cookies: string[] = [];
    for (let offset = 0; offset < size; offset += 15) {
      const created = await Promise.all(
        Array.from({ length: Math.min(15, size - offset) }, async () => {
          const res = await fetch(origin + "/api/demo/session", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ persona: "asha" }),
          });
          if (!res.ok) throw Error("Session creation " + res.status);
          await res.text();
          return res.headers.get("set-cookie")!.split(";")[0];
        }),
      );
      cookies.push(...created);
    }
    let errors = 0,
      inFlight = 0,
      peak = 0,
      queuePeak = 0;
    const durations: number[] = [],
      checkouts: number[] = [];
    const loop = monitorEventLoopDelay();
    loop.enable();
    const start = performance.now();
    const prompts = [
      "Why did my EMI change?",
      "Prepay 20000",
      "Show failed payments",
    ];
    await Promise.all(
      Array.from(
        { length: size * rounds },
        (_, i) =>
          new Promise<void>((resolve) =>
            setTimeout(
              async () => {
                const sent = performance.now();
                inFlight++;
                peak = Math.max(peak, inFlight);
                queuePeak = Math.max(queuePeak, db.pool.waitingCount);
                try {
                  const res = await fetch(origin + "/api/turns", {
                    method: "POST",
                    headers: {
                      cookie: cookies[i % size],
                      "content-type": "application/json",
                    },
                    body: JSON.stringify({ text: prompts[i % 3] }),
                  });
                  const result = await res.json();
                  if (!res.ok || !result.sources?.length) errors++;
                  else durations.push(performance.now() - sent);
                } catch {
                  errors++;
                } finally {
                  inFlight--;
                  resolve();
                }
              },
              Math.max(0, start + (i * cadence) / size - performance.now()),
            ),
          ),
      ),
    );
    const elapsed = performance.now() - start;
    loop.disable();
    for (const cookie of cookies.slice(0, 25)) {
      const traces = await (
        await fetch(origin + "/api/traces", { headers: { cookie } })
      ).json();
      for (const t of traces)
        for (const s of t.spans)
          if (s.operation === "db.checkout") checkouts.push(s.ms);
    }
    const row = {
      sessions: size,
      offered: size * rounds,
      completed: durations.length,
      errors,
      elapsedMs: Math.round(elapsed),
      cadenceMs: cadence,
      offeredRps: (size * 1000) / cadence,
      completedRps: +(
        durations.length /
        (Math.max(elapsed, cadence * rounds) / 1000)
      ).toFixed(2),
      p50Ms: percentile(durations, 0.5),
      p95Ms: percentile(durations, 0.95),
      p99Ms: percentile(durations, 0.99),
      peakInFlight: peak,
      peakPoolQueueSample: queuePeak,
      p95CheckoutMs: percentile(checkouts, 0.95),
      loopDelayP95Ms: loop.percentile(95) / 1e6,
    };
    levelResults.push(row);
    console.log(row);
    const dir = process.env.BENCH_OUTPUT_DIR ?? "docs/performance";
    await mkdir(dir, { recursive: true });
    const file = mockProfile ? "intermittent" : "backend";
    await writeFile(
      dir + "/" + file + ".json",
      JSON.stringify(
        {
          node: process.version,
          postgres: (await db.query("SHOW server_version")).rows[0]
            .server_version,
          poolLimit: 10,
          provider:
            "deterministic local intent replay, zero artificial model delay",
          mockProfile,
          rounds,
          results: levelResults,
        },
        null,
        2,
      ) + "\n",
    );
  }
} finally {
  await app.close();
}
