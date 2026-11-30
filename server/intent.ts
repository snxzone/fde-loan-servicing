import { timed } from "./store.ts";
import { quoteInput } from "./amount.ts";
import { disputeTarget, normalizeReferences } from "./payment-reference.ts";
import { isPolicyQuestion, policyFollowup } from "./policy-knowledge.ts";
import { contactTerms, historyTerms } from "./crm.ts";
import { choosingCase, escalationWords } from "./escalation.ts";
import {
  isAccountRead,
  asksLoanOverview,
  asksLoanOptions,
  paymentScope,
  planAccountReads,
  readFocus,
  readKinds,
  unsupportedLoanRequest,
  type ReadRequest,
} from "./query-plan.ts";
export const intents = [
  "emi",
  "loan_overview",
  "due_date",
  "other_borrower",
  "loan_options",
  "balance",
  "rate",
  "quote",
  "prepayment_info",
  "policy",
  "contact",
  "history",
  "escalate",
  "repeat",
  "recall_question",
  "repeat_answer",
  "readback",
  "payments",
  "dispute",
  "card",
  "confirm",
  "acknowledge",
  "reason_followup",
  "read_followup",
  "confirm_help",
  "confirm_status",
  "hold",
  "done",
  "cancel",
  "status",
  "help",
] as const;
export type Intent = (typeof intents)[number];
type TurnContext = { borrower?: string; active?: boolean; previousAmount?: number; policyActive?: boolean; escalationActive?: boolean; previousReads?: ReadRequest[] };
export function localIntent(
  text: string,
  context: TurnContext = {},
): { intent: Intent; amount: number | null } {
  const t = normalizeReferences(text)
    .trim()
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/\bpre[ -]+pay/g, "prepay")
    .replace(/\be[.\s]+m[.\s]+i\b/g, "emi");
  const input = quoteInput(text);
  let amount = input.amount;
  const asksForSameAmount =
    /^(?:(?:please|can you|could you)\s+)*(?:(?:recalculate|recompute)(?:\s+(?:it|that|the (?:quote|estimate)))?(?:\s+(?:now|again))?|calculate (?:it|that) (?:now|again)|(?:use |with |for )?(?:the )?same amount(?: as (?:before|last time))?)(?:[, ]+please)?[.?! ]*$/.test(
      t,
    );
  const prepaymentTopic =
    /\bprepay|\b(?:pay(?:ing)?|repay(?:ing)?)\s+(?:my (?:loan )?|the (?:loan )?)?(?:early|extra)|\b(?:early|extra|partial|part)[ -](?:repayment|payment)\b/.test(
      t,
    );
  const infoQuestion =
    /\b(?:fees?|charges?|penalt(?:y|ies)|how (?:does|do|it works)|what (?:is|does) (?:a |the )?(?:loan )?prepayment|what (?:is|does) (?:it|that) (?:mean|cost)|explain|what(?:'s| is) (?:the |my )?(?:fee|charge))\b/.test(
      t,
    );
  let intent: Intent = "help";
  if (
    /^(?:yes|okay|ok)[, ]+(?:please )?(?:escalate (?:it|that|(?:this|the|my) (?:case|dispute))|send (?:it|(?:this|the|my) (?:case|dispute)) to (?:a |the |your )?(?:servicing )?(?:supervisor|manager))(?:[, ]+please)?[.! ]*$/.test(t) ||
    /^(?:(?:yes|okay|ok)[, ]+)?(?:i )?confirm (?:the |this |my )?escalation(?:[, ]+please)?[.! ]*$/.test(t) ||
    /^(?:(?:yes|okay|ok)[, ]+)?(?:i )?confirm(?: (?:it|that|(?:the|this|my) (?:(?:loan|card) )?(?:dispute|case|payment)|(?:pay|card)-\d+))?(?:[, .!]+i confirm)*(?:[, ]+please)?[.! ]*$/.test(
      t,
    ) ||
    /^(?:(?:yes[, ]+|please |go ahead and )+)(?:open|submit|file) (?:the|my|this) (?:case|dispute)(?: please)?[.! ]*$/.test(
      t,
    )
  )
    intent = "confirm";
  else if (
    /^(?:(?:no|actually|please|wait)[, .]+)*(?:cancel(?: (?:it|that|this|(?:the|my|this) (?:dispute|case|request)))?|never\s?mind|i(?:'ve)? changed my mind)[.! ]*$/.test(
      t,
    )
  )
    intent = "cancel";
  else if (
    /^(?:no[, ]+thanks|no[, ]+thank you|thanks|thank you|that(?:'s| is) all|that(?:'s| is) it|nothing else)(?:[, .!]+(?:thanks|thank you|that(?:'s| is) all))?[.! ]*$/.test(
      t,
    )
  )
    intent = "done";
  else if (
    /\b(?:don’t|don't|do not|never|cancel|stop)\s+(?:want (?:you )?to |the |this |my )?escalat/.test(t)
  )
    intent = "cancel";
  else if (escalationWords.test(t) && /\b(?:not yet|wait|hold on|not sure)\b/.test(t)) intent = "hold";
  else if (historyTerms.test(t)) intent = "history";
  else if (contactTerms.test(t) && !/\bcontact (?:a |my |the )?(?:supervisor|manager)/.test(t)) intent = "contact";
  else if (/\b(?:was|is|has|did)\b.*\bescalated\b|\bdid (?:you|we|they) (?:already )?escalate\b|\b(?:escalation status|status of .*escalation)\b/.test(t)) intent = "status";
  else if (escalationWords.test(t) || (context.escalationActive && choosingCase(text))) intent = "escalate";
  else if (asksLoanOptions(text)) intent = "loan_options";
  else if (/\b(?:options|choices|alternatives)\b/.test(t) && /\b(?:card|dispute|insurance|hardship|refinanc\w*)\b/.test(t))
    intent = "policy";
  else if (
    isPolicyQuestion(t) ||
    (context.policyActive && policyFollowup(text))
  )
    intent = "policy";
  else if (asksLoanOverview(text)) intent = "loan_overview";
  else if (
    /\b(?:did i (?:already )?confirm|i (?:already confirmed|have (?:already )?confirmed)|i've (?:already )?confirmed|(?:did|has) (?:it|that|this) (?:go|gone) through|is (?:it|this|that|my dispute) (?:already )?confirmed|did you (?:open|file|submit) (?:my|the) (?:case|dispute)|was (?:my|the) (?:case|dispute) (?:opened|filed|submitted))\b/.test(
      t,
    )
  )
    intent = "confirm_status";
  else if (
    /\b(?:don'?t|do not|didn'?t|did not|not ready to) (?:want to )?(?:confirm|submit|file|cancel)\b|\bnot yet\b/.test(
      t,
    ) ||
    /^(?:wait|hold on|hang on|give me a (?:moment|second)|no)[.! ]*$/.test(t) ||
    /\bconfirm\b.*\b(?:wait|hold on|not sure)\b/.test(t)
  )
    intent = "hold";
  else if (/\bconfirm(?:ation)?\b/.test(t))
    intent = "confirm_help";
  else if (/^(?:yes|yeah|yep|okay|ok|sure|go ahead|sounds good|got it|understood|all right|alright)(?:[, ]+(?:okay|thanks|thank you|got it))?[.!? ]*$/.test(t))
    intent = "acknowledge";
  else if (/^(?:(?:and|but|okay|ok|please)[, ]+)*(?:why(?: (?:is that|was that|did (?:that|this|it) happen|did (?:it|that) (?:change|increase|go up|fail)))?|how come(?: (?:it did|that happened))?|what (?:caused (?:it|that|this)|(?:is|was) the (?:cause|reason))|what's the (?:cause|reason)|(?:(?:can|could|would) you )?(?:give me|tell me|explain) (?:why|the (?:cause|reason)))(?: (?:for (?:it|that|this)|behind (?:it|that|this)|please))?[.?! ]*$/.test(t))
    intent = "reason_followup";
  else if (
    /\bwhat (?:was|is) (?:my|the) (?:last|previous) (?:question|query|request)\b/.test(
      t,
    ) ||
    /\bwhat (?:was|is) (?:(?:the|that) )?last (?:thing )?(?:that )?i (?:asked|said)\b/.test(
      t,
    ) ||
    /\bwhat did i (?:just )?ask\b/.test(t) ||
    /\b(?:repeat|read back|remind me of|tell me) (?:what i (?:just )?(?:asked|said)|(?:(?:my|the) )?(?:last|previous) (?:question|query|request))\b/.test(
      t,
    )
  )
    intent = "recall_question";
  else if (
    /\b(?:repeat|replay|read back|say again)\b.*\b(?:quote|estimate)\b/.test(
      t,
    ) ||
    /\bwhat (?:was|is) (?:my|the) (?:last|previous) (?:prepayment )?(?:quote|estimate)\b/.test(
      t,
    )
  )
    intent = "repeat";
  else if (
    /^(?:the )?(?:payment|dispute) details(?: again)?[.!? ]*$/.test(t) ||
    /\b(?:read|repeat|replay|hear)\b.*\b(?:read[ -]?back|payment details|dispute details|(?:full|selected) payment)\b/.test(
      t,
    )
  )
    intent = "readback";
  else if (
    /\brepeat\b|\bsay (?:it|that) again\b|\bread (?:it|that) back\b|\bwhat did you (?:just )?say\b|\bi (?:couldn[’']t|can[’']t|didn[’']t|cannot|could not|did not) (?:hear|catch)\b/.test(
      t,
    )
  )
    intent = "repeat_answer";
  else if (/^(?:(?:can you (?:give|show) me|tell me|give me|more|the|please)\s+)*(?:details|status)(?: please)?[?!. ]*$/.test(t))
    intent = "read_followup";
  else if (/\b(?:case|dispute|escalation|ticket)\b.*\b(?:status|reference|number|id)\b|\bstatus\b.*\b(?:case|dispute|escalation|ticket)\b/.test(t))
    intent = "status";
  else if (/\bstatus\b/.test(t) && /\bpayments?\b/.test(t) && !/\bemi\b/.test(t))
    intent = "payments";
  else if (
    (prepaymentTopic ||
      (context.active &&
        !/\b(?:emi|instal{1,2}ment|payment history|transactions?)\b/.test(
          t,
        ))) &&
    infoQuestion &&
    !/\b(?:dispute|failed|card|emi (?:change|increase))\b/.test(t) &&
    amount === null
  )
    intent = "prepayment_info";
  else if (prepaymentTopic || asksForSameAmount) {
    intent = "quote";
    if (asksForSameAmount) amount = context.previousAmount ?? null;
  } else if (disputeTarget(t).product === "card" || /merchant/.test(t))
    intent = "card";
  else if (
    /\bpay-\d+\b|\b(?:meant|mean|talking about|instead)\b.*\bloan\b/.test(t)
  )
    intent = "dispute";
  else if (/dispute|debited|charged|investigat|open a case/.test(t))
    intent = "dispute";
  else if (
    /saving|quote|make (?:it|that)|recalculat|calculate it now/.test(t) ||
    (context.active &&
      (input.standalone ||
        /\b(?:what about|how about|i can (?:pay|spare)|i (?:don't|do not) know|not sure)\b/.test(
          t,
        )) &&
      !/\b(?:emi|rate|payments?|instalments?|installments?)\b/.test(t))
  ) {
    intent = "quote";
  } else if (/failed|payments|payment history/.test(t)) intent = "payments";
  else if (/emi|instalment|installment|rate change/.test(t)) intent = "emi";
  return { intent, amount };
}
export async function interpret(
  text: string,
  context: TurnContext = {},
  apiKey?: string,
  fastRead = false,
): Promise<{ intent: Intent; amount: number | null; reads?: ReadRequest[] }> {
  const local = localIntent(text, context);
  const owner = /\b([\p{L}-]+)['’]s\s+(?:(?:current|outstanding|personal)\s+)?loan\b/iu.exec(text)?.[1]?.toLowerCase();
  if ((owner && !["what", "when", "where", "how", "it", "that", "here"].includes(owner) && owner !== context.borrower?.toLowerCase()) ||
      /\b(?:his|her|their|another (?:customer|borrower)['’]s)\s+(?:current )?loan\b/i.test(text))
    return { intent: "other_borrower", amount: null };
  if (["acknowledge", "reason_followup", "read_followup"].includes(local.intent))
    return local;
  if (local.intent === "policy" && context.policyActive && policyFollowup(text))
    return local;
  const canPlan =
    ["help", "emi", "loan_overview", "loan_options", "quote", "prepayment_info", "policy", "payments", "contact", "history"].includes(
      local.intent,
    ) && (["policy","contact","history"].includes(local.intent) || !/\b(?:disput(?:e|ing)|confirm|cancel|open a case)\b/i.test(text));
  const reads = canPlan ? planAccountReads(text, context.active) : [];
  const incompletePlan = reads.some(
    (r) =>
      r.kind === "unavailable" &&
      !/foreclos|settlement|payoff/i.test(r.question) && !unsupportedLoanRequest(r.question),
  );
  const needsPlanner = Boolean(apiKey && incompletePlan);
  const knownPlan = { ...local, reads };
  if (local.intent === "emi" && reads.length === 1 && reads[0].kind === "emi") {
    const subject = text.toLowerCase().replace(/’/g, "'").replace(/\be[.\s]+m[.\s]+i\b/g, "emi")
      .replace(/^(?:(?:can|could) you (?:please )?(?:tell me |explain )?|please )/, "")
      .replace(/[?!.]+$/, "").trim();
    const emiAmount = /^(?:(?:what(?:'s| is)|how much is|show me|tell me) )?(?:my |the )?(?:current |monthly )?(?:emi|instal{1,2}ment)(?: amount)?$/;
    const emiChange = /^(?:why (?:did|has|is) |how (?:did|has) )?(?:my |the )?(?:monthly )?(?:emi|instal{1,2}ment) (?:change[d]?|increas(?:e|ed)|decreas(?:e|ed)|g(?:o|one) (?:up|down)|went (?:up|down)|higher|lower)(?: this month)?$/;
    if (emiAmount.test(subject) || emiChange.test(subject)) return knownPlan;
  }
  if (!needsPlanner && (reads.some(r => ["loan_options", "loan_overview", "due_date"].includes(r.kind)) || reads.some(r => r.kind === "emi" && (r.focus?.includes("status") || r.focus?.includes("details")))))
    return knownPlan;
  if ((["policy", "contact", "history"].includes(local.intent) && reads.length <= 1) || local.intent === "escalate") return local;
  if (!needsPlanner && (reads.length > 1 || reads[0]?.kind === "unavailable"))
    return knownPlan;
  if (reads.length === 1 && reads[0].kind === "payments" && paymentScope(reads[0].question))
    return knownPlan;
  if (
    !needsPlanner &&
    local.intent === "help" &&
    reads.length === 1 &&
    reads[0].kind !== "unavailable"
  )
    return { intent: reads[0].kind, amount: local.amount };
  // The classifier can select a workflow. Only borrower evidence supplies money.
  if (
    !needsPlanner &&
    (["quote", "prepayment_info"].includes(local.intent) ||
      quoteInput(text).standalone)
  )
    return local;
  const explicitDispute =
    ["dispute", "card"].includes(local.intent) &&
    /\bdisput(?:e|ing)\b/i.test(text);
  const explicitRead = ["emi", "payments", "status"].includes(local.intent);
  if (
    !apiKey ||
    (!needsPlanner && fastRead && (explicitRead || explicitDispute)) ||
    [
      "confirm",
      "confirm_help",
      "confirm_status",
      "hold",
      "done",
      "cancel",
      "repeat",
      "recall_question",
      "repeat_answer",
      "readback",
    ].includes(local.intent)
  )
    return local;
  return timed("model.intent", async () => {
    const res = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(needsPlanner || local.intent === "help" ? 4000 : 20000),
      body: JSON.stringify({
        model: process.env.TEXT_MODEL ?? "gpt-6-luna",
        store: false,
        instructions: "Loan_overview gives the signed-in borrower's current loan summary. Use it for a broad or elliptically phrased request to see or understand what they borrowed. Prefer a specific read when they ask for a particular field. A question about another person's loan uses other_borrower with empty reads. Requests for loan documents, new credit or other unsupported attributes use unavailable, even if you could show the borrower's general loan details. Loan_options combines this borrower's current repayment schedule, balance and applicable loan rules when asked what choices are available. A named EMI or payment status is an account read. Reserve status for a servicing case. Read_followup continues the subject of a bare request for details or status. Use contact for the borrower's contact details. Use history for past support interactions. Escalate prepares a selected existing dispute for supervisor review. " +
          "Use due_date for when a loan payment falls due, including relative dates. Use previousReadTopics to resolve references in follow-up questions. If the borrower asks why without naming the subject, use reason_followup with empty reads. Use acknowledge for conversational assent. " +
          "Identify the servicing intent and all independently requested questions in order. Copy each question's exact words and select its focus, or an empty list for an overview. EMI covers current or historical instalments. Balance is posted principal and rate is the annual interest rate. Quote covers a hypothetical early repayment, savings, fees for a given amount and tenure. A mention of EMI inside a hypothetical alone is not a separate instalment question. prepayment_info covers general early repayment terms. policy retrieves published company rules, including questions about eligibility or disputes. Select policy for a question about a rule even if its answer may be missing. payments covers transactions. A request for payment history covers all matching records. Use latest only for a single payment. unavailable covers other questions outside these capabilities. For other intents return an empty reads array. repeat replays an explicitly requested saved estimate. recall_question repeats the user's question. repeat_answer repeats the last answer. readback replays dispute details. confirm_help explains confirmation. dispute and card prepare a dispute only when requested. status retrieves a case. If unclear use help. Never supply financial inputs or perform actions.",
        input: JSON.stringify({
          text,
          signedInBorrower: context.borrower,
          discussingPrepayment: Boolean(context.active),
          discussingPolicy: Boolean(context.policyActive),
          previousReadTopics: context.previousReads?.map(read => read.kind),
        }),
        text: {
          format: {
            type: "json_schema",
            name: "intent",
            strict: true,
            schema: {
              type: "object",
              additionalProperties: false,
              required: ["intent", "reads"],
              properties: {
                intent: {
                  type: "string",
                  enum: intents.filter(
                    (x) => x !== "confirm" && x !== "cancel",
                  ),
                },
                reads: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["kind", "question", "focus"],
                    properties: {
                      kind: { type: "string", enum: readKinds },
                      question: { type: "string" },
                      focus: {
                        type: "array",
                        items: { type: "string", enum: readFocus },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }),
    });
    if (!res.ok) throw Error("Language model unavailable");
    const data = await res.json();
    const output = data.output
      ?.flatMap((i: { content?: unknown[] }) => i.content ?? [])
      .find((p: { type: string }) => p.type === "output_text");
    const result = JSON.parse(output?.text ?? "{}");
    if (
      !intents.includes(result.intent) ||
      ["confirm", "cancel"].includes(result.intent)
    )
      throw Error("Unrecognized model output");
    const intent: Intent =
      local.intent === "help" ? result.intent : local.intent;
    if (intent === "confirm_help" && local.intent === "help" &&
        !/\b(?:case|dispute|approval|payment|submit|file|review)\b/i.test(text))
      return { intent: "acknowledge" as const, amount: null };
    if (intent === "acknowledge" || intent === "reason_followup")
      return { intent, amount: null };
    if (intent === "other_borrower") return { intent, amount: null };
    if (
      canPlan &&
      (needsPlanner || isAccountRead(intent)) &&
      Array.isArray(result.reads)
    ) {
      const grounded = result.reads.filter(
        (r: ReadRequest) =>
          r &&
          readKinds.includes(r.kind) &&
          Array.isArray(r.focus) &&
          r.focus.every((f) => readFocus.includes(f)) &&
          typeof r.question === "string" &&
          r.question.trim() &&
          text.toLowerCase().includes(r.question.toLowerCase()),
      );
      if (needsPlanner) {
        const resolved = reads.flatMap((r) => {
          if (
            r.kind !== "unavailable" ||
            /foreclos|settlement|payoff/i.test(r.question) || unsupportedLoanRequest(r.question)
          )
            return [r];
          const supplied = grounded.filter((part: ReadRequest) =>
            r.question
              .toLowerCase()
              .includes(part.question.trim().toLowerCase()),
          );
          return supplied.length ? supplied : [r];
        });
        return { ...local, reads: resolved };
      }
      if (grounded.length && grounded.length === result.reads.length)
        return { intent, amount: local.amount, reads: grounded };
    }
    return needsPlanner
      ? knownPlan
      : { intent, amount: intent === "quote" ? local.amount : null };
  }).catch((error) => {
    if (needsPlanner) return knownPlan;
    if (local.intent === "help") return local;
    throw error;
  });
}
