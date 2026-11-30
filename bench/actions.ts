import assert from "node:assert/strict";
import { writeFile, mkdir } from "node:fs/promises";
import { build } from "../server/app.ts";
const { app, db, enterprise } = await build();
const origin = await app.listen({ host: "127.0.0.1", port: 0 });
async function post(path: string, body: object, cookie = "") {
  const res = await fetch(origin + path, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw Error(path + " returned " + res.status);
  return {
    body: await res.json(),
    cookie: res.headers.get("set-cookie")?.split(";")[0],
  };
}
try {
  const samples = [];
  for (let i = 0; i < 24; i++) {
    const login = await post("/api/demo/session", { persona: "asha" });
    const cookie = login.cookie!;
    const product = i % 2 ? "card" : "loan";
    const action = (
      await post(
        "/api/turns",
        {
          text: product === "card" ? "Dispute card charge" : "Dispute PAY-804",
        },
        cookie,
      )
    ).body.action;
    assert.ok(action);
    samples.push({ action, cookie, product, session: login.body.id });
  }
  const outcomes = await Promise.all(
    samples.map(async (s) => {
      const start = performance.now();
      const receipt = (
        await post("/api/actions/" + s.action + "/confirm", {}, s.cookie)
      ).body.receipt;
      assert.ok(receipt);
      return { product: s.product, receipt, ms: performance.now() - start };
    }),
  );
  assert.equal(new Set(outcomes.map((x) => x.receipt)).size, 24);
  const stored = await db.query(
    "SELECT count(*)::int n FROM case_audit WHERE case_id=ANY($1::uuid[])",
    [outcomes.map((x) => x.receipt)],
  );
  assert.equal(stored.rows[0].n, 24);
  const cookie = samples[0].cookie;
  const scenarios = [];
  for (const label of ["cold", "warm"]) {
    const q = await post("/api/turns", { text: "Prepay 20000" }, cookie);
    assert.match(q.body.text, /5,083.08/);
    const traces = await (
      await fetch(origin + "/api/traces", { headers: { cookie } })
    ).json();
    const spans = traces.at(-1).spans as { operation: string; ms: number }[];
    const calls = spans.filter((x) => x.operation === "policy.http").length;
    assert.equal(calls, label === "cold" ? 2 : 1);
    scenarios.push({
      cache: label,
      policyCalls: calls,
      totalMs: spans.at(-1)?.ms,
    });
  }
  const sorted = outcomes.map((x) => x.ms).sort((a, b) => a - b);
  const dir = process.env.BENCH_OUTPUT_DIR ?? "docs/performance";
  await mkdir(dir, { recursive: true });
  await writeFile(
    dir + "/actions.json",
    JSON.stringify(
      {
        concurrentDistinctConfirmations: 24,
        loanCases: 12,
        cardCases: 12,
        caseAudits: 24,
        errors: 0,
        p50Ms: sorted[11],
        p95Ms: sorted[22],
        cache: scenarios,
      },
      null,
      2,
    ) + "\n",
  );
  console.log(
    "24 distinct receipts and audit records. Cold and warm policy call counts verified.",
  );
} finally {
  await app.close();
}
