const units: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};
const scales: Record<string, number> = {
  k: 1000,
  thousand: 1000,
  lakh: 100000,
  million: 1000000,
  crore: 10000000,
  billion: 1000000000,
};
const words = [...Object.keys(units), "hundred", ...Object.keys(scales)].join(
  "|",
);
const token = "(?:" + words + "|[0-9]+(?:\\.[0-9]+)?)";
const phrase = new RegExp(
  "\\b" + token + "(?:[ -]+(?:and[ -]+)?" + token + ")*\\b",
  "g",
);

// A quote uses the posted INR principal and a single payment on the servicing date.
// Guard the scenario independently of the amount, including reuse of a saved amount.
const currencyCodes = new Set(Intl.supportedValuesOf("currency").filter(code => code !== "INR"));
const ambiguousCurrencyWords = new Set(["all", "try", "pen", "mad", "cop", "top", "gel", "bam"]);
const foreignCurrencyNames = /\b(?:yen|yuan|dollars?|euros?|pounds?|sterling|francs?|dirhams?|riyals?|rubles?|roubles?|baht|dinars?|pesos?|won|ringgit|taka|pakistani rupees?|nepalese rupees?|sri lankan rupees?)\b/i;
const frequency = /\b(?:daily|weekly|fortnightly|monthly|quarterly|yearly|annually|recurring|repeatedly)\b|\b(?:every|each|per|twice a|once a|once per) (?:other )?(?:day|week|fortnight|month|quarter|year)\b/;
const repeatedPeriods = /\bevery (?:\d+|two|three|four|six) (?:days|weeks|months|years)\b|\b(?:\d+k?|rupees?|thousand|lakh) a (?:day|week|month|year)\b|\bin (?:two|three|several|multiple|\d+) instal{1,2}ments?\b/;
const relativeQuoteDate = /\b(?:tomorrow|yesterday|later|payday|next (?:emi|payment|instal{1,2}ment|week|month|quarter|year)|(?:in|after|within) (?:\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|twelve|several) (?:days?|weeks?|months?|quarters?|years?)|(?:start|end|beginning) of (?:the |this |next )?(?:month|year))\b/;
const calendarQuoteDate = /\b(?:jan(?:uary)?|feb(?:ruary)?|march|apr(?:il)?|(?:in|next|this|on) may|june|july|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|(?:mon|tues|wednes|thurs|fri|satur|sun)day|on (?:the )?\d{1,2}(?:st|nd|rd|th)|in 20\d\d)\b|\b\d{1,4}[-/]\d{1,2}[-/]\d{1,4}\b/;

export function quoteScope(text: string): "currency" | "recurring" | "date" | undefined {
  const lower = text.toLowerCase();
  for (const code of lower.matchAll(/\b[a-z]{3}\b/g)) {
    if (!currencyCodes.has(code[0].toUpperCase())) continue;
    // Words such as "try" also name currencies. Require a nearby numeric amount.
    if (!ambiguousCurrencyWords.has(code[0]) || /\d\s*$/.test(lower.slice(0,code.index)))
      return "currency";
  }
  if (foreignCurrencyNames.test(lower) || /\p{Sc}/u.test(lower.replaceAll("₹","")))
    return "currency";
  // "Keep my monthly EMI" describes the regular schedule, not a repeating prepayment.
  const cadence = lower.replace(/\b(?:monthly (?:emi|instal{1,2}ment|payment)|annual(?:ly)? (?:interest|rate))s?\b/g, "");
  if (frequency.test(cadence) || repeatedPeriods.test(cadence)) return "recurring";
  if (relativeQuoteDate.test(lower) || calendarQuoteDate.test(lower)) return "date";
}

/** Convert one numeric phrase to integer paise. */
export function parsePaise(text: string, exact = false): number | null {
  const input = text
    .toLowerCase()
    .replaceAll(",", "")
    .replace(/(\d)(k)\b/g, "$1 $2");
  if (/\b(?:paise|half|point|minus|negative)\b|[-−]\d/.test(input)) return null;
  const matches = input.match(phrase);
  if (matches?.length !== 1 || (exact && matches[0] !== input.trim()))
    return null;
  let total = 0,
    group = 0;
  for (const word of matches[0].split(/[ -]+/)) {
    if (word === "and") continue;
    if (word === "hundred") group = (group || 1) * 100;
    else if (word in scales) {
      total += (group || 1) * scales[word];
      group = 0;
    } else if (word in units) group += units[word];
    else {
      if (!/^\d+(?:\.\d{1,2})?$/.test(word)) return null;
      group += Number(word);
    }
  }
  const value = Math.round((total + group) * 100);
  return Number.isSafeInteger(value) ? value : null;
}

/** Find money the borrower actually mentioned, excluding identifiers, terms and rates. */
export function quoteInput(text: string) {
  const input = text.normalize("NFKC").toLowerCase().trim();
  const validGroups = [...input.matchAll(/\d[\d,]*,\d[\d,]*/g)].every(
    ([group]) =>
      /^(?:\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})$/.test(
        group.replace(/,$/, ""),
      ),
  );
  const normalized = input
    // ASR can use an adjective such as "fifty thousand-rupee prepayment".
    // Remove only the currency joiner; a minus sign or numeric range is significant.
    .replace(/(?<=[\p{L}\d])[-‐‑](?=rupees?\b)/gu, " ")
    .replace(/(?<=\p{L})[‐‑](?=\p{L})/gu, "-")
    .replace(/(?<=\d),(?=\d)/g, "")
    .replace(/(\d)k\b/g, "$1 k")
    .replace(/\bgrand\b/g, "thousand")
    .replace(/\blacs?\b/g, "lakh")
    .replace(/\b(hundred|thousand|lakh|crore|million|billion)s\b/g, "$1")
    .replace(/\ba (hundred|thousand|lakh|crore|million|billion)\b/g, "one $1");
  const mentions = [...normalized.matchAll(phrase)];
  const shape = normalized
    .replace(phrase, "#")
    .replace(/[.!?,]+$/, "")
    .trim();
  // An amount alone is meaningful only while the conversation is about a quote.
  const reply = shape.replace(
    /^(?:(?:actually|maybe|about|roughly|around|say|between|please|let['’]s (?:try|do|go with)|how about|what about|i have|i (?:can|could) (?:do|spare)|the amount is)[, ]+)*/,
    "",
  );
  const standalone =
    /^(?:[₹$€£−-]|rs\.?|inr|minus |negative )?\s*#(?:\s*(?:rupees?|inr|rs\.?|dollars?|months?|%|percent|per cent))?(?:\s*(?:or|and|to|[-–—])\s*(?:₹\s*)?#\s*(?:rupees?)?)?(?:[, ]+(?:please|instead|for now))?$/.test(
      reply,
    );
  const choices =
    mentions.length > 1 &&
    /\b(?:or|versus|vs|between|compare)\b|\d\s*[-–—]\s*\d/.test(normalized);
  const scope = quoteScope(text);
  const scopedAmountReply = scope !== undefined && /^(?:[\p{Sc}]\s*)?(?:\d|one\b|two\b|three\b|four\b|five\b|six\b|seven\b|eight\b|nine\b|ten\b|twenty\b|thirty\b|forty\b|fifty\b|sixty\b|seventy\b|eighty\b|ninety\b)/iu.test(input);
  const empty = { amount: null, standalone: standalone || scopedAmountReply, choices };
  if (
    scope ||
    !validGroups ||
    /[$€£%]|\b(?:percent(?:age)?|per cent|dollars?|usd|euros?|pounds?|half|point|minus|negative|between|either|not|except|paise|paisa)\b|[-−]\s*\d|\d\s*[-–—/]\s*\d|(?:^|[^\d])\.\d/.test(
      normalized,
    )
  )
    return empty;
  const amounts = mentions.filter((match) => {
    const before = normalized
      .slice(0, match.index)
      .replace(/(?:₹|\brs\.?|\binr)\s*$/, "")
      .trimEnd();
    const after = normalized.slice(match.index + match[0].length).trimStart();
    return (
      !/\b(?:account|loan|card|pay-|reference|ending|emi|fee|instalment|installment|balance|rate)(?:\s+(?:id|number|no\.?|ending|in|is|of|was|at))*[\s#:-]*$/.test(
        before,
      ) &&
      !/^(?:months?|years?|days?|weeks?|hours?|minutes?|loans?|payments?|instalments?|installments?|emi|percent|times?)\b/.test(
        after,
      )
    );
  });
  if (amounts.length !== 1 || /\b(?:or|versus|vs)\b/.test(normalized))
    return empty;
  const match = amounts[0],
    value = match[0];
  const beforeAmount = normalized
    .slice(0, match.index)
    .replace(/(?:₹|\brs\.?|\binr)\s*$/, "")
    .trimEnd();
  const afterAmount = normalized
    .slice(match.index + value.length)
    .replace(/^\s*(?:rupees?|inr)\b/, "")
    .trimStart();
  // Even a single number may describe the borrower, a balance, or another fact.
  if (
    !standalone &&
    !/\b(?:pre[ -]?pay(?:ing|ment)?|repay(?:ment)?|pay(?:ing)?(?: back| off)?|put(?:ting)?|spare|contribute|extra|amount(?: is)?|make (?:it|that)|instead|with|of|for|on|try|use|say|about|around|quote|estimate)[:\s]*$/.test(
      beforeAmount,
    ) &&
    !/^(?:(?:as|for|toward[s]?|against|on) (?:an? |my |the )?)?(?:pre[ -]?pay(?:ment)?|early repayment|loan principal)\b/.test(
      afterAmount,
    )
  )
    return empty;
  const parts = value.split(/[ -]+/);
  if (parts[0] in scales || parts[0] === "hundred") return empty;
  for (let i = 1; i < parts.length; i++) {
    const prior = parts[i - 1],
      next = parts[i];
    if (prior in scales || prior === "hundred" || prior === "and") continue;
    if (next in scales || next === "hundred") continue;
    // Adjacent number words such as “two five” could be digits or an unfinished amount.
    if (
      !(
        units[prior] >= 20 &&
        units[prior] % 10 === 0 &&
        units[next] > 0 &&
        units[next] < 10
      )
    )
      return empty;
  }
  return { amount: parsePaise(value, true), standalone, choices };
}

const numberNames = new Map(
  Object.entries(units).map(([name, value]) => [value, name]),
);
const spokenScales = [
  ["crore", scales.crore],
  ["lakh", scales.lakh],
  ["thousand", scales.thousand],
  ["hundred", 100],
] as const;

function spokenInteger(value: number): string {
  const exact = numberNames.get(value);
  if (exact) return exact;
  if (value < 100)
    return (
      numberNames.get(value - (value % 10)) + "-" + spokenInteger(value % 10)
    );
  for (const [name, scale] of spokenScales) {
    if (value < scale) continue;
    const remainder = value % scale;
    const prefix = spokenInteger(Math.floor(value / scale)) + " " + name;
    return remainder ? prefix + " " + spokenInteger(remainder) : prefix;
  }
  throw Error("Invalid amount");
}

export function spokenMoney(amountPaise: number): string {
  if (!Number.isSafeInteger(amountPaise)) throw Error("Invalid paise");
  const abs = Math.abs(amountPaise);
  const rupees = Math.floor(abs / 100);
  const paise = abs % 100;
  const whole = spokenInteger(rupees) + (rupees === 1 ? " rupee" : " rupees");
  const fraction = paise
    ? " and " + spokenInteger(paise) + (paise === 1 ? " paisa" : " paise")
    : "";
  return (amountPaise < 0 ? "minus " : "") + whole + fraction;
}
