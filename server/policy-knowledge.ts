import type { Result } from "../shared/answer.ts";
import { quoteInput } from "./amount.ts";

export type PolicyClause = {
  version: string;
  fee_bps: number;
  product: "loan" | "card";
  topic: string;
  body: string;
};

export function publishedRule(clause: PolicyClause) {
  return clause.body.replaceAll("{fee}", (clause.fee_bps / 100) + "%");
}

const fullPayoffQuestion = /\b(?:foreclos\w*|full (?:pay[ -]?off|settlement|repayment)|pay[ -]?off (?:my |the )?loan|pay (?:it|(?:my|the) loan) (?:off |back )?in full|settle (?:my|the) loan in full)\b/i;

export function isPolicyQuestion(text: string) {
  const asksRule = /\b(?:polic(?:y|ies)|terms and conditions|(?:product|loan|card|prepayment|dispute) (?:terms|rules)|eligib(?:ility|le)\b.*\b(?:prepay\w*|disput\w*)|eligibility (?:rules|criteria)|can (?:i|we) (?:dispute|contest)|(?:rules|terms) (?:on|for|about)|foreclos\w*|penalty waiver)\b/i.test(text);
  if (fullPayoffQuestion.test(text)) return true;
  if (!asksRule) return false;
  // An amount can be a proposed policy threshold. It only funds a quote
  // when the borrower actually asks for a calculation.
  const asksCalculation = /\b(?:how much\b[^?!]*\b(?:save|owe|cost|pay)|(?:interest|money) (?:would i save|saved)|calculate|estimate (?:my|the|how))\b/i.test(text);
  return !(asksCalculation && quoteInput(text).amount !== null);
}

function policyTopicWords(text: string) {
  // ASR regularly writes "the card one" as "the Card 1" after a list.
  return text.trim().replace(/\b((?:the )?(?:card|loan)) 1(?=(?: please)?[?.!, ]*$)/i, "$1 one");
}
export function policyFollowup(text: string) {
  return /^(?:(?:what about|how about|tell me about|and|the)\s+)*(?:prepayment|(?:credit )?card|loan|(?:loan|card) (?:payments?|disputes?)|disputes?|fees|charges|eligibility|foreclosure|privacy|(?:pet )?insurance)(?: ones?)?(?: please)?[?.!, ]*$/i.test(policyTopicWords(text));
}

const generalWords = new Set(
  "a about all an and any applicable are available bank by can company companys conditions could cover current detail details different do does explain financial for give have i in information is kind kinds know like list me more my of offer offers on or our overview please policies policy product products provide published rules servicing show some something tell terms that the there these through to types understand walk want what whats which with would you your".split(" "),
);
const questionWords = new Set("am does eligible eligibility criteria much how rules fees charges charged cost percentage percent chargeback chargebacks early prepaying prepayment prepayments partial repayments repay disputes disputing filed filing can we one ones credit card loan six 6 months within about".split(" "));

export function policyAnswer(question: string, clauses: PolicyClause[]): Result {
  const words = policyTopicWords(question).toLowerCase().replace(/[’']/g, "");
  const tokens = words.match(/[a-z0-9]+/g) ?? [];
  const broad = tokens.every((w) => generalWords.has(w));
  const prepayment = /\b(?:pre[ -]?pay\w*|partial (?:pre)?payments?|part payments?)\b/.test(words);
  const dispute = /\b(?:disput\w*|chargebacks?|failed payments?|posted charges?)\b/.test(words);
  const card = /\bcard\b/.test(words);
  const loan = /\bloan\b/.test(words);
  if (fullPayoffQuestion.test(words) && !card) {
    const payoff = clauses.find(p => p.product === "loan" && ["foreclosure","full_payoff"].includes(p.topic));
    if (payoff) {
      const rule = publishedRule(payoff);
      const asksWaiver = /waiv|without (?:a |any )?(?:fee|penalt|charge)|penalty[ -]free/i.test(words);
      const missingWaiver = asksWaiver && !/waiv|without (?:a |any )?(?:fee|penalt|charge)|penalty[ -]free/i.test(rule);
      return { title: "Servicing policies", text: rule + (missingWaiver ? " I couldn’t verify a penalty waiver for your loan." : ""), sources: [payoff.version], conversational: true };
    }
  }
  const feeOverview = /\b(?:fees?|charges?)\b/.test(words) &&
    tokens.every((w) => generalWords.has(w) || ["loan", "fee", "fees", "charge", "charges"].includes(w));
  const productOverview = tokens.every((w) =>
    generalWords.has(w) || ["loan", "credit", "card", "one", "ones"].includes(w),
  );
  const selected = clauses.filter((clause) => {
    if (broad) return true;
    if (productOverview) return (loan && clause.product === "loan") || (card && clause.product === "card");
    if (clause.topic === "prepayment") return (prepayment || feeOverview) && !card;
    if (!["loan_dispute", "card_dispute"].includes(clause.topic)) return false;
    return dispute && ((!loan && !card) || (card && clause.product === "card") || (loan && clause.product === "loan"));
  });
  // A shared topic word is insufficient evidence for a specific benefit,
  // deadline, exemption or condition absent from the retrieved clause.
  const publishedWords = new Set(selected.flatMap((p) => p.body.toLowerCase().match(/[a-z0-9]+/g) ?? []));
  const verified = tokens.every((word) => generalWords.has(word) || questionWords.has(word) || publishedWords.has(word)) ? selected : [];
  const sources = [...new Set(verified.map((p) => p.version))];
  const rules = verified.map(publishedRule);
  let text = rules.join("\n\n");
  let speech: string | undefined;
  if (rules.length > 1) {
    const followup = " Which of those would you like to go into?";
    speech = rules.map((rule) => rule.split(/(?<=[.!?])\s+/, 1)[0]).join(" ") + followup;
    text += followup;
  }
  if (!verified.length) {
    if (!clauses.length)
      text = "I couldn’t find any published servicing policies for the current date.";
    else if (tokens.every((w) => generalWords.has(w) || w === "eligibility" || w === "criteria") && words.includes("eligibility"))
      text = "Are you asking about eligibility for a partial prepayment, a loan payment dispute, or a card charge dispute?";
    else if (fullPayoffQuestion.test(words) || /penalty waiver/.test(words))
      text = "I couldn’t find a published full-payoff or penalty-waiver rule for this loan. I can check the terms for a partial prepayment.";
    else
      text = "I couldn’t find a published rule for that in the servicing policies I can access. I can help with partial prepayments or payment disputes.";
  }
  return { title: "Servicing policies", text, sources, speech, conversational: true };
}
