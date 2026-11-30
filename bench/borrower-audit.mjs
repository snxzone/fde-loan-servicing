import assert from "node:assert/strict";
import { makeWav, transcribePlayout } from "./playout-capture.mjs";

const facts = {
  asha: {payment:"PAY-804", amount:"₹8,400.00", spokenRef:"pay eight zero four", emiChange:"₹278.56", net:"₹5,083.08",
    delta:/278(?:\.56| rupees)|two hundred (?:and )?seventy.eight/i, saving:/5,?083|five thousand (?:and )?eighty.three/i},
  dev: {payment:"PAY-901", amount:"₹4,990.00", spokenRef:"pay nine zero one", emiChange:"₹40.00", net:"₹3,781.04",
    delta:/\b(?:forty|40)\b/i, saving:/3,?781|three thousand seven hundred (?:and )?eighty.one/i},
};
const absence = /\b(?:no|none|didn.t find|couldn.t find|could not find|did not find|aren.t any|don.t (?:see|show)|no matching)\b/i;

export function borrowerAuditReport(mode, borrower, results) {
  const requested = borrower === "asha" ? 17 : 16;
  const completed = results.filter(row => row.borrower === borrower && Array.isArray(row.reply)).length;
  return {mode, borrower, requested, completed, complete: completed === requested && !results.some(row => row.error), results};
}

export async function runBorrowerAudit({page, runtime, borrower, voice, say, connectMicrophone, spokenTurn, results,
  setDropHandoff, droppedHandoffs, checkpoint}) {
  const expected = facts[borrower];
  assert.ok(expected, "Choose a seeded audit borrower");
  if (borrower === "dev") await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/api/demo/session") && response.ok()),
    page.getByLabel("Borrower").selectOption("dev"),
  ]);
  if (voice) await connectMicrophone();
  const sqlCases = async () => (await runtime.db.query(
    "SELECT c.payment,c.status,c.case_number,COUNT(a.case_id)::int AS audits FROM service_case c LEFT JOIN case_audit a ON c.id=a.case_id WHERE c.borrower=$1 GROUP BY c.id ORDER BY c.case_number", [borrower])).rows;
  const bodies = () => page.locator("article");
  const input = page.getByLabel("Your question");
  async function type(prompt) {
    await input.fill(prompt);
    await page.getByRole("button",{name:"Send",exact:true}).click();
  }
  async function save(row, reply) {
    row.borrower = borrower;
    row.reply = await reply.locator(".reply-text").allTextContents();
    const tables = await reply.getByRole("table").allInnerTexts();
    if (tables.length) row.tables = tables;
    const count = await bodies().count();
    assert.equal(await page.locator(".user-msg").count(), count);
    assert.equal(count, results.length, "An utterance produced more than one visible reply");
    await checkpoint();
  }
  async function answer(prompt, visibleFacts, spokenFacts, negative) {
    const index = await bodies().count();
    const start = performance.now();
    if (voice) await spokenTurn(prompt, /\S/, /\S/);
    else await type(prompt);
    const reply = bodies().nth(index);
    await reply.locator(".reply-text").first().waitFor();
    if (!voice) results.push({prompt,visibleMs:Math.round(performance.now()-start),correctCard:true});
    const row = results.at(-1);
    row.input = prompt;
    const body = await reply.innerText();
    let aloud;
    if (voice) {
      const capture = await page.evaluate(() => window.takeOutputCapture());
      assert.ok(capture.first >= 0, "No audible samples after the user's question");
      const verification = await transcribePlayout(makeWav(Buffer.from(capture.pcm,"base64"),capture.rate), borrower + "-" + index + ".wav");
      aloud = row.audibleTranscript = verification.text;
    }
    try {
      for (const pattern of visibleFacts) assert.match(body, pattern, prompt + " on screen: " + body);
      if (voice) for (const pattern of spokenFacts) assert.match(aloud, pattern, prompt + " in recorded audio: " + aloud);
      if (negative) {
        assert.doesNotMatch(body, negative, prompt);
        if (voice) assert.doesNotMatch(aloud, negative, prompt);
      }
    } catch (error) {
      row.error = error.message;
      row.correctCard = false;
      if (voice) {
        row.voiceEvents = await page.evaluate(() => {
          const meter = window.meter;
          return meter.received.filter(event => event.time >= meter.end - 6000);
        });
        const traces = await page.evaluate(async () => (await fetch("/api/traces")).json());
        row.operations = traces.findLast(trace => trace.spans.some(s => s.operation.startsWith("voice.turn.")))?.spans.map(s => s.operation);
      }
    }
    await save(row,reply);
    return row;
  }
  async function review(prompt, payment, amount, drop = false) {
    const index = await bodies().count();
    const before = droppedHandoffs();
    let audio;
    if (voice) {
      const clips = await page.evaluate(() => window.meter.clips.length);
      const bytes = page.waitForResponse(r => r.ok() && r.url().endsWith("/readback/audio"), {timeout:65000});
      setDropHandoff(drop);
      try {
        await say(prompt);
        const recordedWav = await (await bytes).body();
        await page.waitForFunction(i => window.meter.clips[i]?.ended && window.meter.clips[i].levels.length > 10, clips, {timeout:60000});
        const recorded = await transcribePlayout(recordedWav, borrower + "-" + payment + ".wav");
        assert.match(recorded.text, payment === "CARD-245" ? /2,?450|two thousand four hundred (?:and )?fifty/i
          : borrower === "asha" ? /8,?400|eight thousand four hundred/i : /4,?990|four thousand nine hundred (?:and )?ninety/i);
        assert.match(recorded.text, payment === "CARD-245" ? /posted/i : /failed/i);
        audio = {audibleTranscript:recorded.text, spokenVerified:true, verifiedReadbackPlayed:true};
      } finally { setDropHandoff(false); }
    } else await type(prompt);
    const reply = bodies().nth(index);
    await reply.getByRole("heading", {name:"Review your dispute"}).waitFor({timeout:30000});
    const body = await reply.innerText();
    assert.ok(body.includes(payment) && body.includes(amount), body);
    const row = {prompt,correctCard:true,...audio};
    if (drop && voice) {
      const traces = await page.evaluate(async () => (await fetch("/api/traces")).json());
      const last = traces.findLast(t => t.spans.some(s => s.operation.startsWith("voice.turn.")));
      assert.ok(last?.spans.some(s => s.operation === "voice.turn.settled"), "Missing transcript recovery for dispute review");
      row.handoffSuppressed = true;
      row.providerHandoffsDropped = droppedHandoffs()-before;
      row.recoveredFromTranscript = true;
    }
    results.push(row);
    await save(row,reply);
  }
  const loan = expected.payment;
  assert.deepEqual(await sqlCases(),[]);
  const emi = await answer(voice ? "Why did my E M I change?" : "Why did my EMI change?",
    [new RegExp(expected.emiChange.replace(/[.]/g,"\\.")),borrower === "asha" ? /10% to 12%/ : /reason|cause/i],
    [expected.delta,borrower === "asha" ? /rate|reset/i : /reason|cause|record|why/i]);
  if (!voice) {
    const requests = await page.evaluate(async () => (await fetch("/api/traces")).json());
    emi.operations = requests.findLast(trace => trace.spans.some(s => s.operation === "query.emi"))?.spans.map(s => s.operation);
    assert.ok(emi.operations?.includes("enterprise.loans"), "EMI must retrieve the current loan");
    assert.ok(!emi.operations.includes("model.intent"), "Typed EMI took the model planner path");
  }
  const compound = await answer(voice
    ? "Why did my E M I go up and how much interest could I save if I prepay fifty thousand rupees today?"
    : "Why did my EMI go up and how much interest could I save if I prepay ₹50,000 today?",
    [new RegExp(expected.emiChange.replace(/[.]/g,"\\.")), borrower === "asha" ? /11,893.94/ : /8,470.44/],
    [expected.delta, borrower === "asha" ? /11,?893|eleven thousand eight hundred (?:and )?ninety.three/i : /8,?470|eight thousand four hundred (?:and )?seventy/i]);
  assert.equal(compound.reply.length, 2, "Compound question lost an answer");
  await answer("Show my failed payments in October.",
    borrower === "asha" ? [absence] : [/PAY-901/, /4,990/, /4 Oct 2026|2026-10-04/],
    borrower === "asha" ? [absence] : [/4,?990|four thousand nine hundred (?:and )?ninety/i,/failed/i],
    /PAY-804|PAY-502|CARD-245/);
  await answer("Show my successful payments.", [absence], [absence], /PAY-804|PAY-901|PAY-502|CARD-245|₹/);
  await answer(voice ? "If I prepay twenty thousand rupees every month, how much interest would I save?" : "If I prepay 20000 every month, how much interest would I save?",
    [/single|one.time|just once/i], [/single|one.time|once/i], /₹|net saving of|estimated net saving/i);
  await answer(voice ? "Can I prepay five thousand yen?" : "Can I prepay 5000 yen?",
    [/rupees|\bINR\b/i], [/rupees|I\s*N\s*R/i], /₹|net saving of|estimated net saving/i);

  await review("I want to dispute my failed loan payment.", loan,expected.amount,true);
  await answer(voice ? "What if I prepay twenty thousand rupees today?" : "What if I prepay 20000 today?",
    [new RegExp(expected.net.replace(/[.]/g,"\\.")),/₹200\.00/], [expected.saving]);
  await answer("I confirm.",[/Which action\?|which payment|review/i],[/dispute|review|payment|confirm which/i],/Dispute received|case .* is open/i);
  assert.deepEqual(await sqlCases(),[], "Bare confirmation after a quote created a case");
  await review("I want to dispute my failed loan payment.",loan,expected.amount);
  await answer("I confirm.", [/Dispute received/,new RegExp(loan)], [/open|filed|received|created/i]);
  const loanCase = (await sqlCases())[0];
  assert.equal(loanCase?.payment, loan);
  assert.equal(loanCase.audits, 1);
  if (borrower === "asha") {
    await review("I want to dispute my posted card charge.", "CARD-245", "₹2,450.00");
    await answer("I confirm.", [/Dispute received/, /CARD-245/], [/open|filed|received|created/i]);
  } else await answer("I want to dispute my posted card charge.",[absence],[absence],/CARD-245|₹2,450/);
  const status = await answer("What is the status of my dispute for " + (voice ? expected.spokenRef : loan) + "?",
    [new RegExp(loan),new RegExp("\\b"+loanCase.case_number+"\\b"), /\bOpen\b/i], [/\bopen\b/i], /CARD-245/);
  status.cases = await sqlCases();
  assert.deepEqual(status.cases.map(c=>c.payment), borrower === "asha" ? [loan,"CARD-245"] : [loan]);
  assert.ok(status.cases.every(c => c.status === "Open" && c.audits === 1));
  await answer("Please escalate my loan dispute.",[new RegExp(loan), /confirm|supervisor/i],[/confirm|supervisor/i]);
  assert.ok((await sqlCases()).every(c => c.status === "Open"), "The escalation review wrote to the case");
  await answer("I confirm the escalation.",[new RegExp(loanCase.case_number), /escalated/i],[/escalated|supervisor/i]);
  const history = await answer("Show me my interaction history.", [new RegExp("Escalated case " + loanCase.case_number)], [/escalat/i]);
  history.cases = await sqlCases();
  assert.deepEqual(history.cases.map(c => c.status), borrower === "asha" ? ["Escalated","Open"] : ["Escalated"]);
  assert.equal(results.length, borrowerAuditReport(voice ? "voice-audit" : "audit", borrower, results).requested);
  await checkpoint();
}
