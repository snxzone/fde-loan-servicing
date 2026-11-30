import { randomUUID } from "node:crypto";
import type { Result } from "../shared/answer.ts";
import type { Enterprise } from "./enterprise.ts";
import type { Store } from "./store.ts";
import { digits, disputeTarget, referenceCode, spokenReference } from "./payment-reference.ts";
import { parsePaise } from "./amount.ts";

export type CaseRecord = {
  id: string;
  case_number: number;
  payment: string;
  product: string;
  status: string;
};
export type Escalation = {
  phase: "choose" | "review" | "done" | "cancelled";
  token?: string;
  caseId?: string;
};
type Session = {
  id: string;
  borrower: string;
  revision: number;
  last_case: string | null;
  escalation: Escalation | null;
};
const uuidPattern = /\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi;
const teens = "ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen";
const tens = "twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety";
const numberWords = [
  ...digits,
  "oh",
  "o",
  ...teens.split("|"),
  ...tens.split("|"),
  "hundred",
  "thousand",
];
const word = "(?:" + numberWords.join("|") + "|[0-9]+)";
const numberPhrase = word + "(?:[ -]+(?:and[ -]+)?" + word + ")*";
const twoDigits = "(?:\\d{2}|" + teens + "|(?:" + tens + ")(?:[ -](?:" + digits.join("|") + "))?)";
const spokenPair = new RegExp("^(" + twoDigits + ")[ -]+(" + twoDigits + "|zero[ -](?:" + digits.join("|") + "|\\d))$");

function caseNumber(phrase: string) {
  const words = phrase.replace(/\b(?:oh|o)\b/g, "zero");
  const value = (group: string) => {
    const compact = referenceCode(group);
    return /^\d+$/.test(compact) ? Number(compact) : (parsePaise(group, true) ?? 0) / 100;
  };
  const pair = words.match(spokenPair);
  return pair ? value(pair[1]) * 100 + value(pair[2]) : value(words);
}
const caseNumbers = new RegExp(
  "\\bcase(?:\\s+(?:number|no\\.?|reference|id))?\\s*[-#:]?\\s*(?:is\\s+)?(" +
    numberPhrase +
    ")\\b",
  "gi",
);
const justNumber = new RegExp("^(" + numberPhrase + ")[.!? ]*$", "i");
const answer = (
  title: string,
  text: string,
  sources: string[] = [],
): Result => ({ title, text, sources, conversational: true });

export function caseSelection(text: string) {
  const uuids = [
    ...new Set(
      text.match(uuidPattern)?.map((value) => value.toLowerCase()) ?? [],
    ),
  ];
  const words = text
    .replace(uuidPattern, "")
    .toLowerCase()
    .replace(/(?<=\d),(?=\d)/g, "");
  const phrases = [...words.matchAll(caseNumbers)].map((match) => match[1]);
  const bare = justNumber.exec(words.trim());
  if (bare) phrases.push(bare[1]);
  const target = disputeTarget(
    words.replace(/\bthe (card|loan) one\b/g, "the $1"),
  );
  const numbers = [...new Set(phrases.map(caseNumber))];
  const number = numbers[0];
  // An unrecognised explicit reference must never fall back to the last case.
  const malformed =
    /\bcase(?:\s+(?:number|reference|id))?\s*[-#:]?\s*\d+[a-z]|\bcase(?:\s+(?:number|reference|id))?\s+\d+[./]\d+/i.test(
      words,
    ) ||
    (!uuids.length &&
      !numbers.length &&
      /\bcase\s+(?:number|reference|id)\s+(?!(?:pay|card)-\d+\b)\S|\bcase\s+(?!(?:pay|card)-\d+\b)[a-z]{1,8}-\w+|#\w+/i.test(
        words,
      ));
  const alternatives =
    numbers.length > 0 &&
    new RegExp("\\b(?:or|versus)\\s+(?:case\\s+)?" + word + "\\b", "i").test(
      words,
    );
  return {
    ...target,
    uuid: uuids[0],
    number,
    ambiguous:
      target.ambiguous ||
      uuids.length > 1 ||
      numbers.length > 1 ||
      malformed ||
      alternatives ||
      (number !== undefined &&
        (!Number.isInteger(number) || number < 1 || number > 2147483647)),
  };
}

export function choosingCase(text: string) {
  if (
    /\b(?:status|closed|open|happened|escalated|already|confirmed)\b/i.test(
      text,
    )
  )
    return false;
  return (
    justNumber.test(text.trim()) ||
    Boolean(text.match(uuidPattern)) ||
    /^(?:(?:i (?:mean|meant)|the|my|it's|it is|use|please|actually)\s+)*(?:case\b|(?:loan|card)(?: one| dispute| case)?[.!? ]*$|(?:pay|card)[ -](?:\d|zero|one|two|three|four|five|six|seven|eight|nine))/i.test(
      text.trim(),
    )
  );
}
export const escalationWords =
  /\bescalat\w*\b|\b(?:supervisor|manager|senior team)\b/i;

export function caseMatches(row: CaseRecord, target: ReturnType<typeof caseSelection>) {
  return (!target.uuid || row.id === target.uuid) && (!target.number || row.case_number === target.number) &&
    (!target.reference || row.payment === target.reference) && (!target.product || row.product === target.product);
}

export function caseChoices(cases: CaseRecord[]) {
  return cases.slice(0, 5).map(c => `Case ${c.case_number} for ${c.payment} (${c.status})`);
}

export function escalationPreview(record: CaseRecord, token: string): Result {
  return {
    ...answer(
      "Review escalation",
      "Case " +
        record.case_number +
        " for " +
        record.payment +
        " is open. I can send this existing dispute to a servicing supervisor. Say “I confirm” or choose Confirm escalation.",
      ["Case " + record.case_number],
    ),
    speech:
      "Case number " +
      spokenReference(String(record.case_number)) +
      " for " +
      record.payment +
      " is open. To send it to a servicing supervisor, say I confirm.",
    action: token,
    actionKind: "escalation",
  };
}

export function escalationReceipt(record: CaseRecord, changed = false): Result {
  const escalated = record.status === "Escalated";
  const title = escalated
    ? changed
      ? "Dispute escalated"
      : "Already escalated"
    : "Case status";
  const message = escalated
    ? (changed ? "I’ve sent" : "A servicing supervisor already has") +
      " case " +
      record.case_number +
      " for " +
      record.payment +
      (changed ? " to a servicing supervisor." : ".") +
      " Its status is Escalated."
    : "Case " +
      record.case_number +
      " for " +
      record.payment +
      " is " +
      record.status +
      ". Only an open dispute can be escalated.";
  return {
    ...answer(title, message, ["Case " + record.case_number]),
    receipt: record.id,
    reviewCleared: true,
  };
}

export async function prepareEscalation(
  db: Store,
  enterprise: Enterprise,
  s: Session,
  text: string,
  draftPayment: string | undefined,
  signal?: AbortSignal,
): Promise<Result> {
  const save = async (selection: Escalation) => {
    signal?.throwIfAborted();
    const update = await db.query(
      "UPDATE conversation SET escalation=$3 WHERE id=$1 AND revision=$2",
      [s.id, s.revision, selection],
    );
    if (!update.rowCount)
      throw Object.assign(Error("A newer request replaced this review."), {
        statusCode: 409,
      });
  };
  // Retire the previous target before checking the new one, including on lookup failure.
  await save({ phase: "choose" });
  const choose = (message: string, sources: string[] = []) => ({
    ...answer("Choose a dispute", message, sources),
    reviewCleared: true,
  });
  const target = caseSelection(text);
  if (target.ambiguous)
    return choose(
      "Please give me one case number or one payment reference so I can find the right dispute.",
    );
  const read = (params: Record<string, string>) =>
    enterprise.call("cases", { borrower: s.borrower, ...params }, s.id);
  let selected: CaseRecord | undefined;
  try {
    if (target.uuid || target.number) {
      const exact: CaseRecord = await read(
        target.uuid ? { id: target.uuid } : { number: String(target.number) },
      );
      if (caseMatches(exact, target)) selected = exact;
    } else {
      if (
        draftPayment &&
        (!target.reference || target.reference === draftPayment) &&
        (!target.product ||
          target.product ===
            (draftPayment.startsWith("CARD-") ? "card" : "loan"))
      )
        return choose(
          "The dispute for " +
            draftPayment +
            " is still a draft. Escalation needs a filed case. If you mean another dispute, give me its case number.",
        );
      const currentId = s.escalation?.caseId ?? s.last_case;
      if (currentId) {
        const current: CaseRecord = await read({ id: currentId });
        if (caseMatches(current, target)) selected = current;
      }
      if (!selected) {
        const cases: CaseRecord[] = await read({
          view: "list",
          ...(target.product && { product: target.product }),
          ...(target.reference && { payment: target.reference }),
        });
        if (cases.length > 1) {
          const choices = caseChoices(cases);
          return choose(
            "Which dispute do you mean? " +
              choices.join(". ") +
              ". Say or type the case number.",
            choices,
          );
        }
        selected = cases[0];
      }
    }
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode !== 404)
      return choose(
        "I can’t reach Service Operations to verify the case right now. Please try again in a moment.",
      );
  }
  if (!selected)
    return choose(
      "I couldn’t find a filed dispute matching that request on your profile. You can give me a case number from your receipt.",
    );
  const token = randomUUID();
  if (selected.status !== "Open") {
    await save({ phase: "done", token, caseId: selected.id });
    return escalationReceipt(selected);
  }
  await save({ phase: "review", token, caseId: selected.id });
  return escalationPreview(selected, token);
}
