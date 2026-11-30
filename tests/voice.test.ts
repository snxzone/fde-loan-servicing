import test from "node:test";
import assert from "node:assert/strict";
import { delegate } from "../server/voice.ts";
import { caseSelection } from "../server/escalation.ts";
import { matchesReadback, readbackScript } from "../server/readback.ts";
import { classifyClipInput } from "../web/playback.ts";
import { SpeechDeltas, VoiceTranscript } from "../shared/voice-transcript.ts";
import { setTimeout as delay } from "node:timers/promises";

test("read-back detects amplified and delayed playback echo without masking a separate speaker", () => {
  const rate = 48000;
  const micLength = 2048;
  let seed = 1995;
  const waveform = (length: number) => {
    let smoothed = 0;
    return Float32Array.from({ length }, () => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      smoothed = 0.86 * smoothed + (seed / 4294967296 - 0.5) * 0.12;
      return smoothed;
    });
  };
  const clip = waveform(rate);
  const played = 0.8;
  const delay = 0.286;
  const end = Math.floor((played - delay) * rate);
  const echo = clip.slice(end - micLength, end).map((value) => value * 1.5);
  const differentVoice = waveform(micLength);
  const match = classifyClipInput(clip, rate, micLength);
  assert.equal(match(echo, played), "echo");
  // The caller is audible but has half the RMS of the amplified speaker.
  // A correlation-only detector called this mixture pure echo and swallowed "wait".
  const softCaller = echo.map((v, i) => v + 0.8 * differentVoice[i]);
  assert.equal(match(softCaller, played), "caller");
  assert.equal(
    match(
      echo.map((value, i) => value * (i % 2 ? 1 : -1)),
      played + 0.016,
    ),
    "echo",
  );
  assert.notEqual(match(differentVoice, played + 0.15), "echo");
  assert.notEqual(
    match(
      echo.map((value, i) => value + 2 * differentVoice[i]),
      played + 0.15,
    ),
    "echo",
  );
});

test("read-back validation checks the description, full reference, exact paise and status", () => {
  const payment = {
    payment: "CARD-245",
    description: "Market Lane Books",
    amount: 245008,
    status: "posted",
  };
  const actual =
    "Market Lane Books. Reference C-A-R-D-245. Amount ₹2,450.08. Status posted.";
  assert.ok(matchesReadback(actual, payment));
  assert.ok(
    matchesReadback(
      actual.replace("Status posted", "Status is posted"),
      payment,
    ),
  );
  assert.ok(matchesReadback(readbackScript(payment), payment));
  for (const invalid of [
    actual.replace("Books", "Bookshop"),
    actual.replace("245.", "254."),
    actual.replace("2,450.08", "2,450.80"),
    actual.replace("₹2,450.08", "about 2,450.08 rupees"),
    actual.replace("posted", "not posted"),
    actual + " A case has already been opened.",
    "<say>" + actual + "</say>",
  ])
    assert.equal(matchesReadback(invalid, payment), false, invalid);
});
test("late transcript joins its pending delegation", async () => {
  const spoken: string[] = [];
  const handle = delegate(
    async (text) => ({ title: "result", text, sources: [] }),
    (_, text) => spoken.push(text),
    () => {},
  );
  const inflight = handle({
    type: "session.delegation.created",
    offset_ms: 130,
    delegation: { id: "late", target: "client" },
  });
  await handle({
    type: "session.input_transcript.delta",
    start_ms: 10,
    end_ms: 120,
    delta: "my EMI",
  });
  await inflight;
  assert.deepEqual(spoken, ["my EMI"]);
});
const answer = (text: string) => ({ title: "verified", text, sources: [] });
test("a repeated read without a delegation produces one verified answer; a late delegation reuses it", async () => {
  let runs = 0;
  const cards: string[] = [];
  const handle = delegate(
    async (text) => {
      runs++;
      return answer(text);
    },
    () => {},
    (r) => cards.push(r.text),
    10,
  );
  await handle({
    type: "session.input_transcript.delta",
    delta: "Why did my E M I change?",
    start_ms: 1,
    end_ms: 99,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  await handle({
    type: "session.delegation.created",
    offset_ms: 120,
    delegation: { target: "client", id: "late" },
  });
  await handle({
    type: "session.input_transcript.delta",
    delta: "I confirm.",
    start_ms: 121,
    end_ms: 200,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(runs, 1);
  assert.equal(cards.length, 1);
});
const event = (id: string, offset_ms: number) => ({
  type: "session.delegation.created",
  offset_ms,
  delegation: { id, target: "client" },
});
const fragment = (delta: string, start_ms: number, end_ms: number) => ({
  type: "session.input_transcript.delta",
  delta,
  start_ms,
  end_ms,
});
test("a handoff at the start of the final word consumes it once across the voice server and the chat", async () => {
  const transcript = new VoiceTranscript(), turns: string[] = [];
  const handle = delegate(async words => { turns.push(words); return answer(words); },
    () => {}, result => { transcript.acknowledge(result.voiceStartMs, result.voiceEndMs); });
  for (const [words, start, end] of [["Escalate my card ", 10, 110], ["dispute", 120, 160]] as const) {
    transcript.add(start, end, words);
    await handle(fragment(words, start, end));
  }
  await handle(event("case-review", 120));
  assert.deepEqual(transcript.prompts(), []);
  await handle(fragment("I confirm", 200, 260));
  await handle(event("consent", 260));
  assert.deepEqual(turns, ["Escalate my card dispute", "I confirm"]);
  await handle({type:"session.closed"});
});

test("a late spoken amount completes a single quote even when a handoff arrives after local speech ended", async () => {
  const turns: string[] = [];
  const handle = delegate(async words => answer(words), () => {}, reply => turns.push(reply.voicePrompt), 12);
  await handle({type:"client.speech.started", utterance:1});
  await handle(fragment("What if I prepay", 20, 750));
  await handle({type:"client.speech.ended", utterance:1});
  const early = handle(event("partial-quote", 755));
  await new Promise(resolve => setTimeout(resolve, 370));
  assert.deepEqual(turns, []);
  await handle(fragment(" twenty thousand", 755, 1200));
  await handle(fragment(" rupees", 1200, 1370));
  await early;
  await handle(event("late-quote", 1370));
  assert.deepEqual(turns, ["What if I prepay twenty thousand rupees"]);
  await handle({type:"session.closed"});
});
test("a spoken case review distinguishes transaction references from card numbers and accepts grouped case digits", async () => {
  for (const example of ["case eleven oh four", "case number is eleven o four", "case one one zero four", "case one thousand one hundred and four", "case 1104"]) {
    assert.equal(caseSelection(example).number, 1104);
  }
  assert.equal(caseSelection("case eleven twenty-five").number, 1125);
  const spoken: string[] = [];
  const handle = delegate(async () => answer("Case 1104 for CARD-245 is open."),
    (_, text, silent) => {if (!silent) spoken.push(text);}, () => {});
  await handle(fragment("Escalate my dispute", 1, 100));
  await handle(event("review-ref", 100));
  assert.deepEqual(spoken, ["Case 1104 for payment reference C A R D two four five is open."]);
  await handle({type:"session.closed"});
});
test("recognized questions without delegation get one visible and spoken result, including failed lookups", async () => {
  const turns: string[] = [], prompts: string[] = [], spoken: string[] = [];
  const handle = delegate(async (words) => {
    turns.push(words);
    if (turns.length === 2) throw Error("backend unavailable");
    return answer("Current policy terms");
  }, (_, text, silent) => { if (!silent) spoken.push(text); }, reply => prompts.push(reply.voicePrompt), 8);
  for (const [i, words] of ["Tell me company policies", "My question about something unfamiliar", "[noise]", "um", " [sniff"].entries()) {
    await handle({type: "client.speech.started", utterance: i + 1});
    await handle(fragment(words, 100 * i + 1, 100 * i + 90));
    await handle({type: "client.speech.ended", utterance: i + 1});
    await delay(30);
    await handle(event("late-" + i, 100 * i + 92));
  }
  assert.deepEqual(turns, ["Tell me company policies", "My question about something unfamiliar"]);
  assert.deepEqual(prompts, turns);
  assert.equal(spoken.length, 2);
  assert.match(spoken[1], /couldn’t verify/);
  await handle({type: "session.closed"});
});
test("a split or incomplete sound annotation does not swallow nearby speech", () => {
  const input = new SpeechDeltas();
  assert.equal(input.read(" [sniff", 1, 80).trim(), "");
  assert.equal(input.read("ling] Tell me ", 80, 160), " Tell me ");
  assert.equal(input.read("company policies [noise]", 160, 240), "company policies ");
  assert.equal(input.read("[breath", 310, 350), "");
  input.start();
  assert.equal(input.read("What about the card one?", 500, 600), "What about the card one?");
});
test("a sound without words preserves a slow policy read, while an actual interruption replaces it", async () => {
  for (const replacement of [undefined, "Why did my EMI change?"]) {
    const replies: string[] = [], spoken: string[] = [];
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    let lookupStarted = false;
    const handle = delegate(async (words) => {
      if (words.includes("policies")) { lookupStarted = true; await pending; }
      return answer(words);
    }, (_, text, silent) => { if (!silent) spoken.push(text); }, r => replies.push(r.voicePrompt), 8);
    await handle({type:"client.speech.started", utterance:1});
    await handle(fragment("Tell me company policies", 1, 80));
    await handle({type:"client.speech.ended", utterance:1});
    await delay(25);
    assert.ok(lookupStarted);
    await handle({type:"client.speech.started", utterance:2});
    release();
    await delay(10);
    assert.deepEqual(replies, []);
    await handle(fragment(replacement ?? "[noise]", 110, 175));
    await handle({type:"client.speech.ended", utterance:2});
    await delay(325);
    assert.deepEqual(replies, [replacement ?? "Tell me company policies"]);
    assert.deepEqual(spoken, replies);
    await handle({type:"session.closed"});
  }
});
test("an open noise gate cannot hold an intelligible read forever", {timeout: 6500}, async () => {
  const replies: string[] = [];
  const handle = delegate(async (words) => answer(words), () => {}, r => replies.push(r.voicePrompt), 8);
  await handle({type: "client.speech.started", utterance:1});
  await handle(fragment("Tell me company policies", 1, 80));
  await delay(4650);
  assert.deepEqual(replies, ["Tell me company policies"]);
  await handle({type: "session.closed"});
});
test("a sound between transcription and the provider handoff cannot orphan a recognized question", async () => {
  const prompts: string[] = [];
  const handle = delegate(async (words) => answer(words), () => {}, r => prompts.push(r.voicePrompt), 8);
  await handle({type: "client.speech.started", utterance: 1});
  await handle(fragment("Tell me company policies", 1, 80));
  const provider = handle(event("policy", 82));
  await handle({type: "client.speech.ended", utterance: 1});
  await handle({type: "client.speech.started", utterance: 2});
  await handle(fragment(" [sniff", 100, 140));
  await handle({type: "client.speech.ended", utterance: 2});
  await provider;
  await delay(35);
  assert.deepEqual(prompts, ["Tell me company policies"]);
  await handle({type: "session.closed"});
});
test("chat keeps recognized words across noise, matches replies by audio offset, and ignores a replay", () => {
  const draft = new VoiceTranscript();
  draft.start();
  draft.add(1, 90, "Tell me company policies");
  draft.start();
  draft.add(100, 110, "[noise]");
  assert.deepEqual(draft.prompts(), ["Tell me company policies"]);
  draft.start();
  draft.add(130, 160, "What about the card one?");
  assert.deepEqual(draft.acknowledge(1, 90), []);
  assert.deepEqual(draft.prompts(), ["What about the card one?"]);
  assert.equal(draft.acknowledge(1, 90), undefined);
  draft.add(1, 90, "Tell me company policies");
  draft.start();
  draft.add(175, 200, "New question");
  assert.deepEqual(draft.acknowledge(175, 200), ["What about the card one?"]);
  assert.deepEqual(draft.prompts(), []);
});
test("a topic word and its spoken amount are delivered once, after each utterance settles", async () => {
  const turns: string[] = [];
  const handle = delegate(
    async (text) => answer(text),
    () => {},
    (result) => turns.push(result.text),
    10,
  );
  await handle({ type: "client.speech.started", utterance: 1 });
  await handle(fragment("Prepayment", 1, 90));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(turns, []);
  await handle({ type: "client.speech.ended", utterance: 1 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  await handle(event("late-topic", 92));
  await handle({ type: "client.speech.started", utterance: 2 });
  await handle(fragment("twenty ", 120, 190));
  await new Promise((resolve) => setTimeout(resolve, 30));
  await handle(fragment("thousand rupees", 195, 330));
  await handle({ type: "client.speech.ended", utterance: 2 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  await handle(event("late-amount", 333));
  await handle({ type: "session.closed" });
  assert.deepEqual(turns, ["Prepayment", "twenty thousand rupees"]);
});
test("voice combines transcript fragments, binds results to the delegation and ignores replay", async () => {
  const spoken: string[] = [];
  const handle = delegate(
    async (text) => answer(text),
    (id, text) => spoken.push(id + " " + text),
    () => {},
  );
  await handle(fragment("twenty ", 2, 40));
  await handle(fragment("thousand", 41, 99));
  await handle(event("a", 100));
  await handle(event("a", 100));
  assert.deepEqual(spoken, ["a twenty thousand"]);
});
test("an early read delegation retains a second question in the same microphone turn", async () => {
  const turns: string[] = [];
  const handle = delegate(
    async (t) => answer(t),
    () => {},
    (r) => turns.push(r.text),
    15,
  );
  await handle({ type: "client.speech.started", utterance: 1 });
  await handle(fragment("Why did my EMI go up?", 10, 230));
  const first = handle(event("at-question-mark", 230));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(turns.length, 0);
  await handle(
    fragment(
      " And if I prepay fifty thousand, how much interest would I save?",
      251,
      810,
    ),
  );
  await handle({ type: "client.speech.ended", utterance: 1 });
  await first;
  await handle(event("after-both", 810));
  assert.deepEqual(turns, [
    "Why did my EMI go up? And if I prepay fifty thousand, how much interest would I save?",
  ]);
  await handle({ type: "session.closed" });
});
test("superseded lookup stays silent after a new utterance", async () => {
  let release!: () => void;
  const waiting = new Promise<void>((r) => (release = r));
  const spoken: string[] = [];
  const handle = delegate(
    async (text) => {
      if (text === "payments") await waiting;
      return answer(text);
    },
    (_, text) => spoken.push(text),
    () => {},
  );
  await handle(fragment("payments", 1, 20));
  const older = handle(event("first", 21));
  await handle(fragment("my EMI", 22, 40));
  await handle(event("second", 41));
  release();
  await older;
  assert.deepEqual(spoken, ["my EMI"]);
});
test("a correction just after the confirmation delegation is heard before submitting", async () => {
  const read: string[] = [];
  const handle = delegate(
    async (text) => {
      read.push(text);
      return answer(text);
    },
    () => {},
    () => {},
  );
  await handle(fragment("I confirm", 20, 120));
  const pending = handle(event("split-confirm", 125));
  await handle(fragment(", wait, not yet.", 145, 285));
  await pending;
  assert.deepEqual(read, ["I confirm, wait, not yet."]);
  await handle({ type: "session.closed" });
});
test("split consent joins only words actually spoken during the same reviewed turn", async () => {
  await Promise.all(["provider", "settled"].map(async mode => {
    const turns: [string, string | null | undefined][] = [];
    const handle = delegate(async (words, _signal, action) => {
      turns.push([words, action]); return answer(words);
    }, () => {}, () => {}, 25);
    await handle({type:"client.speech.started", utterance:1, reviewAction:"case-1001"});
    await handle(fragment("I confirm", 100, 250));
    const early = mode === "provider" ? handle(event("early", 250)) : Promise.resolve();
    await handle(fragment(" the", 250, 400));
    await handle({type:"client.speech.ended", utterance:1});
    await delay(600);
    assert.deepEqual(turns, []);
    await handle(fragment(" escalation", 1050, 1350));
    await early;
    await delay(80);
    await handle(event("replay", 1350));
    assert.deepEqual(turns, [["I confirm the escalation","case-1001"]]);
    await handle({type:"session.closed"});
  }));
});

test("an incomplete confirmation expires, yields to corrections, and cannot cross microphone turns", async () => {
  await Promise.all(["missing", "withdrawn", "interrupted"].map(async scenario => {
    const wordsSeen: string[] = [];
    const handle = delegate(async words => { wordsSeen.push(words); return answer(words); }, () => {}, () => {}, 25);
    await handle({type:"client.speech.started", utterance:1, reviewAction:"case-1001"});
    await handle(fragment("I confirm the", 100, 400));
    await handle({type:"client.speech.ended", utterance:1});
    const early = handle(event("early",400));
    await delay(400);
    assert.deepEqual(wordsSeen, []);
    if (scenario === "withdrawn") await handle(fragment(" escalation, wait, not yet", 450, 980));
    if (scenario === "interrupted") {
      await handle({type:"client.speech.started", utterance:2, reviewAction:"case-1002"});
      await handle(fragment("Escalation", 700, 900));
      await handle({type:"client.speech.ended", utterance:2});
      await handle(event("other-turn",900));
    }
    await early;
    assert.deepEqual(wordsSeen, [scenario === "missing" ? "I confirm the" : scenario === "withdrawn" ? "I confirm the escalation, wait, not yet" : "Escalation"]);
    await handle({type:"session.closed"});
  }));
});
test("a settled explicit confirmation can complete once without provider delegation only after the matching microphone turn ends", async () => {
  const read: string[] = [];
  const handle = delegate(
    async (text, _signal, action) => {
      read.push(text + ":" + action);
      return answer(text);
    },
    () => {},
    () => {},
    25,
  );
  await handle({
    type: "client.speech.started",
    utterance: 5,
    reviewAction: "card",
  });
  await handle(fragment("I ", 20, 100));
  await handle(fragment("confirm", 110, 180));
  await handle({ type: "client.speech.ended", utterance: 4 });
  await new Promise((r) => setTimeout(r, 45));
  assert.deepEqual(read, []);
  await handle({ type: "client.speech.ended", utterance: 5 });
  await new Promise((r) => setTimeout(r, 45));
  await handle(event("late-confirm", 190));
  await handle({ type: "client.speech.ended", utterance: 5 });
  assert.deepEqual(read, ["I confirm:card"]);
  await handle({
    type: "client.speech.started",
    utterance: 6,
    reviewAction: "loan",
  });
  await handle(fragment("I confirm", 250, 340));
  const delegated = handle(event("already-handling", 355));
  await handle({ type: "client.speech.ended", utterance: 6 });
  await delegated;
  assert.deepEqual(read, ["I confirm:card", "I confirm:loan"]);
  await handle({ type: "session.closed" });
});

test("local speech supersedes a slow read before the provider transcribes the interruption", async () => {
  let release!: () => void;
  const stalled = new Promise<void>((resolve) => (release = resolve));
  let pending!: AbortSignal;
  const published: string[] = [];
  const spoken: string[] = [];
  const handle = delegate(
    async (text, signal) => {
      if (text === "Show my failed payments") {
        pending = signal;
        await stalled;
      }
      return answer(text);
    },
    (_, text, silent) => {
      if (!silent) spoken.push(text);
    },
    (result) => published.push(result.text),
  );
  await handle(fragment("Show my failed payments", 2, 100));
  const lookup = handle(event("old", 110));
  await handle({ type: "client.speech.started" });
  assert.ok(pending.aborted);
  release();
  await lookup;
  assert.deepEqual(published, []);
  assert.deepEqual(spoken, []);
  await handle(fragment("What is my EMI?", 140, 255));
  await handle(event("new", 260));
  assert.deepEqual(published, ["What is my EMI?"]);
  assert.deepEqual(spoken, ["What is my EMI?"]);
});

test("a trailing explanation preserves the delegated dispute review card", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => (finish = resolve));
  const cards: string[] = [];
  const handle = delegate(
    async (text) => {
      await pending;
      return { ...answer(text), readback: "Review the payment details." };
    },
    () => {},
    (result) => cards.push(result.text),
  );
  await handle(fragment("I want to dispute my failed loan payment", 2, 100));
  const review = handle(event("review", 100));
  await handle(fragment("My bank says I was debited.", 110, 199));
  finish();
  await review;
  await handle(fragment("I confirm.", 8000, 8100));
  await handle(event("confirm", 8100));
  await handle({ type: "session.closed" });
  assert.deepEqual(cards, [
    "I want to dispute my failed loan payment",
    "I confirm.",
  ]);
});

test("a read transcript arriving after the delegation grace period still produces a card", async () => {
  const cards: string[] = [];
  const handle = delegate(
    async (text) => answer(text),
    () => {},
    (r) => cards.push(r.text),
    10,
  );
  await handle(event("early", 100));
  await handle(fragment("Show my failed payments", 10, 99));
  await new Promise((resolve) => setTimeout(resolve, 30));
  await handle({ type: "session.closed" });
  assert.deepEqual(cards, ["Show my failed payments"]);
});

test("a missed handoff prepares one dispute review after the caller finishes", async () => {
  for (const prompt of ["Dispute my failed loan payment", "Dispute my posted card charge"]) {
    const turns: string[] = [];
    const messages: string[] = [];
    const handle = delegate(async (words, _signal, _review, route) => {
      turns.push(route + " " + words);
      return { ...answer(words), readback: "Review the payment details." };
    }, () => {}, r => messages.push(r.voicePrompt), 8);
    await handle({type:"client.speech.started", utterance:1});
    await handle(fragment(prompt, 1, 100));
    await delay(30);
    assert.deepEqual(messages, []);
    await handle({type:"client.speech.ended", utterance:1});
    await delay(30);
    await handle(event("late-handoff", 101));
    assert.deepEqual(turns, ["settled " + prompt]);
    assert.deepEqual(messages, [prompt]);
    await handle({type:"session.closed"});
  }
});
