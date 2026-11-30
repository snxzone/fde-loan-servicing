# Borrower and channel regression, 28 November 2026

Chrome ran the same servicing journeys with separate signed Asha and Dev sessions and a fresh PostgreSQL schema per scenario. Asha completed 17 typed and 17 spoken turns. Dev completed 16 typed and 16 spoken turns. The difference is Asha’s additional confirmation of an eligible posted card charge. Dev’s ledger has no eligible card charge. [Four scenario results](summary.json)

| Check | Asha, observed in text and voice | Dev, observed in text and voice |
| --- | --- | --- |
| Explain the EMI increase, then combine it with a ₹50,000 prepayment | ₹278.56 increase after the rate reset from 10% to 12%. ₹11,893.94 estimated net saving. | ₹40 increase with no recorded reason. ₹8,470.44 estimated net saving. |
| Retrieve failed October loan payments, then successful payments | No October failure and no successful payment in the supported period. | PAY-901 for ₹4,990 on 4 October. No successful payment in the supported period. |
| Quote ₹20,000 every month, then 5,000 yen | Asked whether to compare one payment today and requested INR for the currency question. | Same scope clarification, using no invented savings. |
| Interrupt a reviewed dispute with a ₹20,000 one-time estimate and then say “I confirm” | ₹5,083.08 estimated net saving. Asked which action the customer meant. Database contained zero cases. | ₹3,781.04 estimated net saving. Asked which action the customer meant. Database contained zero cases. |
| Suppress the voice provider’s handoff when preparing the loan dispute | Recovered from the transcript and played the verified ₹8,400 failed-payment read-back. | Recovered from the transcript and played the verified ₹4,990 failed-payment read-back. |
| Review again, explicitly confirm, then ask for status by payment reference | Opened PAY-804 and CARD-245. Specifying PAY-804 retrieved its case even after opening the card case. | Opened PAY-901. The card request found no eligible record. Specifying PAY-901 returned its open case. |
| Escalate the loan dispute and verify interaction history | PAY-804 ended Escalated and CARD-245 stayed Open. | PAY-901 ended Escalated. |

Both typed EMI traces contain a loan-system read and zero model-intent calls. Each filing produced one opening audit row. In each voice run the benchmark suppressed one provider handoff, verified trace-based transcript recovery and checked audible playback of the reviewed payment. [Asha typed evidence](text-asha/audit.json) · [Dev typed evidence](text-dev/audit.json)

All 33 voice turns have independent audio transcriptions. For ordinary replies the runner captured the unmuted browser audio track. For a dispute review it transcribed the actual WAV returned to the browser and checked that the browser played the clip to completion. Among the 14 streamed replies per borrower, Asha’s first audible response took 2.85 seconds at p50 and 3.96 seconds at p95. Dev’s took 3.79 and 4.29 seconds, respectively. Time starts at the last audible input sample. These local measurements used synthetic microphones and live GPT sessions. [Asha voice evidence](voice-asha/voice-audit.json) · [Dev voice evidence](voice-dev/voice-audit.json)

Dev’s first run split “I confirm the escalation” into two turns. The case stayed Open. In the final run both borrowers produced one complete confirmation turn, heard their own payment and escalation receipt, and saw the committed event in CRM history. [First Dev attempt](first-attempts/voice-dev/voice-audit.json)
