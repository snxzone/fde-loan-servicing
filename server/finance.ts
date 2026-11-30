export const money = (paise: number) =>
  "₹" +
  (paise / 100).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

export function schedule(
  principal: number,
  annualBps: number,
  emi: number,
  months: number,
) {
  if (
    ![principal, annualBps, emi, months].every(Number.isSafeInteger) ||
    principal < 0 ||
    emi <= 0 ||
    annualBps < 0 ||
    months < 1 ||
    months > 600
  )
    throw Error("Invalid schedule");
  let interest = 0;
  let count = 0;
  while (principal > 0 && count < months) {
    const charge = Number(
      (BigInt(principal) * BigInt(annualBps) + 60000n) / 120000n,
    );
    interest += charge;
    count++;
    principal = count === months ? 0 : Math.max(0, principal + charge - emi);
  }
  return { interest, months: count };
}

export function quote(
  principal: number,
  annualBps: number,
  emi: number,
  months: number,
  amount: number,
  feeBps: number,
) {
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount >= principal)
    throw Error("Choose a prepayment below the outstanding principal.");
  const before = schedule(principal, annualBps, emi, months);
  const after = schedule(principal - amount, annualBps, emi, months);
  const fee = Number((BigInt(amount) * BigInt(feeBps) + 5000n) / 10000n);
  return {
    amount,
    interestBefore: before.interest,
    interestAfter: after.interest,
    monthsBefore: before.months,
    months: after.months,
    fee,
    gross: before.interest - after.interest,
    saving: before.interest - after.interest - fee,
  };
}
