import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { build } from "../server/app.ts";
const { app, engine } = await build();
const origin = await app.listen({ port: 0, host: "127.0.0.1" });
const browser = await chromium.launch({
  channel: process.env.CHROME_CHANNEL ?? "chrome",
});
try {
  const page = await browser.newPage();
  const errors = [];
  let apiRequests = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/")) apiRequests++;
  });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(origin);
  await page.getByRole("heading", { name: "How can I help, Asha?" }).waitFor();
  await page.getByRole("button", { name: "Prepay ₹50,000" }).click();
  await page.getByText(/estimated net saving ₹11,893.94/).waitFor();
  const estimate = page.getByRole("figure", { name: "Estimated remaining interest" });
  const widths = await estimate.locator(".bar-track > span").evaluateAll((bars) =>
    bars.map((bar) => bar.getBoundingClientRect().width),
  );
  assert.equal(widths.length, 2);
  assert.ok(Math.abs(widths[1] / widths[0] - 2653506 / 3892900) < 0.001, "Bars share a zero baseline");
  const beforeToggle = apiRequests;
  const tableButton = estimate.getByRole("button", { name: "Table", exact: true });
  await tableButton.focus();
  await page.keyboard.press("Enter");
  assert.equal(await tableButton.getAttribute("aria-pressed"), "true");
  assert.deepEqual(await estimate.getByRole("cell").allTextContents(), ["₹38,929.00", "₹26,535.06"]);
  await estimate.getByRole("button", { name: "Chart" }).click();
  await estimate.locator(".comparison-bars").waitFor();
  assert.equal(apiRequests, beforeToggle, "Changing view should use the same answer");
  await page.getByRole("button", { name: "Suggestions" }).click();
  const outsideViewport = await page.addStyleTag({ content: ".reply-text { transform: translateX(-200vw); }" });
  await page.getByRole("button", { name: "Dispute PAY-804" }).click();
  await page.getByRole("heading", { name: "Review your dispute" }).waitFor();
  const { id: signedConversation } = await page.evaluate(() => fetch("/api/session").then(r => r.json()));
  assert.equal((await engine.turn(signedConversation, "I confirm", "voice")).title, "Review required");
  const shown = page.waitForResponse(r => r.url().endsWith("/displayed") && r.status() === 204);
  await outsideViewport.evaluate(style => style.remove());
  await shown;
  await page.getByRole("button", { name: "Confirm dispute" }).click();
  await page.getByRole("heading", { name: "Dispute received" }).waitFor();
  await page.reload();
  await page.getByRole("heading", { name: "Dispute received" }).waitFor();
  await page.getByLabel("Your question").fill("case status");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByText(/is Open for PAY-804/).waitFor();
  async function send(prompt) {
    await page.getByLabel("Your question").fill(prompt);
    await page.getByRole("button", { name: "Send", exact: true }).click();
  }
  await send("Escalate my dispute");
  const review = page.locator("article").last();
  await review.getByRole("button", { name: "Confirm escalation" }).waitFor();
  const number = (await review.innerText()).match(/Case (\d+) for PAY-804/)[1];
  await page.reload();
  await page.getByRole("button", { name: "Confirm escalation" }).click();
  await page.locator("article").last().getByText(/Its status is Escalated/).waitFor();
  await send("I confirm");
  await page.locator("article").last().getByText(/already has case/i).waitFor();
  await send("Show my contact details");
  await page.locator("article").last().getByText(/asha@example\.test.*00000 04812.*Pune/).waitFor();
  await send("Show my interaction history");
  const timeline = page.locator("article").last().getByRole("table", { name: "Servicing interaction history" });
  await timeline.getByRole("row").filter({hasText: "Escalated case " + number}).waitFor();
  assert.equal(await timeline.getByRole("row").filter({hasText: "Escalated case " + number}).count(), 1);
  assert.match(await timeline.getByRole("row").filter({hasText: "Opened dispute case " + number}).innerText(), /Text/);
  await page.getByRole("button", { name: "View request trace" }).click();
  await page.locator("details").first().waitFor();
  await page
    .getByLabel("Open a saved fault run")
    .setInputFiles("docs/performance/faults.json");
  await page
    .locator("summary")
    .filter({ hasText: "case-ack-lost" })
    .first()
    .waitFor();
  await page.getByRole("button", { name: "Close request trace" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    "Mobile horizontal overflow",
  );
  await page.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      throw new DOMException("Denied", "NotAllowedError");
    };
  });
  await page.getByRole("button", { name: "Connect microphone" }).click();
  await page
    .getByRole("alert")
    .filter({ hasText: "Microphone permission was denied" })
    .waitFor();
  await page.getByLabel("Your question").fill("EMI");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByText(/went up by ₹278.56/).waitFor();
  await page.getByLabel("Your question").fill("My EMI increased this month. Why? And if I make a ₹50,000 prepayment today, how much interest would I save?");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const combined = page.locator("article").last();
  await combined.locator(".reply-text").filter({hasText:"₹12,393.94"}).waitFor();
  const paragraphs = await combined.locator(".reply-text").allTextContents();
  assert.equal(paragraphs.length,2);
  assert.match(paragraphs[0],/₹278.56.*10% to 12%/);
  assert.match(paragraphs[1],/₹12,393.94.*₹500.00.*₹11,893.94/);
  const monthly = combined.getByRole("table", { name: "Monthly instalment" });
  assert.deepEqual(await monthly.getByRole("cell").allTextContents(), ["₹13,843.48", "₹14,122.04"]);
  assert.equal(await combined.locator(".answer-part").first().getByRole("table").count(), 1);
  assert.equal(await combined.locator(".answer-part").nth(1).locator(".comparison-bars").count(), 1);
  await combined.locator(".sources summary").click();
  assert.match(await combined.locator(".sources").innerText(),/RATE-17[\s\S]+PP-03/);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByLabel("Your question").fill("Why did my EMI change? If I prepay ₹50,000 today, how much interest would I save?");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.locator("article").last().getByRole("figure", { name: "Estimated remaining interest" }).waitFor();
  await page.waitForFunction(() => {
    const pane = document.querySelector(".messages").getBoundingClientRect();
    const reply = [...document.querySelectorAll("article")].at(-1).getBoundingClientRect();
    return reply.height > pane.height && reply.top >= pane.top && reply.top < pane.top + 24;
  });
  await page.getByLabel("Your question").fill("Show my payment history");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const ledger = page.locator("article").last().getByRole("table", { name: "Loan payment history" });
  await ledger.getByRole("rowheader", { name: "PAY-804" }).waitFor();
  const row = ledger.getByRole("row").filter({ hasText: "PAY-804" });
  assert.match(await row.innerText(), /20 Nov 2026[\s\S]*failed[\s\S]*₹8,400\.00/i);
  assert.ok(await ledger.evaluate((table) => {
    const box = table.getBoundingClientRect();
    return box.left >= 0 && box.right <= innerWidth &&
      document.querySelector(".messages").scrollWidth <= innerWidth;
  }), "Ledger and chat fit a 320px viewport");
  await page.reload();
  await page.getByRole("table", { name: "Loan payment history" }).waitFor();
  await page.getByLabel("Your question").fill("Prepayment");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await page.locator("article").last().getByText(/How much would you like to prepay/).waitFor();
  assert.equal(await page.locator("article").last().locator("table, figure").count(), 0);
  assert.deepEqual(errors, []);

  const tabs = await browser.newContext();
  const olderTab = await tabs.newPage();
  await olderTab.goto(origin);
  const [sessionResponse] = await Promise.all([
    olderTab.waitForResponse(
      (response) => response.url().endsWith("/api/demo/session") && response.ok(),
    ),
    olderTab.getByRole("button", { name: "New chat" }).click(),
  ]);
  const { id } = await sessionResponse.json();
  await olderTab.evaluate((sessionId) => {
    sessionStorage.setItem("servicing.chat", JSON.stringify({
      id: sessionId,
      items: [{
        prompt: "Why did my EMI change?",
        value: { title: "Your instalment", text: "Your EMI increased.", sources: [] },
      }],
    }));
  }, id);
  await olderTab.reload();
  await olderTab.getByLabel("Your question").fill("What was the last I asked?");
  await olderTab.getByRole("button", { name: "Send", exact: true }).click();
  await olderTab.getByText("You asked, “Why did my EMI change?”").waitFor();
  const otherTab = await tabs.newPage();
  await otherTab.goto(origin);
  await otherTab.getByLabel("Borrower").selectOption("dev");
  await otherTab.getByRole("heading", { name: "How can I help, Dev?" }).waitFor();
  await olderTab.getByLabel("Your question").fill("Show my contact details");
  await olderTab.getByRole("button", { name: "Send", exact: true }).click();
  await olderTab.getByRole("alert").filter({ hasText: "Refresh this tab" }).waitFor();
  assert.doesNotMatch(await olderTab.locator("article").allTextContents().then(rows => rows.join(" ")), /dev@example/i);
  await olderTab.reload();
  await olderTab.getByRole("heading", { name: "How can I help, Dev?" }).waitFor();
  await olderTab.getByLabel("Your question").fill("Show my contact details");
  await olderTab.getByRole("button", { name: "Send", exact: true }).click();
  await olderTab.locator("article").last().getByText(/dev@example/i).waitFor();

  // A caller can end setup while the browser is still obtaining the mic.
  let setupRequests = 0;
  olderTab.on("request", request => {
    if (request.url().endsWith("/api/voice/sessions") && request.method() === "POST") setupRequests++;
  });
  await olderTab.evaluate(() => {
    navigator.mediaDevices.getUserMedia = () => new Promise(resolve => {
      window.finishMicRequest = () => resolve({ getTracks: () => [{ stop() { window.releasedTestMic = true; } }] });
    });
  });
  await olderTab.getByRole("button", {name:"Connect microphone"}).click();
  await olderTab.waitForFunction(() => typeof window.finishMicRequest === "function");
  await olderTab.getByRole("button", {name:"Disconnect · Connecting"}).click();
  await olderTab.evaluate(() => window.finishMicRequest());
  await olderTab.waitForFunction(() => window.releasedTestMic === true);
  await olderTab.getByRole("button", {name:"Connect microphone"}).waitFor();
  assert.equal(setupRequests, 0);

  console.log(
    "Browser checks passed for CRM contacts, the dated timeline, reviewed escalation after reload, repeated confirmation, charts, mobile reading, disputes, traces and microphone denial.",
  );
} finally {
  await browser.close();
  await app.close();
}
