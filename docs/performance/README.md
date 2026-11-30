# Performance evidence

The original measurements ran on 26 November 2026 on an Apple Silicon Mac running macOS 26.7.3. The backend load runner used Node 26.7.0, PostgreSQL 18.4 in Docker Desktop and a pool limit of 10. Browser tests used headless Google Chrome on the same Mac. The public endpoints, private mock HTTP calls and database were real. The fixture clock was 26 November 2026. Percentiles below use nearest rank.

## Audit regression on 28 November 2026

The paired browser suite completed 33 typed and 33 live voice turns. It used fresh signed sessions and isolated PostgreSQL data for Asha and Dev. Both borrowers moved from a dispute review to a quote, said “I confirm,” and saw the case stay unfiled. Both subsequently reviewed, filed and escalated their intended loan dispute. Asha’s separate card case stayed open. Each voice cohort suppressed one provider handoff and verified the recovered payment review in audio. [Expected and observed results for both borrowers](regression-2026-11-28/borrowers/README.md)

In the 30-turn mixed text benchmark, ten identical typed EMI questions reached the rendered answer in **48 ms at p50 and 50 ms at p95**. The previous run measured **1,982 ms and 2,846 ms** for the same ten questions. Percentiles use nearest rank. The signed traces for both borrowers show a Loans lookup and zero model-intent calls. [Earlier text samples](regression/text-30/text.json) · [New text samples](regression-2026-11-28/text-30/text.json)

The browser test also exercised a borrower switch in a second tab and cancellation while obtaining the microphone. A separate integration test held provider setup open, disconnected, started a replacement, then released the old setup and checked which resources closed. [Browser test](../../bench/ui.mjs) · [Connection lifecycle test](../../tests/integration.test.ts)

All 30 turns in the five-cohort live voice workload rendered the expected answer and passed the spoken-answer check. Across those turns, the answer appeared at 1.78 s p50 and 2.70 s p95 after speech ended. Audio began at 2.97 s p50 and 4.02 s p95. The estimated time to the benchmark’s target figure was 5.05 s p50 and 11.18 s p95. On the two slowest prepayment turns the voice gave gross interest saved and the fee before the target net saving. [Raw voice samples](regression-2026-11-28/voice-30/voice-cohorts.json)

Across eight slow-backend loan and card dispute trials, the first verified read-back began in 14.33–16.41 s, replay began in 1.49–2.14 s and local interruption took 62–197 ms. Every successful trial ended with one case audit row. Two strict acoustic checks needed an unchanged rerun. In one, the provider heard “I’ll confirm” and the draft stayed open. In the other, an extra “Okay” appeared between confirmations. The receipt and the repeated-confirmation response were correct, but the extra turn failed the check. Both first attempts are preserved. The latter’s acoustic cause remains unverified. [First loan trial](regression-2026-11-28/first-attempts/amplified-loan/voice-case.json) · [First card trial and timing limitations](regression-2026-11-28/first-attempts/delayed-echo-card/observation.md)

The full suite finished **36/36 scenarios green after reruns**. The four dedicated borrower cohorts also passed. The unit and integration suite passed all 81 tests. Two test-harness corrections were needed: the two-tab UI test needed an explicit shared Chrome context, and the audio verifier needed to recognize the transcribed spelling “four pays” alongside a provider transcript confirming the exact four paise. [Suite results](regression-2026-11-28/summary.json) · [First account-audio run](regression-2026-11-28/first-attempts/voice-account/voice-account.json)

In the backend replay, 1,000 signed conversations each sent two turns, staggered over 40 seconds. All 2,000 completed at 50 requests per second with zero errors and 17.0 ms p95 response time. Peak in-flight requests were two. The workload uses local deterministic routing and excludes hosted inference and WebRTC. With intermittent dependency faults, the separate 100-conversation run completed all 200 turns at 110.8 ms p95. [Load profile](regression-2026-11-28/load/backend.json) · [Fault profile](regression-2026-11-28/intermittent/intermittent.json)

## A general question about the borrower's loan

Asha said “can you tell me my loan”. The signed voice session recorded a classifier error at 4.02 seconds and finished the turn without a loan lookup. The saved reply contained no sources. A typed replay on the earlier build also produced two different wrong answers to the same question, a repayment-options answer for Asha and a generic fallback for Dev. The earlier 30-turn voice workload repeated three prompts for EMI changes, prepayment and failed payments. The separate account tests asked for specific fields or repayment options. Neither covered a request for the loan as a whole. [Before-fix replay](loan-overview/before.json)

The query planner now has a loan-overview operation. Both channels read the signed borrower's current schedule for the loan number, outstanding principal, monthly instalment and annual rate. The common phrasing can reach Loans even when the classifier is unavailable. The focused regression checks the answer type, facts and schedule reference, then checks a narrower follow-up in the same conversation. To replay it, run `node --env-file=.env bench/regression.mjs loan-overview voice-loan-overview`.

Six typed and six live voice turns passed in Chrome across Asha and Dev. A separate transcription of the browser’s audio checked the principal, EMI and rate for both overviews and the principal on each balance follow-up. On the reported wording, Asha’s overview appeared in 179 ms in text mode and 2.07 s in voice mode. Her first audio came at 3.35 s after speech ended. Dev’s figures were 51 ms, 1.57 s and 2.61 s, respectively. These are individual observations with a synthetic microphone. The 67 automated tests also passed, including a configured failing classifier, missing loan evidence and compound questions asking for both the instalment and rate. [Typed answers](loan-overview/loan-overview/loan-overview.json) · [Recorded voice results](loan-overview/voice-loan-overview/voice-loan-overview.json)

## Earlier regression results on 27 November

All 34 named scenarios passed on their final runs. The suite includes 62 database, domain and voice-controller tests, desktop and mobile browser checks, both customer personas, policy and loan outages, and loan and card disputes under slow payments and speaker echo. Test servers used disposable schemas on the existing PostgreSQL instance. The rebuilt Docker image also passed a readiness check and signed-session checks for both borrowers. [Scenario results and run times](regression/summary.json)

| Measurement | Sample | Median | 95th percentile |
| --- | ---: | ---: | ---: |
| Typed answer rendered | 30 turns | 48 ms | 2.25 s |
| Voice answer visible | 30 turns | 1.96 s | 2.70 s |
| First audible reply after the borrower finished | 30 turns | 3.28 s | 4.55 s |
| First recognizable financial fact in audio, estimated | 30 turns | 5.59 s | 8.71 s |

Five GPT Live sessions each exercised six questions. Every utterance produced exactly one correct answer on screen and audible expected facts. In an earlier run, one of 30 utterances was split at “What if I prepay” before the amount arrived. A controller test reproduces that handoff. The browser test now checks the displayed borrower amount and the number of replies. The financial-fact metric aligns provider transcript timing to the onset of audible browser playback. [Typed turns](regression/text-30/text.json) · [Live voice turns](regression/voice-30/voice-cohorts.json)

The 1,000-session backend workload offered 50 turns per second and completed all 2,000 turns with zero errors and 18.4 ms p95 request latency using deterministic local intent routing. Twenty-four simultaneous confirmations produced 24 receipts and 24 audit rows. Seven injected dependency failures passed their recovery checks. Live voice capacity was measured separately in the five-session sample above. [Backend load](regression/load/backend.json) · [Concurrent writes](regression/actions/actions.json) · [Fault runs](regression/faults/faults.json)

## Opening greeting and conversational context

The 27 November cross-channel regression exercised the screenshot sequence again. On a fresh connection, Dev heard “Hello, how can I help?” for 1.12 seconds before speaking. After reconnecting, his first question muted the greeting in 79 ms. “Can you give me the cause?” kept his ₹40 EMI change in context. “Okay” received a spoken acknowledgement in 2.88 seconds. Both the browser and the database tests checked that assent left the dispute state alone. [Greeting and follow-up recording measurements](regression/voice-context/voice-context.json)

On 27 November, Chrome connected to GPT-Live 1.1 as Dev and received an audible “Hi there, how can I help?” before any customer input. The greeting lasted 1.52 seconds and created zero chat turns. On a second connection, a synthetic microphone began an EMI question while the new greeting was audible. The browser muted the greeting 72 ms after speech onset and delivered the answer. Run `node bench/browser.mjs voice-context` against the local app to repeat both connections.

| Spoken turn | Verified answer on screen after end of speech | First audible output after end of speech |
| --- | ---: | ---: |
| Why did my EMI change? | 1.78 s | 2.99 s |
| Can you give me the cause? | 1.56 s | 2.96 s |
| Okay | 2.27 s | 3.40 s |

Each row is one observation. Both EMI replies identified the ₹40 increase and the missing reason in Dev’s records. The last spoken reply was “Sure. What else would you like to know?” The app showed three customer messages and three answers. [Recorded audio timings and transcripts](voice-context.json)

## Problem A and missing borrower inputs

### Current loan options for both borrowers

Each borrower asked “What are my options?”, asked about penalty-free foreclosure, then repeated the options question with explicit reference to the loan and its terms. Each also requested EMI status, followed by “status” and “details”. All 12 typed and 12 spoken turns returned the expected borrower-specific response. Timings below show the standalone options question, one observation per borrower. Text starts on submit. Voice starts at the final audible sample of the borrower’s question.

| Borrower and current EMI | Principal and annual rate | Failed payment | Text visible | Voice answer visible | First audible reply |
| --- | --- | --- | ---: | ---: | ---: |
| Asha, ₹14,122.04 | ₹3,00,000 at 12% | PAY-804 | 438 ms | 1.71 s | 3.13 s |
| Dev, ₹8,990.00 | ₹1,85,000 at 10% | PAY-901 | 57 ms | 1.71 s | 2.49 s |

Both received the 1% partial-prepayment fee from PP-03. Each answer identified that the bank had supplied no full-payoff or waiver rule, offered a calculation after the borrower supplies an amount and left case creation to a separate request. [Typed results](regression/options/options.json) · [Live results](regression/voice-options/voice-options.json)

In a second run, the test captured the browser's unmuted output and independently transcribed the audio for each borrower's first options answer. It verified ₹14,122.04 for Asha and ₹8,990 for Dev, the 1% fee and the missing full-payoff or waiver terms. The two sessions continued through balances, rates, reasons for failed payments, contact details and “Okay”. [Independent audio transcripts and subsequent turns](regression/voice-account/voice-account.json)

Each borrower then repeated the same question during two injected outages. With Policy offline, text and voice gave the verified current EMI and disclosed the missing terms. With Loans offline, both asked the borrower to check again. The test primed the conversation with the successful answer first and checked that the earlier fee never resurfaced during either outage. [Text outage checks](regression/options-faults/options-faults.json) · [Voice outage checks](regression/voice-options-faults/voice-options-faults.json)

The original conversation stored the complete two-part question and only the prepayment answer. The single-intent router dropped the EMI question before the React renderer received the result. The earlier tests asked about EMI and prepayment in separate turns, so both journeys passed in isolation. The policy cache supplied a versioned fee rule.

With the revised engine, Asha’s rate reset from 10% to 12% explains her ₹278.56 EMI increase. A ₹50,000 prepayment saves an estimated ₹12,393.94 in interest before a ₹500 fee, or ₹11,893.94 net. Both parts appeared in one chat message, in question order.

| Local Chrome run | Measured result |
| --- | --- |
| Text, cold fee policy | 121 ms from send to both paragraphs, 49.65 ms backend time, one loan lookup |
| Text, warm fee policy | 387 ms from send to both paragraphs, 16.88 ms backend time, one loan lookup |
| GPT Live 1.1, synthetic microphone, two trials | 1,897 and 1,923 ms from end of speech to both paragraphs. First audible output arrived in 3,292 and 2,639 ms respectively. Both spoken answers included the rate change, EMI increase, gross savings, fee and net savings. |

These are individual local observations. Browser timings include automation scheduling. The regression suite also checks reversed order, different borrowers, a missing rate event, a missing amount, interrupted speech, and a fee-policy outage that still returns the verified EMI answer. In a separate live exchange, “Prepayment” prompted for an amount and “twenty thousand rupees” after reconnect produced the ₹20,000 estimate. [Text traces](problem-a.json) · [Live compound question](voice-problem-a.json) · [Live amount clarification](voice-clarify.json)

A separate live text check asked “What made my monthly outgo jump? What would I keep by putting fifty grand toward my principal?” One model call took 3,209 ms to identify both questions. The verified figures matched the original example. The follow-up “What was the fee on that?” returned the ₹500 fee on the saved ₹50,000 estimate.

With the inline EMI table and remaining-interest chart, the two typed replies appeared in 136 ms and 50 ms. In one GPT Live synthetic-microphone trial, the reply appeared 1,913 ms after the end of speech and audio began at 2,587 ms. Both runners checked the visible amounts in the EMI table and the two labelled bars. A keyboard toggle test also verified that switching views sent zero API requests. [Typed samples](inline-visuals/problem-a.json) · [Voice sample](inline-visuals/voice-problem-a.json)

## Problem C CRM and escalation

In Chrome, a borrower filed a card dispute by text and then spoke five turns over WebRTC to GPT Live 1.1 using a synthetic microphone. The runner checked the visible reply, captured output audio and the spoken transcript, and independently read the case status through the signed API. The case stayed Open during review and changed to Escalated after confirmation. Its timeline showed one opening by text and one escalation by voice. [Live transcripts and timings](voice-escalation.json)

| Spoken request | Answer visible after speech ended | First audible output after speech ended |
| --- | ---: | ---: |
| Email on file | 1.89 s | 2.98 s |
| Escalate the existing card dispute | 1.90 s | 3.31 s |
| Confirm the escalation | 1.83 s | 3.31 s |
| Confirm again | 2.06 s | 3.53 s |
| Read interaction history | 2.59 s | 3.96 s |

Each row represents one turn in this local run. The browser text test also exercised the confirmation button after a reload and verified the history table. Across two signed sessions, concurrent confirmations produced one escalation. In a separate fault run, Service Operations committed the write but delayed its reply past the 1.1 s deadline. The assistant recovered the saved status by reading the same case. Retrying produced one CRM escalation entry. [Fault trace](faults-escalation-ack-lost.json)

## Problem C policy questions

Chrome sent three synthetic microphone clips to the local Docker app with GPT Live 1.1. Each produced one visible customer question, one sourced answer or an explicit missing-rule reply, and audible speech. The measurement starts at the end of the input audio and stops at the first detected output audio. These are three individual turns. [Recorded transcripts and timings](voice-policy.json)

| Spoken request | Verified outcome | First audio |
| --- | --- | --- |
| “Tell me company policies” | Read the 1% partial-prepayment fee and the failed-loan-payment and posted-card-charge dispute rules. | 3.17 s |
| “What about the card one?” after reconnect | Explained the six-month card rule and the confirmation step. | 2.62 s |
| “What is the company's pet insurance policy?” | Said it could not find a published rule. | 3.02 s |

A 300 ms nonverbal burst following these turns produced zero new messages and no audible response during the 5.2 s observation window. In the slow-backend interruption test, the next spoken question started 16 ms into a 770 ms payments lookup. The caller heard the requested EMI and the superseded payment answer stayed silent. [Interruption timings](policy-interruption.json)

In a second live test, the test server dropped the provider's handoff event. It recovered the transcript, ran the policy lookup once and spoke the verified rules. First audio arrived in 2.93 s. On the next turn the policy system returned a simulated outage. The chat displayed the outage and the caller heard only the retry message, starting at 3.64 s. The speech check also rejects a replay of the earlier fee or six-month rule. [Fault results and spoken transcripts](voice-policy-faults.json)

Run `node bench/browser.mjs voice-policy` for the normal conversation. Run `VOICE_POLICY_FAULTS=1 node --env-file=.env bench/browser.mjs voice-policy` to suppress the provider handoff on an isolated test server and then take its policy system offline. The latter uses the existing local database and the project's voice API key.

## Spoken confirmation scenarios

In a regression with amplified feedback, a caller saying “I confirm” once went unheard during the card read-back. A separate quieter interruption of the loan read-back took 709 ms and lost its first word. The detector had treated speech mixed with a louder copy of the clip as echo. It now aligns the microphone sample to the clip, estimates the audio that echo cannot explain, and applies the ordinary speech threshold to a verified second voice. A synthetic waveform test also checks that pure amplified echo still belongs to the speaker.

With a 275 ms echo delay, 1.5× feedback and the caller's pause at 65% of its normal level, the corrected browser stopped the loan review in **69 ms** and the card review in **138 ms**. Both cases remained drafts until explicit confirmation. Each produced one case audit row and acknowledged a repeated confirmation. First-time verified audio took 15.73 s and 17.29 s respectively. Replay took 1.73 s and 1.40 s. [Loan test](regression/quiet-caller-loan/voice-case.json) · [Card test](regression/quiet-caller-card/voice-case.json)

| Borrower says or does | Expected behaviour |
| --- | --- |
| Reads the on-screen payment and says “I confirm” while audio is preparing or playing | Open one case for that reviewed payment and speak the outcome. |
| Says “I confirm” before either review is available | Ask for a review. Show the payment or complete the audio before accepting a fresh confirmation. |
| Says “Wait, not yet”, “I do not confirm”, or “Can I confirm the dispute?” | Pause or explain the step. Keep the draft available. |
| Says “No, I meant card two four five” during a loan review | Show CARD-245 and require fresh consent. An unknown reference asks the borrower to choose again. |
| Starts confirming the loan just before the card review replaces it | Discard consent for the old selection. |
| Says “I confirm” again after filing | Say that the case is already confirmed. A further repeat can offer the case reference. |
| Asks to hear the payment after filing or asks for status after reconnect | Replay the original payment or retrieve the existing case, respectively. |
| Pauses a replay after an earlier complete audio review | Keep the earlier delivery record for that same payment. |
| Cancels, changes their mind mid-utterance, or confirms after the amount changes | Keep the case unsubmitted. A changed amount requires a new review. |
| The provider transcribes consent but omits its delegation event | Match the complete phrase to the microphone turn and current review. A delayed event must never submit twice. |
| The confirmation button and speech race, or Service Operations loses the receipt | Retrieve one case reference and one audit entry by the original request key. |

The regression suite checks these decisions against PostgreSQL. Browser runs use real GPT Live audio with a synthetic microphone. Timings start at the final audible sample of the borrower’s utterance and stop when the receipt appears.

With a 750 ms delay in Payments, the loan receipt appeared in **2.58 s** when the caller confirmed during a replay. At that point PostgreSQL recorded a visible review and zero completed playbacks. The card receipt appeared in **3.07 s** after the caller corrected the loan to CARD-245 and confirmed before audio began. In a separate card run, confirming during playback took **3.08 s**. Each run produced one case and one audit entry. Both card repeats in the correction run played an already-confirmed response. The loan and card replay runs also played the filed payment and recovered its status after reconnect. These are individual observations. The first uncached payment audio still took 15–16 s in the measured replay runs. [Timing, transcripts and failures](dispute-readback/confirmation.json)

Two earlier amplified loan-echo trials exposed the interruption problem retested above. In one, the caller’s pause stopped playback outside the 450 ms test window. In another, playback stopped but the expected pause acknowledgement never appeared in chat. Neither attempt submitted a case. At 65% feedback and 115 ms delay the loan pause stopped playback in 140 ms and the full scenario passed. The amplified profile also had successful loan and card runs. [Recorded stress outcomes](dispute-readback/confirmation.json)

## Dispute replay and speaker echo

In a microphone test, the first successful request for loan review audio took **12.46 s**, including 10.70 s to record and 1.72 s to transcribe independently. A later request for cached audio took **17 ms**. Both deliveries were followed by a browser interruption and playback cancellation about **2.25 s** later. Strong simulated echo reproduced the cut-off before the synthetic caller spoke.

The browser now identifies the clip by its waveform and learns the echo delay and level. In a browser test using one verified clip and no provider calls during playback, 1.5× feedback at delays of 115, 275 and 375 ms let the full clip finish while the caller was silent. Deliberate speech stopped playback in 79, 89 and 63 ms in those three profiles. These are local synthetic microphone measurements.

Repeated requests for the same payment details in the same conversation either wait for the existing verification or reuse the completed recording. An HTTP integration test disconnects during preparation, retries, and observes a single recording and a new playback attempt. That test also exercises cache isolation across signed conversations.

The earlier audio-only confirmation rule was active for these two WebRTC runs. Both used a 275 ms echo delay at 1.5× gain and a 750 ms Payments delay. From the end of the spoken replay request, first sound arrived in **1.63 s for loan** and **1.65 s for card**. A deliberate interruption stopped the first play in **109 ms** and **305 ms** respectively. Each early confirmation was declined under that rule. The subsequent verified replays finished and explicit confirmation created one case and one audit entry per run. The first, uncached play began after about **16 s** in both runs. [Loan replay](dispute-readback/loan-echo.json) · [Card replay](dispute-readback/card-echo.json)

## Verified dispute read-back under the earlier audio-only rule

One live WebRTC run per product used a 750 ms delay inside the Payments adapter and fed 65% of the browser's output back into the synthetic microphone after 115 ms. The browser played a GPT-Live 1.1 clip in the conversation's `marin` voice. Before releasing each clip, the server matched the Live transcript and an independent audio transcription to the reviewed reference, description, amount and ledger status.

| Measurement | Loan PAY-804 | Card CARD-245 |
| --- | ---: | ---: |
| End of dispute request to review card | 2.39 s | 2.67 s |
| End of dispute request to first read-back sound | 17.65 s | 17.75 s |
| Speech onset to local playback stop | 77 ms | 74 ms |
| End of spoken replay request to first sound | 2.28 s | 1.52 s |

Both interruptions deliberately used “I confirm” while the clip was playing. The browser stopped playback and invalidated that attempt. The server declined confirmation. Spoken replay fetched identical verified audio under a fresh playback ID. After it completed, a second explicit “I confirm” created one case and one audit entry, and the same receipt was visible after reload. The cold read-back waited about 15.2 seconds for recording and verification, including 1.4–1.6 seconds for the independent transcription. Cached replay avoided regeneration. These are individual Chrome observations using a synthetic microphone. [Loan run](dispute-readback/loan.json) · [Card run](dispute-readback/card.json)

A separate browser run began a spoken EMI question 21 ms into a 774 ms payment lookup. The original implementation could display and speak the stale payment result before the new transcript reached the server. The browser now signals speech onset directly. In the rerun, only the new EMI answer appeared and played. [In-flight lookup run](dispute-readback/slow-lookup.json)

## Voice playback regression rerun

The cut-off reproduced when 65% of the browser output fed back into its synthetic microphone after 115 ms. The previous browser muted itself **179 ms** into the EMI reply. With the fix, the Chrome response played through its rate-change explanation, with no mute after playback began. The in-app browser also played **9.48 s** of the EMI reply and **2.14 s** of spoken recall under the echo simulation, with no unexpected mute. The final Docker build replayed the same fixture with 9.04 s of playback and no unexpected mute. These durations describe the browser playback path. [Echo reproduction](voice-playback/echo-reproduction.json) · [Final Docker result](voice-playback/final-docker.json)

The Docker rerun used five independent GPT-Live sessions, with the same three questions asked twice per session. **30/30** turns showed the correct result and played the expected facts. The browser observed zero mutes after playback began. First audio was **3.36 s p50 and 4.00 s p95** from the last audible sample of the input. The previous latency matcher captured a first-fact estimate on 25 of 30 turns. It missed some numeric rate wording, so the rerun reports first-audio latency as the complete sample. The harness now rejects low-energy synthetic inputs before sending them. An invalid first attempt had used a prepayment fixture below the speech gate threshold and was excluded. [All 30 validated-input turns](voice-playback/cohorts.json)

During a genuine interruption with echo still present, the old playback became quiet **69 ms** after input onset. The new reply spoke the current EMI after the borrower interrupted a revised estimate. The loan dispute read-back, explicit confirmation and status after reconnect produced the same case receipt. Browser and server tests also covered microphone denial with typed fallback, recall from an older chat, authorization, a dropped case acknowledgment and the other five dependency faults. [Interruption](voice-playback/interruption.json) · [Loan dispute](voice-playback/loan-dispute.json)

The recall sequence used a typed quote, a new spoken EMI question, both last-question phrasings, a request to repeat the reply, an explicit request for the earlier quote, and another recall after reconnect. Each returned the expected answer in chat and in audio. One recording said “You said, ‘Why did my EMI change?’” and passed content review despite the initial assertion expecting “You asked.” The card dispute kept the same receipt after reconnect and spoke its open status on the retest. The first card run returned the correct status in chat and did not establish spoken playback. [Recall and repeat](voice-playback/recall.json) · [Card dispute attempts](voice-playback/card-dispute.json)

## Final voice result

With explicit rupee and paise wording, all 30 synthetic turns returned the correct card and audible output. On 29 turns the caller heard a matching account fact within the observation window. One repeat EMI question produced only “Mm-hmm” in that window despite a correct card. The previous 30-turn baseline had two missing cards and 28 matching spoken facts. The final run had **zero card timeouts**, and the first matching fact improved from **12.29 s to 4.92 s p95** (60% lower). No timed fact in the final run met three seconds. [Final 30-turn run](voice-final-cohorts.json) · [Original comparison](voice-cohorts.json)

| From the last audible sample of the question | Earlier p50 / p95 | Final p50 / p95 |
| --- | ---: | ---: |
| Expected card visible | Unrecorded | 1.44 / 2.40 s |
| First audio | 2.36 / 2.97 s | 2.86 / 3.77 s |
| First matching verified fact, estimated playout | 8.83 / 12.29 s | 4.01 / 4.92 s |

The spoken-fact percentiles cover 28 earlier turns and 29 final turns. The other turns remain failures in the denominator of 30 for task success. The final p95 estimates were 4.12 s for EMI (9 timed turns), 4.92 s for quotes (10) and 4.93 s for payment history (10). The CLI now treats a missing spoken fact as a failed check even if the card and first audio checks pass. The separate recorded-audio check below times the complete amount, including the currency unit or fractional digits.

## First optimization run

Five Chrome conversations each asked the EMI, prepayment and payment-history questions twice using synthetic speech and a real GPT-Live session. All 30 turns returned the expected source-backed card and audible output. The earlier run completed 28. The estimated first verified fact improved from **12.29 s to 5.10 s p95** (59% lower). None of the 30 rerun estimates met three seconds. First audio arrived later because the speaker waits for the verified reply. [Baseline](voice-cohorts.json) · [Rerun](voice-optimized.json)

| From end of caller speech | Baseline p50 / p95 | Rerun p50 / p95 |
| --- | ---: | ---: |
| Expected card visible | Unrecorded | 1.91 / 2.47 s |
| First audible output | 2.36 / 2.97 s | 3.66 / 4.01 s |
| First matching verified fact, estimated playout | 8.83 / 12.29 s | 4.10 / 5.10 s |

Successful turns supply the latency percentiles. The two baseline timeouts are counted in completion. By journey, p95 estimated first fact changed from 12.39 to 5.14 seconds for EMI, 11.14 to 4.58 for prepayment and 11.77 to 4.55 for payment history. Each rerun journey has ten observations. The baseline has nine, ten and nine. The measure uses the original fixture matcher and provider transcript timestamps. An entire currency figure can appear in one transcript fragment before the voice has pronounced all its digits.

## Borrower experience

Thirty browser text turns exercised EMI, prepayment and payment history ten times each, with the real `gpt-6-luna` router. All 30 rendered the expected account-specific figures. Submit to verified result rendered was **1,283 ms p50 and 1,778 ms p95**. The timer ends after the browser has had a paint opportunity. The first trial exposed incorrect model classifications of explicit prepayment requests. Node now validates the extracted intent and amount against explicit domain terms. This measurement was taken after that change. [Individual text results](text.json)

For voice, a synthetic caller sends macOS speech audio through a Chrome WebRTC microphone track to `gpt-live-1.1`. The runner detects remote audio above an amplitude threshold on the playback path and measures from the last non-silent sample in the question. Transcript arrival is a separate proxy for the first verified spoken fact. Audio-device latency, room acoustics, accent and natural interruption require the human microphone checks in the test tracker.

The first continuous 30-turn voice run exposed a repeat-question failure. Three turns produced fresh verified cards. The other 27 timed out waiting for a new card even though the provider often spoke from conversation history. The revised server refreshes recognized reads when the transcript settles without a delegation and matches late delegations to the same lookup. The browser gates playback on new input. [Original run including failures](voice.json)

The next run used five independent conversations of six spoken turns each. Each caller asked for an EMI explanation, quote and payment history, then repeated all three. **28 of 30** turns produced the expected card and audible output. One EMI turn and one payment-history turn timed out after 30 seconds waiting for a new card. All ten quote cards matched. On the 28 successful turns, first audio was **2.36 s p50 and 2.97 s p95**. The first detected fixture-specific fact reached estimated playout in **8.83 s p50 and 12.29 s p95**. This misses the proposed three-second useful-fact target. [Five-conversation results](voice-cohorts.json)

The useful-fact estimate anchors the first output transcript fragment to the first detected audio and adds the provider's relative timestamp through the first matching known fact. Speech pacing and fragment boundaries affect this measure. It does not grade every word or measure sound at the listener's ear. For comparison, arrival of the matching transcript at the browser was 8.06 s p50 and 11.61 s p95.

A six-turn follow-up used direct routing for unambiguous voice reads, a brief delay for automatic acknowledgements and shorter EMI/quote summaries. Five turns produced the expected card and audio. One quote timed out. First audio was 2.48 s p50 and 2.79 s p95. Estimated playout of a verified fact was **6.48 s p50 and 9.39 s p95** across five observations. The small sample and different session conditions limit comparison. The UI offers a repeat or typed question when a verified result is delayed. [Short-reply experiment](short-replies/voice.json)

One live borrower typed a ₹50,000 quote, changed it to ₹20,000 by voice and interrupted the reply to request an EMI explanation. The two cards matched the fixture. With a pre-rendered interruption and 20 ms playout sampling, the first sustained quiet began **35 ms** after speech onset and local mute fired at **39 ms**. This is one observation. Earlier runs with the fixture synthesized during the test reported about 1.3 seconds. Preparing the fixture in advance let the runner interrupt during confirmed playback and observe local muting directly. A separate live case run verified a spoken ₹8,400 read-back and explicit confirmation, then recovered the same receipt after a page refresh. [Interruption sample](interaction.json) · [Spoken dispute](voice-case.json)

A final Docker replay exposed two transcript boundary errors. A mid-sentence delegation could discard the dispute preview when the caller continued speaking. After fixing that, the server could attach the trailing explanation to “I confirm” and show the preview twice. The handler now preserves a pending preview for the same request and starts a fresh transcript after a pause of over three seconds. A regression test reproduces that sequence. In the final Docker replay, the browser read back PAY-804, accepted explicit spoken confirmation, and recovered the same receipt after refresh. This was one successful replay. [Missing preview](compose-before/voice-case.json) · [Repeated preview](compose-recheck/voice-case.json) · [Final Docker replay](compose-final/voice-case.json)

## Investigation of the two missing voice cards

The original payment-history timeout was in conversation 3, turn 3. Its retained event window contains the previous quote being spoken. The EMI timeout was in conversation 5, turn 4. Its window contains the previous payment answer and an input fragment transcribed as “Mm”. Neither window contains a usable new servicing request. Each timeout means the browser waited 30 seconds for a new card. Those windows cover only the last 30 events, so they cannot distinguish a missed microphone input, failed recognition or a lost delegation. A unit test separately reproduced a late transcript being dropped because an empty delegation had advanced the consumed timestamp. The handler now keeps that timestamp open for a late read.

The original replies frequently started with a lookup acknowledgement. In a diagnostic run the estimate card arrived in 0.90 and 1.85 seconds, but the estimated first spoken fact took 12.78 and 13.18 seconds. A result-object construction error had overwritten the concise quote with an undefined speech field. The fallback read the full dated paragraph. The fix keeps the concise quote and leads with estimated net saving. EMI leads with the change and payment history with the failed amount. The controller suppresses the pending automatic acknowledgement and sends a verified reply instruction. The browser opens playback on acceptance of that instruction. A late transcript fragment no longer mutes it. [Partial quote diagnostic](voice-quote-diagnostic.json) · [OpenAI delegation guidance](https://developers.openai.com/api/docs/guides/live-delegation)

The timing comparison uses the original five independent sessions, the same six prompts per session, the same two-caller limit, 30-second card deadline, WebRTC microphone path, audio threshold and first-fact estimator. The rerun logs each turn’s provider events on timeout and captures the elapsed time to the visible card. The three input files are rendered once before session setup. We changed this after macOS `say` stalled before injecting a question. That partial run was excluded. The original two card waits started after fixture injection had returned, so this later fixture stall does not explain them. Playback still uses the last non-silent input sample as time zero. An earlier session-configuration experiment returned HTTP 400 before any questions were offered. [Fixture stall](voice-fixture-diagnostic.json) · [Session setup experiment](voice-fact-first.json)

### What a listener hears

We separately captured the gated remote audio in headless Chrome for one synthetic call per journey and submitted those clips to an independent word-timestamp transcriber. The timestamp of the last word or number in each amount is aligned to first detected sound on the same browser clock as the cohort test. These are approximate completion times for three amounts and do not establish a percentile or physical speaker latency. Only synthetic reply audio was captured.

An intermediate build had shown the correct EMI card, but two independent transcriptions of its audio reported **178.56** for a verified increase of **₹278.56**. The final build formats integer paise as explicit rupee and paise words before it asks the live model to speak. In the follow-up EMI clip both transcribers recognized the correct amount. The timestamp transcriber misread the rate-change date. The second transcriber and the live transcript both read 1 November. The spoken reply still passes through a generative model. Human microphone checks remain valuable. [Intermediate audio check](voice-audio-check.json) · [Intermediate second transcription](voice-emi-crosscheck.json) · [Final audio and word timings](voice-audio-final.json) · [Final second transcription](voice-emi-final-crosscheck.json)

| Final synthetic clip | Full amount in the independent transcript | Estimated time to finish the amount |
| --- | --- | ---: |
| EMI increase | ₹278.56 | 5.94 s |
| Net prepayment saving | ₹5,083.08 | 6.05 s |
| Failed payment | ₹8,400 | 5.07 s |

To reproduce the spot-check, run the commands below in the local clone with the server running. WAVs go to a temporary directory. The verification script uses the project API key to transcribe the synthetic replies with Whisper. It is an offline benchmark step outside the borrower request path.

```sh
clip_dir=$(mktemp -d)
PLAYOUT_WAV_DIR="$clip_dir" BENCH_OUTPUT_DIR="$clip_dir" SAMPLES=3 node bench/browser.mjs voice
node --env-file=.env bench/verify-playout.mjs "$clip_dir/voice.json" "$clip_dir" "$clip_dir/words.json"
```

A separate interaction run on the first optimized build revised a typed quote by voice and interrupted it to retrieve the EMI. The local mute fired after 33 ms. The benchmark could not establish a sustained-silence duration on this run. The spoken dispute read-back, explicit confirmation and receipt recovery also passed. [Interruption](optimized-interaction/interaction.json) · [Dispute](optimized-interaction/voice-case.json)

## Backend capacity

The load runner created a separate signed conversation for each simulated session, staggered arrivals and sent two turns per session at a 20-second cadence. It mixed EMI, quote and payment reads. The deterministic local parser represents provider intent with zero added inference delay. All sessions used the same synthetic borrower. HTTP durations include routing, session persistence, dependencies and the reply body. Session setup occurs before each timed plateau. These figures include cold requests. Other local tests were running during parts of the sweep. [Raw backend results](backend.json)

| Sessions | Completed / offered | Offered turns/s | p50 | p95 | Errors |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 2 / 2 | 0.05 | 113 ms | 165 ms | 0 |
| 25 | 50 / 50 | 1.25 | 26 ms | 68 ms | 0 |
| 100 | 200 / 200 | 5 | 17 ms | 31 ms | 0 |
| 500 | 1,000 / 1,000 | 25 | 14 ms | 37 ms | 0 |
| 1,000 | 2,000 / 2,000 | 50 | 11 ms | 34 ms | 0 |

At the last plateau, 28 requests were in flight at peak. p99 was 180 ms. Pool checkout p95 from the sampled conversations was 0.07 ms and event-loop delay p95 was 11.8 ms. The run demonstrates 50 completed backend turns/s at this traffic mix. Many simultaneous live calls also consume provider quota, media capacity and a control socket apiece. The test does not establish a maximum throughput.

## Faults, writes and caching

With 100 sessions on a two-second cadence, a fixed seed added 35 to 94 ms of delay per dependency attempt and a 2% synthetic read failure probability. The bounded retry allowed 200/200 turns to complete. HTTP p95 was **281 ms**. In a separate burst, 24 distinct disputes confirmed concurrently, half loan and half card. All 24 produced a distinct case and one audit row, with p95 **303 ms**. [Intermittent dependencies](intermittent.json) · [Confirmation and cache measurements](actions.json)

The first fresh quote needed two policy calls to resolve its effective version and load the body. A second quote needed one policy call. Total times in that individual pair were 106.12 and 40.29 ms. Both runs still read the loan. Tests also change the posted principal and policy effective date to check that fresh estimates see a change and dated repeats preserve the original result.

In the lost-receipt trace, Service Operations committed in under a millisecond. The create attempt then hit its 1.1-second deadline. A lookup by the same key recovered the original receipt. A second confirmation returned that receipt again. The other five fault tests cover CRM outage, missing rate evidence, loan timeout, slow payment interrupted by an EMI query and policy outage. [Fault traces](faults.json)
