# Latency and performance

I ran the demo locally with Docker and asked why my EMI changed, how much I’d save by prepaying ₹20,000, and which payments had failed.

With help from Codex, I automated Chrome with Playwright to type the questions and feed recorded speech to the live voice model through a simulated microphone. I used a Node.js script to load-test the chat API.

| Test | What I timed | Median | 95th percentile |
| --- | --- | ---: | ---: |
| [Text chat](regression-2026-11-28/text-30/text.json) · 30 turns | Pressing **Send** to the answer appearing in the browser | 48 ms | 50 ms |
| [Live voice](regression-2026-11-28/voice-30/voice-cohorts.json) · 30 turns | End of borrower speech to the first audible reply | 2.97 s | 4.02 s |
| [1,000 conversations](regression-2026-11-28/load/backend.json) · 2,000 turns | Sending a chat request to receiving the full API response | 10.2 ms | 17.0 ms |

**What the borrower heard.** I checked that all 30 voice replies included the expected facts. From the end of the question, I estimated how long it took to hear a relevant financial figure. The median was 5.05 seconds and the 95th percentile was 11.18 seconds.

**What 1,000 conversations means.** I created 1,000 sessions and staggered two questions per session over 40 seconds. The API handled 50 requests per second with zero errors. At most two requests were in flight at once. I used local intent routing for this run. Capacity for 1,000 simultaneous live voice calls is still untested.
