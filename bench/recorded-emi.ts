// Independent ASR may spell the Indian subunit phonetically. The original
// provider transcript must identify the currency correctly before that is accepted.
const boundedStart = "(?<![\\w,.])";
const ashaRupees = "(?:14,?122|fourteen thousand one hundred (?:and )?twenty[- ]two)";
const devRupees = "(?:8,?990|eight thousand nine hundred (?:and )?ninety)";
const endAmount = "(?!\\w|[.,]\\d)";
const ashaAmount = new RegExp(boundedStart +
  "(?:₹\\s*14,?122\\.04" + endAmount + "|14,?122\\.04\\s+rupees?\\b|" +
  ashaRupees + " rupees? (?:and )?(?:4|four) (?:paise|paisa)\\b)", "i");
const devAmount = new RegExp(boundedStart +
  "(?:₹\\s*8,?990(?:\\.00)?" + endAmount + "|" +
  devRupees + "(?:\\.00)? rupees?\\b)" +
  "(?!(?: rupees?)?[ ,]+(?:and )?(?!zero\\b|0\\b)(?:[a-z-]+|\\d+) (?:paise|paisa|pace|pays|pais)\\b)", "i");

export function checkRecordedEmi(borrower: string, provider: string, playout: string) {
  if (borrower !== "asha" && borrower !== "dev") throw Error("Unknown test borrower");
  const expected = borrower === "asha" ? ashaAmount : devAmount;
  if (!expected.test(provider)) return "Provider transcript omits the exact EMI in rupees";
  const independent = playout.replace(/(\brupees? (?:and )?(?:four|4) )(?:pais|pace|pays)\b/gi, "$1paise");
  if (!expected.test(independent)) return "Recorded audio omits the exact EMI in rupees";
}
