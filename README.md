# Loan servicing desk

A borrower can investigate an EMI change, compare a prepayment and dispute a failed payment by text or live voice. Card disputes use the same case executor. All account records are synthetic and use 26 November 2026 as the servicing date.

[Live demo](https://bm1.snxlabs.in/) · [Quickstart](docs/quickstart.md) · [Architecture and trade-offs](docs/architecture.md) · [Performance results](docs/performance/README.md)

## Run locally

Install Docker with Compose, then clone the project.

```sh
git clone https://github.com/snxzone/fde-loan-servicing.git
cd fde-loan-servicing
cp .env.example .env
```

For live voice and model-assisted text, set `OPENAI_API_KEY` in the local `.env` to a project key with access to `gpt-live-1.1`, `gpt-transcribe` and `gpt-6-luna`. Leave it empty to try the built-in text journeys. Start the app and its database from the repository root.

```sh
docker compose up --build -d
```

Open [the desk](http://127.0.0.1:4318) and send your first question as Asha, the default demo borrower. The app seeds PostgreSQL at startup. [Swagger UI](http://127.0.0.1:4318/docs) uses the same browser session. Sign in through the desk or run `POST /api/demo/session` in Swagger. Check readiness at `/health`. Local text examples also work with an empty API key through the deterministic intent parser. Voice needs microphone permission and localhost or HTTPS.

The app binds to loopback. Set `APP_PORT` or `DB_PORT` when a default port is occupied. PostgreSQL stores local data in a named volume. `docker compose stop` stops the services. The borrower selector is a demo identity mechanism.

## Five-minute review

As Asha, ask “What are my options?” Open the sources to see the current schedule, the published partial-prepayment rule and the eligible failed payment. Switch to Dev and ask the same question by voice. His instalment, principal and failed payment change. Both borrowers can ask for an estimate by supplying an amount. The seeded policy covers partial prepayments and leaves full payoff and a penalty waiver unverified.

For the CRM and escalation workflow, ask “What contact details do you have for me?” File a loan or card dispute, then say or type “Escalate my dispute.” The assistant identifies the case and asks for a separate confirmation. Say “I confirm” or choose **Confirm escalation**. Ask “Show my interaction history” to see when and through which channel the dispute was opened and escalated. The case number on the receipt also works in a new chat with the same borrower. Replay the browser voice journey with `node bench/browser.mjs voice-escalation` and the lost-reply simulation with `npm run bench:faults -- --scenario escalation-ack-lost`.

Start with the two-part question from Problem A. Ask Asha “My EMI increased this month. Why? And if I make a ₹50,000 prepayment today, how much interest would I save?” One reply explains the rate reset and distinguishes interest saved from savings after the fee. Expand the sources to see which records support each paragraph. Asking only about the tenure or fee gives a focused answer. Run `node bench/browser.mjs problem-a` for two typed turns and `node bench/browser.mjs voice-problem-a` for real GPT Live with a synthetic microphone.

The chat puts the previous and current EMI side by side. A prepayment estimate compares the remaining interest on both schedules, or the remaining payment counts for a tenure question. Use **Chart** or **Table** to switch between the same verified figures. Payment history lists dated ledger entries. Typed and spoken questions produce the same inline visuals.

1. Ask Asha “Why did my EMI change?” Check the two schedule references, the ₹278.56 increase and the dated rate reset. Switch to Dev to see the case where the cause still needs verification.
2. With Asha, say “Prepayment.” The assistant asks how much you want to prepay. Type or say “Twenty thousand rupees.” The estimate shows ₹5,083.08 saved after the fee. Ask “What is the prepayment fee?” for the current policy, or interrupt with a question about your EMI. Run `node bench/browser.mjs voice-clarify` to exercise the spoken clarification and follow-up across a reconnect.
3. Ask for failed payments in the last six months. Say “Dispute my failed loan payment.” Review PAY-804, ₹8,400 and its failed ledger status on screen or hear the same details aloud. Once you’ve read them, you can interrupt with “I confirm” to open the case. Say it again to hear that the case is already open. Try “Wait, not yet” to pause a fresh review or “Read the payment details again” for a replay. To exercise a correction, say “No, I meant card two four five” while a loan review is pending. The new review shows Market Lane Books, ₹2,450 and the posted status. You can confirm the card dispute by voice, and ask for its case reference after a refresh.
4. Say “Can you repeat my last query?” to hear the previous question, or “Could you say that again?” to hear the previous answer. An explicit request to repeat an estimate brings back the dated quote.
5. Open **View request trace**. Expand a turn to see model, enterprise and database timings. Run the lost-receipt scenario below, then select its JSON file using **Open a saved fault run**. The trace shows the timed-out creation followed by the receipt lookup.

## Test and reproduce

For Problem C, ask “Tell me company policies,” then “What about the card one?” The chat lists the effective policy sources. Asking about pet insurance exercises a missing rule. Open **View request trace** to see the policy lookup and, for spoken requests, the voice handoff. Run `node bench/browser.mjs voice-policy` to replay all three questions and a nonverbal microphone clip. The [integration map](docs/architecture.md#problem-c-integrations) covers all five systems and their demo scope.

For host-side development and test commands, use Node 24.12 or later and start the database with `docker compose up -d db`. The default host connection is `postgres://servicing:local-demo@127.0.0.1:55438/servicing`. Override `TEST_DATABASE_URL` for integration tests or `DATABASE_URL` for the app and benchmarks if using another database. Integration tests create and remove a unique schema. Benchmarks create synthetic sessions and cases in the selected demo database.

```sh
npm ci
npm run build
npm run typecheck
npm test
npm run test:browser
npm run bench:faults
npm run bench:faults -- --scenario case-ack-lost
node bench/actions.ts
npm run bench
```

The browser regression uses local Google Chrome. To use Playwright's installed Chromium, set `CHROME_CHANNEL=chromium`. For host development, `npm start` serves the built UI on port 4318. Run either the host app or the Compose app on that port.

With Compose PostgreSQL running, use Node 24 or later, `npm ci` and `npm run build` on the host. The following suite starts isolated test servers, uses a separate PostgreSQL schema per scenario and writes measurements under `docs/performance/regression`. Live cases use the project API key and macOS `say` for a synthetic microphone. The two borrower audio checks independently transcribe the outgoing browser track with `whisper-1`.

```sh
node --env-file-if-exists=.env bench/regression.mjs
node bench/regression.mjs --report
```

To repeat the conversational context check, run `node --env-file-if-exists=.env bench/regression.mjs voice-context`. To repeat the borrower comparison, specify `options voice-options account voice-account` on the same command.

For the two-borrower audit, run `BENCH_OUTPUT_DIR=/tmp/fde-borrower-regression node --env-file=.env bench/regression.mjs --audit`. It runs Asha and Dev through typed and spoken questions, checks their signed EMI traces and compares case status and CRM history after confirmation. The voice checks use synthetic microphone input and transcribe captured audio. Dev’s account has no posted card charge, so the expected result is an empty lookup.

With the app running and the API key configured, run `SAMPLES=30 node bench/browser.mjs text` or `SAMPLES=30 node bench/browser.mjs voice`. The voice runner uses macOS `say` to send synthetic speech over the browser's WebRTC audio track. `node bench/browser.mjs interaction` exercises a typed quote, spoken correction and interruption. Add `VOICE_ECHO_GAIN=0.65` to feed delayed speaker audio into the synthetic microphone. Run `node bench/browser.mjs voice-recall` for the recall and reconnect checks. Set `DEMO_URL` to target another local port. For the five-cohort, 30-turn voice workload, run `COHORT_REPORT=/tmp/servicing-voice-rerun.json node bench/voice-cohorts.mjs` to retain the recorded baseline. Use `LOAD_SIZES=100 CADENCE_MS=2000 LOAD_PROFILE=intermittent npm run bench` for the deterministic dependency-failure profile.

The dispute checks below launch an isolated app beside the running demo, add a 750 ms payment-adapter delay and make billable provider calls. The first two exercise pausing, replaying, confirming mid-replay and hearing the existing-case acknowledgement. The third switches from the loan to the card and confirms before the first audio clip is ready. The last starts an EMI question during a payment lookup.

```sh
VOICE_SLOW_BACKEND=1 VOICE_ECHO_GAIN=0.65 BENCH_OUTPUT_DIR=/tmp/fde-loan-voice \
  node --env-file=.env bench/browser.mjs voice-case
CASE_PRODUCT=card VOICE_SLOW_BACKEND=1 VOICE_ECHO_GAIN=0.65 BENCH_OUTPUT_DIR=/tmp/fde-card-voice \
  node --env-file=.env bench/browser.mjs voice-case
VOICE_ECHO_GAIN=0.65 BENCH_OUTPUT_DIR=/tmp/fde-visible-review \
  node --env-file=.env bench/browser.mjs voice-visible
VOICE_ECHO_GAIN=0.65 BENCH_OUTPUT_DIR=/tmp/fde-slow-voice \
  node --env-file=.env bench/browser.mjs voice-slow
```

For the amplified-echo regression, add `VOICE_CLIP_ECHO_GAIN=1.5 VOICE_BARGE_AFTER_MS=2700` to a dispute check. Use `VOICE_CLIP_ECHO_DELAY_MS=275` to test delayed clip echo. The test keeps the microphone silent through the original cut-off point, pauses, then interrupts the replay with explicit confirmation. It plays the entire payment review after the case is filed.
