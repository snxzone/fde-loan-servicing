import assert from "node:assert/strict";
import test from "node:test";
import { answerAccountReads } from "../server/account-answers.ts";
import { quoteInput, quoteScope } from "../server/amount.ts";
import { interpret } from "../server/intent.ts";
import { isAccountRead } from "../server/query-plan.ts";
import { paymentFilters } from "../server/payment-filters.ts";

const personas = [
  {account:"4812", id:"asha", principal:30000000, emi:1412204, annualBps:1200, months:24, payment:"PAY-804", posted:"2026-11-20"},
  {account:"9127", id:"dev", principal:18500000, emi:899000, annualBps:1000, months:23, payment:"PAY-901", posted:"2026-10-04"},
] as const;

function borrower(persona: typeof personas[number]) {
  const current = { ...persona, previous:persona.emi, event:null, change:"", sources:["schedule-" + persona.id] };
  const loans = { count:0 };
  const accounts = {
    loan:async () => { loans.count++; return current; },
    policy:async () => ({version:"PP-03",fee_bps:100}),
    payments:async () => [
      {id:persona.payment,posted:persona.posted,status:"failed",amount:10000},
      {id:"POSTED-"+persona.id,posted:"2026-09-10",status:"posted",amount:500000},
      {id:"OLDER-"+persona.id,posted:"2026-08-07",status:"posted",amount:300000},
    ],
    policyKnowledge: async () => [], history: async () => [], contact:async()=>assert.fail(),
  };
  return {
    loans,
    ask: async(question:string, voice:boolean, active = false) => {
      const route = await interpret(question, {borrower:persona.id,active}, undefined,voice);
      const reads = route.reads ?? (isAccountRead(route.intent) ? [{kind:route.intent,question}] : []);
      assert.ok(reads.length, question);
      return (await answerAccountReads(reads, route.amount, accounts)).reply;
    },
  };
}

test("quotes require one current INR prepayment, including bare amounts supplied as a follow-up", async () => {
  for (const persona of personas) {
    for (const voice of [false,true]) {
      const s = borrower(persona);
      for (const [prompt, expected] of [
        ["If I prepay 20000 every month how much would I save?", "recurring"],
        ["What if I prepay 20,000 next December?", "date"],
        ["What if I prepay 5000 on Friday?", "date"],
        ["Can I prepay 5000 yen?", "currency"],
        ["What if I prepay JPY 5000?", "currency"],
        ["€5,000", "currency"],
        ["Twenty thousand rupees every quarter", "recurring"],
      ]) {
        assert.equal(quoteInput(prompt).amount, null);
        assert.equal(quoteScope(prompt), expected);
        const result = await s.ask(prompt,voice,true);
        assert.equal(result.title, "Prepayment estimate scope");
        assert.match(result.text, /single prepayment today|single payment today/);
        assert.deepEqual(result.sources, []);
        assert.equal(result.amount, undefined);
      }
      assert.equal(s.loans.count, 0);
      const ordinary = await s.ask("If I prepay 20000 today and keep my monthly EMI, how much interest would I save?",voice);
      assert.equal(ordinary.title,"Prepayment estimate");
      assert.deepEqual(ordinary.sources,["schedule-"+persona.id,"PP-03"]);
      assert.equal(ordinary.amount,2000000);
    }
  }
});

test("loan history applies status and date constraints before choosing the most recent record", async () => {
  for (const persona of personas) {
    for (const voice of [false,true]) {
      const s = borrower(persona);
      const october = await s.ask("Show my failed payments in October",voice);
      assert.deepEqual(october.sources, persona.id === "dev" ? [persona.payment] : []);
      if (persona.id === "asha") assert.match(october.text,/no matching failed loan payments in October 2026/);
      const posted = await s.ask("Show my successful payments",voice);
      assert.deepEqual(posted.sources,["POSTED-"+persona.id,"OLDER-"+persona.id]);
      const last = await s.ask("What is my latest successful payment?",voice);
      assert.deepEqual(last.sources,["POSTED-"+persona.id]);
      const range = await s.ask("Show my payments from 2026-08-01 to 2026-08-31",voice);
      assert.deepEqual(range.sources,["OLDER-"+persona.id]);
      const earlier = await s.ask("Show my payments last year",voice);
      assert.deepEqual(earlier.sources,[]);
      assert.match(earlier.text,/2026-05-26 through 2026-11-26/);
    }
  }
});

test("ledger calendar intervals use the servicing date and clarify unresolved periods", () => {
  const asOf = "2026-11-26";
  for (const [words,start,end] of [
    ["last month","2026-10-01","2026-10-31"],
    ["last week","2026-11-16","2026-11-22"],
    ["last 7 days","2026-11-20","2026-11-26"],
    ["in November","2026-11-01","2026-11-26"],
    ["on 4 October","2026-10-04","2026-10-04"],
    ["on October 4th","2026-10-04","2026-10-04"],
  ]) {
    const period = paymentFilters("Show my payments " + words,asOf);
    assert.ok("start" in period);
    assert.deepEqual([period.start,period.end],[start,end]);
  }
  const polite = paymentFilters("May I see my payments on October 4th?", asOf);
  assert.ok("start" in polite);
  assert.deepEqual([polite.start,polite.end],["2026-10-04","2026-10-04"]);
  for (const words of ["between October and November","on the first of October","during Diwali","on 10/04/26","on 2026-02-31","in April 2026"]) {
    assert.ok("clarification" in paymentFilters("Show my payments " + words,asOf), words);
  }
});
