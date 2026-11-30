# Architecture

The local Docker setup is exposed through a Cloudflare Tunnel. Text and live voice share one Node.js app backed by PostgreSQL.

```mermaid
flowchart LR
    UI["React chat"]
    API["Node.js / Fastify"]
    AI["OpenAI"]
    SYS["Mock enterprise systems"]
    DB[("PostgreSQL")]
    UI <-->|Chat and results| API
    UI <-->|Live audio via WebRTC| AI
    API <-->|Intent and voice control| AI
    API <-->|Private HTTP| SYS
    SYS <--> DB
    API <-->|Sessions and actions| DB
```

<a name="problem-c-integrations"></a>

The five mock systems cover customer profiles and history (CRM), loan schedules (Loans), ledger entries (Payments), published rules (Policy), and case filing and escalation (Service Operations).

## Key decisions

- The signed session identifies the borrower for every account lookup. Switching from Asha to Dev changes which records the assistant can see.
- Node calculates money in integer paise and cites the records behind each answer. If a rate change is missing, it reports the EMI difference and leaves the cause open.
- Common questions skip the model call. Ambiguous wording goes to the model, and independent lookups run in parallel. The app caches versioned policies and reads the current balance for each new estimate.
- Loan and card disputes share one workflow. After explicit confirmation, it rechecks the payment and policy, then saves the case and audit entry together. Retrying a lost reply returns the original case number.
- Each turn has a trace across the model, integrations and database. Browser tests also measure when the answer appears and when the borrower first hears it.

## Trade-offs

- One app and five mock integrations keep setup small and make failures easy to reproduce. A bank pilot would need bank sign-in, live integrations and database failover.
- Checking the spoken payment details adds delay. With a deliberately slow backend, the first verified read-back took about 14 to 16 seconds. The borrower can review the same details on screen and confirm sooner.
- The load test ran 1,000 staggered conversations at 50 requests per second, with zero backend errors. Simultaneous live voice capacity needs a separate test. [Latency, load and failure-test results](performance/README.md)
