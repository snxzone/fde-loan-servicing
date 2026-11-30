import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "../server/app.ts";
import type { PaymentDetails } from "../server/readback.ts";
let system: Awaited<ReturnType<typeof build>>;
let admin: pg.Pool;
const schema = "test_" + randomUUID().replaceAll("-", "");
let url: string;
const voiceClipMs = 250;
const renderedPayments: PaymentDetails[] = [];
let duringRecording: (() => Promise<void>) | undefined;
const readbackRenderer = async (details: PaymentDetails) => {
  renderedPayments.push(details);
  await duringRecording?.();
  return { wav: Buffer.from("RIFF"), durationMs: voiceClipMs };
};
before(async () => {
  const target = new URL(
    process.env.TEST_DATABASE_URL ??
      "postgres://servicing:local-demo@127.0.0.1:55438/servicing",
  );
  admin = new pg.Pool({ connectionString: target.href });
  await admin.query("CREATE SCHEMA " + schema);
  target.searchParams.set("options", "-c search_path=" + schema);
  url = target.href;
  system = await build({ databaseUrl: url, readbackRenderer });
  await system.app.ready();
});
after(async () => {
  await system?.app.close();
  if (admin) {
    await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await admin.end();
  }
});
async function login(persona = "asha") {
  const r = await system.app.inject({
    method: "POST",
    url: "/api/demo/session",
    payload: { persona },
  });
  assert.equal(r.statusCode, 200, r.body);
  return { sid: r.cookies[0].value, id: r.json().id };
}
function ask(s: { sid: string }, text: string) {
  return system.app.inject({
    method: "POST",
    url: "/api/turns",
    cookies: { sid: s.sid },
    payload: { text },
  });
}
function confirm(s: { sid: string }, id: string) {
  return system.app.inject({
    method: "POST",
    url: "/api/actions/" + id + "/confirm",
    cookies: { sid: s.sid },
  });
}
function displayed(s: { sid: string }, action: string) {
  return system.app.inject({
    method: "POST",
    url: "/api/actions/" + action + "/displayed",
    cookies: { sid: s.sid },
  });
}
async function fileDispute(s: {sid: string}, text: string) {
  const draft = (await ask(s, text)).json();
  assert.ok(draft.action, JSON.stringify(draft));
  const filed = (await confirm(s, draft.action)).json();
  assert.ok(filed.receipt, JSON.stringify(filed));
  const record = await system.app.inject({url: "/api/cases/" + filed.receipt, cookies: {sid: s.sid}});
  assert.equal(record.statusCode, 200);
  return record.json() as {id: string; case_number: number; payment: string; status: string};
}
test("ending a pending voice connection releases late calls and preserves its replacement", async () => {
  const { sid } = await login();
  const first = randomUUID(), second = randomUUID();
  let markStarted!: () => void, releaseSetup!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const finish = new Promise<void>(resolve => { releaseSetup = resolve; });
  const closed: string[] = [];
  const isolated = await build({databaseUrl: url, voiceConnector: async (sdp, _key, _run, _publish, onClose) => {
    if (sdp === "first") { markStarted(); await finish; }
    return { sdp, interruptKey: randomUUID(), interrupt: async () => {}, close: () => {
      closed.push(sdp);
      onClose();
    }};
  }});
  const voice = (method: "POST" | "DELETE", payload: {attemptId: string; sdp?: string}) =>
    isolated.app.inject({method, url: "/api/voice/sessions", cookies:{sid}, payload});
  try {
    const pending = voice("POST", {sdp:"first", attemptId:first}).then(r => r.statusCode);
    await started;
    assert.equal((await voice("DELETE", {attemptId:first})).statusCode, 200);
    assert.equal((await voice("POST", {sdp:"second", attemptId:second})).json().voiceStreamId, second);
    await voice("DELETE", {attemptId:first});
    assert.deepEqual(closed, []);
    releaseSetup();
    assert.equal(await pending, 409);
    assert.deepEqual(closed, ["first"]);
    await voice("DELETE", {attemptId:second});
    assert.deepEqual(closed, ["first", "second"]);
  } finally { releaseSetup(); await isolated.app.close(); }
});

test("causal follow-ups use the signed borrower's last subject across text and voice, including older saved conversations", async () => {
  for (const persona of ["dev", "asha"]) {
    const s = await login(persona);
    await ask(s, "Why did my EMI change?");
    // A chat created before read topics were persisted must still work after an upgrade.
    await system.db.query("UPDATE conversation SET last_turn = last_turn - 'reads' WHERE id=$1", [s.id]);
    assert.equal((await system.engine.turn(s.id, "Okay", "voice")).title, "Okay");
    const reason = await system.engine.turn(s.id, "Can you give me the cause?", "voice");
    if (persona === "dev") {
      assert.match(reason.text, /don’t give a reason.*8,950\.00.*8,990\.00/);
      assert.deepEqual(reason.sources, ["SCH-11", "SCH-12"]);
      assert.doesNotMatch(reason.text, /reset|12%/);
    } else {
      assert.match(reason.text, /10% to 12%/);
      assert.ok(reason.sources.includes("RATE-17"));
    }
    const ok = (await ask(s, "Okay.")).json();
    assert.doesNotMatch(ok.text, /dispute|confirm|payment/i);
    assert.equal(ok.action, undefined);
    const decline = (await ask(s, "No")).json();
    assert.equal(decline.title, "You’re welcome");
    assert.doesNotMatch(decline.text, /dispute|confirm|case/i);
    assert.equal((await system.db.query("SELECT id FROM pending WHERE conversation=$1", [s.id])).rowCount, 0);
  }
});
test("assent follows the current question and never files or escalates an action", async () => {
  const s = await login();
  assert.equal((await ask(s, "Why?")).json().title, "Which part?");
  const draft = (await ask(s, "Dispute PAY-804")).json();
  assert.equal((await ask(s, "Okay")).json().title, "How to confirm");
  await ask(s, "What's my EMI?");
  assert.equal((await ask(s, "Sure")).json().title, "Okay");
  assert.doesNotMatch((await ask(s, "Wait")).json().text, /dispute|case/i);
  assert.equal((await confirm(s, draft.action)).json().title, "Dispute received");
  const review = (await ask(s, "Escalate my loan dispute")).json();
  assert.equal(review.title, "Review escalation");
  assert.match((await ask(s, "Okay")).json().text, /I confirm/);
  const cases = await system.db.query("SELECT status FROM service_case WHERE request_key=$1", [draft.action]);
  assert.equal(cases.rows[0].status, "Open");
  await ask(s, "Prepayment");
  assert.equal((await ask(s, "Yes")).json().title, "Prepayment amount");
  await ask(s, "20000");
  assert.equal((await ask(s, "Okay")).json().title, "Okay");
  assert.equal((await ask(s, "Okay, what is my current EMI?")).json().title, "Your instalment");
});
test("confirming an unrelated quote leaves the earlier dispute or escalation untouched", async () => {
  for (const channel of ["text", "voice"] as const) {
    const s = await login("dev");
    let target: string | null = null;
    const turn = async (text: string) => channel === "text" ? (await ask(s, text)).json() :
      system.engine.turn(s.id, text, channel, undefined, target);
    const draft = await turn("Dispute PAY-901");
    target = draft.action;
    await displayed(s, draft.action);
    await turn("What if I prepay 20000?");
    assert.equal((await turn("I confirm")).title, "Which action?");
    assert.equal((await system.db.query("SELECT state FROM pending WHERE id=$1", [draft.action])).rows[0].state, "pending");
    assert.equal((await system.db.query("SELECT id FROM service_case WHERE request_key=$1", [draft.action])).rowCount, 0);
    if (channel === "voice") {
      assert.equal((await turn("Read the payment details again")).action, draft.action);
      assert.equal((await turn("I confirm")).title, "Dispute received");
    } else {
      assert.equal((await turn("I confirm PAY-901")).title, "Dispute received");
    }
    assert.equal((await turn("I confirm")).title, "Already confirmed");
    const escalation = await turn("Escalate my dispute");
    target = escalation.action;
    await turn("What is my loan balance?");
    assert.equal((await turn("I confirm")).title, "Which action?");
    assert.equal((await system.db.query("SELECT status FROM service_case WHERE request_key=$1", [draft.action])).rows[0].status, "Open");
    assert.equal((await turn("I confirm the escalation")).title, "Dispute escalated");
  }
});

test("regular confirmation still recognizes a legacy saved review, and an explicit button survives a topic switch", async () => {
  const s = await login();
  const draft = (await ask(s, "Dispute PAY-804")).json();
  await system.db.query("UPDATE conversation SET last_turn=last_turn - 'confirmationTarget' WHERE id=$1", [s.id]);
  assert.equal((await ask(s, "I confirm")).json().title, "Dispute received");
  assert.equal((await confirm(s, draft.action)).json().title, "Already confirmed");
  const next = (await ask(s, "Dispute CARD-245")).json();
  assert.equal((await ask(s, "Thanks, that's all")).json().title, "You’re welcome");
  assert.equal((await ask(s, "I confirm")).json().title, "Which action?");
  await ask(s, "What is my interest rate?");
  assert.equal((await confirm(s, next.action)).json().title, "Dispute received");
});

test("case status respects payment, product and case numbers on both channels", async () => {
  const s = await login();
  const loan = await fileDispute(s, "Dispute PAY-804");
  const card = await fileDispute(s, "Dispute CARD-245");
  for (const channel of ["text", "voice"] as const) {
    const turn = async (text: string) => channel === "text" ? (await ask(s, text)).json() : system.engine.turn(s.id, text, channel);
    assert.equal((await turn("What is the status of my dispute for PAY-804?")).receipt, loan.id);
    assert.equal((await turn("What's the status of case PAY-804?")).receipt, loan.id);
    assert.equal((await turn("What is my loan dispute status?")).receipt, loan.id);
    assert.equal((await turn("What's the status of my card dispute?")).receipt, card.id);
    assert.equal((await turn("What is the status of my dispute for PAY-901?")).receipt, undefined);
    assert.equal((await turn("What is the status of my case " + loan.case_number + " for CARD-245?")).receipt, undefined);
  }
  await fileDispute(await login(), "Dispute PAY-804");
  const separate = await login();
  const matches = (await ask(separate, "What is the status of my dispute for PAY-804?")).json();
  assert.equal(matches.title, "Which case status?");
  assert.equal(matches.receipt, undefined);
  assert.ok(matches.text.includes(String(loan.case_number)));
  assert.equal((await ask(separate, String(loan.case_number))).json().receipt, loan.id);
  const other = await login("dev");
  assert.equal((await ask(other, "What is the status of my dispute for CARD-245?")).json().receipt, undefined);
});

test("the expected conversation must match the signed cookie before a turn runs", async () => {
  const first = await login(), next = await login("dev");
  const request = (expected: string) => system.app.inject({
    method:"POST",url:"/api/turns",headers:{"x-conversation-id":expected},cookies:{sid:next.sid},payload:{text:"Tell me my loan"},
  });
  const stale = await request(first.id);
  assert.equal(stale.statusCode, 409);
  assert.match(stale.json().error, /refresh/i);
  assert.equal((await system.engine.getSession(next.id)).revision, 0);
  const accepted = await request(next.id);
  assert.equal(accepted.statusCode, 200);
  assert.match(accepted.json().text, /9127/);
});
test("a reason keeps the payment selection and asks which subject a compound question referred to", async () => {
  const s = await login();
  await ask(s, "Check my last payment");
  await ask(s, "Got it");
  const reason = (await ask(s, "Why did that happen?")).json();
  assert.deepEqual(reason.sources, ["PAY-804"]);
  assert.match(reason.text, /no bank decline reason/);
  await ask(s, "Why did my EMI change and if I prepay 50000 how much interest would I save?");
  const choice = (await ask(s, "Why?")).json();
  assert.match(choice.text, /instalment.*or.*prepayment/i);
  assert.equal(choice.action, undefined);
});
test("a broad loan request reads the signed borrower's schedule and lets them narrow the question", async () => {
  for (const [persona, account, principal, emi, rate, source] of [
    ["asha", "4812", "₹3,00,000.00", "₹14,122.04", "12%", "SCH-03"],
    ["dev", "9127", "₹1,85,000.00", "₹8,990.00", "10%", "SCH-12"],
  ]) {
    for (const channel of ["text", "voice"] as const) {
      const s = await login(persona);
      const turn = async (text: string) => channel === "voice" ? system.engine.turn(s.id, text, channel) : (await ask(s, text)).json();
      for (const prompt of [", can you tell me my loan", "Tell me about my loan.", "My loan details, please."]) {
        const overview = await turn(prompt);
        assert.equal(overview.title, "Your loan", prompt);
        for (const fact of [account, principal, emi, rate]) assert.ok(overview.text.includes(fact), fact);
        assert.match(overview.text, /\?/);
        assert.deepEqual(overview.sources, [source]);
        assert.equal(overview.action, undefined);
        assert.equal(overview.receipt, undefined);
        const narrow = await turn("And the rate?");
        assert.equal(narrow.title, "Interest rate");
        assert.ok(narrow.text.includes(rate));
      }
      const mixed = await turn("Tell me about my loan and show my latest payment.");
      assert.deepEqual(mixed.parts?.map((part: {title: string}) => part.title), ["Your loan", "Payment history"]);
      assert.ok(mixed.text.includes(emi));
      assert.ok(mixed.text.includes(persona === "asha" ? "PAY-804" : "PAY-901"));
      const terms = await turn("Could you tell me my monthly payment and interest rate?");
      assert.deepEqual(terms.parts?.map((part: {title: string}) => part.title), ["Your instalment", "Interest rate"]);
      assert.ok(terms.text.includes(emi));
      assert.ok(terms.text.includes(rate));
      assert.ok(terms.sources.includes(source));
      const balance = await turn("What is my loan outstanding amount?");
      assert.equal(balance.title, "Loan balance");
      assert.ok(balance.text.includes(principal));
      const due = await turn("Is my loan due this weekend?");
      assert.equal(due.title, "Payment due date");
      assert.deepEqual(due.sources, [source]);
      assert.match(due.text, /due date/i);
      assert.match(due.text, /(?:doesn[’']t|can[’']t|couldn[’']t|isn[’']t|no (?:recorded |verified )?due date|not (?:recorded|available|provided|include))/i);
      assert.doesNotMatch(due.text, /(?:yes|no),|\d{4}-\d{2}-\d{2}|₹/i);
      assert.equal(due.action, undefined);
      const pending = await system.db.query("SELECT id FROM pending WHERE conversation=$1", [s.id]);
      assert.equal(pending.rowCount, 0);
    }
  }
});
test("a loan overview rechecks the loan source after an outage and cannot file a pending dispute", async () => {
  const s = await login("dev");
  const draft = (await ask(s, "Dispute PAY-901")).json();
  assert.ok(draft.action);
  assert.deepEqual((await ask(s, "Tell me about my loan")).json().sources, ["SCH-12"]);
  system.enterprise.faults.set(s.id, "loans-timeout");
  try {
    const offline = await system.engine.turn(s.id, ", can you tell me my loan", "voice");
    assert.equal(offline.title, "Your loan");
    assert.match(offline.text, /loan/i);
    assert.deepEqual(offline.sources, []);
    assert.doesNotMatch(offline.text, /₹|9127|10%/);
    assert.equal(offline.action, undefined);
    const due = (await ask(s, "Is my loan due this weekend?")).json();
    assert.equal(due.title, "Payment due date");
    assert.deepEqual(due.sources, []);
    assert.match(due.text, /couldn[’']t reach|unable to reach|unavailable|can[’']t (?:reach|access)/i);
  } finally {
    system.enterprise.faults.delete(s.id);
  }
  const recovered = (await ask(s, "Tell me about my loan")).json();
  assert.deepEqual(recovered.sources, ["SCH-12"]);
  assert.match(recovered.text, /₹8,990\.00/);
  await system.db.query("UPDATE loan SET evidence = evidence || $1::jsonb WHERE borrower='dev'", [{nextDueDate: "2026-12-15"}]);
  try {
    const dated = (await ask(s, "When is my next payment due?")).json();
    assert.deepEqual(dated.sources, ["SCH-12"]);
    assert.ok(dated.text.includes("2026-12-15"));
  } finally {
    await system.db.query("UPDATE loan SET evidence = evidence - 'nextDueDate' WHERE borrower='dev'");
  }
  const rows = await system.db.query("SELECT id, state FROM pending WHERE conversation=$1", [s.id]);
  assert.deepEqual(rows.rows, [{id: draft.action, state: "pending"}]);
  assert.equal((await system.db.query("SELECT id FROM service_case WHERE request_key=$1", [draft.action])).rowCount, 0);
});
test("loan overview routing preserves narrower questions and does not claim unsupported capabilities", async () => {
  const s = await login();
  assert.equal((await ask(s, "What is my loan balance?")).json().title, "Loan balance");
  assert.equal((await ask(s, "What are my loan options?")).json().title, "Your loan options");
  const incomplete = (await ask(s, "There is something odd about my loan")).json();
  assert.equal(incomplete.title, "Which loan detail?");
  assert.match(incomplete.text, /\?/);
  assert.deepEqual(incomplete.sources, []);
  assert.equal(incomplete.action, undefined);
  for (const phrase of ["Can you change my loan due date?", "Can I get a new loan?", "Show me my loan agreement"]) {
    const reply = (await ask(s, phrase)).json();
    assert.notEqual(reply.title, "Your loan", phrase);
    assert.doesNotMatch(reply.text, /₹3,00,000\.00|₹14,122\.04/);
    assert.equal(reply.action, undefined);
    assert.equal(reply.receipt, undefined);
  }
  const foreign = (await ask(s, "Can you show me Dev’s loan?")).json();
  assert.deepEqual(foreign.sources, []);
  assert.doesNotMatch(foreign.text, /4812|9127|₹|8,990/);
  assert.equal(foreign.action, undefined);
  assert.equal((await system.db.query("SELECT id FROM pending WHERE conversation=$1", [s.id])).rowCount, 0);
});
test("loan options join the signed borrower's current schedule, effective loan clauses and owned ledger on both channels", async () => {
  for (const [persona, emi, balance, payment, schedule] of [
    ["asha", "14,122.04", "3,00,000.00", "PAY-804", "SCH-03"],
    ["dev", "8,990.00", "1,85,000.00", "PAY-901", "SCH-12"],
  ]) {
    for (const channel of ["text", "voice"] as const) {
      const s = await login(persona);
      const turn = async (text: string) => channel === "voice" ? system.engine.turn(s.id, text, "voice") : (await ask(s, text)).json();
      await turn("Am I eligible for foreclosure without a penalty?");
      const answer = await turn(channel === "text" ? "Based on my current loan and applicable policies, what are my options?" : "What are my options?");
      assert.equal(answer.title, "Your loan options");
      for (const fact of [emi, balance, payment, "1%", "less than your outstanding principal", "full payoff"]) assert.ok(answer.text.includes(fact), fact);
      assert.deepEqual(answer.sources, [schedule, "PP-03", payment]);
      assert.equal(answer.action, undefined);
      const next = await turn("20000");
      assert.equal(next.amount, 2000000);
      const both = await turn("What are my options and if I prepay 20000 how much interest would I save?");
      assert.deepEqual(both.parts.map((part: {title:string}) => part.title), ["Your loan options","Prepayment estimate"]);
      const history = await turn("Show my interaction history");
      assert.match(history.text, /Reviewed the current loan and repayment options/);
      const stored = await system.db.query("SELECT count(*)::int AS n FROM pending WHERE conversation=$1", [s.id]);
      assert.equal(stored.rows[0].n, 0);
    }
  }
});
test("EMI status and short detail requests stay on the account, while explicit case status uses servicing", async () => {
  const s = await login("dev");
  for (const prompt of ["Can you give me my EMI status?", "Status"]) {
    const reply = await system.engine.turn(s.id, prompt, "voice");
    assert.equal(reply.title, "Your instalment");
    assert.match(reply.text, /8,990.*PAY-901.*failed/);
    assert.deepEqual(reply.sources, ["SCH-12","PAY-901"]);
  }
  await ask(s, "I'm asking about my EMI");
  const details = (await ask(s, "Details")).json();
  assert.match(details.text, /8,990.*1,85,000.*10%/);
  assert.equal((await ask(s, "What is my case status?")).json().title, "Case status");
  const unrelated = await login();
  assert.equal((await ask(unrelated, "Status")).json().title, "Which details?");
});
test("options preserve the available evidence on outages and use changes to the published policy immediately", async () => {
  const s = await login();
  system.enterprise.faults.set(s.id, "policy-offline");
  const partial = (await ask(s, "What are my options?")).json();
  assert.match(partial.text, /14,122\.04.*couldn’t reach the policy/);
  assert.deepEqual(partial.sources, ["SCH-03"]);
  assert.doesNotMatch(partial.text, /1%|penalty waiver/);
  system.enterprise.faults.set(s.id, "loans-timeout");
  const missing = (await ask(s, "What are my loan options?")).json();
  assert.deepEqual(missing.sources, []);
  assert.doesNotMatch(missing.text, /14,122|1%/);
  system.enterprise.faults.delete(s.id);
  await system.db.query("INSERT INTO policy VALUES ('OPTIONS-UPDATED','loan','2026-11-25',175)");
  try {
    await system.db.query("INSERT INTO policy_clause VALUES ('OPTIONS-UPDATED','prepayment','You may make a partial payment for a fee of {fee}.'),('OPTIONS-UPDATED','foreclosure','A full payoff requires an individual settlement statement.')");
    const changed = (await ask(s, "What choices do I have?")).json();
    assert.match(changed.text, /1\.75%/);
    assert.match(changed.text, /individual settlement statement/);
    assert.doesNotMatch(changed.text, /1%|PP-03|PAY-804/);
    assert.deepEqual(changed.sources, ["SCH-03", "OPTIONS-UPDATED"]);
    const payoff = (await ask(s, "Can I pay my loan off in full without a penalty?")).json();
    assert.match(payoff.text, /individual settlement statement.*couldn’t verify a penalty waiver/);
    assert.deepEqual(payoff.sources, ["OPTIONS-UPDATED"]);
  } finally {
    await system.db.query("DELETE FROM policy_clause WHERE version='OPTIONS-UPDATED'");
    await system.db.query("DELETE FROM policy WHERE version='OPTIONS-UPDATED'");
  }
});
test("CRM contact and the dated cross-chat timeline are borrower scoped, channel aware and resilient to CRM downtime", async () => {
  // History shows the ten most recent events. Give this test its own recent calls.
  await system.db.query(`INSERT INTO crm_interaction (id,borrower,channel,summary) VALUES
    ('scope-dev-call','dev','Phone','Asked for contact details.'),
    ('scope-asha-call','asha','Phone','Asked for contact details.')`);
  const a = await login(), d = await login("dev");
  const all = (await ask(a, "Show my contact details")).json();
  for (const expected of ["asha@example.test", "+91 00000 04812", "12 Demo Lane, Pune"]) assert.ok(all.text.includes(expected));
  const email = await system.engine.turn(d.id, "What's my email address?", "voice");
  assert.match(email.text, /dev@example\.test/);
  assert.doesNotMatch(email.text, /asha|Jaipur|00000/i);
  const later = await login("dev");
  const history = (await ask(later, "Show my interaction history")).json().visual.rows;
  assert.ok(history.some((row: {channel:string; summary:string}) => row.channel === "Voice" && /contact details/.test(row.summary)));
  assert.ok(history.some((row: {id:string}) => row.id === "scope-dev-call"));
  assert.ok(!history.some((row: {id:string}) => row.id === "scope-asha-call"));
  assert.ok(history.length <= 10);
  assert.deepEqual((await ask(later, "Show my interaction history")).json().visual.rows, history);
  const combined = (await ask(a, "What is my email address and show my interaction history?")).json();
  assert.deepEqual(combined.parts.map((part: {title:string}) => part.title), ["Contact details", "Interaction history"]);
  system.enterprise.faults.set(d.id, "crm-offline");
  for (const prompt of ["My phone number", "Show my interaction history"]) {
    const missing = (await ask(d, prompt)).json();
    assert.match(missing.text, /can’t reach/i);
    assert.deepEqual(missing.sources, []);
  }
});
test("escalation changes only the selected filed case, once across text and voice, even after a lost acknowledgement", async () => {
  const s = await login(), other = await login("dev");
  const loan = await fileDispute(s, "Dispute PAY-804");
  const draft = (await ask(s, "Escalate my dispute")).json();
  assert.equal(draft.actionKind, "escalation");
  assert.ok(draft.text.includes(String(loan.case_number)) && draft.text.includes(loan.payment));
  assert.match((await ask(s, "case status")).json().text, /Open/i);
  assert.equal((await confirm(other, draft.action)).statusCode, 409);
  assert.equal((await system.engine.turn(s.id, "I confirm", "voice", undefined, null)).title, "Review escalation first");
  assert.equal((await ask(s, "I confirm the card dispute")).json().title, "Check the action");
  assert.equal((await ask(s, "I confirm the escalation, wait, not yet")).json().title, "Escalation review");
  system.enterprise.faults.set(s.id, "escalation-ack-lost");
  const first = await system.engine.turn(s.id, "I confirm the escalation", "voice", undefined, draft.action);
  assert.equal(first.receipt, loan.id);
  assert.match(first.text, /Escalated/);
  assert.equal((await ask(s, "I confirm")).json().title, "Already escalated");
  assert.equal((await confirm(s, draft.action)).json().receipt, loan.id);
  const otherChat = await login();
  assert.match((await ask(otherChat, "What is the status of case " + loan.case_number + "?")).json().text, /Escalated/);
  const history = (await ask(otherChat, "My interaction history")).json().visual.rows as {id:string; channel:string}[];
  assert.deepEqual(history.filter(r => r.id === "escalated:" + loan.id).map(r => r.channel), ["Voice"]);
  assert.deepEqual(history.filter(r => r.id === "opened:" + loan.id).map(r => r.channel), ["Text"]);
  assert.equal((await ask(other, "Escalate case " + loan.case_number)).json().action, undefined);
  assert.doesNotMatch((await ask(other, "Case status " + loan.id)).json().text, /PAY-804/);
});
test("ambiguous, cancelled, stale and closed escalation reviews cannot change the wrong case", async () => {
  const a = await login();
  const loan = await fileDispute(a, "Dispute PAY-804");
  const card = await fileDispute(a, "Dispute the card charge");
  const s = await login();
  const choices = (await ask(s, "Escalate my dispute")).json();
  assert.equal(choices.title, "Choose a dispute");
  assert.ok(!choices.action && choices.text.includes(String(card.case_number)));
  assert.equal((await ask(s, "I confirm")).json().title, "No escalation to confirm");
  const digits = ["zero","one","two","three","four","five","six","seven","eight","nine"];
  const readNumber = String(loan.case_number).split("").map(n => digits[Number(n)]).join(" ");
  const loanReview = await system.engine.turn(s.id, "Case number " + readNumber, "voice");
  assert.ok(loanReview.text.includes(loan.payment) && loanReview.action);
  const cardReview = (await ask(s, "Case " + card.case_number)).json();
  assert.equal((await confirm(s, loanReview.action)).statusCode, 409);
  assert.equal((await system.engine.turn(s.id, "I confirm", "voice", undefined, loanReview.action)).receipt, undefined);
  await ask(s, "Cancel the escalation");
  assert.equal((await confirm(s, cardReview.action)).statusCode, 409);
  const selected = (await ask(s, "Please escalate case " + card.id)).json();
  const separate = await login();
  const second = (await ask(separate, "Escalate case " + card.case_number)).json();
  const raced = await Promise.all([ask(s, "Yes, please send it to a supervisor"), confirm(separate, second.action)]);
  assert.ok(selected.action);
  assert.deepEqual(raced.map(r => r.json().title).sort(), ["Already escalated", "Dispute escalated"]);
  assert.ok(raced.every(r => r.json().receipt === card.id));
  assert.equal((await system.db.query("SELECT status FROM service_case WHERE id=$1", [loan.id])).rows[0].status, "Open");
  const history = (await ask(s, "Interaction history")).json().visual.rows as {id:string; channel:string}[];
  assert.deepEqual(history.filter(r => r.id === "escalated:" + card.id).map(r => r.channel), ["Text"]);
  await system.db.query("UPDATE service_case SET status='Closed' WHERE id=$1", [loan.id]);
  const closed = (await ask(s, "Escalate case " + loan.case_number)).json();
  assert.ok(!closed.action);
  assert.match(closed.text, /Closed/);
  assert.equal((await ask(s, "Escalate case 2000000000")).json().action, undefined);
  assert.equal((await ask(s, "Escalate case number ABC-999")).json().action, undefined);
  for (const ref of [loan.case_number + "x", card.case_number + " or " + loan.case_number]) {
    assert.equal((await ask(a, "Escalate case " + ref)).json().title, "Choose a dispute");
    assert.equal((await ask(a, "I confirm")).json().receipt, undefined);
  }
});
test("escalation and filing consent stay distinct when the only dispute in the conversation is a draft", async () => {
  const s = await login("dev");
  const draft = (await ask(s, "Dispute PAY-901")).json();
  await ask(s, "Don't escalate my dispute");
  assert.equal((await ask(s, "I confirm the escalation")).json().receipt, undefined);
  assert.match((await ask(s, "Escalate my dispute")).json().text, /still a draft/);
  assert.equal((await confirm(s, draft.action)).statusCode, 409);
  assert.equal((await ask(s, "I confirm")).json().receipt, undefined);
  assert.equal((await system.db.query("SELECT state FROM pending WHERE id=$1", [draft.action])).rows[0].state, "pending");
});
test("Swagger, authorization, request validation and voice setup without credentials", async () => {
  const spec = await system.app.inject("/docs/json");
  assert.ok(spec.json().paths["/api/turns"]);
  assert.equal((await ask({ sid: "bogus" }, "EMI")).statusCode, 401);
  const s = await login();
  assert.equal((await ask(s, "")).statusCode, 400);
  assert.equal(
    (
      await system.app.inject({
        method: "POST",
        url: "/api/voice/sessions",
        cookies: { sid: s.sid },
        payload: { sdp: "v=0" },
      })
    ).statusCode,
    503,
  );
});
test("EMI uses owned evidence and identifies missing causal records", async () => {
  const s = await login();
  assert.match((await ask(s, "Why did EMI change?")).json().text, /278.56/);
  system.enterprise.faults.set(s.id, "missing-event");
  assert.match((await ask(s, "EMI")).json().text, /needs verification/);
  const dev = await login("dev");
  assert.match((await ask(dev, "EMI")).json().text, /9127/);
});
test("conversation recall spans text and voice without replaying a quote or action", async () => {
  const s = await login();
  const savedQuote = (await ask(s, "Prepay 50000")).json();
  const priorQuestion = "Why did my EMI change?";
  const priorAnswer = (await ask(s, priorQuestion)).json();
  for (const prompt of [
    "Can you repeat my last query?",
    "What was the last I asked?",
  ]) {
    const recalled = await system.engine.turn(s.id, prompt, "voice");
    assert.equal(recalled.text, `You asked, “${priorQuestion}”`);
  }
  assert.deepEqual(
    (await ask(s, "I couldn't hear you. Can you repeat?")).json(),
    priorAnswer,
  );
  assert.deepEqual(
    (await ask(s, "Repeat my last estimate")).json(),
    savedQuote,
  );

  const review = (await ask(s, "Dispute PAY-804")).json();
  assert.ok(review.action);
  const repeated = (await ask(s, "Say that again")).json();
  assert.equal(repeated.text, review.text);
  assert.equal(repeated.action, undefined);
  assert.equal(repeated.readback, undefined);

  const separate = await login("dev");
  assert.match(
    (await ask(separate, "What did I ask?")).json().text,
    /this chat yet/,
  );
  for (const question of [
    "Show my failed payments",
    "Should never overwrite",
  ]) {
    const imported = await system.app.inject({
      method: "PATCH",
      url: "/api/session",
      cookies: { sid: separate.sid },
      payload: { question },
    });
    assert.equal(imported.statusCode, 204);
  }
  assert.match(
    (await ask(separate, "What did I ask?")).json().text,
    /Show my failed payments/,
  );
  assert.match(
    (await ask(separate, "Say that again")).json().text,
    /haven’t answered/,
  );
});
test("missing prepayment inputs carry across channels and clear when the borrower switches topics", async () => {
  const s = await login();
  const voice = (words: string) => system.engine.turn(s.id, words, "voice");
  const quote = await voice("Prepayment");
  assert.match(quote.text, /how much/i);
  assert.deepEqual(quote.sources, []);
  assert.equal(quote.amount, undefined);
  assert.equal((await system.engine.getSession(s.id)).last_quote, null);
  system.enterprise.faults.set(s.id, "policy-offline");
  assert.equal((await ask(s, "Prepayment")).json().title, "Prepayment amount");
  const trace = (
    await system.app.inject({ url: "/api/traces", cookies: { sid: s.sid } })
  )
    .json()
    .at(-1);
  assert.ok(
    trace.spans.every(
      (span: { operation: string }) =>
        !/^(enterprise\.|model\.)/.test(span.operation),
    ),
  );
  system.enterprise.faults.delete(s.id);
  assert.match(
    (await voice("ten thousand or twenty thousand")).text,
    /which amount/i,
  );
  const quoted = (await ask(s, "twenty thousand rupees")).json();
  assert.equal(quoted.amount, 2000000);
  assert.match(quoted.text, /₹5,083.08/);
  assert.equal((await voice("Prepayment")).amount, undefined);
  assert.equal((await voice("loan 4812")).amount, undefined);
  assert.equal((await voice("Prepayment")).title, "Prepayment amount");
  assert.equal((await voice("Yes")).title, "Prepayment amount");
  assert.equal(
    (await voice("What is the prepayment fee?")).sources[0],
    "PP-03",
  );
  assert.equal((await voice("15k")).amount, 1500000);
  assert.equal((await voice("use the same amount")).amount, 1500000);
  assert.equal(
    (await ask(s, "Why did my EMI change?")).json().title,
    "Your instalment",
  );
  assert.equal(
    (await voice("twenty thousand rupees")).title,
    "Which calculation?",
  );
  assert.equal((await voice("Repeat my last estimate")).amount, 1500000);
  assert.equal((await voice("Prepayment")).amount, undefined);
  assert.equal((await voice("cancel")).title, "Prepayment estimate paused");
  assert.equal((await voice("12000")).title, "Which calculation?");
  assert.equal(
    (await ask(await login("dev"), "15000")).json().amount,
    undefined,
  );
});
test("old quotes are reused only when the saved input supports the amount", async () => {
  const s = await login();
  const quoted = (await ask(s, "Prepay 10000")).json();
  for (const request of [
    "Repeat my last estimate",
    "Calculate it now",
    "Say that again",
  ]) {
    await system.db.query(
      "UPDATE conversation SET last_quote=$2,last_turn=$3 WHERE id=$1",
      [s.id, quoted, { question: "Prepayment", answer: quoted }],
    );
    assert.equal((await ask(s, request)).json().title, "Prepayment amount");
  }
  await system.db.query(
    "UPDATE conversation SET last_quote=$2,last_turn=$3 WHERE id=$1",
    [s.id, quoted, { question: "Can I prepay ten thousand?", answer: quoted }],
  );
  assert.deepEqual((await ask(s, "Repeat my last estimate")).json(), quoted);
  await ask(s, "Why did my EMI change?");
  assert.deepEqual((await ask(s, "Repeat my last estimate")).json(), quoted);
});
test("Problem A returns both grounded answers in one turn, cold or warm, and remembers the quote separately", async () => {
  const borrower = await login();
  const prompt =
    "My EMI increased this month. Why? And if I make a ₹50,000 prepayment today, how much interest would I save?";
  const initial = (await ask(borrower, prompt)).json();
  assert.deepEqual(
    initial.parts.map((p: { title: string }) => p.title),
    ["Your instalment", "Prepayment estimate"],
  );
  assert.deepEqual(initial.parts[0].sources, ["SCH-02", "SCH-03", "RATE-17"]);
  assert.deepEqual(initial.parts[1].sources, ["SCH-03", "PP-03"]);
  const [emi, interest] = initial.parts.map((p: { visual: unknown }) => p.visual);
  assert.equal(emi.view, "table");
  assert.deepEqual(emi.points, [
    { label: "Previous EMI", value: 1384348 },
    { label: "Current EMI", value: 1412204 },
  ]);
  assert.equal(interest.view, "chart");
  assert.deepEqual(interest.points, [
    { label: "Without prepayment", value: 3892900 },
    { label: "With prepayment", value: 2653506 },
  ]);
  assert.equal(interest.points[0].value - interest.points[1].value, 1239394);
  for (const fact of [
    "₹278.56",
    "₹13,843.48",
    "₹14,122.04",
    "10% to 12%",
    "₹12,393.94",
    "₹500.00",
    "₹11,893.94",
  ])
    assert.ok(initial.text.includes(fact), fact);
  assert.match(initial.speech, /rate reset[\s\S]+in interest[\s\S]+after the/i);
  const voice = await system.engine.turn(borrower.id, prompt, "voice");
  assert.deepEqual(voice, initial);
  assert.deepEqual((await ask(borrower, "Say that again")).json(), initial);
  assert.ok(
    (await ask(borrower, "What was the fee on that?"))
      .json()
      .text.includes("₹500.00"),
  );
  const quoteOnly = (await ask(borrower, "Repeat my last estimate")).json();
  assert.equal(quoteOnly.amount, 5000000);
  assert.equal(quoteOnly.parts, undefined);
  const trace = (
    await system.app.inject({
      url: "/api/traces",
      cookies: { sid: borrower.sid },
    })
  ).json()[0].spans as { operation: string }[];
  for (const op of ["enterprise.loans", "query.emi", "query.quote"])
    assert.equal(trace.filter((x) => x.operation === op).length, 1, op);
  const other = await login("dev");
  const missing = (await ask(other, prompt)).json();
  assert.match(missing.parts[0].text, /9127[\s\S]+needs verification/);
  assert.deepEqual(missing.parts[0].visual.points.map((p: {value: number}) => p.value), [895000, 899000]);
  assert.ok(!missing.text.includes("10% to 12%"));
  assert.ok(!missing.text.includes("12,393.94"));
});
test("read plans preserve order, clarify only the missing part, and deliver partial results when a source fails", async () => {
  const borrower = await login();
  const reversed = (
    await ask(
      borrower,
      "If I prepay fifty thousand, how much interest would I save? Also, why did my EMI increase?",
    )
  ).json();
  assert.deepEqual(
    reversed.parts.map((p: { title: string }) => p.title),
    ["Prepayment estimate", "Your instalment"],
  );
  const missing = (
    await ask(borrower, "Why was my EMI higher and what if I prepay?")
  ).json();
  assert.match(missing.text, /₹278.56[\s\S]+How much would you like to prepay/);
  assert.ok(!missing.text.includes("₹50,000"));
  assert.equal(missing.parts[1].visual, undefined);
  assert.equal(
    (await system.engine.turn(borrower.id, "twenty thousand rupees", "voice"))
      .amount,
    2000000,
  );
  const three = (
    await ask(
      borrower,
      "What is my next EMI? Show my latest payment. What is my loan balance?",
    )
  ).json();
  assert.deepEqual(
    three.parts.map((p: { title: string }) => p.title),
    ["Your instalment", "Payment history", "Loan balance"],
  );
  assert.match(three.text, /14,122.04[\s\S]+PAY-804[\s\S]+3,00,000.00/);
  const forecast = (
    await ask(borrower, "If I prepay ₹50,000 would my EMI change?")
  ).json();
  assert.equal(forecast.parts, undefined);
  assert.match(forecast.text, /Keeping your EMI/);
  assert.equal(forecast.visual.unit, "payments");
  assert.deepEqual(forecast.visual.points.map((p: {value: number}) => p.value), [24, 20]);
  system.enterprise.faults.set(borrower.id, "policy-offline");
  const partial = (
    await ask(borrower, "Why did my EMI change? What if I prepay ₹50,000?")
  ).json();
  assert.match(
    partial.text,
    /10% to 12%[\s\S]+couldn’t verify the prepayment estimate/,
  );
  assert.ok(!partial.sources.includes("PP-03"));
  assert.ok(!partial.text.includes("12,393.94"));
  assert.ok(partial.parts[0].visual);
  assert.equal(partial.parts[1].visual, undefined);
});
test("payment history tables use only the borrower's matching ledger records; single answers stay concise", async () => {
  const s = await login();
  await system.db.query("INSERT INTO payment VALUES ('PAY-T53','asha','loan','posted',123405,'2026-11-10','Loan instalment')");
  try {
    const history = (await ask(s, "Show my payment history as a table")).json();
    assert.deepEqual(history.visual.rows, [
      { id: "PAY-804", posted: "2026-11-20", status: "failed", amount: 840000 },
      { id: "PAY-T53", posted: "2026-11-10", status: "posted", amount: 123405 },
    ]);
    assert.match(history.visual.summary, /2 loan payments/);
    assert.deepEqual(history.sources, ["PAY-804", "PAY-T53"]);
    assert.match(history.text, /8,400.00[\s\S]+1,234.05/);
    const last = (await ask(s, "Show my latest payment")).json();
    assert.equal(last.visual, undefined);
    assert.match(last.text, /PAY-804/);
    const failed = (await ask(s, "Show my failed payments")).json();
    assert.equal(failed.visual.rows.length, 1);
    assert.equal(failed.visual.rows[0].id, "PAY-804");
    assert.equal((await ask(s, "Prepayment")).json().visual, undefined);
    const asTable = (await ask(s, "Show the interest saved if I prepay ₹50,000 as a table")).json();
    assert.equal(asTable.visual.view, "table");
  } finally {
    await system.db.query("DELETE FROM payment WHERE id='PAY-T53'");
  }
});
test("policy questions use published rules across text and voice and never prepare a dispute", async () => {
  const s = await login();
  const overview = (await ask(s, "Tell me company policies")).json();
  assert.deepEqual(overview.sources, ["PP-03", "CARD-01"]);
  assert.match(overview.text, /1%/);
  assert.match(overview.text, /loan payment marked failed/);
  assert.match(overview.text, /posted card charge/);
  const followup = await system.engine.turn(s.id, "What about the card one?", "voice");
  assert.deepEqual(followup.sources, ["CARD-01"]);
  assert.match(followup.text, /last six months/);
  assert.equal(followup.action, undefined);
  assert.deepEqual((await system.engine.turn(s.id, "What about the Card 1", "voice")).sources, ["CARD-01"]);
  assert.deepEqual((await ask(s, "fees")).json().sources, ["PP-03"]);
  assert.deepEqual((await ask(s, "Am I eligible for partial prepayment?")).json().sources, ["PP-03"]);
  assert.deepEqual((await ask(s, "Can I dispute a posted card charge?")).json().sources, ["CARD-01"]);
  for (const words of ["What is the company's pet insurance policy?", "What is your foreclosure penalty waiver policy?", "What is your minimum prepayment policy for ₹10,000?", "Is arbitration covered under your card dispute policy?"]) {
    const missing = (await ask(s, words)).json();
    assert.match(missing.text, /couldn’t find a published/i);
    assert.deepEqual(missing.sources, []);
    assert.equal(missing.amount, undefined);
  }
  const combined = (await ask(s, "Tell me company policies and what is my loan balance?")).json();
  assert.deepEqual(combined.parts.map((part: {title: string}) => part.title), ["Servicing policies", "Loan balance"]);
  const state = await system.engine.getSession(s.id);
  assert.equal(state.action, null);
  assert.equal(state.last_quote, null);
  system.enterprise.faults.set(s.id, "policy-offline");
  const outage = await system.engine.turn(s.id, "Tell me company policies", "voice");
  assert.match(outage.text, /can’t reach the policy system/i);
  assert.deepEqual(outage.sources, []);
  assert.ok(!outage.text.includes("1%"));
  system.enterprise.faults.delete(s.id);
});
test("policy knowledge publishes only clauses of the currently effective product version", async () => {
  const s = await login();
  await system.db.query("INSERT INTO policy VALUES ('PP-KNOW-TEST','loan','2026-12-01',175)");
  try {
    await system.db.query("INSERT INTO policy_clause VALUES ('PP-KNOW-TEST','prepayment','The partial prepayment fee is {fee}.')");
    const current = (await ask(s, "Show the loan policies")).json();
    assert.deepEqual(current.sources, ["PP-03"]);
    assert.match(current.text, /1%/);
    await system.db.query("UPDATE policy SET effective='2026-11-26' WHERE version='PP-KNOW-TEST'");
    const revised = (await ask(s, "Show the loan policies")).json();
    assert.equal(revised.text, "The partial prepayment fee is 1.75%.");
    assert.deepEqual(revised.sources, ["PP-KNOW-TEST"]);
    const removed = (await ask(s, "What is the loan dispute policy?")).json();
    assert.deepEqual(removed.sources, []);
    assert.match(removed.text, /couldn’t find/);
  } finally {
    await system.db.query("DELETE FROM policy_clause WHERE version='PP-KNOW-TEST'");
    await system.db.query("DELETE FROM policy WHERE version='PP-KNOW-TEST'");
  }
});
test("quotes support corrections, dated repeats, current posted balance and policy failure", async () => {
  const s = await login();
  assert.match((await ask(s, "Prepay 50,000")).json().text, /11,893.94/);
  const previous = (await ask(s, "Actually make that 20000")).json();
  assert.match(previous.text, /5,083.08/);
  assert.match(
    previous.speech,
    /^five thousand eighty-three rupees and eight paise estimated net saving/,
  );
  await system.db.query(
    "UPDATE loan SET evidence=jsonb_set(evidence,'{principal}','29000000') WHERE borrower='asha'",
  );
  assert.deepEqual((await ask(s, "Repeat that estimate")).json(), previous);
  assert.notEqual(
    (await ask(s, "Calculate it now")).json().text,
    previous.text,
  );
  system.enterprise.faults.set(s.id, "policy-offline");
  assert.equal((await ask(s, "Calculate it now")).statusCode, 503);
});
test("six-month window and superseded reads", async () => {
  const s = await login();
  const history = (await ask(s, "Show failed payments")).json();
  assert.deepEqual(history.sources, ["PAY-804"]);
  system.enterprise.faults.set(s.id, "slow-payment");
  const slow = ask(s, "Show failed payments").then((r) => r.statusCode);
  await new Promise((r) => setTimeout(r, 80));
  await ask(s, "EMI");
  assert.equal(await slow, 409);
});
test("cache follows the effective policy version, reuses its body and preserves dated repeats", async () => {
  const s = await login();
  const first = (await ask(s, "Prepay 20000")).json();
  await ask(s, "Prepay 20000");
  const trace = (
    await system.app.inject({ url: "/api/traces", cookies: { sid: s.sid } })
  ).json();
  assert.ok(
    trace
      .at(-1)
      .spans.some(
        (x: { operation: string }) => x.operation === "policy.cache.hit",
      ),
  );
  await system.db.query(
    "INSERT INTO policy VALUES ('FUTURE-TEST','loan','2026-12-01',200)",
  );
  const current = (
    await system.enterprise.call(
      "policy",
      { product: "loan", date: "2026-11-30" },
      s.id,
    )
  ).version;
  const next = (
    await system.enterprise.call(
      "policy",
      { product: "loan", date: "2026-12-01" },
      s.id,
    )
  ).version;
  assert.equal(current, "PP-03");
  assert.equal(next, "FUTURE-TEST");
  await system.db.query(
    "UPDATE policy SET effective='2026-11-26' WHERE version='FUTURE-TEST'",
  );
  assert.deepEqual((await ask(s, "Repeat that estimate")).json(), first);
  const fresh = (await ask(s, "Calculate it now")).json();
  assert.ok(fresh.sources.includes("FUTURE-TEST"));
  assert.match(fresh.text, /fee ₹400.00/);
});
test("loan and card reuse the executor, race, lost receipt, restart and isolate borrowers", async () => {
  const s = await login();
  const other = await login("dev");
  const loan = (await ask(s, "Dispute PAY-804")).json();
  assert.equal((await confirm(other, loan.action)).statusCode, 409);
  system.enterprise.faults.set(s.id, "case-ack-lost");
  const pair = await Promise.all([
    confirm(s, loan.action),
    confirm(s, loan.action),
  ]);
  const reference = pair[0].json().receipt;
  assert.ok(reference);
  assert.equal(pair[1].json().receipt, reference);
  assert.deepEqual(pair.map((r) => r.json().title).sort(), [
    "Already confirmed",
    "Dispute received",
  ]);
  const counts = await system.db.query(
    "SELECT count(*)::int n FROM service_case c JOIN case_audit a ON c.id=a.case_id WHERE request_key=$1",
    [loan.action],
  );
  assert.equal(counts.rows[0].n, 1);
  assert.equal(
    (
      await system.app.inject({
        url: "/api/cases/" + reference,
        cookies: { sid: other.sid },
      })
    ).statusCode,
    404,
  );
  await system.app.close();
  system = await build({ databaseUrl: url, readbackRenderer });
  await system.app.ready();
  const recovered = (await confirm(s, loan.action)).json();
  assert.equal(recovered.receipt, reference);
  assert.equal(recovered.title, "Already confirmed");
  assert.equal(
    (
      await system.app.inject({ url: "/api/session", cookies: { sid: s.sid } })
    ).json().reviewedAction,
    loan.action,
  );
  const card = (await ask(s, "Dispute card charge")).json();
  assert.match(card.text, /Market Lane Books/);
  const receipt = (await confirm(s, card.action)).json();
  assert.ok(receipt.receipt);
  assert.notEqual(receipt.receipt, reference);
  assert.match((await ask(s, "case status")).json().text, /CARD-245/);
});
test("cancel and changed selection invalidate earlier confirmations", async () => {
  const s = await login();
  const first = (await ask(s, "Dispute PAY-804")).json();
  await ask(s, "cancel");
  assert.equal((await confirm(s, first.action)).statusCode, 409);
  const second = (await ask(s, "Dispute PAY-804")).json();
  await ask(s, "Dispute card");
  assert.equal((await confirm(s, second.action)).statusCode, 409);
});
test("without a visible review, spoken confirmation requires complete verified audio for the active owned action", async () => {
  const s = await login(),
    other = await login("dev");
  const review = await system.engine.turn(s.id, "Dispute PAY-804", "voice");
  assert.match(
    review.readback!,
    /Loan instalment\. Reference P A Y eight zero four\. Amount eight thousand four hundred rupees\. Status failed\./,
  );
  const path = "/api/actions/" + review.action + "/readback";
  const audio = (owner = s) =>
    system.app.inject({
      method: "POST",
      url: path + "/audio",
      cookies: { sid: owner.sid },
    });
  const playback = (
    playbackId: string,
    owner = s,
    method: "POST" | "DELETE" = "POST",
  ) =>
    system.app.inject({
      method,
      url: path,
      cookies: { sid: owner.sid },
      payload: { playbackId },
    });
  const sayConfirm = () => system.engine.turn(s.id, "I confirm", "voice");

  const help = await system.engine.turn(
    s.id,
    "Can I confirm the dispute?",
    "voice",
  );
  assert.equal(help.title, "How to confirm");
  assert.equal(help.receipt, undefined);
  for (const phrase of [
    "Can you, uh, read back the full payment",
    "I cannot hear",
    "Payment details again",
    "Read the payment details again",
  ]) {
    const replay = await system.engine.turn(s.id, phrase, "voice");
    assert.equal(replay.action, review.action, phrase);
  }
  assert.equal((await sayConfirm()).title, "Review required");
  assert.equal((await audio(other)).statusCode, 409);
  assert.equal((await playback(randomUUID())).statusCode, 409);
  const first = await audio();
  assert.equal(first.statusCode, 200);
  assert.match(String(first.headers["content-type"]), /^audio\/wav/);
  assert.equal(first.headers["cache-control"], "no-store");
  const interrupted = String(first.headers["x-readback-playback"]);
  assert.equal((await playback(interrupted)).statusCode, 409);
  assert.equal((await playback(interrupted, s, "DELETE")).statusCode, 204);
  await delay(voiceClipMs);
  assert.equal((await playback(interrupted)).statusCode, 409);
  assert.equal((await sayConfirm()).title, "Review required");

  const replay = await system.engine.turn(
    s.id,
    "Read the payment details again",
    "voice",
  );
  assert.equal(replay.action, review.action);
  assert.equal(replay.readback, review.readback);
  const second = await audio();
  assert.equal(second.statusCode, 200);
  const completed = String(second.headers["x-readback-playback"]);
  assert.notEqual(completed, interrupted);
  assert.deepEqual(renderedPayments.at(-1), {
    payment: "PAY-804",
    description: "Loan instalment",
    amount: 840000,
    status: "failed",
  });
  assert.equal(
    renderedPayments.length,
    1,
    "replay should reuse the verified audio",
  );
  await delay(voiceClipMs);
  assert.equal((await playback(completed, other)).statusCode, 409);
  assert.equal((await playback(completed)).statusCode, 204);
  assert.equal(
    (
      await system.db.query(
        "SELECT count(*)::int AS n FROM service_case WHERE request_key=$1",
        [review.action],
      )
    ).rows[0].n,
    0,
  );
  const thirdPlay = await audio();
  const abandoned = String(thirdPlay.headers["x-readback-playback"]);
  assert.equal((await playback(abandoned, s, "DELETE")).statusCode, 204);
  const { receipt } = await sayConfirm();
  assert.ok(receipt);
  assert.equal((await sayConfirm()).receipt, receipt);
});
test(
  "a retry after disconnection joins the same recording and exact audio stays scoped to the conversation",
  { timeout: 7000 },
  async () => {
    const origin = await system.app.listen({ host: "127.0.0.1", port: 0 });
    const original = await login();
    const differentConversation = await login();
    const openReview = (id: string) =>
      system.engine.turn(id, "Dispute PAY-804", "voice");
    const firstReview = await openReview(original.id);
    const action = firstReview.action!;
    const startAudio = (sid: string, action: string, signal?: AbortSignal) =>
      fetch(origin + "/api/actions/" + action + "/readback/audio", {
        method: "POST",
        headers: { cookie: "sid=" + encodeURIComponent(sid) },
        signal,
      });
    const selectedAttempt = async () =>
      (
        await system.db.query(
          "SELECT readback_playback_id FROM pending WHERE id=$1",
          [action],
        )
      ).rows[0].readback_playback_id;
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    duringRecording = async () => {
      entered();
      await ready;
    };
    const count = renderedPayments.length;
    try {
      const disconnect = new AbortController();
      const first = startAudio(original.sid, action, disconnect.signal);
      await started;
      const abortedId = await selectedAttempt();
      disconnect.abort();
      await assert.rejects(first, { name: "AbortError" });

      const next = startAudio(original.sid, action);
      for (let i = 0; i < 30 && (await selectedAttempt()) === abortedId; i++)
        await delay(10);
      assert.notEqual(await selectedAttempt(), abortedId);
      release();
      const second = await next;
      assert.equal(second.status, 200);
      assert.equal(await second.text(), "RIFF");
      assert.equal(renderedPayments.length, count + 1);
      const traces = (
        await system.app.inject({
          url: "/api/traces",
          cookies: { sid: original.sid },
        })
      ).json();
      assert.ok(
        traces.some((trace: { spans: { operation: string }[] }) =>
          trace.spans.some(
            (span) => span.operation === "voice.readback.cache.join",
          ),
        ),
      );

      assert.equal((await openReview(original.id)).action, action);
      await system.engine.turn(original.id, "Cancel", "voice");
      const reopened = await openReview(original.id);
      assert.notEqual(reopened.action, action);
      const reopenedAudio = await startAudio(original.sid, reopened.action!);
      assert.equal(reopenedAudio.status, 200);
      assert.equal(await reopenedAudio.text(), "RIFF");
      assert.equal(renderedPayments.length, count + 1);
      const isolated = await openReview(differentConversation.id);
      const isolatedAudio = await startAudio(
        differentConversation.sid,
        isolated.action!,
      );
      assert.equal(isolatedAudio.status, 200);
      assert.equal(await isolatedAudio.text(), "RIFF");
      assert.equal(renderedPayments.length, count + 2);
    } finally {
      release();
      duringRecording = undefined;
    }
  },
);
test("a visible review accepts explicit speech for either product, remembers repeated confirmations and isolates the current selection", async () => {
  for (const [prompt, payment] of [
    ["Dispute PAY-804", "PAY-804"],
    ["Dispute card two four five", "CARD-245"],
  ]) {
    const s = await login();
    const other = await login();
    const speak = (message: string) =>
      system.engine.turn(s.id, message, "voice");
    assert.equal((await speak("I confirm")).title, "No dispute to confirm");
    const draft = await speak(prompt);
    assert.equal((await displayed(other, draft.action!)).statusCode, 409);
    assert.equal((await speak("I confirm")).title, "Review required");
    assert.equal((await displayed(s, draft.action!)).statusCode, 204);
    assert.equal(
      (await system.engine.turn(s.id, "I confirm", "voice", undefined, null))
        .title,
      "Review required",
    );
    for (const [message, title] of [
      ["Can I confirm the dispute?", "How to confirm"],
      ["If I confirm, what happens?", "How to confirm"],
      ["I'll confirm", "How to confirm"],
      ["Okay", "How to confirm"],
      ["Not yet", "Take your time"],
      ["I do not confirm", "Take your time"],
      ["I confirm, wait", "Take your time"],
      ["Don't cancel", "Take your time"],
      ["Did it go through?", "Awaiting confirmation"],
      ["Did you file my dispute?", "Awaiting confirmation"],
      [
        "I confirm " + (payment === "PAY-804" ? "CARD-245" : "PAY-804"),
        "Check the payment",
      ],
    ]) {
      assert.equal((await speak(message)).title, title, message);
    }
    assert.equal(
      (
        await system.db.query("SELECT state FROM pending WHERE id=$1", [
          draft.action,
        ])
      ).rows[0].state,
      "pending",
    );
    const first = await speak("Yes, I confirm " + payment + ".");
    assert.equal(first.title, "Dispute received");
    assert.ok(first.receipt);
    const filed = await speak("Read the payment details again");
    assert.equal(filed.filedAction, draft.action);
    assert.equal(filed.action, undefined);
    assert.equal(filed.readback, draft.readback);
    const playbackUrl = "/api/actions/" + filed.filedAction + "/readback/audio";
    assert.equal(
      (
        await system.app.inject({
          url: playbackUrl,
          cookies: { sid: other.sid },
        })
      ).statusCode,
      409,
    );
    const filedAudio = await system.app.inject({
      url: playbackUrl,
      cookies: { sid: s.sid },
    });
    assert.equal(filedAudio.statusCode, 200);
    assert.equal(filedAudio.headers["x-readback-playback"], undefined);
    assert.equal(
      (await speak("Could you say that again?")).title,
      "Already confirmed",
    );
    for (const message of [
      "I confirm",
      "I confirm, I confirm",
      "Did I already confirm?",
      "Can I confirm the dispute?",
      prompt,
    ]) {
      const repeat = await speak(message);
      assert.equal(repeat.title, "Already confirmed", message);
      assert.equal(repeat.receipt, first.receipt);
      assert.match(repeat.speech!, /already confirmed.*anything else/i);
    }
    const records = await system.db.query(
      "SELECT count(*)::int n, count(a.case_id)::int AS audits FROM service_case c JOIN pending p ON c.request_key=p.id LEFT JOIN case_audit a ON c.id=a.case_id WHERE p.conversation=$1 AND c.payment=$2",
      [s.id, payment],
    );
    assert.deepEqual(records.rows[0], { n: 1, audits: 1 });
    assert.equal((await speak("Yes")).title, "What else can I help with?");
    assert.equal((await speak("No")).title, "You’re welcome");
    assert.equal((await speak("No, thanks")).title, "You’re welcome");
  }
});
test("corrections, unknown spoken references and cancellations cannot authorize the previous payment", async () => {
  const s = await login();
  const speak = (message: string) => system.engine.turn(s.id, message, "voice");
  const loan = await speak("Dispute PAY-804");
  await displayed(s, loan.action!);
  const card = await speak("No, I'm talking about card two four five");
  assert.match(card.text, /CARD-245 · Market Lane Books/);
  assert.equal((await displayed(s, loan.action!)).statusCode, 409);
  assert.equal((await speak("I confirm")).title, "Review required");
  await displayed(s, card.action!);
  assert.equal(
    (
      await system.engine.turn(
        s.id,
        "I confirm",
        "voice",
        undefined,
        loan.action,
      )
    ).title,
    "Review required",
  );
  const missing = await speak("I meant card two four nine");
  assert.equal(missing.action, undefined);
  assert.match(missing.text, /couldn’t find CARD-249/);
  assert.equal((await confirm(s, card.action!)).statusCode, 409);
  assert.equal((await speak("I confirm")).receipt, undefined);
  const corrected = await speak("I meant the loan, not the card");
  assert.match(corrected.text, /PAY-804/);
  await displayed(s, corrected.action!);
  await speak("I've changed my mind");
  assert.equal((await speak("I confirm")).title, "Dispute cancelled");
  assert.equal(
    (
      await system.db.query("SELECT last_case FROM conversation WHERE id=$1", [
        s.id,
      ])
    ).rows[0].last_case,
    null,
  );
});
test("an interruption during the slow pre-submission check leaves the dispute as a draft", async () => {
  const s = await login();
  const draft = await system.engine.turn(s.id, "Dispute PAY-804", "voice");
  await displayed(s, draft.action!);
  system.enterprise.faults.set(s.id, "slow-payment");
  const controller = new AbortController();
  const pending = system.engine.turn(
    s.id,
    "I confirm",
    "voice",
    controller.signal,
  );
  await delay(75);
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(
    (
      await system.db.query("SELECT state FROM pending WHERE id=$1", [
        draft.action,
      ])
    ).rows[0].state,
    "pending",
  );
});
test("a payment changed after read-back requires fresh confirmation", async () => {
  const s = await login();
  const preview = (await ask(s, "Dispute PAY-804")).json();
  const spoken = await login();
  const visible = await system.engine.turn(
    spoken.id,
    "Dispute PAY-804",
    "voice",
  );
  await displayed(spoken, visible.action!);
  await system.db.query("UPDATE payment SET amount=810000 WHERE id='PAY-804'");
  const outdated = await system.engine.turn(
    spoken.id,
    "Yes, please open the case",
    "voice",
  );
  assert.equal(outdated.title, "Payment details changed");
  assert.equal(outdated.receipt, undefined);
  assert.equal(outdated.reviewCleared, true);
  assert.equal((await confirm(s, preview.action)).statusCode, 409);
  const count = await system.db.query(
    "SELECT count(*)::int n FROM service_case WHERE request_key=$1",
    [preview.action],
  );
  assert.equal(count.rows[0].n, 0);
  const changed = (await ask(s, "Dispute PAY-804")).json();
  assert.match(changed.text, /8,100.00/);
  assert.ok((await confirm(s, changed.action)).json().receipt);
});
