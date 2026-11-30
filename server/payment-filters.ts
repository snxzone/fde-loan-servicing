type Interval = { start: string; end: string; label: string };
type Filter = Interval & { statuses: string[]; exclude: boolean };
type DateResult = Interval | { clarification: string };
const dayMs = 86400000;
const iso = (date: Date) => date.toISOString().slice(0, 10);
const midnight = (date: string) => new Date(date + "T00:00:00Z");
const offsetDays = (date: Date, days: number) => iso(new Date(date.getTime() + days * dayMs));
const monthStart = (year: number, month: number) => new Date(Date.UTC(year, month, 1));
const monthEnd = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0));

function monthsBefore(date: Date, count: number) {
  const start = monthStart(date.getUTCFullYear(), date.getUTCMonth() - count);
  start.setUTCDate(Math.min(date.getUTCDate(), monthEnd(start.getUTCFullYear(), start.getUTCMonth()).getUTCDate()));
  return iso(start);
}

const monthNames = Array.from({length: 12}, (_, i) =>
  monthStart(2000, i).toLocaleString("en", {month: "long", timeZone: "UTC"}).toLowerCase());
const namedMonth = new RegExp("\\b(" + monthNames.map(name => name.slice(0, 3) + "(?:" + name.slice(3) + ")?").join("|") + ")\\b", "g");
const countNames = ["zero","one","two","three","four","five","six","seven","eight","nine","ten","eleven","twelve"];
const specificDate = "Which dates should I check? You can give me a month or a start and end date, such as October or 2026-10-01 to 2026-10-31.";

function dateWindow(text: string, asOf: string): DateResult {
  const today = midnight(asOf);
  const cutoff = monthsBefore(today, 6);
  const year = today.getUTCFullYear(), month = today.getUTCMonth();
  const coverage = "I can check posted loan payments from " + cutoff + " through " + asOf + ". Which dates within that period would you like?";
  const checked = (start: string, end: string, label: string): DateResult => {
    if (start > end) return {clarification: specificDate};
    return start < cutoff || end > asOf ? {clarification: coverage} : {start, end, label};
  };

  const dates = [...text.matchAll(/\b\d{4}-\d{2}-\d{2}\b/g)].map(m => m[0]);
  if (dates.length) {
    if (dates.some(s => !Number.isFinite(midnight(s).getTime()) || iso(midnight(s)) !== s)) return {clarification:specificDate};
    if (dates.length === 2 && /\b(?:through|to|until|between|and)\b/.test(text))
      return checked(dates[0], dates[1], "from " + dates[0] + " through " + dates[1]);
    if (dates.length !== 1) return {clarification:specificDate};
    const date = dates[0];
    if (/\b(?:since|from)\s+\d/.test(text)) return checked(date, asOf, "since " + date);
    if (/\bafter\s+\d/.test(text)) return checked(offsetDays(midnight(date),1),asOf,"after " + date);
    if (/\b(?:until|through|before)\s+\d/.test(text)) return checked(cutoff, /\bbefore\s+\d/.test(text) ? offsetDays(midnight(date),-1) : date, "within the available history up to " + date);
    return checked(date, date, "on " + date);
  }

  const named = [...text.replace(/\bmay (?:i|we|have|be)\b/g, modal => " ".repeat(modal.length)).matchAll(namedMonth)];
  if (named.length) {
    // A single named month (optionally with a day and/or year). For other
    // boundaries ask for ISO dates rather than extending them to whole months.
    if (named.length !== 1 || /\b(?:between|before|after|since|until|through|except|excluding|next|early|late|mid|week|half|start|beginning|end|weekends?|weekdays?|[a-z]+(?:st|nd|rd|th) of)\b|\d\s*[-/]\s*\d/.test(text))
      return {clarification:specificDate};
    const hit = named[0];
    const i = monthNames.findIndex(n => n.startsWith(hit[0].slice(0,3)));
    const left = text.slice(0, hit.index), right = text.slice(hit.index + hit[0].length);
    const explicitYear = /\b(\d{4})\b/.exec(text)?.[1];
    const y = explicitYear ? Number(explicitYear) : year - Number(i > month);
    const day = /\b(\d{1,2})(?:st|nd|rd|th)?(?: of)?\s*$/.exec(left)?.[1] ??
      /^\s+(\d{1,2})(?:st|nd|rd|th)?\b/.exec(right)?.[1];
    if (day) {
      const when = new Date(Date.UTC(y,i,Number(day)));
      if (when.getUTCMonth() !== i || /\b(?:to|and)\s+\d/.test(right)) return {clarification:specificDate};
      return checked(iso(when),iso(when),"on " + iso(when));
    }
    const end = i === month && y === year ? asOf : iso(monthEnd(y,i));
    const name = monthNames[i];
    return checked(iso(monthStart(y,i)), end, "in " + name[0].toUpperCase() + name.slice(1) + " " + y);
  }
  const range = /\b(?:last|past|previous)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+(days?|weeks?|months?|years?)\b/.exec(text);
  if (range) {
    const count = /^\d+$/.test(range[1]) ? Number(range[1]) : countNames.indexOf(range[1]);
    if (!Number.isSafeInteger(count) || count < 1) return {clarification:specificDate};
    if (count > 185 || range[2].startsWith("year")) return {clarification:coverage};
    const start = range[2].startsWith("month") ? monthsBefore(today,count)
      : offsetDays(today, 1 - count * (range[2].startsWith("week") ? 7 : 1));
    return checked(start, asOf, "in the " + range[0]);
  }
  if (/\b(?:last|previous|this|current) month\b/.test(text)) {
    const prev = /\b(?:last|previous) month\b/.test(text);
    return checked(iso(monthStart(year,month-Number(prev))),prev ? iso(monthEnd(year,month-1)) : asOf, prev ? "last month" : "this month");
  }
  if (/\b(?:last|previous|this|current) week\b/.test(text)) {
    const monday = (today.getUTCDay()+6)%7, prev = /\b(?:last|previous) week\b/.test(text);
    return checked(offsetDays(today,-monday-(prev?7:0)),prev?offsetDays(today,-monday-1):asOf,prev?"last week":"this week");
  }
  if (/\b(?:yesterday|today)\b/.test(text)) {
    const yesterday = /\byesterday\b/.test(text);
    const date = yesterday ? offsetDays(today,-1) : asOf;
    return checked(date,date,yesterday?"yesterday":"today");
  }
  if (/\b(?:last year|all time|ever|lifetime)\b/.test(text)) return {clarification:coverage};
  if (/\b(?:since|until|during|between|before|after|through|in|from|on|for)\b(?! the last six months)|\b(?:tomorrow|weekends?|quarter|q[1-4]|months?|years?|days?|weeks?|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{4})\b|\d\/\d/.test(text.replace(/\b(?:in (?:a |the )?(?:table|chart|list)|on (?:my |the )?(?:loan|account)|for (?:my |the )?loan|for me|in my account|in (?:the )?ledger)\b/g,"")))
    return {clarification:specificDate};
  return {start:cutoff,end:asOf,label:"in the last six months"};
}

export function paymentFilters(question: string, asOf:string): Filter | {clarification:string} {
  const words = question.toLowerCase();
  const period = dateWindow(words,asOf);
  if ("clarification" in period) return period;
  const terms = [
    ["failed",/\b(?:fail\w*|missed|declined|unsuccessful)\b/],
    ["posted",/\b(?:posted|successful(?:ly)?|succeeded|completed|cleared|paid|went through)\b/],
    ["pending",/\b(?:pending|processing)\b/],
    ["reversed",/\brevers(?:ed|als?)\b/],
    ["refunded",/\brefund(?:ed|s)?\b/],
  ] as const;
  const statuses = terms.filter(([,pattern])=>pattern.test(words)).map(([status])=>status);
  if (/\b(?:didn['’]t|did not) go through\b/.test(words)) statuses.push("posted");
  const exclude = /\b(?:not|except|excluding|exclude|without|weren['’]t|didn['’]t|did not) (?:the )?(?:fail\w*|miss\w*|declin\w*|post\w*|succe\w*|complet\w*|clear\w*|paid|go through|pending|processing|revers\w*|refund\w*)\b/.test(words);
  if (exclude && statuses.length > 1) return {clarification:"Which payment status should I include? For example, failed or posted payments."};
  return {...period,statuses,exclude};
}
