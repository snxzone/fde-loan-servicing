import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { build } from "../server/app.ts";
import type { Fault } from "../server/enterprise.ts";

const { app, enterprise, db } = await build();
const origin = await app.listen({ port: 0, host: "127.0.0.1" });
const available: Fault[] = [
  "crm-offline",
  "missing-event",
  "loans-timeout",
  "slow-payment",
  "policy-offline",
  "case-ack-lost",
  "escalation-ack-lost",
];
const flag = process.argv.indexOf("--scenario");
const selected = flag < 0 ? available : [process.argv[flag + 1] as Fault];
const reports = [];
try {
  for (const scenario of selected) {
    assert.ok(available.includes(scenario), "Unknown scenario");
    const request = (path: string, cookie?: string, body?: object) =>
      fetch(origin + path, {
        method: body ? "POST" : "GET",
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    if (scenario === "crm-offline") enterprise.faults.set("login", scenario);
    const login = await request("/api/demo/session", undefined, {
      persona: "asha",
    });
    if (scenario === "crm-offline") {
      assert.equal(login.status, 503);
      enterprise.faults.delete("login");
      reports.push({ scenario, http: login.status });
      continue;
    }
    const { id } = await login.json(),
      cookie = login.headers.get("set-cookie")!.split(";")[0];
    const turn = (text: string) => request("/api/turns", cookie, { text });
    enterprise.faults.set(id, scenario);
    let outcome = "";
    if (scenario === "missing-event") {
      const r = await (await turn("Why did EMI change?")).json();
      assert.match(r.text, /needs verification/);
      outcome = "Amounts available, cause withheld";
    }
    if (scenario === "loans-timeout" || scenario === "policy-offline") {
      assert.equal((await turn("Prepay 20000")).status, 503);
      outcome = "Unverified quote withheld";
    }
    if (scenario === "slow-payment") {
      const slow = turn("Show failed payments");
      await new Promise((r) => setTimeout(r, 100));
      assert.equal((await turn("EMI")).status, 200);
      assert.equal((await slow).status, 409);
      outcome = "Previous lookup superseded";
    }
    if (scenario === "case-ack-lost") {
      const p = await (await turn("Dispute PAY-804")).json();
      const first = await (
        await request("/api/actions/" + p.action + "/confirm", cookie, {})
      ).json();
      const retry = await (
        await request("/api/actions/" + p.action + "/confirm", cookie, {})
      ).json();
      assert.ok(first.receipt);
      assert.equal(first.receipt, retry.receipt);
      assert.equal(
        (
          await db.query(
            "SELECT count(*)::int n FROM case_audit a JOIN service_case c ON c.id=a.case_id WHERE c.request_key=$1",
            [p.action],
          )
        ).rows[0].n,
        1,
      );
      outcome = "Recovered original receipt, one case and audit entry";
    }
    if (scenario === "escalation-ack-lost") {
      const draft = await (await turn("Dispute PAY-804")).json();
      const filed = await (await request("/api/actions/" + draft.action + "/confirm", cookie, {})).json();
      const review = await (await turn("Escalate my dispute")).json();
      assert.equal(review.actionKind, "escalation");
      const recovered = await (await turn("I confirm")).json();
      assert.equal(recovered.receipt, filed.receipt);
      assert.match(recovered.text, /Escalated/);
      const repeated = await (await turn("I confirm")).json();
      assert.equal(repeated.title, "Already escalated");
      const events = await db.query("SELECT channel FROM crm_history WHERE id=$1", ["escalated:" + filed.receipt]);
      assert.deepEqual(events.rows, [{channel: "Text"}]);
      outcome = "Verified the saved escalation after a timeout. Retrying kept one case and one escalation entry.";
    }
    const traces = await (await request("/api/traces", cookie)).json();
    reports.push({ scenario, outcome, traces });
    enterprise.faults.delete(id);
  }
  const dir = process.env.BENCH_OUTPUT_DIR ?? "docs/performance";
  await mkdir(dir, { recursive: true });
  await writeFile(
    dir + "/faults" + (flag < 0 ? "" : "-" + selected[0]) + ".json",
    JSON.stringify(reports, null, 2) + "\n",
  );
  console.log(reports.map((r) => r.scenario + " passed").join("\n"));
} finally {
  await app.close();
}
