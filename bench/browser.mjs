import { installOutputCapture, makeWav, transcribePlayout } from "./playout-capture.mjs";
import { checkRecordedEmi } from "./recorded-emi.ts";
import { borrowerAuditReport, runBorrowerAudit } from "./borrower-audit.mjs";
import { caseSelection } from "../server/escalation.ts";
import { quoteInput } from "../server/amount.ts";
import { chromium } from "@playwright/test";
import { questions, renderSpeechFile } from "./voice-fixtures.mjs";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
let origin = process.env.DEMO_URL ?? "http://127.0.0.1:4318";
const count = Number(process.env.SAMPLES ?? 1),
  mode = process.argv[2] ?? "text";
const echoGain = Number(process.env.VOICE_ECHO_GAIN ?? 0);
const clipEchoGain = Number(process.env.VOICE_CLIP_ECHO_GAIN ?? echoGain);
const clipEchoDelayMs = Number(process.env.VOICE_CLIP_ECHO_DELAY_MS ?? 115);
const usingVoice = [
  "voice",
  "interaction",
  "voice-case",
  "voice-visible",
  "voice-recall",
  "voice-clarify",
  "voice-policy",
  "voice-escalation",
  "voice-context",
  "voice-options",
  "voice-account",
  "voice-loan-overview",
  "voice-options-faults",
  "voice-problem-a",
  "voice-slow",
  "voice-audit",
].includes(mode);
const slowBackend =
  mode === "voice-slow" ||
  mode === "voice-visible" ||
  (mode === "voice-case" && process.env.VOICE_SLOW_BACKEND === "1");
const policyFaults = mode === "voice-policy" && process.env.VOICE_POLICY_FAULTS === "1";
const optionFaults = ["options-faults", "voice-options-faults"].includes(mode);
const audit = ["audit", "voice-audit"].includes(mode);
let dropHandoff = policyFaults, droppedHandoffs = 0, restoreSocket;
let runtime, conversation;
const tmp = await mkdtemp(join(tmpdir(), "servicing-voice-"));
const browser = await chromium.launch({
  channel: process.env.CHROME_CHANNEL ?? "chrome",
  args: ["--autoplay-policy=no-user-gesture-required"],
});
const page = await browser.newPage();
const micRequests = [];
if (usingVoice) page.on("request", request => {
  if (request.method() !== "POST" || !request.url().endsWith("/api/voice/sessions/interrupt")) return;
  const {utterance, phase} = request.postDataJSON();
  micRequests.push({observedAt:Date.now(), utterance, phase:phase === "end" ? "end" : "start"});
});
async function failureInputTiming() {
  if (!usingVoice) return undefined;
  return page.evaluate(requests => {
    const origin = performance.timeOrigin;
    return {
      fixtures:window.meter?.fixtures.slice(-16) ?? [],
      localMicRequests:requests.filter(r => r.observedAt >= origin)
        .map(({observedAt, utterance, phase}) => ({time:Math.round(observedAt - origin), utterance, phase})),
    };
  }, micRequests.slice(-48)).catch(() => undefined);
}
const results = [];
const outputDir = process.env.BENCH_OUTPUT_DIR ?? "docs/performance";
const outputFile = join(outputDir, (policyFaults ? "voice-policy-faults" : mode) + ".json");
const speechClips = new Map();
async function renderSpeech(phrase) {
  const clip = speechClips.get(phrase);
  if (clip) return clip;
  const index = questions.findIndex(([spoken]) => spoken === phrase);
  const prepared = index >= 0 && process.env.VOICE_FIXTURE_DIR;
  const file = prepared
    ? join(prepared, index + ".wav")
    : join(tmp, speechClips.size + ".wav");
  if (!prepared) renderSpeechFile(phrase, file);
  const rendered = (await readFile(file)).toString("base64");
  speechClips.set(phrase, rendered);
  return rendered;
}
async function say(phrase) {
  return page.evaluate(
    ({clip, phrase}) => window.speakFixture(clip, 1, phrase),
    {clip:await renderSpeech(phrase), phrase},
  );
}
async function verifyProblemAVisuals(reply) {
  const emi = reply.getByRole("table", { name: "Monthly instalment" });
  const interest = reply.getByRole("figure", { name: "Estimated remaining interest" });
  assert.deepEqual(await emi.getByRole("cell").allTextContents(), ["₹13,843.48", "₹14,122.04"]);
  assert.deepEqual(await interest.locator("dd").allTextContents(), ["₹38,929.00", "₹26,535.06"]);
}
async function connectMicrophone() {
  await page.getByRole("button", { name: "Connect microphone" }).click();
  try {
    await page
      .getByRole("button", { name: /Disconnect · Connected/ })
      .waitFor({ timeout: 25000 });
  } catch {
    throw Error(
      await page
        .getByRole("alert")
        .textContent({ timeout: 1500 })
        .catch(() => "WebRTC did not connect"),
    );
  }
}
async function waitForPlayout(minimumAudibleMs = 0, timeout = 20000) {
  await page
    .waitForFunction(
      (minimum) => {
        const first = window.meter.levels.find((t) => t >= window.meter.end);
        const last = window.meter.levels.at(-1);
        return (
          first !== undefined &&
          last - first >= minimum &&
          performance.now() - last > 1700
        );
      },
      minimumAudibleMs,
      { timeout },
    )
    .catch(() => {});
  return page.evaluate(() => ({
    first: window.meter.levels.find((x) => x >= window.meter.end),
    end: window.meter.end,
    events: window.meter.events.filter((e) => e.time >= window.meter.end),
    gated: [...new Set([...(window.meter.gates ?? []), ...window.meter.mutes])],
    last: window.meter.levels.at(-1),
  }));
}
async function repeatConfirmation() {
  const count = await page.locator("article").count();
  await say("I confirm.");
  const repeat = page.locator("article").nth(count);
  await repeat
    .getByRole("heading", { name: "Already confirmed" })
    .waitFor({ timeout: 25000 });
  const spoken = await waitForPlayout(600);
  const transcript = spoken.events.map((e) => e.text).join("");
  assert.ok(
    spoken.first && spoken.last - spoken.first >= 600,
    "Repeat acknowledgement was silent",
  );
  assert.match(transcript, /already|previously/i);
  assert.match(transcript, /else|anything|another|further/i);
  assert.equal(
    await page.getByRole("heading", { name: "Dispute received" }).count(),
    1,
  );
  return transcript;
}
async function firstConfirmationSpeech() {
  const spoken = await waitForPlayout(600);
  const transcript = spoken.events.map((e) => e.text).join("");
  assert.ok(
    spoken.first && spoken.last - spoken.first >= 600,
    "Case receipt was silent",
  );
  assert.match(
    transcript,
    /\b(?:open(?:ed)?|filed|submitted|received|registered|created)\b/i,
  );
  return transcript;
}
const rupeeGain =
  /278(?:\.56| rupees and (?:56|fifty.six) paise)|two hundred (?:and )?seventy.eight rupees and fifty.six paise/i;
const firstFact = [
  /13,?843|14,?122|278\.56|thirteen thousand eight hundred (?:and )?forty.three|fourteen thousand (?:one hundred|a hundred) (?:and )?twenty.two|two hundred (?:and )?seventy.eight|ten (?:to|percent).*twelve/i,
  /5,?083|5,?283|twenty.three payments|five thousand (?:and )?eighty.three|two hundred rupees|23 payments/i,
  /8,?400|eight thousand four hundred|PAY.?804/i,
];
const mainFacts = [
  [
    rupeeGain,
    /(?:10|ten) ?(?:%|percent|per cent)? (?:to|up to) (?:12|twelve)/i,
  ],
  [
    /5,?083(?:\.08| rupees and (?:8|eight) paise)|five thousand (?:and )?eighty.three rupees and eight paise/i,
  ],
  [
    /8,?400|eight thousand four hundred/i,
    /\b(?:fail(?:ed|ure)|unsuccessful|declined)\b/i,
  ],
];
try {
  if (usingVoice) {
    if (process.env.PLAYOUT_WAV_DIR || ["voice-account", "voice-loan-overview", "voice-audit"].includes(mode))
      await page.addInitScript(installOutputCapture);
    await page.addInitScript(
      ({ echoGain, clipEchoGain, clipEchoDelayMs }) => {
        window.meter = {
          levels: [],
          events: [],
          received: [],
          mutes: [],
          clips: [],
          fixtures: [],
          end: 0,
        };
        document.addEventListener(
          "volumechange",
          (e) => {
            if (e.target instanceof HTMLAudioElement) {
              if (e.target.muted) window.meter.mutes.push(performance.now());
              if (e.target.volume === 0) {
                window.meter.gates ??= [];
                window.meter.gates.push(performance.now());
              }
            }
          },
          true,
        );
        let ctx, dest;
        navigator.mediaDevices.getUserMedia = async () => {
          ctx = new AudioContext();
          dest = ctx.createMediaStreamDestination();
          await ctx.resume();
          const osc = ctx.createOscillator(),
            gain = ctx.createGain();
          gain.gain.value = 0;
          osc.connect(gain).connect(dest);
          osc.start();
          return dest.stream;
        };
        const connectAudio = AudioNode.prototype.connect;
        AudioNode.prototype.connect = function (output, ...inputs) {
          const connected = connectAudio.call(this, output, ...inputs);
          if (
            !(this instanceof AudioBufferSourceNode) ||
            !(output instanceof AudioDestinationNode)
          )
            return connected;
          const clip = {
            durationMs: this.buffer.duration * 1000,
            levels: [],
            ended: null,
            stopped: null,
          };
          window.meter.clips.push(clip);
          const meter = this.context.createAnalyser();
          connectAudio.call(this, meter);
          let echo;
          if (clipEchoGain) {
            const reference = this.context.createMediaStreamDestination();
            connectAudio.call(this, reference);
            const delay = ctx.createDelay();
            delay.delayTime.value = clipEchoDelayMs / 1000;
            const gain = ctx.createGain();
            gain.gain.value = clipEchoGain;
            echo = ctx.createMediaStreamSource(reference.stream);
            echo.connect(delay).connect(gain).connect(dest);
          }
          const samples = new Float32Array(512);
          const interval = setInterval(() => {
            meter.getFloatTimeDomainData(samples);
            if (samples.some((x) => Math.abs(x) > 0.012))
              clip.levels.push(performance.now());
          }, 20);
          const stop = this.stop.bind(this);
          this.stop = (...args) => {
            clip.stopped ??= performance.now();
            return stop(...args);
          };
          this.addEventListener(
            "ended",
            () => {
              clip.ended = performance.now();
              clearInterval(interval);
              setTimeout(() => echo?.disconnect(), clipEchoDelayMs + 35);
            },
            { once: true },
          );
          return connected;
        };
        window.speakFixture = async (base64, volume, label) => {
          const data = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
          const buffer = await ctx.decodeAudioData(data.buffer);
          const source = ctx.createBufferSource();
          source.buffer = buffer;
          const gain = ctx.createGain();
          gain.gain.value = volume;
          source.connect(gain).connect(dest);
          const samples = buffer.getChannelData(0);
          let end = samples.length - 1;
          while (end > 0 && Math.abs(samples[end]) * volume < 0.012) end--;
          let first = 0;
          while (first < end && Math.abs(samples[first]) * volume < 0.012) first++;
          const start = performance.now();
          window.resetOutputCapture?.();
          window.meter.end = start + (1000 * end) / buffer.sampleRate;
          const onset = start + (1000 * first) / buffer.sampleRate;
          window.meter.fixtures.push({label, start:Math.round(onset), end:Math.round(window.meter.end)});
          source.start();
          return onset;
        };
        const original = RTCPeerConnection.prototype.createDataChannel;
        RTCPeerConnection.prototype.createDataChannel = function (...args) {
          const channel = original.apply(this, args);
          channel.addEventListener("message", (e) => {
            let ev;
            try {
              ev = JSON.parse(e.data);
            } catch {
              return;
            }
            window.meter.received.push({
              time: performance.now(),
              type: ev.type,
              delta: ev.delta?.slice?.(0, 120),
              offset: ev.offset_ms,
              start: ev.start_ms,
              end: ev.end_ms,
            });
            if (ev.type === "session.output_transcript.delta")
              window.meter.events.push({
                time: performance.now(),
                text: ev.delta,
                start: ev.start_ms,
                end: ev.end_ms,
              });
          });
          this.addEventListener("track", (e) => {
            const node = ctx.createMediaStreamSource(
                new MediaStream([e.track]),
              ),
              an = ctx.createAnalyser();
            node.connect(an);
            if (echoGain) {
              const delay = ctx.createDelay();
              delay.delayTime.value = 0.115;
              const echo = ctx.createGain();
              node.connect(delay).connect(echo).connect(dest);
              document.addEventListener(
                "volumechange",
                (e) => {
                  if (e.target instanceof HTMLAudioElement)
                    echo.gain.value = e.target.muted
                      ? 0
                      : echoGain * e.target.volume;
                },
                true,
              );
              echo.gain.value = 0;
            }
            window.attachOutputCapture?.(ctx, node);
            const samples = new Float32Array(512);
            setInterval(() => {
              an.getFloatTimeDomainData(samples);
              if (
                !document.querySelector("audio")?.muted &&
                document.querySelector("audio")?.volume > 0 &&
                samples.some((x) => Math.abs(x) > 0.012)
              )
                window.meter.levels.push(performance.now());
            }, 20);
          });
          return channel;
        };
      },
      { echoGain, clipEchoGain, clipEchoDelayMs },
    );
  }
  if (slowBackend || policyFaults || optionFaults || audit) {
    const { build } = await import("../server/app.ts");
    assert.ok(
      !usingVoice || process.env.OPENAI_API_KEY,
      "Load the project .env for real WebRTC tests",
    );
    runtime = await build({ apiKey: process.env.OPENAI_API_KEY });
    origin = await runtime.app.listen({ host: "127.0.0.1", port: 0 });
  }
  if (policyFaults || mode === "voice-audit") {
    // Drop only the handoff event on this test server's Live control socket.
    // The browser, input transcripts and provider audio still run normally.
    const { default: WebSocket } = await import("ws");
    const emit = WebSocket.prototype.emit;
    WebSocket.prototype.emit = function (name, ...args) {
      if (dropHandoff && name === "message" && this.url?.startsWith("wss://api.openai.com/v1/live/sessions/")) {
        const event = JSON.parse(args[0].toString());
        if (event.type === "session.delegation.created" && event.delegation?.target === "client") {
          droppedHandoffs++;
          return true;
        }
      }
      return emit.call(this, name, ...args);
    };
    restoreSocket = () => { WebSocket.prototype.emit = emit; };
  }
  await page.goto(origin);
  const [signedIn] = await Promise.all([
    page.waitForResponse(
      (r) => r.url().endsWith("/api/demo/session") && r.ok(),
    ),
    page.getByRole("button", { name: "New chat" }).click(),
  ]);
  conversation = (await signedIn.json()).id;
  if (slowBackend) runtime.enterprise.faults.set(conversation, "slow-payment");
  if (mode === "interaction" || mode === "voice-recall") {
    await page.getByLabel("Your question").fill("Prepay 50000");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByText(/estimated net saving ₹11,893.94/).waitFor();
  }
  async function spokenTurn(words, expectedText, expectedSpeech) {
      const index = await page.locator("article").count();
      const onset = await say(words);
      const reply = page.locator("article").nth(index);
      await reply.locator(".reply-text").filter({hasText: expectedText}).first().waitFor({timeout: 30000});
      const visibleMs = await page.evaluate(() => Math.round(performance.now() - window.meter.end));
      await page.waitForFunction(pattern => {
        const m = window.meter;
        return new RegExp(pattern, "i").test(m.events.filter(e => e.time >= m.end).map(e => e.text).join(""));
      }, expectedSpeech.source, {timeout: 30000});
      const audio = await waitForPlayout(600, audit ? 55000 : 25000);
      const spoken = audio.events.map(e => e.text).join("");
      assert.ok(audio.first && audio.last - audio.first >= 600, "Assistant response was silent");
      assert.match(spoken, expectedSpeech);
      assert.doesNotMatch(spoken, /\b(?:ending|ends) (?:in |with )?|last (?:three|four|\d+) digits/i, "A transaction reference was described as a card number");
      const prompt = await page.locator(".user-msg").nth(index).innerText();
      const firstMute = audio.gated.find(t => t >= onset - 30);
      results.push({prompt, visibleMs, firstAudioMs: Math.round(audio.first - audio.end), spoken,
        ...(mode === "voice-context" && { localMuteMs: firstMute === undefined ? null : Math.round(firstMute - onset) }),
        correctCard: true, spokenVerified: true});
      return reply;
  }
  if (mode === "voice-context") {
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/api/demo/session") && r.ok()),
      page.getByLabel("Borrower").selectOption("dev"),
    ]);
    const question = "Why did my E M I change?";
    await renderSpeech(question);
    await connectMicrophone();
    const welcome = await waitForPlayout(450, 15000);
    const greeting = welcome.events.map(e => e.text).join("");
    assert.match(greeting, /\b(?:hello|hi|hey)\b/i);
    assert.match(greeting, /help|assist/i);
    assert.equal((greeting.match(/\b(?:hello|hi|hey)\b/ig) ?? []).length, 1);
    assert.ok(welcome.first && welcome.last - welcome.first >= 450, "Opening greeting was silent");
    assert.equal(await page.locator(".user-msg, article").count(), 0, "Opening speech created a borrower turn");
    results.push({scenario:"Greeting before borrower speech", spoken:greeting, audibleMs:Math.round(welcome.last - welcome.first), correctCard:true, spokenVerified:true});
    await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/api/voice/sessions") && r.request().method() === "DELETE" && r.ok()),
      page.getByRole("button", {name:/Disconnect · Connected/}).click(),
    ]);
    const restart = await page.evaluate(() => performance.now());
    await connectMicrophone();
    await page.waitForFunction(since => {
      const samples = window.meter.levels.filter(t => t > since);
      return samples.length >= 3 && performance.now() - samples.at(-1) < 70;
    }, restart, {timeout:15000});
    await spokenTurn(question, /8,990|₹40/, /forty|\b40\b/i);
    assert.match(results.at(-1).spoken, /reason|cause|why|record|schedul/i);
    assert.doesNotMatch(results.at(-1).spoken, /still checking|while I confirm/i);
    const mute = results.at(-1).localMuteMs;
    assert.ok(mute !== null && mute >= -30 && mute <= 500, "Greeting did not yield to the borrower's first question");
    await spokenTurn("Can you give me the cause?", /loan records don’t give a reason/i, /reason|cause|verified|record|why/i);
    await spokenTurn("Okay.", /what else would you like to know/i, /else|help|here|let me know|questions/i);
    assert.doesNotMatch(results.at(-1).spoken, /dispute|confirm|case number/i);
    assert.equal(await page.locator("article").count(), 3);
    assert.equal(await page.locator(".user-msg").count(), 3);
  }
  const overview = ["loan-overview", "voice-loan-overview"].includes(mode);
  const accountScenarios = ["loan-overview", "voice-loan-overview", "options", "voice-options", "account", "voice-account", "options-faults", "voice-options-faults"];
  if (accountScenarios.includes(mode)) {
    const voice = usingVoice;
    const borrowers = [
      {id:"asha", emi:"14,122.04", balance:"3,00,000.00", loan:"4812", schedule:"SCH-03", payment:"PAY-804", spokenEmi:/14,?122(?:\.04| rupees (?:and )?(?:4|four) (?:paise|paisa))|fourteen thousand one hundred (?:and )?twenty[- ]two rupees (?:and )?four (?:paise|paisa)/i},
      {id:"dev", emi:"8,990.00", balance:"1,85,000.00", loan:"9127", schedule:"SCH-12", payment:"PAY-901", spokenEmi:/8,?990|eight thousand nine hundred (?:and )?ninety/i},
    ];
    for (const borrower of borrowers) {
      if (borrower.id === "dev") {
        const [signed] = await Promise.all([
          page.waitForResponse(r => r.url().endsWith("/api/demo/session") && r.ok()),
          page.getByLabel("Borrower").selectOption(borrower.id),
        ]);
        conversation = (await signed.json()).id;
      }
      if (voice) await connectMicrophone();
      async function turn(prompt, expectedText, expectedSpeech) {
        if (voice) return spokenTurn(prompt, expectedText, expectedSpeech);
        const i = await page.locator("article").count();
        const started = performance.now();
        await page.getByLabel("Your question").fill(prompt);
        await page.getByRole("button",{name:"Send",exact:true}).click();
        const reply = page.locator("article").nth(i);
        await reply.locator(".reply-text").filter({hasText:expectedText}).waitFor({timeout:30000});
        results.push({prompt,visibleMs:Math.round(performance.now()-started),correctCard:true});
        return reply;
      }
      async function options(prompt) {
        const article = await turn(prompt,/posted principal/,borrower.spokenEmi);
        const body = await article.locator(".reply-text").innerText();
        for (const fact of [borrower.emi, borrower.balance, borrower.loan, borrower.payment, "1%", "less than your outstanding principal","full payoff"]) assert.ok(body.includes(fact), fact);
        assert.equal(await article.getByRole("button",{name:/Confirm dispute/}).count(),0);
        const sources = article.locator("details.sources");
        await sources.locator("summary").click();
        const cited = await sources.innerText();
        for (const id of [borrower.schedule, "PP-03",borrower.payment]) assert.ok(cited.includes(id),cited);
        const other = borrowers.find(b => b !== borrower);
        for (const foreign of [other.balance,other.emi,other.payment,"CARD-01"]) assert.ok(![body,cited].join(" ").includes(foreign),foreign);
        if (voice) {
          assert.match(results.at(-1).spoken, /(?:one|1)\s*(?:%|per\s?cent)/i);
          assert.match(results.at(-1).spoken, /full (?:payoff|pay.off|repayment|settlement)|foreclos|waiv/i);
          assert.match(results.at(-1).spoken, /can.t|couldn.t|wasn.t able|haven.t|cannot|unable|unverified|unconfirmed|not|no (?:verified|published)/i);
        }
        Object.assign(results.at(-1),{borrower:borrower.id,case:"loan options",sources:[borrower.schedule,"PP-03",borrower.payment]});
      }
      if (!overview) await options("What are my options?");
      if (mode === "voice-account") {
        const capture = await page.evaluate(() => window.takeOutputCapture());
        const wav = makeWav(Buffer.from(capture.pcm, "base64"), capture.rate);
        const recorded = await transcribePlayout(wav, borrower.id + "-options.wav");
        results.at(-1).audibleTranscript = recorded.text;
        assert.equal(checkRecordedEmi(borrower.id, results.at(-1).spoken, recorded.text), undefined);
        assert.match(recorded.text, /(?:one|1)\s*(?:%|per\s?cent)/i);
        assert.match(recorded.text, /(?:can.t|couldn.t|cannot|unable|haven.t|wasn.t|not|no verified).{0,95}(?:pay.?off|waiver|foreclos)/i);
      }
      if (overview) {
        const balance = borrower.id === "asha"
          ? /3,?00,?000|300,?000|(?:three|3) (?:hundred thousand|lakhs?)/i
          : /1,?85,?000|185,?000|(?:one |a |1 )?(?:hundred (?:and )?|lakh[s,]* )(?:eighty[- ]five thousand|85 thousand|85,?000)/i;
        const percent = borrower.id === "asha" ? /(?:12|twelve)\s*(?:%|per\s?cent)/i : /(?:10|ten)\s*(?:%|per\s?cent)/i;
        const prompts = [", can you tell me my loan", "What can you tell me about my loan?", "How much do I still owe?"];
        for (const [index, prompt] of prompts.entries()) {
          const summary = index < 2;
          const reply = await turn(prompt, new RegExp(borrower.loan), balance);
          const body = await reply.locator(".reply-text").innerText();
          assert.ok(body.includes(borrower.balance), body);
          if (summary) {
            assert.equal(await reply.getByRole("heading").innerText(), "Your loan");
            assert.ok(body.includes(borrower.emi), body);
            assert.match(body, percent);
          }
          const sources = reply.locator("details.sources");
          await sources.locator("summary").click();
          assert.ok((await sources.innerText()).includes(borrower.schedule));
          assert.equal(await reply.getByRole("button", {name: /confirm dispute/i}).count(), 0);
          const other = borrowers.find(customer => customer !== borrower);
          for (const value of [other.loan, other.balance, other.emi]) assert.ok(!body.includes(value));
          const row = results.at(-1);
          Object.assign(row, {input:prompt, borrower:borrower.id, reply:body, schedule:borrower.schedule});
          if (voice) {
            const capture = await page.evaluate(() => window.takeOutputCapture());
            const wav = makeWav(Buffer.from(capture.pcm, "base64"), capture.rate);
            const recording = await transcribePlayout(wav, borrower.id + "-loan-" + index + ".wav");
            row.audibleTranscript = recording.text;
            const expected = summary ? [balance, percent] : [balance];
            const missing = expected.filter(pattern => !pattern.test(recording.text));
            const emiError = summary && checkRecordedEmi(borrower.id, row.spoken, recording.text);
            if (emiError || missing.length) {
              row.spokenVerified = false;
              row.error = [emiError, ...missing.map(pattern => "Missing audible loan fact: " + pattern.source)].filter(Boolean).join("; ");
            }
          }
        }
      } else if (optionFaults) {
        runtime.enterprise.faults.set(conversation, "policy-offline");
        const partial = await turn("What are my options?", /couldn’t reach the policy system/, /polic(?:y|ies)|terms/i);
        const available = await partial.locator(".reply-text").innerText();
        assert.ok(available.includes(borrower.emi));
        assert.doesNotMatch(available, /1%|PP-03|PAY-\d+/i);
        if (voice) {
          assert.match(results.at(-1).spoken, borrower.spokenEmi);
          assert.doesNotMatch(results.at(-1).spoken, /(?:\bone|\b1)\s*(?:%|per\s?cent)|six months/i);
        }
        runtime.enterprise.faults.set(conversation, "loans-timeout");
        const missing = await turn("What are my options?", /couldn’t reach your current loan record/, /loan (?:record|details|information)|access your loan/i);
        assert.doesNotMatch(await missing.locator(".reply-text").innerText(), /₹|\d%/);
        if (voice) assert.doesNotMatch(results.at(-1).spoken, /percent|per cent|rupees|waived/i);
        runtime.enterprise.faults.delete(conversation);
      } else if (mode.endsWith("options")) {
        await turn("Am I eligible for foreclosure without a penalty?",/full-payoff or penalty-waiver/,/full|foreclos|waiv|penalty/i);
        await options("Based on my current loan and applicable terms, what are my options?");
        await turn("Can you give me my EMI status?", new RegExp(borrower.payment), borrower.spokenEmi);
        await turn("Status", new RegExp(borrower.payment), borrower.spokenEmi);
        await turn("Details", /annual interest rate/, borrower.spokenEmi);
      } else {
        const asha = borrower.id === "asha";
        const balance = asha ? /3,?00,?000|300,?000|three (?:hundred thousand|lakh)/i : /1,?85,?000|185,?000|one (?:hundred (?:and )?|lakh )eighty[- ]five thousand/i;
        const rate = asha ? /(?:twelve|12)\s*(?:percent|per cent|%)/i : /(?:ten|10)\s*(?:percent|per cent|%)/i;
        await turn("What is my outstanding balance?", /posted principal/, balance);
        await turn("What is my annual interest rate?", /annual interest rate/, rate);
        const payments = await turn("Show my failed payments in the last six months and explain why.", /no bank decline reason/, /reason|cause|bank.{0,25}debit/i);
        assert.match(await payments.getByRole("table").innerText(), new RegExp(borrower.payment));
        assert.doesNotMatch(await payments.innerText(), /PAY-502/);
        await turn("What is my email address?", new RegExp(borrower.id + "@example.test"), new RegExp(borrower.id + ".{0,15}example.{0,12}test", "i"));
        await turn("Okay.", /what else would you like to know/i, /else|help|here|let me know|questions/i);
        if (voice) assert.doesNotMatch(results.at(-1).spoken, /dispute|confirm|case/i);
      }
      for (const row of results) row.borrower ??= borrower.id;
      assert.equal(await page.locator(".user-msg").count(),overview || optionFaults ? 3 : 6);
      assert.equal(await page.locator("article").count(),overview || optionFaults ? 3 : 6);
      if (voice) await Promise.all([
        page.waitForResponse(r => r.url().endsWith("/api/voice/sessions") && r.request().method()==="DELETE" && r.ok()),
        page.getByRole("button",{name:/Disconnect · Connected/}).click(),
      ]);
    }
  }
  if (audit) await runBorrowerAudit({
    page, runtime, borrower:process.env.AUDIT_BORROWER, voice:usingVoice, say, connectMicrophone, spokenTurn,
    results, setDropHandoff:enabled => { dropHandoff = enabled; }, droppedHandoffs:() => droppedHandoffs,
    checkpoint: async () => { await mkdir(outputDir,{recursive:true}); await writeFile(outputFile, JSON.stringify(borrowerAuditReport(mode, process.env.AUDIT_BORROWER, results), null, 2) + "\n"); },
  });
  if (usingVoice && !["voice-audit", "voice-escalation", "voice-context", ...accountScenarios].includes(mode)) await connectMicrophone();
  if (mode === "voice-escalation") {
    // File a genuine case through the text UI before exercising spoken escalation.
    await page.getByLabel("Your question").fill("Dispute the card charge");
    await page.getByRole("button", {name: "Send", exact: true}).click();
    const [filed] = await Promise.all([
      page.waitForResponse(r => r.url().endsWith("/confirm") && r.ok()),
      page.getByRole("button", {name: "Confirm dispute"}).click(),
    ]);
    const { receipt } = await filed.json();
    const status = () => page.evaluate(async id => (await fetch("/api/cases/" + id)).json(), receipt);
    const original = await status();
    assert.equal(original.status, "Open");
    await connectMicrophone();
    await spokenTurn("What's my email address?", /asha@example\.test/i, /asha.{0,12}example.{0,10}test/i);
    await spokenTurn("Please escalate my card dispute.", /Case \d+ for CARD-245 is open/i, /confirm|(?:want|like|should|shall).{0,80}supervisor/i);
    assert.equal(caseSelection(results.at(-1).spoken).number, original.case_number, "The spoken review must identify the selected case");
    assert.equal(await page.locator(".user-msg").count(), await page.locator("article").count(), "Final word became a new turn");
    assert.equal((await status()).status, "Open");
    await spokenTurn("I confirm the escalation.", /Its status is Escalated/i, /escalated|sent.{0,70}supervisor/i);
    assert.equal((await status()).status, "Escalated");
    await spokenTurn("I confirm.", /already has case/i, /already|previously/i);
    const last = await spokenTurn("Show me my interaction history.", /latest.*interactions/i, /escalat/i);
    const timeline = last.getByRole("table", {name: "Servicing interaction history"});
    const escalated = timeline.getByRole("row").filter({hasText: "Escalated case " + original.case_number});
    assert.equal(await escalated.count(), 1);
    assert.match(await escalated.innerText(), /Voice/);
    assert.match(await timeline.getByRole("row").filter({hasText: "Opened dispute case " + original.case_number}).innerText(), /Text/);
    for (const result of results) result.caseNumber = original.case_number;
  }
  if (mode === "problem-a") {
    const prompt =
      "My EMI increased this month. Why? And if I make a ₹50,000 prepayment today, how much interest would I save?";
    for (let attempt = 0; attempt < 2; attempt++) {
      const index = await page.locator("article").count();
      await page.getByLabel("Your question").fill(prompt);
      const start = performance.now();
      await page.getByRole("button", { name: "Send", exact: true }).click();
      const article = page.locator("article").nth(index);
      await article
        .locator(".reply-text")
        .filter({ hasText: "₹12,393.94" })
        .waitFor();
      const visibleMs = Math.round(performance.now() - start);
      const paragraphs = await article.locator(".reply-text").allTextContents();
      await verifyProblemAVisuals(article);
      const spans = await page.evaluate(
        async () => (await (await fetch("/api/traces")).json()).at(-1).spans,
      );
      results.push({
        correctCard:
          paragraphs.length === 2 &&
          /10% to 12%/.test(paragraphs[0]) &&
          /₹12,393\.94.*₹500\.00.*₹11,893\.94/.test(paragraphs[1]),
        visibleMs,
        paragraphs,
        spans,
      });
    }
  }
  if (mode === "voice-problem-a") {
    const spoken =
      "My E M I increased this month, why? And if I make a fifty thousand rupee prepayment today, how much interest would I save?";
    const before = await page.locator("article").count();
    await say(spoken);
    const reply = page.locator("article").nth(before);
    await reply
      .getByText(/₹12,393.94/)
      .first()
      .waitFor({ timeout: 35000 });
    const visibleMs = await page.evaluate(() =>
      Math.round(performance.now() - window.meter.end),
    );
    const paragraphs = await reply.locator(".reply-text").allTextContents();
    await verifyProblemAVisuals(reply);
    const audio = await waitForPlayout(4500, 55000);
    const transcript = audio.events.map((e) => e.text).join("");
    const rate =
      /(?:10|ten)\s*(?:%|percent|per cent)?\s*(?:to|up to)\s*(?:12|twelve)/i;
    const gross =
      /12,?393\.94|twelve thousand three hundred (?:and )?ninety.three rupees and ninety.four paise/i;
    const net =
      /11,?893\.94|eleven thousand eight hundred (?:and )?ninety.three rupees and ninety.four paise/i;
    results.push({
      spoken,
      correctCard:
        paragraphs.length === 2 &&
        /10% to 12%/.test(paragraphs[0]) &&
        /₹278\.56/.test(paragraphs[0]) &&
        /₹12,393\.94.*₹500\.00.*₹11,893\.94/.test(paragraphs[1]) &&
        (await page.locator("article").count()) === before + 1,
      spokenVerified: Boolean(
        audio.first &&
          rate.test(transcript) &&
          gross.test(transcript) &&
          net.test(transcript),
      ),
      visibleMs,
      firstAudibleMs: audio.first ? Math.round(audio.first - audio.end) : null,
      paragraphs,
      transcript,
    });
  }
  if (["voice-recall", "voice-clarify", "voice-policy"].includes(mode)) {
    const lastQuestion =
      /(?:asked|said|question)[\s\S]*why[\s\S]*\b(?:emi|e[. ]?m[. ]?i|instalment)\b[\s\S]*chang/i;
    const askForAmount = /(?:how much|what amount|which amount)/i;
    const prompts =
      mode === "voice-policy"
        ? [
            ["Tell me company policies.", /1%[\s\S]+loan payment marked failed[\s\S]+posted card charge/i, /(?=[\s\S]*card)(?=[\s\S]*disput)(?=[\s\S]*(?:1|one)\s*(?:%|percent|per cent))/i],
            ["What about the card one?", /posted card charge from the last six months/i, /(?:six|6)\s+months/i],
            ["What is the company's pet insurance policy?", /couldn’t find a published rule/i, /(?:couldn.t find|no (?:published |verified )?(?:policy|rule)|don.t (?:have|see)|not (?:available|covered)|isn.t (?:available|covered)|unable to (?:find|verify)|can.t (?:find|verify))/i],
          ]
        : mode === "voice-clarify"
        ? [
            ["Prepayment.", askForAmount, askForAmount],
            [
              "Twenty thousand rupees.",
              /prepaying ₹20,000\.00.*₹5,083\.08/s,
              mainFacts[1][0],
            ],
            ["Prepayment.", askForAmount, askForAmount],
            [
              "What's the prepayment fee?",
              /current policy charges 1%/,
              /(?:1|one)\s*(?:%|percent|per cent)/i,
            ],
          ]
        : [
            ["Why did my E M I change?", /₹278\.56/, rupeeGain],
            [
              "Can you repeat my last query?",
              /You asked.*why did my emi change/i,
              lastQuestion,
            ],
            [
              "What was the last I asked?",
              /You asked.*why did my emi change/i,
              lastQuestion,
            ],
            ["I couldn't hear you. Say that again.", /₹278\.56/, rupeeGain],
            [
              "Repeat my last estimate.",
              /₹11,893\.94/,
              /11,?893(?:\.94| rupees)|eleven thousand eight hundred (?:and )?ninety.three/i,
            ],
            [
              "What did I just ask?",
              /You asked.*why did my emi change/i,
              lastQuestion,
            ],
          ];
    if (policyFaults) {
      prompts.splice(1, 2, ["What is your card dispute policy?", /can’t reach the policy system/i, /(?:can.t|cannot|unable to|(?:wasn.t|not) able to|couldn.t) (?:access|reach|check|verify|connect)|(?:system|service) (?:is (?:offline|unavailable|down)|isn.t (?:available|reachable))/i]);
    }
    for (const [
      i,
      [spoken, expectedCard, expectedAudio],
    ] of prompts.entries()) {
      const reconnect =
        mode === "voice-recall" ? i === prompts.length - 1 : !policyFaults && i === 1;
      if (policyFaults && i === 1) {
        dropHandoff = false;
        runtime.enterprise.faults.set(conversation, "policy-offline");
      }
      if (reconnect) {
        await page.getByRole("button", { name: /Disconnect/ }).click();
        await page.reload();
        await connectMicrophone();
      }
      const cards = await page.locator("article").count();
      await say(spoken);
      const reply = page.locator("article").nth(cards);
      await reply.waitFor({ timeout: 30000 });
      const audio = mode === "voice-policy" ? await waitForPlayout(600, 45000) : await waitForPlayout();
      const transcript = audio.events.map((e) => e.text).join("");
      const customerPrompt = (await page.locator(".user-msg").last().innerText()).trim();
      const promptPreserved = mode !== "voice-policy" ||
        [/company polic/i, policyFaults ? /card dispute polic/i : /card (?:one|1)/i, /pet insurance/i][i].test(customerPrompt);
      let voiceRoute;
      if (mode === "voice-policy") {
        assert.equal(await page.locator("article").count(), cards + 1, "one answer per utterance");
        const operations = await page.evaluate(async () => {
          const traces = await (await fetch("/api/traces")).json();
          return traces.findLast((trace) => trace.spans.some(s => s.operation === "query.policy"))
            ?.spans.map(s => s.operation) ?? [];
        });
        assert.ok(operations.includes("enterprise.policy"), "retrieved rules from Policy Knowledge");
        voiceRoute = operations.find(operation => operation.startsWith("voice.turn."));
        assert.ok(voiceRoute, "recorded the voice handoff");
        if (policyFaults && i === 0) assert.equal(voiceRoute, "voice.turn.settled");
      }
      results.push({
        spoken,
        correctCard:
          promptPreserved && expectedCard.test(await reply.innerText()) &&
          (mode !== "voice-clarify" ||
            expectedCard !== askForAmount ||
            !/₹|\d/.test(await reply.innerText())),
        spokenVerified: Boolean(
          audio.first &&
            audio.last - audio.first >= 800 &&
            expectedAudio.test(transcript) &&
            !(policyFaults && i === 1 && /(?:six|6)\s+months|percent|%|\b(?:posted|failed) (?:card|charge|payment)/i.test(transcript)) &&
            (mode !== "voice-clarify" ||
              expectedAudio !== askForAmount ||
              !/\d|\b(?:hundred|thousand|lakh)\b/i.test(transcript)),
        ),
        playoutSpanMs: audio.first
          ? Math.round(audio.last - audio.first)
          : null,
        transcript,
        reconnected: reconnect,
        ...(mode === "voice-policy" ? {
          customerPrompt,
          voiceRoute,
          ...(policyFaults && { fault: i === 0 ? "missing voice handoff" : "policy system offline", droppedHandoffs }),
          firstAudibleMs: audio.first ? Math.round(audio.first - audio.end) : null,
        } : {}),
      });
      console.log("Checked spoken turn " + (i + 1) + "/" + prompts.length);
    }
    if (mode === "voice-policy" && !policyFaults) {
      const before = await page.locator("article, .user-msg").count();
      // A 300 ms nonverbal microphone burst, above the local speech gate level.
      const samples = 7200, rate = 24000;
      const pcm = Buffer.alloc(samples * 2);
      let seed = 203;
      for (let i = 0; i < samples; i++) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        const envelope = Math.sin(Math.PI * i / samples);
        pcm.writeInt16LE(Math.round(5200 * envelope * (seed / 2147483648 - 1)), i * 2);
      }
      await page.evaluate((clip) => window.speakFixture(clip, 1, "Nonverbal noise"), makeWav(pcm, rate).toString("base64"));
      await delay(5200);
      assert.equal(await page.locator("article, .user-msg").count(), before, "noise created a chat turn");
      const audible = await page.evaluate(() => window.meter.levels.some((t) => t >= window.meter.end));
      assert.equal(audible, false, "noise elicited a spoken reply");
      results.at(-1).noiseOnlyCreatedTurn = false;
      results.at(-1).noiseOnlyProducedAudio = false;
    }
  }
  if (mode === "interaction") {
    const barge = await renderSpeech("Wait. What is my monthly E M I?");
    await say("Actually, make that twenty thousand rupees.");
    await page
      .getByText(/estimated net saving ₹5,083.08/)
      .waitFor({ timeout: 35000 });
    await page.waitForFunction(
      () =>
        window.meter.levels.at(-1) > window.meter.end &&
        performance.now() - window.meter.levels.at(-1) < 65,
    );
    const onset = await page.evaluate((b) => window.speakFixture(b, 1, "Wait. What is my monthly E M I?"), barge);
    await page
      .getByRole("heading", { name: "Your instalment" })
      .waitFor({ timeout: 35000 });
    const resumed = await waitForPlayout();
    const gap = await page.evaluate((start) => {
      const levels = window.meter.levels.filter((x) => x >= start - 100);
      for (let n = 0; n < levels.length - 1; n++)
        if (levels[n + 1] >= start + 160 && levels[n + 1] - levels[n] > 160)
          return Math.max(0, Math.round(levels[n] - start));
      return null;
    }, onset);
    results.push({
      scenario: "Typed quote revised by voice, then interrupted for EMI",
      correctCard: (await page.locator("article").last().innerText()).includes(
        "14,122.04",
      ),
      firstSustainedQuietMs: gap,
      localMuteMs: await page.evaluate((start) => {
        const first = window.meter.mutes.find((t) => t >= start - 40);
        return first === undefined ? null : Math.round(first - start);
      }, onset),
      resumedWithEmi: Boolean(
        resumed.first &&
          /14,?122|fourteen thousand one hundred twenty.two/i.test(
            resumed.events.map((e) => e.text).join(""),
          ),
      ),
    });
  }
  if (mode === "voice-case") {
    const card = process.env.CASE_PRODUCT === "card";
    const payment = card ? "CARD-245" : "PAY-804";
    const clipResponses = (response) =>
      response.request().method() === "POST" &&
      response.url().endsWith("/readback/audio");
    const playbackEvents = [];
    page.on("response", (response) => {
      const method = response.request().method();
      if (response.url().endsWith("/readback"))
        playbackEvents.push({ method, http: response.status() });
    });
    const pause = await renderSpeech("Wait, not yet.");
    await renderSpeech("I confirm.");
    await renderSpeech("Read the payment details again.");
    await say(
      card
        ? "I want to dispute a charge on my card."
        : "I want to dispute my failed loan payment. My bank says I was debited.",
    );
    const questionEnd = await page.evaluate(() => window.meter.end);
    const [first, previewAt] = await Promise.all([
      page.waitForResponse(clipResponses, { timeout: 40000 }),
      page
        .getByRole("heading", { name: "Review your dispute" })
        .waitFor({ timeout: 35000 })
        .then(() => page.evaluate(() => performance.now())),
    ]);
    const preview = await page.locator("article").last().innerText();
    for (const detail of [
      payment,
      card ? "Market Lane Books" : "Loan instalment",
      card ? "₹2,450.00" : "₹8,400.00",
      card ? "ledger status posted" : "ledger status failed",
    ]) {
      assert.ok(
        preview.includes(detail),
        "Incorrect read-back detail: " + detail,
      );
    }
    assert.equal(first.status(), 200);
    const firstWav = await first.body();
    assert.equal(firstWav.subarray(0, 4).toString(), "RIFF");
    await page.getByText(/Reading the verified payment details/).waitFor();
    await page.waitForFunction(
      (beforeBargeMs) => {
        const samples = window.meter.clips[0]?.levels ?? [];
        return (
          samples.at(-1) - samples[0] >= beforeBargeMs &&
          performance.now() - samples.at(-1) <= 65
        );
      },
      Number(process.env.VOICE_BARGE_AFTER_MS ?? 700),
    );
    const onset = await page.evaluate(
      ({clip, volume}) => window.speakFixture(clip, volume, "Wait, not yet."),
      {clip: pause, volume: Number(process.env.VOICE_PAUSE_GAIN ?? 1)},
    );
    await page
      .getByRole("heading", { name: "Take your time" })
      .waitFor({ timeout: 25000 });
    assert.equal(
      await page.getByRole("heading", { name: "Dispute received" }).count(),
      0,
    );
    const interrupted = await page.evaluate(() => window.meter.clips[0]);
    assert.ok(
      interrupted.stopped !== null &&
        interrupted.ended < interrupted.levels[0] + interrupted.durationMs,
    );
    const stopMs = Math.round(interrupted.stopped - onset);
    assert.ok(
      stopMs >= -15 && stopMs < 450,
      "Local playback stop was " +
        stopMs +
        " ms after the first audible input sample",
    );
    assert.deepEqual(playbackEvents, [{ method: "DELETE", http: 204 }]);

    // Replay via the microphone while the pending action and its verified bytes are still current.
    await waitForPlayout();
    const replayAudio = page.waitForResponse(clipResponses, { timeout: 25000 });
    await say("Read the payment details again.");
    const replayQuestionEnd = await page.evaluate(() => window.meter.end);
    const replay = await replayAudio;
    assert.equal(replay.status(), 200);
    assert.notEqual(
      first.headers()["x-readback-playback"],
      replay.headers()["x-readback-playback"],
    );
    assert.ok(
      firstWav.equals(await replay.body()),
      "Replay changed the verified WAV",
    );
    await page.waitForFunction(() => window.meter.clips[1]?.levels.length > 5);
    assert.deepEqual(playbackEvents, [{ method: "DELETE", http: 204 }]);
    assert.equal(
      await page.getByRole("heading", { name: "Dispute received" }).count(),
      0,
    );
    const replayed = await page.evaluate(() => window.meter.clips[1]);
    assert.ok(replayed.levels.length > 0 && replayed.stopped === null);
    if (runtime) {
      const {
        rows: [draft],
      } = await runtime.db.query(
        "SELECT displayed_at IS NOT NULL AS visible, readback_at IS NOT NULL AS heard FROM pending WHERE conversation=$1 AND state='pending'",
        [conversation],
      );
      assert.deepEqual(draft, { visible: true, heard: false });
    }
    await say("I confirm.");
    await page
      .getByRole("heading", { name: "Dispute received" })
      .waitFor({ timeout: 35000 });
    const receipt = (await page.locator("article").last().innerText()).match(
      /[0-9a-f]{8}-[0-9a-f-]{27,}/i,
    )?.[0];
    assert.ok(receipt, "Missing case reference");
    const confirmEnd = await page.evaluate(() => window.meter.end);
    const confirmToReceiptMs = Math.round(
      (await page.evaluate(() => performance.now())) - confirmEnd,
    );
    assert.ok(
      await page.evaluate(() => window.meter.clips[1].stopped !== null),
    );
    const firstConfirmation = await firstConfirmationSpeech();
    const repeatedConfirmation = await repeatConfirmation();
    const spans = (
      await page.evaluate(() =>
        fetch("/api/traces").then((response) => response.json()),
      )
    ).flatMap((trace) => trace.spans);
    const paymentLookupsMs = spans
      .filter((span) => span.operation === "enterprise.payments")
      .map((span) => span.ms);
    if (slowBackend)
      assert.ok(
        paymentLookupsMs.length >= 2 &&
          paymentLookupsMs.every((ms) => ms >= 735),
      );
    const filedAudio = page.waitForResponse(
      (r) =>
        r.request().method() === "GET" && r.url().endsWith("/readback/audio"),
      { timeout: 25000 },
    );
    await say("Read the payment details again.");
    await page
      .getByRole("heading", { name: "Payment on your filed dispute" })
      .waitFor();
    assert.ok(firstWav.equals(await (await filedAudio).body()));
    await page
      .getByText("That was the payment on your filed dispute.")
      .waitFor({ timeout: 30000 });
    assert.equal(
      await page.getByRole("button", { name: "Confirm dispute" }).count(),
      0,
    );
    let caseAuditRows;
    if (runtime) {
      caseAuditRows = (
        await runtime.db.query(
          "SELECT count(*)::int AS n FROM service_case c JOIN case_audit a ON a.case_id=c.id WHERE c.id=$1 AND c.payment=$2",
          [receipt, payment],
        )
      ).rows[0].n;
      assert.equal(caseAuditRows, 1);
    }
    await page.getByRole("button", { name: /Disconnect/ }).click();
    await page.reload();
    await page.getByLabel("Your question").fill("case status");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByText(new RegExp(receipt + " is Open")).waitFor();
    await connectMicrophone();
    const cards = await page.locator("article").count();
    await say("What is the status of my dispute?");
    const status = page.locator("article").nth(cards);
    await status
      .getByText(new RegExp(receipt + " is Open"))
      .waitFor({ timeout: 30000 });
    const resumed = await waitForPlayout();
    const statusTranscript = resumed.events.map((e) => e.text).join("");
    results.push({
      correctCard: true,
      payment,
      slowBackend,
      playbackEchoGain: clipEchoGain,
      callerPauseGain: Number(process.env.VOICE_PAUSE_GAIN ?? 1),
      playbackEchoDelayMs: clipEchoDelayMs,
      paymentLookupsMs,
      verificationMs: spans
        .filter((span) => span.operation === "voice.readback.verify")
        .map((span) => span.ms),
      readbackPhases: spans.filter((span) =>
        span.operation.startsWith("voice.readback."),
      ),
      questionEndToPreviewMs: Math.round(previewAt - questionEnd),
      questionEndToFirstReadbackAudioMs: Math.round(
        interrupted.levels[0] - questionEnd,
      ),
      replayRequestEndToFirstAudioMs: Math.round(
        replayed.levels[0] - replayQuestionEnd,
      ),
      readbackAudioDurationMs: Math.round(replayed.durationMs),
      interruptedLocalPlayoutMs: stopMs,
      nonConsentPausedWithoutSubmitting: true,
      confirmedDuringReadback: true,
      filedReviewReplayed: true,
      confirmToReceiptMs,
      firstConfirmation,
      repeatedConfirmation,
      caseOpenedOnlyAfterExplicitConfirmation: true,
      caseAuditRows,
      spokenReadback: true,
      spokenConfirmation: true,
      receiptRecovered: true,
      spokenStatus: Boolean(
        resumed.first && /\bopen\b/i.test(statusTranscript),
      ),
      statusTranscript,
      statusPlayoutSpanMs: resumed.first
        ? Math.round(resumed.last - resumed.first)
        : null,
    });
  }
  if (mode === "voice-visible") {
    await renderSpeech("I confirm.");
    const onDisplay = (r) =>
      r.url().endsWith("/displayed") && r.status() === 204;
    const loanDisplayed = page.waitForResponse(onDisplay);
    await page.getByLabel("Your question").fill("Dispute PAY-804");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await page.getByText(/PAY-804 · Loan instalment/).waitFor();
    await loanDisplayed;
    const displayed = page.waitForResponse(onDisplay);
    await say("No, I’m talking about card two four five.");
    await page
      .getByText(/CARD-245 · Market Lane Books/)
      .waitFor({ timeout: 25000 });
    await displayed;
    await say("I confirm.");
    const confirmEnd = await page.evaluate(() => window.meter.end);
    await page
      .getByRole("heading", { name: "Dispute received" })
      .waitFor({ timeout: 25000 });
    const receiptMs = Math.round(
      (await page.evaluate(() => performance.now())) - confirmEnd,
    );
    assert.match(await page.locator("article").last().innerText(), /CARD-245/);
    assert.equal(
      await page.evaluate(() => window.meter.clips.length),
      0,
      "The borrower confirmed before the first clip was ready",
    );
    const firstConfirmation = await firstConfirmationSpeech();
    const firstRepeat = await repeatConfirmation();
    const secondRepeat = await repeatConfirmation();
    const records = (
      await runtime.db.query(
        `SELECT c.payment, count(*)::int AS cases, count(a.case_id)::int AS audit_rows
       FROM service_case c JOIN pending p ON p.id=c.request_key LEFT JOIN case_audit a ON a.case_id=c.id
       WHERE p.conversation=$1 GROUP BY c.payment`,
        [conversation],
      )
    ).rows;
    assert.deepEqual(records, [
      { payment: "CARD-245", cases: 1, audit_rows: 1 },
    ]);
    results.push({
      scenario:
        "Correct the loan to a card and confirm while read-back is preparing",
      correctCard: true,
      paymentDelayMs: 750,
      confirmToReceiptMs: receiptMs,
      audioClipsPlayed: await page.evaluate(() => window.meter.clips.length),
      firstConfirmation,
      firstRepeat,
      secondRepeat,
      records,
    });
  }
  if (mode === "voice-slow") {
    await renderSpeech("What is my E M I?");
    let startPayment, endPayment;
    const started = new Promise((resolve) => {
      startPayment = resolve;
    });
    const finished = new Promise((resolve) => {
      endPayment = resolve;
    });
    const call = runtime.enterprise.call;
    runtime.enterprise.call = async (path, params, run, body) => {
      if (path !== "payments" || run !== conversation)
        return call(path, params, run, body);
      startPayment(Date.now());
      try {
        return await call(path, params, run, body);
      } finally {
        endPayment(Date.now());
      }
    };
    await say("Show my failed payments.");
    const startedAt = await Promise.race([
      started,
      delay(15000, null, { ref: false }),
    ]);
    assert.ok(startedAt, "The live payments lookup did not start");
    const onset = await say("What is my E M I?");
    const onsetAt = await page.evaluate(
      (relative) => performance.timeOrigin + relative,
      onset,
    );
    const endAt = await finished;
    assert.ok(
      onsetAt >= startedAt && onsetAt < endAt,
      "The new utterance must start during the payments lookup",
    );
    await page
      .getByRole("heading", { name: "Your instalment" })
      .waitFor({ timeout: 25000 });
    const answer = await waitForPlayout();
    assert.equal(
      await page.getByRole("heading", { name: "Payment history" }).count(),
      0,
    );
    assert.match(
      await page.locator("article").last().innerText(),
      /₹14,122\.04/,
    );
    const transcript = answer.events.map((e) => e.text).join("");
    assert.ok(
      answer.first &&
        /14,?122|fourteen thousand (?:one hundred|a hundred) (?:and )?twenty.two/i.test(
          transcript,
        ),
      transcript,
    );
    const afterInterruption = await page.evaluate(
      (start) =>
        window.meter.events
          .filter((event) => event.time >= start)
          .map((event) => event.text)
          .join(""),
      onset,
    );
    assert.doesNotMatch(
      afterInterruption,
      /8,400|eight thousand (?:and )?four hundred|pay[- ]?(?:804|eight (?:zero|oh) four)/i,
    );
    results.push({
      scenario: "EMI question superseded an in-flight payments lookup",
      correctCard: true,
      stalePaymentAnswerSuppressed: true,
      slowPaymentLookupMs: endAt - startedAt,
      secondUtteranceStartedAfterLookupMs: Math.round(onsetAt - startedAt),
      spokenEmiVerified: true,
    });
  }
  for (let i = 0; ["text", "voice"].includes(mode) && i < count; i++) {
    const [spoken, typed, expected] = questions[i % questions.length],
      cards = await page.locator("article").count();
    const turnStart = await page.evaluate(() => performance.now());
    try {
      if (mode === "voice") {
        await say(spoken);
      } else {
        await page.getByLabel("Your question").fill(typed);
        await page.getByRole("button", { name: "Send", exact: true }).click();
      }
      const card = page.locator("article").nth(cards);
      await card.waitFor({ timeout: 30000 });
      const cardTime = await page.evaluate(() => performance.now());
      const correct = (await card.innerText()).includes(expected);
      if (mode === "voice") {
        const m = await waitForPlayout();
        const displayedPrompt = await card.locator("..").locator(".user-msg").innerText();
        const replyCount = await page.locator("article").count() - cards;
        const complete = correct && replyCount === 1 && (i % 3 !== 1 || quoteInput(displayedPrompt).amount === 2000000);
        let transcript = "",
          useful,
          verifiedEnd;
        for (const e of m.events) {
          transcript += e.text;
          if (
            !useful &&
            (firstFact[i % 3].test(transcript) ||
              mainFacts[i % 3].some((pattern) => pattern.test(transcript)))
          ) {
            useful = e.time;
            verifiedEnd = e.end;
          }
        }
        results.push({
          journey: i % 3,
          cardMs: Math.round(cardTime - m.end),
          correctCard: complete,
          replyCount,
          spokenVerified: Boolean(
            m.first &&
              m.last - m.first >= 1000 &&
              mainFacts[i % 3].every((pattern) => pattern.test(transcript)) &&
              !m.gated.some((t) => t > m.first && t < m.last),
          ),
          displayedPrompt,
          ...(complete ? {} : {inputEvents: await page.evaluate(start => window.meter.received.filter(e =>
            e.time >= start && (e.type === "session.input_transcript.delta" || e.type === "session.delegation.created")), turnStart)}),
          audioDetected: !!m.first,
          playoutSpanMs: m.first ? Math.round(m.last - m.first) : null,
          mutedGateAfterOutputMs: m.gated
            .filter((t) => t > m.first)
            .map((t) => Math.round(t - m.end)),
          firstAudioMs: m.first ? Math.round(m.first - m.end) : null,
          firstVerifiedTranscriptMs: useful ? Math.round(useful - m.end) : null,
          firstUsefulPlayoutEstimateMs:
            m.first &&
            Number.isFinite(verifiedEnd) &&
            Number.isFinite(m.events[0]?.start)
              ? Math.round(m.first - m.end + verifiedEnd - m.events[0].start)
              : null,
          syntheticOutput: transcript,
        });
        if (process.env.PLAYOUT_WAV_DIR) {
          const clip = await page.evaluate(() => window.takeOutputCapture());
          const pcm = Buffer.from(clip.pcm, "base64");
          const name = "turn-" + (i + 1) + ".wav";
          await mkdir(process.env.PLAYOUT_WAV_DIR, { recursive: true });
          await writeFile(
            join(process.env.PLAYOUT_WAV_DIR, name),
            makeWav(pcm, clip.rate),
          );
          results.at(-1).capture = {
            name,
            firstSoundMs: (1000 * clip.first) / clip.rate,
          };
        }
      } else {
        await card.locator("footer span").waitFor();
        results.push({
          journey: i % 3,
          correctCard: correct,
          renderMs: parseInt(await card.locator("footer span").innerText()),
        });
      }
    } catch (e) {
      results.push({
        journey: i % 3,
        error: String(e).slice(0, 200),
        inputTiming: await failureInputTiming(),
        events:
          mode === "voice"
            ? await page.evaluate(
                (start) => window.meter.received.filter((e) => e.time >= start),
                turnStart,
              )
            : undefined,
        notice: await page.getByRole("alert").allTextContents(),
      });
      if (i === 0 && mode !== "voice") break;
    }
    await mkdir(outputDir, { recursive: true });
    await writeFile(
      outputFile,
      JSON.stringify({ mode, requested: count, results }, null, 2) + "\n",
    );
    console.log("Completed " + mode + " sample " + (i + 1) + "/" + count);
  }
} catch (e) {
  results.push({
    error: String(e).slice(0, 240),
    inputTiming: await failureInputTiming(),
    events: usingVoice
      ? await page
          .evaluate(() => window.meter?.received.slice(-45))
          .catch(() => [])
      : undefined,
    cards: await page.locator("article").allInnerTexts(),
    audioAfterLastInput: usingVoice
      ? await page
          .evaluate(() => {
            const m = window.meter;
            const levels = m.levels.filter((t) => t >= m.end);
            return {
              inputEnded: m.end,
              first: levels[0],
              last: levels.at(-1),
              samples: levels.length,
              mutes: m.mutes.filter((t) => t >= m.end),
              muted: document.querySelector("audio")?.muted,
              prompts: [...document.querySelectorAll(".user-msg")]
                .slice(-3)
                .map((n) => n.textContent),
            };
          })
          .catch(() => null)
      : undefined,
    clipPlayout:
      mode === "voice-case"
        ? await page
            .evaluate(() =>
              window.meter?.clips.map(({ durationMs, levels, stopped }) => ({
                durationMs,
                audibleMs: levels.length
                  ? Math.round(levels.at(-1) - levels[0])
                  : 0,
                stoppedMs:
                  stopped === null || !levels.length
                    ? null
                    : Math.round(stopped - levels[0]),
              })),
            )
            .catch(() => [])
        : undefined,
    readbackPhases:
      mode === "voice-case"
        ? await page
            .evaluate(async () => {
              const response = await fetch("/api/traces");
              if (!response.ok) return [];
              return (await response.json())
                .flatMap((trace) => trace.spans)
                .filter((span) => span.operation.startsWith("voice.readback."));
            })
            .catch(() => [])
        : undefined,
  });
} finally {
  restoreSocket?.();
  if (usingVoice)
    await page
      .getByRole("button", { name: /Disconnect/ })
      .click({ timeout: 1000 })
      .catch(() => {});
  await browser.close();
  if (runtime) await runtime.app.close();
  await mkdir(outputDir, { recursive: true });
  await writeFile(
    outputFile,
    JSON.stringify(audit ? borrowerAuditReport(mode, process.env.AUDIT_BORROWER, results) : { mode, requested: count, results }, null, 2) + "\n",
  );
  console.log(JSON.stringify(results).slice(0, 1500));
  if (
    results.some(
      (x) =>
        x.error ||
        !x.correctCard ||
        (["voice", "voice-recall", "voice-clarify", "voice-policy", "voice-problem-a", "voice-escalation", "voice-context", "voice-options", "voice-account", "voice-options-faults", "voice-loan-overview"].includes(
          mode,
        ) &&
          !x.spokenVerified) ||
        (mode === "interaction" &&
          (!x.resumedWithEmi ||
            !(x.localMuteMs <= 500) ||
            x.localMuteMs === null)) ||
        (mode === "voice-case" && !x.spokenStatus),
    )
  )
    process.exitCode = 1;
}
