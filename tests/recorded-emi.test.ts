import assert from "node:assert/strict";
import test from "node:test";
import { checkRecordedEmi } from "../bench/recorded-emi.ts";

test("base voice checks verify rupees and paise independently on both transcripts", () => {
  const source = "Your instalment is fourteen thousand one hundred twenty-two rupees and four paise.";
  for (const audible of ["14,122 rupees and 4 pays", "14,122 rupees and 4 pais", "14,122 rupees and 4 pace", "₹14,122.04", source])
    assert.equal(checkRecordedEmi("asha", source, audible), undefined, audible);
  for (const audible of ["14,122 rupees", "14,122 rupees and 5 pays", "14,121 rupees and 4 pays", "14,122 rupees and 4 cents", "₹14,122.0401", "$14,122.04", ""])
    assert.match(checkRecordedEmi("asha", source, audible) ?? "", /Recorded audio/, audible);
  for (const invalid of ["14,122 rupees and 4 pays", "14,122.04", "₹14,122.40"])
    assert.match(checkRecordedEmi("asha", invalid, "₹14,122.04") ?? "", /Provider transcript/, invalid);
});

test("a whole-rupee EMI must have the correct unit and zero fractional value", () => {
  const source = "eight thousand nine hundred ninety rupees";
  for (const audio of ["8,990 rupees", "8,990.00 rupees", "₹8,990, your next payment", source])
    assert.equal(checkRecordedEmi("dev", source, audio), undefined, audio);
  for (const audio of ["₹8,990.04", "₹8,990 rupees and four paise", "8,990 rupees and 4 pays", "8,990 dollars", "₹18,990"])
    assert.match(checkRecordedEmi("dev", source, audio) ?? "", /Recorded audio/, audio);
});
