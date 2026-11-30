import assert from "node:assert/strict";
import test from "node:test";
import { answerAccountReads } from "../server/account-answers.ts";
import { interpret } from "../server/intent.ts";

test("the reported loan question never waits for a configured but unavailable model", async (t) => {
  const model = t.mock.method(globalThis, "fetch", async () => { throw Error("Classifier offline"); });
  for (const fastRead of [false, true]) {
    const route = await interpret(", can you tell me my loan", {}, "test", fastRead);
    assert.equal(route.intent, "loan_overview");
    assert.equal(route.reads?.[0]?.kind, "loan_overview");
  }
  assert.equal(model.mock.callCount(), 0);
});

test("the model can select a sourced loan overview for an unfamiliar paraphrase", async (t) => {
  const question = "Could you walk me through what I borrowed?";
  const model = t.mock.method(globalThis, "fetch", async (_url: unknown, options: RequestInit) => {
    const { text } = JSON.parse(String(options.body));
    const schema = text.format.schema.properties;
    assert.ok(schema.intent.enum.includes("loan_overview"));
    assert.ok(schema.reads.items.properties.kind.enum.includes("loan_overview"));
    const plan = {intent: "loan_overview", reads: [{kind: "loan_overview", question, focus: []}]};
    return Response.json({output: [{content: [{type: "output_text", text: JSON.stringify(plan)}]}]});
  });
  for (const fastRead of [false, true]) {
    const result = await interpret(question, {}, "test", fastRead);
    assert.equal(result.intent, "loan_overview");
    assert.equal(result.amount, null);
    assert.equal(result.reads?.[0]?.kind, "loan_overview");
  }
  assert.equal(model.mock.callCount(), 2);
});

test("a six-month payment history keeps every match even if the model suggests latest", async (t) => {
  const model = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected model call"));
  const question = "Show my failed payments in the last six months";
  const plan = await interpret(question, {}, "test");
  assert.deepEqual(plan.reads, [{ kind: "payments", question }]);
  assert.equal(model.mock.callCount(), 0);
  const explained = await interpret("Show my failed payments in the last six months and explain why.", {}, "test");
  assert.deepEqual(explained.reads, [{kind:"payments",question:"Show my failed payments in the last six months explain why."}]);
  assert.equal(model.mock.callCount(), 0);

  const payments = [
    { id: "PAY-201", amount: 830050, posted: "2026-11-20", status: "failed" },
    { id: "PAY-200", amount: 720010, posted: "2026-10-19", status: "failed" },
  ];
  const accounts = {
    payments: async () => payments,
    loan: async () => assert.fail("Unexpected loan lookup"),
    policy: async () => assert.fail("Unexpected policy lookup"),
    policyKnowledge: async () => assert.fail("Unexpected policy lookup"),
    contact: async () => assert.fail("Unexpected CRM lookup"),
    history: async () => assert.fail("Unexpected CRM lookup"),
  };
  const { reply } = await answerAccountReads(
    [{ kind: "payments", question, focus: ["latest"] }], null, accounts,
  );
  assert.equal(reply.visual?.kind, "payments");
  assert.deepEqual(reply.visual.rows, payments);
  const last = await answerAccountReads(
    [{ kind: "payments", question: "Show my last failed payment in the last six months" }],
    null, accounts,
  );
  assert.deepEqual(last.reply.sources, ["PAY-201"]);
  assert.equal(last.reply.visual, undefined);
});
