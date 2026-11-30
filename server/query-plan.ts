import { quoteInput } from "./amount.ts";
import { isPolicyQuestion } from "./policy-knowledge.ts";
import { contactTerms, historyTerms } from "./crm.ts";

export const readKinds = [
  "emi",
  "loan_overview",
  "due_date",
  "loan_options",
  "balance",
  "rate",
  "quote",
  "prepayment_info",
  "policy",
  "contact",
  "history",
  "payments",
  "unavailable",
] as const;
export type ReadKind = (typeof readKinds)[number];
export function isAccountRead(intent: string): intent is ReadKind {
  return (readKinds as readonly string[]).includes(intent);
}
export const readFocus = [
  "change",
  "interest_saved",
  "fee",
  "tenure",
  "latest",
  "reason",
  "status",
  "details",
] as const;
export type ReadRequest = {
  kind: ReadKind;
  question: string;
  focus?: (typeof readFocus)[number][];
  reasonFollowup?: boolean;
};

// Recognize ordinary requests for the whole record. A named attribute, another
// product or an action must go through its own handler or the semantic planner.
export function asksLoanOverview(question: string) {
  const subject = question.toLowerCase().replace(/’/g, "'")
    .replace(/[,.:;!?]+/g, " ").trim().replace(/\s+/g, " ")
    .replace(/^(?:(?:uh|um|so|well|okay|ok|hey|hello|hi|and|please) )+/, "")
    .replace(/^(?:(?:what )?(?:can|could|would) you (?:please )?|(?:i(?:'d| would) like|i want) to |what(?:'s| is| are) )/, "")
    .replace(/^(?:tell me(?: more)?|show me|give me|walk me through|summari[sz]e|describe|explain|understand|pull up|look up|check|see|know)(?: about)? /, "")
    .replace(/^(?:(?:a|an|the|some) )?(?:quick )?(?:details|information|info|overview|summary|breakdown) (?:on|about|of|for) /, "")
    .replace(/ please$/, "");
  return /^(?:(?:my|the|this) )?(?:(?:current|active) )?loan(?: account)?(?: (?:details|summary|overview|info|information))?$/.test(subject) ||
    /^(?:what|which) loan (?:do i have|i have)$/.test(subject);
}

// The demo can read the current schedule, but has no document archive,
// origination workflow or due-date editing API.
export function unsupportedLoanRequest(question: string) {
  return /\b(?:loan (?:agreement|contract|application|approval)|(?:new|another) loan|(?:change|move|shift|reschedule)\b[^?!]{0,40}\bdue date)\b/i.test(question);
}

function asksDueDate(words: string) {
  if (!/\b(?:loan|emi|instal{1,2}ments?|repayments?|payments?)\b/.test(words)) return false;
  return /\bdue date\b/.test(words) ||
    (/\bdue\b/.test(words) && /\b(?:when|date|day|week(?:end)?|month|tomorrow|today|next|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/.test(words)) ||
    /\b(?:when|what (?:date|day)) (?:is|do i (?:make|pay)) (?:my |the )?(?:next|upcoming|scheduled) (?:loan )?(?:payment|instal{1,2}ment|emi)\b/.test(words);
}

export function asksLoanOptions(question: string) {
  const words = question.toLowerCase().replace(/[’']/g, "").trim();
  if (/\b(?:card|insurance|dispute|case|refinanc\w*|travel|stock|investment|hardship)\b/.test(words)) return false;
  const options = /\b(?:options|choices|alternatives)\b/;
  const loan = /\b(?:loan|repay\w*|prepay\w*|instal{1,2}ments?|emi|mortgage)\b/;
  return (options.test(words) && loan.test(words)) ||
    /^(?:(?:so|okay|ok|then|and|please|well)[, ]+)*(?:(?:what|which) (?:other )?(?:options|choices|alternatives) (?:do i have|are (?:open|available) to me)|what (?:are|would be) my (?:other )?(?:options|choices|alternatives)|(?:tell me|show me|list) my (?:other )?options)(?: (?:here|now|please))?[.?! ]*$/.test(words) ||
    (loan.test(words) && /\bwhat (?:else )?can i do (?:with|about|to repay)\b/.test(words));
}

export function paymentScope(question: string): "latest" | "list" | undefined {
  if (
    /\b(?:last|latest|newest|most recent|recent) (?:(?:loan|failed|posted|successful|completed|cleared|declined|missed|pending|reversed|refunded) )*(?:payment|transaction)\b(?!\s+history)/i.test(question)
  ) return "latest";
  if (/\b(?:payments|transactions|history|last (?:six|6) months)\b/i.test(question))
    return "list";
}

// Split questions at a change of clause, preserving decimal amounts and spoken numbers.
export function planAccountReads(
  text: string,
  quoteActive = false,
): ReadRequest[] {
  const clauses = text
    .trim()
    .split(
      /(?<=[?!;])\s+|(?<=\.)\s+(?=(?:and |also |why |what |how |if |can |could |is |show |my )\b)|\s+(?:and|also|then|but)\s+(?=(?:if|why|what|how|whether|can|could|am|is|was|were|my|tell|show|check|explain|would)\b)/i,
    );
  const requests: ReadRequest[] = [];
  for (const clause of clauses) {
    const words = clause.toLowerCase().replace(/\be[.\s]+m[.\s]+i\b/g, "emi");
    if (requests.length && /^(?:and\s+)?(?:(?:also\s+)?(?:explain|tell me)\s+)?(?:why(?: (?:it|that|they) (?:happened|failed))?|how so|what caused (?:it|that))[?!. ]*$/i.test(words)) {
      requests.at(-1)!.question += " " + clause;
      continue;
    }
    const emi =
      /\b(?:emis?|instal{1,2}ments?|monthly (?:loan )?(?:repayments?|payments?|bills?))\b/.exec(
        words,
      );
    const prepay =
      /\b(?:pre[ -]?pay\w*|overpay\w*|(?:part(?:ial)?|early|extra|additional|lump[ -]sum)[ -](?:repayment|payment)|(?:pay(?:ing)?|put(?:ting)?)\b[^?!]{0,40}\bextra|(?:interest|money)\b[^?!]{0,25}\bsav\w*|sav\w*\b[^?!]{0,25}\binterest)\b/.exec(
        words,
      );
    const fee =
      /\b(?:fees?|penalt(?:y|ies)|charges?|how does (?:it|prepayment) work|what (?:is|does) (?:a )?prepayment)\b/.exec(
        words,
      );
    const payments =
      /\b(?:(?:last|latest|newest|recent|failed|missed|posted|successful|completed|cleared|declined|pending|refunded|reversed) (?:loan )?(?:payment|transaction)s?|payments? (?:history|that failed|failed)|payment history)\b/.exec(
        words,
      );
    const balance =
      /\b(?:outstanding (?:loan )?(?:principal|balance|amount)|(?:loan|posted|remaining) balance|(?:how much|what) (?:do i (?:still )?owe|is (?:left|outstanding)))\b/.exec(
        words,
      ) ?? /^(?:[, ]*(?:and|what about|the|my|please)\s+)*(?:balance|principal)(?:[, ]+please)?[?!. ]*$/.exec(words);
    const rate =
      /\b(?:(?:current|annual|my) (?:interest )?rate|interest rate)\b/.exec(
        words,
      ) ?? /^(?:[, ]*(?:and|what about|the|my|please)\s+)*rate(?:[, ]+please)?[?!. ]*$/.exec(words);
    const foreclosure = /\b(?:foreclos\w*|full (?:payoff|settlement))\b/.exec(
      words,
    );
    const found: { kind: ReadKind; at: number }[] = [];
    if (asksLoanOptions(clause)) {
      requests.push({kind: "loan_options", question: clause});
      continue;
    }
    const contact = contactTerms.exec(words);
    const history = historyTerms.exec(words);
    if (contact && !(history && contact[0].toLowerCase() === "phone" && /phone calls?/i.test(words)))
      found.push({ kind: "contact", at: contact.index });
    if (history) found.push({ kind: "history", at: history.index });
    if (isPolicyQuestion(clause)) {
      requests.push({ kind: "policy", question: clause });
      continue;
    }
    if (unsupportedLoanRequest(clause)) {
      requests.push({kind: "unavailable", question: clause});
      continue;
    }
    const forecast =
      prepay &&
      /\b(?:if|would|will|could|reduce|shorten|same emi|current emi)\b/.test(
        words,
      );
    const pastChange =
      /\b(?:increased|changed|went up|went down|did|previous|last month|higher this month)\b/.test(
        words,
      );
    const dueDate = asksDueDate(words);
    if (dueDate) found.push({kind: "due_date", at: words.indexOf("due")});
    if (emi && (!forecast || pastChange) && (!dueDate || /\b(?:emi|instal{1,2}ment|payment|amount)\s+(?:and|plus)\b/.test(words)))
      found.push({ kind: "emi", at: emi.index });
    if (balance && !forecast)
      found.push({ kind: "balance", at: balance.index });
    if (rate && !prepay && (emi ? /\b(?:and|also|plus|as well as)\b/.test(words) : !/\b(?:why|reset)\b/.test(words)))
      found.push({ kind: "rate", at: rate.index });
    if (foreclosure) found.push({ kind: "unavailable", at: foreclosure.index });
    else if (
      !prepay &&
      !emi &&
      !payments &&
      requests.some((r) => r.kind === "quote") &&
      /\b(?:fee|charge|tenure|how (?:many|long)|months|after fees|net|gross)\b/.test(
        words,
      )
    ) {
      requests.findLast((r) => r.kind === "quote")!.question += " " + clause;
    } else if (
      prepay ||
      (fee && (quoteActive || requests.some((r) => r.kind === "quote")))
    )
      found.push({
        kind:
          fee && quoteInput(clause).amount === null
            ? "prepayment_info"
            : "quote",
        at: (prepay ?? fee)!.index,
      });
    if (payments) found.push({ kind: "payments", at: payments.index });
    if (!found.length && asksLoanOverview(clause))
      found.push({ kind: "loan_overview", at: 0 });
    if (
      !found.length &&
      clauses.length > 1 &&
      /\b(?:who|where|how|what|why|can|show|tell|explain)\b/.test(words) &&
      !requests.some((r) => r.question.endsWith(clause)) &&
      !/^(?:and\s+)?why[?!. ]*$/i.test(clause)
    )
      found.push({ kind: "unavailable", at: 0 });
    for (const { kind } of found.sort((a, b) => a.at - b.at)) {
      const previous = requests.findLast((r) => r.kind === kind);
      if (
        previous &&
        kind !== "unavailable" &&
        kind !== "payments" &&
        !(
          kind === "quote" &&
          quoteInput(clause).amount !== null &&
          quoteInput(previous.question).amount !== null
        )
      )
        previous.question += " " + clause;
      else if (kind === "emi" && /\b(?:status|details)\b/i.test(clause))
        requests.push({kind, question: clause, focus: [/\bstatus\b/i.test(clause) ? "status" : "details"]});
      else requests.push({ kind, question: clause });
    }
  }
  return requests;
}
