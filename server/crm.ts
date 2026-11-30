import type { Interaction, Result } from "../shared/answer.ts";

export const contactTerms =
  /\b(?:contact (?:details|information|info|profile)|e-?mail(?: address)?|phone(?: number)?|mobile(?: number)?|(?:mailing|postal|home|registered) address|my address|contact me|reach me)\b/i;
export const historyTerms =
  /\b(?:(?:interaction|contact|service|servicing|support|chat|conversation) history|(?:recent|past|last|previous|my) (?:service |support )?(?:interactions?|conversations?|contacts?|chats?|calls?)|(?:last|previously) (?:called|contacted|spoke)|history (?:of|with) (?:my |our )?(?:interactions|support|service))\b/i;

export type Contact = {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
};

const activities: Record<string, string> = {
  "Your loan": "Reviewed the current loan balance, instalment and interest rate.",
  "Your instalment": "Reviewed the loan instalment.",
  "Your loan options": "Reviewed the current loan and repayment options.",
  "Loan balance": "Checked the loan balance.",
  "Interest rate": "Checked the loan interest rate.",
  "Prepayment estimate": "Requested a prepayment estimate.",
  "Prepayment terms": "Reviewed prepayment terms.",
  "How prepayment works": "Reviewed prepayment terms.",
  "Payment history": "Checked payment history.",
  "Servicing policies": "Reviewed servicing policies.",
  "Contact details": "Checked contact details on file.",
  "Review your dispute": "Reviewed a payment dispute before filing.",
  "Case status": "Checked dispute status.",
};
export function interactionSummary(value: Result) {
  return (
    (value.parts ?? [value])
      .filter((part) => part.sources.length && activities[part.title])
      .map((part) => activities[part.title])
      .join(" ") || null
  );
}

export function contactAnswer(question: string, contact: Contact): Result {
  const fields = [
    {
      label: "Email",
      value: contact.email,
      requested: /\be-?mail/i.test(question),
    },
    {
      label: "Phone",
      value: contact.phone,
      requested: /\b(?:phone|mobile|telephone)/i.test(question),
    },
    {
      label: "Mailing address",
      value: contact.address,
      requested: /\b(?:mailing|postal|home|registered|my) address\b/i.test(
        question,
      ),
    },
  ];
  const specific = fields.filter((field) => field.requested);
  const selected = specific.length ? specific : fields;
  const text = selected
    .map(({ label, value }) =>
      value
        ? label + " on file for " + contact.name + " is " + value + "."
        : "There is no " +
          label.toLowerCase() +
          " on file for " +
          contact.name +
          ".",
    )
    .join(" ");
  return {
    title: "Contact details",
    text,
    sources: ["CRM profile · " + contact.name],
    conversational: true,
  };
}

export function historyAnswer(rows: Interaction[]): Result {
  if (!rows.length)
    return {
      title: "Interaction history",
      text: "There are no recorded servicing interactions on your profile yet.",
      sources: [],
      conversational: true,
    };
  const summary =
    rows.length === 1
      ? "Here’s your latest recorded interaction."
      : "Here are your latest " + rows.length + " recorded interactions.";
  const date = new Intl.DateTimeFormat("en-IN", {
    day: "numeric",
    month: "long",
    timeZone: "Asia/Kolkata",
  }).format(new Date(rows[0].happened));
  const speech =
    "On " +
    date +
    ", your latest recorded interaction was by " +
    rows[0].channel.toLowerCase() +
    ". " +
    rows[0].summary +
    (rows.length > 1 ? " The previous entry says, " + rows[1].summary : "");
  return {
    title: "Interaction history",
    text: summary + "\n" + rows.map((row) => row.summary).join("\n"),
    visual: { kind: "interactions", rows, summary },
    speech,
    sources: rows.map((row) => row.id),
    conversational: true,
  };
}
