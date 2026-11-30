export const digits = "zero one two three four five six seven eight nine".split(
  " ",
);

export function spokenReference(reference: string) {
  return [...reference.toUpperCase()]
    .filter(character => character !== "-")
    .map(character => digits[Number(character)] ?? character)
    .join(" ");
}

export function referenceCode(text: string) {
  return text
    .toLowerCase()
    .replace(
      /\b(zero|one|two|three|four|five|six|seven|eight|nine|oh|dash)\b/g,
      (word) =>
        word === "dash"
          ? ""
          : word === "oh"
            ? "0"
            : String(digits.indexOf(word)),
    )
    .replace(/[^a-z0-9]/g, "");
}

const digit = "(?:" + [...digits, "oh", "[0-9]+"].join("|") + ")";
const reference = new RegExp(
  "\\b(p[ .-]*a[ .-]*y|c[ .-]*a[ .-]*r[ .-]*d)[ .-]*(?:dash[ -]*)?(" +
    digit +
    "(?:[ -]+" +
    digit +
    ")*)\\b",
  "gi",
);

export function normalizeReferences(text: string) {
  return text.replace(
    reference,
    (_, prefix: string, number: string) =>
      referenceCode(prefix) + "-" + referenceCode(number),
  );
}

export function disputeTarget(text: string) {
  const positive = normalizeReferences(text.toLowerCase()).replace(
    /\b(?:not|instead of|rather than)\s+(?:(?:the|my|a)\s+)?(?:card|loan|pay)(?:-\d+)?\b/g,
    "",
  );
  const references = [...new Set(positive.match(/\b(?:pay|card)-\d+\b/g))];
  const card = /\bcard\b/.test(positive);
  const loan = /\bloan\b|\bpay-\d+\b/.test(positive);
  return {
    reference: references[0]?.toUpperCase(),
    product: card ? "card" : loan ? "loan" : undefined,
    ambiguous: references.length > 1 || (card && loan),
  };
}
