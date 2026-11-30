import test from "node:test";
import assert from "node:assert/strict";
import { quote, schedule } from "../server/finance.ts";
import { parsePaise, quoteInput, spokenMoney } from "../server/amount.ts";
import { interpret, localIntent } from "../server/intent.ts";
test("spoken and Indian-formatted rupee amounts retain their units", () => {
  assert.equal(
    parsePaise("make that seventy-five thousand five hundred"),
    7550000,
  );
  assert.equal(parsePaise("prepay ₹1,25,000.50"), 12500050);
  assert.equal(parsePaise("two lakh thirty thousand"), 23000000);
  assert.equal(parsePaise("prepay 20k"), 2000000);
  assert.equal(parsePaise("20,000 or 25,000"), null);
  assert.equal(
    localIntent("make that another amount", { previousAmount: 5000000 }).amount,
    null,
  );
});
test("only a single rupee amount grounded in the request can fund a quote", () => {
  for (const prompt of [
    "Prepayment",
    "Prepay on loan 4812",
    "What if I prepay in six months?",
    "My EMI is ₹8,400. Can I prepay?",
    "I have one loan and want to prepay",
    "Prepay 10% of my balance",
    "Prepay ten or twenty thousand",
    "Make that a few thousand",
    "I'm 40 and would like to prepay",
    "I have ₹8,400 in savings. Can I prepay?",
    "Prepay $500",
    "Prepay -100",
    "Prepay ₹1,45",
    "Prepay one two five",
    "Prepay .5",
  ])
    assert.equal(quoteInput(prompt).amount, null, prompt);
  for (const [prompt, amount] of [
    ["Prepay ₹1,25,000.50", 12500050],
    ["Prepay 20k on loan 4812", 2000000],
    ["25 thousand rupees", 2500000],
    ["If I make a fifty thousand-rupee prepayment today, how much interest would I save?", 5000000],
    ["A fifty‑thousand‑rupee prepayment", 5000000],
    ["A 50,000-rupee prepayment", 5000000],
    ["I can spare fifty grand", 5000000],
    ["a lakh", 10000000],
    ["twenty-five thousand five hundred and fifty", 2555000],
    ["₹0", 0],
  ] as const)
    assert.equal(quoteInput(prompt).amount, amount, prompt);
});
test("the classifier cannot invent the requested amount, even on an unfamiliar phrase", async (t) => {
  const mock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      output: [
        {
          content: [
            {
              type: "output_text",
              text: JSON.stringify({ intent: "quote", amount: 1000000 }),
            },
          ],
        },
      ],
    }),
  );
  const context = { previousAmount: 5000000 };
  for (const fast of [false, true]) {
    assert.deepEqual(await interpret("Prepayment", context, "test", fast), {
      intent: "quote",
      amount: null,
    });
  }
  assert.equal(mock.mock.callCount(), 0);
  assert.deepEqual(
    await interpret("I'd like to chip away at my principal", context, "test"),
    { intent: "quote", amount: null },
  );
  assert.deepEqual(
    await interpret(
      "I'd like to chip away at my principal with ₹7,500",
      context,
      "test",
    ),
    { intent: "quote", amount: 750000 },
  );
  assert.equal(mock.mock.callCount(), 2);
});
test("the model receives the previous account topics and cannot turn generic assent into dispute help", async (t) => {
  const previousReads = [{ kind: "emi" as const, question: "What's my EMI?" }];
  let proposed = "reason_followup";
  t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, request?: RequestInit) => {
    const body = JSON.parse(String(request?.body));
    assert.deepEqual(JSON.parse(body.input).previousReadTopics, ["emi"]);
    return Response.json({ output: [{ content: [{
      type: "output_text", text: JSON.stringify({ intent: proposed, reads: [] }),
    }] }] });
  });
  assert.equal((await interpret("What brought that about?", {previousReads}, "test")).intent, "reason_followup");
  proposed = "confirm_help";
  assert.equal((await interpret("Fair enough", {previousReads}, "test")).intent, "acknowledge");
});
test("one model plan can resolve unfamiliar clauses while retaining the borrower's wording", async (t) => {
  const first = "What made my monthly outgo jump?";
  const second =
    "What would I keep by putting fifty grand toward my principal?";
  const reads = [
    { kind: "emi", question: first, focus: ["change"] },
    { kind: "quote", question: second, focus: ["interest_saved"] },
  ];
  const model = t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      output: [
        {
          content: [
            {
              type: "output_text",
              text: JSON.stringify({ intent: "emi", reads }),
            },
          ],
        },
      ],
    }),
  );
  const answer = await interpret(first + " " + second, {}, "test");
  assert.deepEqual(answer.reads, reads);
  assert.equal(quoteInput(answer.reads![1].question).amount, 5000000);
  assert.equal(model.mock.callCount(), 1);
  reads[1].question = "Putting a made-up 10000 toward principal";
  const checked = await interpret(first + " " + second, {}, "test");
  assert.equal(checked.reads?.[1].kind, "unavailable");
});
test("amortization rounds monthly and settles the rounding remainder at maturity", () => {
  assert.deepEqual(schedule(30000000, 1200, 1412204, 24), {
    interest: 3892900,
    months: 24,
  });
  assert.deepEqual(quote(30000000, 1200, 1412204, 24, 5000000, 100), {
    amount: 5000000,
    interestBefore: 3892900,
    interestAfter: 2653506,
    monthsBefore: 24,
    months: 20,
    fee: 50000,
    gross: 1239394,
    saving: 1189394,
  });
  assert.deepEqual(quote(30000000, 1200, 1412204, 24, 2000000, 100), {
    amount: 2000000,
    interestBefore: 3892900,
    interestAfter: 3364592,
    monthsBefore: 24,
    months: 23,
    fee: 20000,
    gross: 528308,
    saving: 508308,
  });
});
test("rejects overpayment and invalid precision", () => {
  for (const amount of [0, -1, 30000000, 120.2, NaN])
    assert.throws(() => quote(30000000, 1200, 1412204, 24, amount, 100));
});

test("speaks exactly the verified rupees and paise", () => {
  assert.equal(
    spokenMoney(27856),
    "two hundred seventy-eight rupees and fifty-six paise",
  );
  assert.equal(spokenMoney(-101), "minus one rupee and one paisa");
  assert.equal(
    spokenMoney(12345600),
    "one lakh twenty-three thousand four hundred fifty-six rupees",
  );
  assert.equal(spokenMoney(0), "zero rupees");
});

test("clear instalment reads bypass the classifier in both channels", async (t) => {
  const model = t.mock.method(globalThis, "fetch", async () => { throw Error("Classifier unavailable"); });
  for (const prompt of ["Why did my EMI change?", "What is my current EMI?", "Why has my EMI increased?"]) {
    for (const fastRead of [false, true]) {
      const route = await interpret(prompt, {}, "test", fastRead);
      assert.equal(route.reads?.[0]?.kind, "emi");
    }
  }
  assert.equal(model.mock.callCount(), 0);
});
