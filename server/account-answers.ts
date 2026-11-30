import { quoteInput, quoteScope, spokenMoney } from "./amount.ts";
import { businessDate } from "./enterprise.ts";
import { money, quote } from "./finance.ts";
import { paymentScope, type ReadKind, type ReadRequest } from "./query-plan.ts";
import { paymentFilters } from "./payment-filters.ts";
import type { Comparison, LedgerPayment, Result } from "../shared/answer.ts";
import { timed } from "./store.ts";
import { policyAnswer, publishedRule, type PolicyClause } from "./policy-knowledge.ts";
import { contactAnswer, historyAnswer, type Contact } from "./crm.ts";
import type { Interaction } from "../shared/answer.ts";

type Loan = {
  account: string;
  emi: number;
  previous: number;
  event: string | null;
  change: string;
  principal: number;
  annualBps: number;
  months: number;
  nextDueDate?: string;
  sources: string[];
};
type Policy = { version: string; fee_bps: number };
type AccountAnswer = Result & { acceptsPrepaymentAmount?: boolean };
type Accounts = {
  loan: () => Promise<Loan>;
  policy: () => Promise<Policy>;
  payments: () => Promise<LedgerPayment[]>;
  policyKnowledge: () => Promise<PolicyClause[]>;
  contact: () => Promise<Contact>;
  history: () => Promise<Interaction[]>;
};
const answer = (
  title: string,
  text: string,
  sources: string[] = [],
  speech?: string,
): Result => ({ title, text, sources, speech, conversational: true });

function requestedView(question: string): Comparison["view"] | undefined {
  const format = /\b(table|tabular|chart|graph|plot)\b/i.exec(question)?.[1];
  if (!format) return;
  return /^tab/i.test(format) ? "table" : "chart";
}

export function askPrepaymentAmount(text: string) {
  const scope = quoteScope(text);
  if (scope) {
    const explanation = {
      currency: "I can estimate a prepayment in Indian rupees. What amount in INR would you like to compare as a single payment today?",
      recurring: "My estimate covers a single prepayment today. To compare that with your current schedule, how much would you pay just once?",
      date: "My estimate uses today’s balance and rate. If you’d like to compare a single prepayment today, what amount should I use?",
    };
    return answer("Prepayment estimate scope", explanation[scope]);
  }
  return answer(
    "Prepayment amount",
    quoteInput(text).choices
      ? "I can estimate one amount at a time. Which amount would you like me to use first?"
      : "How much would you like to prepay?",
  );
}

export function quoteDetailReply(question: string, saved: Result) {
  if (
    quoteScope(question) ||
    quoteInput(question).amount !== null ||
    !/\b(?:on (?:that|it)|in that (?:quote|estimate)|before or after|after fees|how much was the fee|how many (?:months|payments) was that)\b/i.test(
      question,
    )
  )
    return;
  const facts = new Map(saved.facts?.map((f) => [f.label, f.value]));
  let text: string | undefined;
  if (/\b(?:net|after|before)\b/i.test(question) && facts.has("Net saving"))
    text = `For that ${facts.get("Prepayment")} estimate, ${facts.get("Interest saved before fee")} is the interest saved before fees. After the ${facts.get("Prepayment fee")} fee, the saving is ${facts.get("Net saving")}.`;
  else if (/\b(?:fee|charge)\b/i.test(question) && facts.has("Prepayment fee"))
    text = `The fee on that ${facts.get("Prepayment")} prepayment was ${facts.get("Prepayment fee")}.`;
  else if (
    /\b(?:months|payments|tenure)\b/i.test(question) &&
    facts.has("Payments remaining")
  )
    text = `That estimate left ${facts.get("Payments remaining")} monthly payments at your current EMI.`;
  return text ? answer("Your estimate", text, saved.sources) : undefined;
}

function explainEmi({ question, focus, reasonFollowup }: ReadRequest, loan: Loan) {
  const delta = loan.emi - loan.previous;
  const reason = loan.event
    ? loan.change
    : "The cause still needs verification.";
  const spokenReason = loan.event ? reason : "Your loan records don’t give a reason for the change.";
  const move = delta > 0 ? "went up" : "went down";
  const view = requestedView(question);
  const changing =
    view ||
    focus?.includes("change") ||
    focus?.includes("reason") ||
    /^(?:my )?emi[.?! ]*$/i.test(question.trim()) ||
    /\b(?:why|change\w*|increas\w*|differ\w*|higher|lower|previous|went|go up|jump\w*|rise|rose)\b/i.test(
      question,
    );
  if (!changing)
    return answer(
      "Your instalment",
      `Your current monthly instalment on loan ${loan.account} is ${money(loan.emi)}.`,
      loan.sources.slice(-1),
      "Your current EMI is " + spokenMoney(loan.emi) + ".",
    );
  const change = delta
    ? `Your EMI on loan ${loan.account} ${move} by ${money(Math.abs(delta))}, from ${money(loan.previous)} to ${money(loan.emi)}.`
    : `Your previous and current schedules both show an EMI of ${money(loan.emi)}.`;
  const spoken = delta
    ? "Your EMI " + move + " by " + spokenMoney(Math.abs(delta)) + "."
    : change;
  if (reasonFollowup) {
    return answer("Your instalment", spokenReason + " " + change,
      [...loan.sources, ...(loan.event ? [loan.event] : [])], spokenReason + " " + spoken);
  }
  const reply = answer(
    "Your instalment",
    change + " " + reason,
    [...loan.sources, ...(loan.event ? [loan.event] : [])],
    spokenReason + " " + spoken,
  );
  if (delta || view) {
    reply.visual = {
      kind: "comparison",
      title: "Monthly instalment",
      unit: "paise",
      view: view ?? "table",
      points: [
        { label: "Previous EMI", value: loan.previous },
        { label: "Current EMI", value: loan.emi },
      ],
      summary: delta
        ? `Your EMI on loan ${loan.account} ${move} by ${money(Math.abs(delta))}. ${reason}`
        : reply.text,
    };
  }
  return reply;
}

function explainQuote(
  { question, focus }: ReadRequest,
  amount: number,
  loan: Loan,
  policy: Policy,
): Result {
  if (amount >= loan.principal)
    return answer(
      "Prepayment amount",
      "For a partial prepayment, choose an amount below your posted principal of " +
        money(loan.principal) +
        ".",
      loan.sources.slice(-1),
    );
  const q = quote(
    loan.principal,
    loan.annualBps,
    loan.emi,
    loan.months,
    amount,
    policy.fee_bps,
  );
  const fee = money(q.fee),
    gross = money(q.gross),
    net = money(q.saving),
    prepay = money(amount);
  const monthsAvoided = q.monthsBefore - q.months;
  let text: string, speech: string;
  const wantsTerm =
    focus?.includes("tenure") ||
    /\b(?:tenure|term|shorter|shorten|months|how (?:long|many)|(?:change|reduce|lower) (?:my |the )?emi|emi (?:change|go down))\b/i.test(
      question,
    );
  const wantsSavings =
    focus?.includes("interest_saved") ||
    /\b(?:interest|save|savings|saved|saving)\b/i.test(question);
  const termComparison = wantsTerm && !wantsSavings;
  const feeOnly =
    !wantsSavings &&
    !wantsTerm &&
    (focus?.includes("fee") || /\b(?:fee|charge|cost|penalty)\b/i.test(question));
  const termChange = monthsAvoided
    ? `${monthsAvoided} fewer than today`
    : "the same count as today";
  if (termComparison) {
    text = `Keeping your EMI at ${money(loan.emi)}, a ${prepay} prepayment leaves ${q.months} monthly payments, ${termChange}. After the ${fee} fee, your estimated saving is ${net}.`;
    speech = `Keeping your current EMI, you would have ${q.months} payments left, ${termChange}. Your estimated net saving is ${spokenMoney(q.saving)}.`;
  } else if (feeOnly) {
    text = `The fee on a ${prepay} prepayment is ${fee}, or ${policy.fee_bps / 100}% of the amount. That leaves ${net} in estimated savings after the fee.`;
    speech = `Your fee would be ${spokenMoney(q.fee)}, leaving ${spokenMoney(q.saving)} in estimated savings.`;
  } else if (wantsSavings) {
    text = `Prepaying ${prepay} today would save about ${gross} in interest. After the ${fee} prepayment fee, you’d save ${net} overall, assuming you keep your current EMI.`;
    speech = `On ${spokenMoney(amount)}, you’d save ${spokenMoney(q.gross)} in interest, or ${spokenMoney(q.saving)} after the ${spokenMoney(q.fee)} fee.`;
    if (wantsTerm) {
      text += ` That leaves ${q.months} monthly payments, ${termChange}.`;
      speech += ` You’d have ${q.months} payments left.`;
    }
  } else {
    text = `As of ${businessDate}, prepaying ${prepay} on loan ${loan.account} leaves ${q.months} payments at your current EMI. Gross interest saved ${gross}, fee ${fee}, estimated net saving ${net}.`;
    speech = `${spokenMoney(q.saving)} estimated net saving if you prepay ${spokenMoney(amount)}. ${q.months} payments left. The fee is ${spokenMoney(q.fee)}.`;
  }
  const reply: Result = {
    ...answer(
      "Prepayment estimate",
      text,
      [...loan.sources.slice(-1), policy.version],
      speech,
    ),
    amount,
    facts: [
      { label: "Estimate date", value: businessDate },
      { label: "Prepayment", value: prepay },
      {
        label: "Principal after prepayment",
        value: money(loan.principal - amount),
      },
      { label: "Monthly instalment", value: money(loan.emi) },
      { label: "Payments remaining", value: String(q.months) },
      { label: "Payments avoided", value: String(monthsAvoided) },
      { label: "Interest saved before fee", value: gross },
      { label: "Prepayment fee", value: fee },
      { label: "Net saving", value: net },
    ],
  };
  if (!feeOnly) {
    const before = termComparison ? q.monthsBefore : q.interestBefore;
    const after = termComparison ? q.months : q.interestAfter;
    reply.visual = {
      kind: "comparison",
      title: termComparison
        ? "Remaining monthly payments"
        : "Estimated remaining interest",
      unit: termComparison ? "payments" : "paise",
      view: requestedView(question) ?? (before === after ? "table" : "chart"),
      points: [
        { label: "Without prepayment", value: before },
        { label: "With prepayment", value: after },
      ],
    };
  }
  return reply;
}

async function loanOptions(accounts: Accounts): Promise<AccountAnswer> {
  const [account, knowledge, ledger] = await Promise.allSettled([
    accounts.loan(), accounts.policyKnowledge(), accounts.payments(),
  ]);
  const title = "Your loan options";
  if (account.status === "rejected")
    return answer(title, "I couldn’t reach your current loan record. Please ask again so I can check which options apply to you.");
  const loan = account.value;
  const sources = loan.sources.slice(-1);
  if (loan.principal <= 0)
    return answer(title, `Loan ${loan.account} has no outstanding principal to prepay.`, sources);
  const current = `On loan ${loan.account}, your posted principal is ${money(loan.principal)} at ${loan.annualBps / 100}% a year. You can keep your current monthly instalment of ${money(loan.emi)}.`;
  if (knowledge.status === "rejected")
    return answer(title, current + " I couldn’t reach the policy system to verify early repayment or other terms.", sources);
  const rules = knowledge.value.filter(p => p.product === "loan");
  const part = rules.find(p => p.topic === "prepayment");
  const payoff = rules.find(p => p.topic === "foreclosure" || p.topic === "full_payoff");
  const dispute = rules.find(p => p.topic === "loan_dispute");
  const lines = [current], spoken = [`You can keep your monthly instalment of ${spokenMoney(loan.emi)}.`];
  if (part) {
    const terms = publishedRule(part);
    lines.push(terms);
    spoken.push(terms.split(/(?<=[.!?])\s+/)[0]);
    sources.push(part.version);
  } else {
    lines.push("I couldn’t find published partial-prepayment terms for this loan.");
    spoken.push(lines.at(-1)!);
  }
  const closure = payoff ? publishedRule(payoff) : "I couldn’t verify terms for a full payoff or a penalty waiver.";
  lines.push(closure);
  spoken.push(closure);
  if (payoff) sources.push(payoff.version);
  const failed = ledger.status === "fulfilled" && ledger.value.find(p => p.status === "failed");
  if (dispute && failed) {
    lines.push(`Your ledger marks ${failed.id} for ${money(failed.amount)} as failed. ${publishedRule(dispute)}`);
    spoken.push("I can also review the failed payment on your account.");
    sources.push(failed.id, dispute.version);
  } else if (dispute && ledger.status === "rejected") {
    lines.push("I couldn’t check whether you have a payment available for dispute.");
  }
  if (part) lines.push("For a prepayment estimate, tell me the amount you have in mind.");
  return { ...answer(title, lines.join("\n\n"), [...new Set(sources)], spoken.join(" ")), acceptsPrepaymentAmount: Boolean(part) };
}

async function readAnswer(
  request: ReadRequest,
  amount: number | null,
  accounts: Accounts,
): Promise<AccountAnswer> {
  const { kind, question } = request;
  switch (kind) {
    case "due_date": {
      const loan = await accounts.loan().catch(() => undefined);
      if (!loan)
        return answer("Payment due date", "I couldn’t reach your loan record to check the next payment date.");
      return answer("Payment due date", loan.nextDueDate
        ? `Your next scheduled payment is due on ${loan.nextDueDate}.`
        : "Your current loan schedule doesn’t include a verified due date. I can’t confirm when your next payment is due.",
      loan.sources.slice(-1));
    }
    case "loan_overview": {
      let loan: Loan;
      try {
        loan = await accounts.loan();
      } catch {
        return answer("Your loan", "I couldn’t reach your loan record just now. Please ask again so I can check your current details.");
      }
      const rate = loan.annualBps / 100;
      const followup = "Which of those would you like to look at more closely?";
      return answer(
        "Your loan",
        `On loan ${loan.account}, your outstanding principal is ${money(loan.principal)}. Your monthly instalment is ${money(loan.emi)} and your annual interest rate is ${rate}%. ${followup}`,
        loan.sources.slice(-1),
        `Your outstanding principal is ${spokenMoney(loan.principal)}. Your monthly instalment is ${spokenMoney(loan.emi)} and your annual interest rate is ${rate}%. ${followup}`,
      );
    }
    case "loan_options":
      return loanOptions(accounts);
    case "contact":
    case "history":
      try {
        return kind === "contact" ? contactAnswer(question, await accounts.contact()) : historyAnswer(await accounts.history());
      } catch {
        return answer(kind === "contact" ? "Contact details" : "Interaction history", "I can’t reach your CRM record right now. Please ask me to check again in a moment.");
      }
    case "policy":
      try {
        return policyAnswer(question, await accounts.policyKnowledge());
      } catch {
        return answer("Servicing policies", "I can’t reach the policy system right now. Please ask me to check again in a moment.");
      }
    case "emi": {
      if (request.focus?.includes("status") || /\bstatus\b/i.test(question)) {
        const [loan, ledger] = await Promise.all([accounts.loan(), accounts.payments().catch(() => undefined)]);
        const latest = ledger?.[0];
        const status = latest
          ? `The latest recorded loan payment, ${latest.id} for ${money(latest.amount)} on ${latest.posted}, is marked ${latest.status}. The record doesn’t establish whether this month’s EMI was paid.`
          : ledger ? "I found no loan payment recorded in the last six months." : "I couldn’t check the payment ledger just now.";
        return answer("Your instalment", `Your current EMI on loan ${loan.account} is ${money(loan.emi)}. ${status}`,
          [...loan.sources.slice(-1), ...(latest ? [latest.id] : [])],
          `Your current EMI is ${spokenMoney(loan.emi)}. ` + (latest ? `Your latest recorded loan payment is marked ${latest.status}. I can’t verify whether this month’s EMI was paid.` : status));
      }
      if (request.focus?.includes("details")) {
        const loan = await accounts.loan();
        return answer("Your instalment", `Your monthly instalment on loan ${loan.account} is ${money(loan.emi)}. Your posted principal is ${money(loan.principal)} and your annual interest rate is ${loan.annualBps / 100}%.`, loan.sources.slice(-1));
      }
      return explainEmi(request, await accounts.loan());
    }
    case "balance": {
      const loan = await accounts.loan();
      return answer(
        "Loan balance",
        `Your posted principal on loan ${loan.account} is ${money(loan.principal)} as of ${businessDate}.`,
        loan.sources.slice(-1),
        "Your outstanding principal is " + spokenMoney(loan.principal) + ".",
      );
    }
    case "rate": {
      const loan = await accounts.loan();
      return answer(
        "Interest rate",
        `Your current annual interest rate on loan ${loan.account} is ${loan.annualBps / 100}%.`,
        [loan.event ?? loan.sources.at(-1)!],
      );
    }
    case "quote": {
      if (amount === null || quoteScope(question)) return askPrepaymentAmount(question);
      if (!Number.isSafeInteger(amount) || amount <= 0)
        return answer(
          "Prepayment amount",
          "What amount above zero would you like to prepay, in rupees?",
        );
      const [loan, policy] = await Promise.all([
        accounts.loan(),
        accounts.policy(),
      ]);
      return explainQuote(request, amount, loan, policy);
    }
    case "prepayment_info": {
      if (quoteScope(question)) return askPrepaymentAmount(question);
      const policy = await accounts.policy();
      const fee = `Your current policy charges ${policy.fee_bps / 100}% of the amount you prepay.`;
      const asksFee =
        request.focus?.includes("fee") ||
        /\b(?:fees?|charges?|penalt(?:y|ies))\b/i.test(question);
      return answer(
        "How prepayment works",
        (asksFee
          ? fee
          : "A prepayment is an extra payment toward your loan principal. " +
            fee) + " If you’d like an estimate, how much are you considering?",
        [policy.version],
      );
    }
    case "payments": {
      const filters = paymentFilters(question, businessDate);
      if ("clarification" in filters)
        return answer("Payment history", filters.clarification);
      const scope = paymentScope(question);
      const latest =
        scope === "latest" || (!scope && request.focus?.includes("latest"));
      const all = await accounts.payments();
      const rows = all.filter(p =>
        p.posted >= filters.start && p.posted <= filters.end &&
        (!filters.statuses.length || filters.statuses.includes(p.status) !== filters.exclude)
      );
      const statusWords = filters.statuses.length && !filters.exclude ? filters.statuses.join(" or ") + " " : "";
      const period = filters.label;
      const records = latest ? rows.slice(0, 1) : rows;
      const details = records.map(
        (p) =>
          `${p.id} for ${money(p.amount)} on ${p.posted} is marked ${p.status}.`,
      );
      const ledgerNote =
        records.some((p) => p.status === "failed") &&
        (request.focus?.includes("reason") ||
          /why|explain|what happened|debit/i.test(question))
          ? "The ledger shows the failure. It gives no bank decline reason or proof of a debit."
          : "";
      if (ledgerNote) details.push(ledgerNote);
      const reply = answer(
        "Payment history",
        details.join(" ") ||
          `I found no matching ${statusWords}loan payments ${period}.`,
        records.map((p) => p.id),
        records.length === 1
          ? `Your payment of ${spokenMoney(records[0].amount)} is marked ${records[0].status}. Reference ${records[0].id}.` +
              (details[1] ? " " + details[1] : "")
          : undefined,
      );
      if (records.length && (!latest || /\btable\b/i.test(question))) {
        const count = records.length;
        const summary = latest
          ? "Here is your latest matching loan payment."
          : `I found ${count} ${statusWords}loan payment${count === 1 ? "" : "s"} ${period}.`;
        reply.visual = {
          kind: "payments",
          summary: ledgerNote ? summary + " " + ledgerNote : summary,
          rows: records.map(({ id, posted, status, amount }) => ({
            id, posted, status, amount,
          })),
        };
      }
      return reply;
    }
    case "unavailable":
      return answer(
        "Information unavailable",
        /foreclos|payoff|settlement/i.test(question)
          ? "I don’t have a verified full-payoff or penalty-waiver rule for this loan. The partial-prepayment policy alone can’t establish eligibility."
          : "I don’t have the account information needed to verify that part of your question.",
      );
  }
}

export const readNames: Record<ReadKind, string> = {
  loan_overview: "your loan",
  due_date: "your payment due date",
  loan_options: "your loan options",
  contact: "your contact details",
  history: "your interaction history",
  policy: "the servicing policies",
  emi: "the instalment",
  balance: "your loan balance",
  rate: "your interest rate",
  quote: "the prepayment estimate",
  prepayment_info: "the prepayment terms",
  payments: "your payment history",
  unavailable: "that question",
};

export async function answerAccountReads(
  requests: ReadRequest[],
  singleAmount: number | null,
  accounts: Accounts,
) {
  const outcomes = await Promise.allSettled(
    requests.map((request) =>
      timed("query." + request.kind, () =>
        readAnswer(
          request,
          requests.length === 1
            ? singleAmount
            : quoteInput(request.question).amount,
          accounts,
        ),
      ),
    ),
  );
  const firstFailure = outcomes.find((r) => r.status === "rejected");
  if (firstFailure && outcomes.every((r) => r.status === "rejected"))
    throw firstFailure.reason;
  const outcomesWithContext: AccountAnswer[] = outcomes.map((r, index) =>
    r.status === "fulfilled"
      ? r.value
      : answer(
          "Temporarily unavailable",
          "I couldn’t verify " +
            readNames[requests[index].kind] +
            " just now. You can ask me to check it again.",
        ),
  );
  const acceptsPrepaymentAmount = outcomesWithContext.some(a => a.acceptsPrepaymentAmount);
  const answers = outcomesWithContext.map(({acceptsPrepaymentAmount: _, ...reply}) => reply);
  const savedQuote = answers.findLast((part) => part.amount !== undefined);
  if (answers.length === 1) return { reply: answers[0], savedQuote, acceptsPrepaymentAmount };
  const parts = answers.map(({ title, text, sources, visual }) => ({
    title,
    text,
    sources,
    ...(visual && { visual }),
  }));
  const reply: Result = {
    ...answer(
      "Your loan questions",
      parts.map((p) => p.text).join("\n\n"),
      [...new Set(parts.flatMap((p) => p.sources))],
      answers.map((p) => p.speech ?? p.text).join(" "),
    ),
    parts,
    facts: savedQuote?.facts,
  };
  return { reply, savedQuote, acceptsPrepaymentAmount };
}
