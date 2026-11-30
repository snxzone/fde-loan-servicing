import { randomUUID } from "node:crypto";
import { businessDate, type Enterprise } from "./enterprise.ts";
import { quoteInput, spokenMoney } from "./amount.ts";
import { money } from "./finance.ts";
import {
  answerAccountReads,
  askPrepaymentAmount,
  quoteDetailReply,
  readNames,
} from "./account-answers.ts";
import { isAccountRead, type ReadKind, type ReadRequest } from "./query-plan.ts";
import { interpret } from "./intent.ts";
import { disputeTarget } from "./payment-reference.ts";
import { readbackScript, type PaymentDetails } from "./readback.ts";
import { timed, type Store } from "./store.ts";
import { interactionSummary } from "./crm.ts";
import { caseChoices, caseMatches, caseSelection, escalationPreview, escalationReceipt, escalationWords, prepareEscalation, type CaseRecord } from "./escalation.ts";
import type { Result } from "../shared/answer.ts";

export type { Result } from "../shared/answer.ts";
const result = (
  title: string,
  text: string,
  sources: string[] = [],
  speech?: string,
): Result => ({ title, text, sources, speech });
export const fail = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });

function oncePerTurn<T>(read: () => Promise<T>) {
  let snapshot: Promise<T> | undefined;
  return () => (snapshot ??= read());
}

function paymentSummary(details: PaymentDetails) {
  return `${details.payment} · ${details.description} · ${money(details.amount)} · ledger status ${details.status}.`;
}

// Existing conversations only recorded the rendered answer and the original words.
function previousReads(turn?: { reads?: ReadRequest[]; answer?: Result; question: string }): ReadRequest[] {
  if (!turn?.answer) return [];
  if (turn.reads) return turn.reads;
  const legacyTopics: Record<string, ReadKind> = {
    "Your instalment": "emi", "Your loan options": "loan_options", "Payment history": "payments", "Loan balance": "balance",
    "Interest rate": "rate", "Prepayment estimate": "quote", "Your estimate": "quote",
    "How prepayment works": "prepayment_info", "Servicing policies": "policy",
  };
  return (turn.answer.parts ?? [turn.answer]).flatMap(part => {
    const kind = legacyTopics[part.title];
    return kind ? [{ kind, question: turn.question }] : [];
  });
}

function disputePreview(
  details: PaymentDetails & { policy: string },
  reason: string,
  action: string,
): Result {
  return {
    ...result(
      "Review your dispute",
      `${paymentSummary(details)} ${reason}. Confirm to open a servicing case.`,
      [details.payment, details.policy],
    ),
    action,
    readback: readbackScript(details),
  };
}

export function servicing(db: Store, enterprise: Enterprise, apiKey?: string) {
  const policyBodies = new Map<string, { version: string; fee_bps: number }>();
  async function getSession(id: string) {
    const row = (
      await db.query(
        `SELECT c.*, CASE WHEN c.escalation IS NOT NULL THEN (c.escalation->>'token')::uuid WHEN p.state IN ('confirmed','accepted') OR
         (p.state='pending' AND (p.displayed_at IS NOT NULL OR p.readback_at IS NOT NULL))
         THEN p.id END AS reviewed_action FROM conversation c
       LEFT JOIN pending p ON p.id=c.action AND p.conversation=c.id WHERE c.id=$1`,
        [id],
      )
    ).rows[0];
    if (!row) throw fail(401, "Choose a demo borrower.");
    return row;
  }
  async function existingCase(
    borrower: string,
    action: string,
    id: string,
  ): Promise<Result> {
    const receipt = await enterprise.call(
      "cases",
      { borrower, key: action },
      id,
    );
    const subject =
      receipt.product === "card" ? "card dispute" : "loan payment dispute";
    const speech =
      "You’ve already confirmed the " +
      subject +
      ". Your case is " +
      receipt.status.toLowerCase() +
      ". Is there anything else I can help with?";
    return {
      ...result(
        "Already confirmed",
        "You’ve already confirmed the dispute for " +
          receipt.payment +
          ". Your case is " +
          receipt.status.toLowerCase() +
          ". Is there anything else I can help with?",
        [receipt.payment],
        speech,
      ),
      receipt: receipt.id,
    };
  }
  async function confirm(
    id: string,
    action: string,
    request?: {
      channel: "voice" | "text";
      target: ReturnType<typeof disputeTarget>;
      namesAction: boolean;
      revision: number;
      reviewAtOnset?: string | null;
      signal?: AbortSignal;
    },
  ): Promise<Result> {
    const spoken = request?.channel === "voice";
    const target = request?.target;
    const session = await getSession(id);
    const escalation = session.escalation;
    const reviewedInContext = (legacyTitle: string, source?: string) => {
      const turn = session.last_turn;
      if (!turn) return false;
      if ("confirmationTarget" in turn) return turn.confirmationTarget === action;
      return turn.answer?.title === legacyTitle && (!source || turn.answer.sources?.includes(source));
    };
    if (escalation) {
      if (action !== escalation.token || !["review","done"].includes(escalation.phase))
        throw fail(409, "Review the current escalation before confirming.");
      if (spoken && escalation.phase === "review" && request?.reviewAtOnset !== action)
        return result("Review escalation first", "Please review the case selected for escalation and then say I confirm.");
      if (escalation.phase === "done")
        return escalationReceipt(await enterprise.call("cases", {borrower: session.borrower, id: escalation.caseId}, id));
      if (request && !request.namesAction && !reviewedInContext("Review escalation"))
        return result("Which action?", "Were you referring to the earlier escalation? Ask me to review that case again, or say “I confirm the escalation” to send it to a supervisor.");
      request?.signal?.throwIfAborted();
      try {
        const receipt = await enterprise.call("cases/escalate", {}, id, {
          borrower: session.borrower, conversation: id, token: action, channel: spoken ? "Voice" : "Text",
          ...(request && {revision: String(request.revision)}),
        });
        return escalationReceipt(receipt, receipt.changed);
      } catch (error) {
        if ((error as {statusCode?: number}).statusCode === 409) throw fail(409, "The escalation review changed. Check the current case first.");
        // If the write committed before the reply was lost, report the actual case state.
        const receipt = await enterprise.call("cases", {borrower: session.borrower, id: escalation.caseId}, id).catch(() => null);
        if (receipt?.status === "Escalated") return escalationReceipt(receipt);
        return { ...result("Escalation unverified", "I couldn’t verify the escalation. You can retry the same confirmation or ask for the case status."), action, actionKind: "escalation" };
      }
    }
    const pending = (
      await db.query(
        `SELECT c.borrower,p.reason,p.payment,p.state,p.reviewed,p.readback_at,p.displayed_at FROM pending p
         JOIN conversation c ON c.id=p.conversation AND c.action=p.id
         WHERE p.id=$1 AND c.id=$2 AND c.escalation IS NULL`,
        [action, id],
      )
    ).rows[0];
    if (!pending)
      throw fail(409, "Review the current dispute before confirming.");
    const { borrower, reason, payment, reviewed } = pending;
    if (!["pending", "confirmed", "accepted"].includes(pending.state)) {
      if (!request)
        throw fail(409, "Review the current dispute before confirming.");
      if (pending.state === "changed")
        return result(
          "Payment details changed",
          "Ask me to review " +
            payment +
            " again so you can confirm the current details.",
        );
      return result(
        "Dispute cancelled",
        "That request was cancelled. Tell me which payment to review if you’d like to start again.",
      );
    }
    if (
      target &&
      (target.ambiguous ||
        (target.reference && target.reference !== payment) ||
        (target.product &&
          target.product !==
            (reviewed?.product ??
              (payment.startsWith("CARD-") ? "card" : "loan"))))
    )
      return result(
        "Check the payment",
        "The selected payment is " +
          payment +
          ". Tell me which payment you want to review.",
      );
    if (pending.state === "accepted") return existingCase(borrower, action, id);
    if (pending.state === "pending" && request && !request.namesAction && !reviewedInContext("Review your dispute", payment))
      return result("Which action?", "What would you like to confirm? If you mean the earlier dispute for " + payment + ", ask me to review that payment again.");
    if (
      spoken &&
      pending.state === "pending" &&
      ((request.reviewAtOnset !== undefined &&
        request.reviewAtOnset !== action) ||
        (!pending.displayed_at && !pending.readback_at))
    )
      return result(
        "Review required",
        "Please review the payment details in chat or listen to the read-back. Then tell me if you want to open the case.",
      );
    if (!reviewed && pending.state === "pending")
      throw fail(409, "Review the current payment details again.");
    if (!reviewed) return existingCase(borrower, action, id);
    const product = reviewed.product;
    if (pending.state === "pending") {
      const params = { borrower, product, date: businessDate };
      const [payments, rule] = await Promise.all([
        enterprise.call("payments", params, id),
        enterprise.call("policy", params, id),
      ]);
      const current = payments.find((p: { id: string }) => p.id === payment);
      request?.signal?.throwIfAborted();
      if (
        !current ||
        current.amount !== reviewed.amount ||
        current.status !== reviewed.status ||
        current.description !== reviewed.description ||
        rule.version !== reviewed.policy
      ) {
        await db.query(
          "UPDATE pending SET state='changed' WHERE id=$1 AND state='pending'",
          [action],
        );
        if (spoken)
          return {
            ...result(
              "Payment details changed",
              "The payment or policy changed since your review. Ask me to review " +
                payment +
                " again before you confirm.",
            ),
            reviewCleared: true,
          };
        throw fail(
          409,
          "The payment or policy changed. Review the dispute again.",
        );
      }
      const allowed = await db.query(
        `UPDATE pending p SET state=CASE WHEN state='pending' THEN 'confirmed' ELSE state END
        FROM conversation c WHERE p.id=$1 AND p.conversation=c.id AND c.id=$2 AND c.action=p.id
        AND c.escalation IS NULL AND p.state IN ('pending','confirmed','accepted')
        AND (NOT $3::boolean OR p.state<>'pending' OR p.displayed_at IS NOT NULL OR p.readback_at IS NOT NULL)
        AND ($4::integer IS NULL OR c.revision=$4 OR p.state<>'pending')
        RETURNING p.id`,
        [action, id, spoken, request?.revision ?? null],
      );
      if (!allowed.rowCount)
        throw fail(409, "Review the current dispute before confirming.");
    }
    let receipt;
    try {
      receipt = await enterprise.call("cases", {}, id, {
        borrower,
        reason,
        payment,
        product,
        key: action,
        channel: spoken ? "Voice" : "Text",
      });
    } catch {
      try {
        receipt = await enterprise.call("cases", { borrower, key: action }, id);
      } catch {
        return {
          ...result(
            "Confirmation pending",
            "Your confirmed request is saved. Retry confirmation to recover its receipt.",
          ),
          action,
        };
      }
    }
    const accepted = await db.query(
      `WITH first_receipt AS (
         UPDATE pending SET state='accepted' WHERE id=$3 AND conversation=$1 AND state='confirmed' RETURNING id
       ), remember AS (
         UPDATE conversation SET last_case=$2 WHERE id=$1 AND action IN (SELECT id FROM first_receipt)
       ) SELECT id FROM first_receipt`,
      [id, receipt.id, action],
    );
    if (!accepted.rowCount) return existingCase(borrower, action, id);
    return {
      ...result(
        "Dispute received",
        "Case " +
          receipt.id +
          " is open for " +
          payment +
          ". Servicing will review it. Your case number is " + receipt.case_number + ".",
        [payment],
        "Your dispute for payment " +
          payment +
          " is open. The case reference is in the chat.",
      ),
      receipt: receipt.id,
    };
  }
  async function turn(
    id: string,
    text: string,
    channel: "text" | "voice" = "text",
    signal?: AbortSignal,
    reviewAtOnset?: string | null,
  ): Promise<Result> {
    signal?.throwIfAborted();
    const s = (
      await db.query(
        "UPDATE conversation SET revision=revision+1 WHERE id=$1 RETURNING *",
        [id],
      )
    ).rows[0];
    if (!s) throw fail(401, "Choose a demo borrower.");
    // Earlier builds stored quotes without recording whether the borrower supplied the amount.
    const { borrowerAmountVerified, ...historical } = s.last_quote ?? {};
    const savedQuote: Result | undefined =
      historical.amount > 0 &&
      (borrowerAmountVerified === true ||
        (s.last_turn?.answer?.amount === historical.amount &&
          quoteInput(s.last_turn.question).amount === historical.amount))
        ? (historical as Result)
        : undefined;
    const quoteActive = s.last_turn?.quoteFollowupRevision === s.revision - 1;
    const priorReads = previousReads(s.last_turn);
    const previousTitle = s.last_turn?.answer?.title;
    const focus = s.last_turn?.confirmationTarget;
    const discussingDispute = focus === undefined ? previousTitle === "Review your dispute" : !!s.action && focus === s.action;
    const discussingEscalation = ["choose", "review"].includes(s.escalation?.phase) &&
      (s.escalation.phase === "review" && focus !== undefined ? focus === s.escalation.token :
       ["Choose a dispute", "Review escalation", "Escalation review"].includes(previousTitle));
    const {
      intent: routedIntent,
      amount,
      reads: plannedReads,
    } = await interpret(
      text,
      {
        borrower: s.borrower,
        active: quoteActive,
        previousReads: priorReads,
        escalationActive: discussingEscalation,
        previousAmount: savedQuote?.amount,
        policyActive: s.last_turn?.answer?.title === "Servicing policies" ||
          s.last_turn?.answer?.parts?.at(-1)?.title === "Servicing policies",
      },
      apiKey,
      channel === "voice",
    );
    const caseInFocus = discussingDispute || discussingEscalation || Boolean(s.last_turn?.answer?.receipt) ||
      ["Case status", "Awaiting confirmation", "Confirmation pending"].includes(previousTitle);
    const statusChoice = previousTitle === "Which case status?" ? caseSelection(text) : undefined;
    const intent = statusChoice && (statusChoice.number || statusChoice.uuid) && ["help", "status", "quote"].includes(routedIntent) ? "status"
      : routedIntent === "read_followup" && caseInFocus
      ? (/\bstatus\b/i.test(text) ? "status" : "repeat_answer") : routedIntent;
    signal?.throwIfAborted();
    const params = { borrower: s.borrower, date: businessDate };
    const read = (path: string, extra: Record<string, string> = {}) =>
      enterprise.call(path, { ...params, ...extra }, id);
    const pendingReview = async () => {
      const pending = (
        await db.query(
          "SELECT id, payment, reason, reviewed FROM pending WHERE id=$1 AND conversation=$2 AND state='pending'",
          [s.action, id],
        )
      ).rows[0];
      return pending?.reviewed
        ? disputePreview(
            { ...pending.reviewed, payment: pending.payment },
            pending.reason,
            pending.id,
          )
        : undefined;
    };
    const currentAction = async () =>
      (
        await db.query(
          "SELECT state,payment,reviewed FROM pending WHERE conversation=$1 AND id=$2",
          [id, s.action],
        )
      ).rows[0];
    const finish = async (
      value: Result,
      {
        remember = true,
        reads,
        quoteToSave,
        confirmationTarget = value.action ?? null,
        acceptsAmount = intent === "quote" ||
          intent === "prepayment_info" ||
          (quoteActive && !remember),
      }: {
        remember?: boolean;
        reads?: ReadRequest[];
        quoteToSave?: Result;
        confirmationTarget?: string | null;
        acceptsAmount?: boolean;
      } = {},
    ) => {
      signal?.throwIfAborted();
      const { action, actionKind, readback, reviewCleared, ...answer } = value;
      const lastTurn = remember ? { question: text, answer, reads } : s.last_turn;
      // A different topic, including a dispute turn that exits early, ends bare-amount replies.
      const nextTurn = lastTurn && {
        ...lastTurn,
        confirmationTarget,
        quoteFollowupRevision: acceptsAmount ? s.revision : undefined,
      };
      const provenQuote =
        quoteToSave ?? (!borrowerAmountVerified && savedQuote);
      const saved = await db.query(
        `WITH saved AS (
           UPDATE conversation SET last_turn=COALESCE($3,last_turn),last_quote=COALESCE($4,last_quote)
           WHERE id=$1 AND revision=$2 RETURNING id,borrower,revision
         ), activity AS (
           INSERT INTO crm_interaction(id,borrower,channel,summary)
           SELECT 'turn:' || id || ':' || revision,borrower,$5,$6 FROM saved WHERE $6::text IS NOT NULL
           ON CONFLICT DO NOTHING
         ) SELECT id FROM saved`,
        [
          id,
          s.revision,
          nextTurn,
          provenQuote ? { ...provenQuote, borrowerAmountVerified: true } : null,
          channel === "voice" ? "Voice" : "Text", remember ? interactionSummary(value) : null,
        ],
      );
      if (!saved.rowCount && !value.receipt)
        throw fail(409, "A newer turn replaced this lookup.");
      return value;
    };
    const askAmount = () =>
      finish(askPrepaymentAmount(text), { acceptsAmount: true });
    if (intent === "other_borrower")
      return finish({ ...result("Your signed-in profile", "I can only look up the loan on your signed-in profile. Would you like to see your own loan details?"), conversational: true }, { remember: false });
    if (intent === "acknowledge") {
      const previous = s.last_turn?.answer as Result | undefined;
      const parts = previous?.parts ?? (previous ? [previous] : []);
      let reply = result("Okay", "Okay. What else would you like to know?");
      if (quoteActive && parts.some(part => part.title === "Prepayment amount"))
        reply = askPrepaymentAmount(text);
      else if (discussingEscalation && s.escalation.phase === "review")
        reply = result("Escalation review", "Whenever you’re ready, say “I confirm” to send the case to a supervisor.");
      else if (discussingEscalation && s.escalation.phase === "choose")
        reply = result("Choose a dispute", "Which of those disputes would you like to escalate?");
      else if (discussingDispute && (await currentAction())?.state === "pending")
        reply = result("How to confirm", "Take your time. When you’re ready to open this case, say “I confirm”.");
      else if (previous?.title === "Already confirmed")
        reply = result("What else can I help with?", "Of course. What would you like to check?");
      const acknowledgedReview = reply.title === "How to confirm" ? s.action : reply.title === "Escalation review" ? s.escalation.token : null;
      return finish({ ...reply, conversational: true }, { remember: false, confirmationTarget: acknowledgedReview });
    }
    if (!quoteActive && !discussingDispute && !discussingEscalation &&
        (intent === "done" || (intent === "hold" && /^(?:no|wait|hold on|hang on|give me a (?:moment|second))[.! ]*$/i.test(text.trim())))) {
      const reply = intent === "done" || /^no\b/i.test(text.trim())
        ? result("You’re welcome", "Of course. I’m here if you need anything else.")
        : result("Take your time", "Take your time. I’m here when you’re ready.");
      return finish({ ...reply, conversational: true }, { remember: false });
    }
    let followupRead: ReadRequest | undefined;
    if (intent === "read_followup") {
      const prior = priorReads[0];
      if (priorReads.length !== 1) {
        const topics = [...new Set(priorReads.map(r => readNames[r.kind]))];
        const which = topics.length > 1 ? new Intl.ListFormat("en", {type:"disjunction"}).format(topics) : "your EMI, a payment or a servicing case";
        return finish(result("Which details?", "Do you mean " + which + "?"), {remember:false});
      }
      if (prior.kind === "quote" && s.last_turn?.answer)
        return finish(s.last_turn.answer, { remember:false });
      const focus = /\bstatus\b/i.test(text) ? "status" : "details";
      followupRead = prior.kind === "emi" ? {kind:"emi",question:text,focus:[focus]} : prior;
    }
    if (intent === "reason_followup") {
      const kinds = [...new Set(priorReads.map(read => read.kind))];
      const prior = priorReads[0];
      if (priorReads.length === 1 && (prior.kind === "emi" || prior.kind === "payments")) {
        // Keep the payment selection (latest, failed, or the full list) from the original question.
        followupRead = { ...prior, reasonFollowup: true, focus: [...new Set([...(prior.focus ?? []), "reason" as const])] };
      } else {
        const labels = kinds.map(kind => readNames[kind]);
        let prompt = "Which change would you like me to explain?";
        if (labels.length > 1)
          prompt = "Which part would you like me to explain, " + new Intl.ListFormat("en", { type: "disjunction" }).format(labels) + "?";
        else if (kinds[0] === "quote" || kinds[0] === "prepayment_info")
          prompt = "Do you mean how the interest saving is calculated, or how the prepayment fee works?";
        else if (labels.length)
          prompt = "What would you like me to explain about " + labels[0] + "?";
        return finish({ ...result("Which part?", prompt), conversational: true }, { remember: false });
      }
    }
    if (intent === "escalate") {
      if (/\b(?:how (?:do|can|would)|what (?:is|does)|policy|explain|what happens|can i escalate)\b/i.test(text))
        return finish(result("How escalation works", "You can ask me to escalate a filed dispute. I’ll identify the case, then ask you to confirm before sending it to a servicing supervisor."));
      const current = s.action ? await currentAction() : undefined;
      return finish(await prepareEscalation(db, enterprise, s, text, current?.state === "pending" ? current.payment : undefined, signal));
    }
    if (intent === "confirm" && (s.escalation || escalationWords.test(text))) {
      if (!s.escalation?.token)
        return result("No escalation to confirm", "There’s no selected case to escalate. Give me a case number or ask me to find your filed dispute.");
      if (!escalationWords.test(text) && /\b(?:dispute|case|payment|submit|file|open|card|pay-\d+)\b/i.test(text))
        return result("Check the action", "You’re reviewing an escalation of an existing case. To send that case to a supervisor, say “I confirm the escalation”.");
      const outcome = await confirm(id, s.escalation.token, {channel, reviewAtOnset, target: disputeTarget(text), namesAction: escalationWords.test(text), revision: s.revision, signal});
      return finish(outcome);
    }
    if (intent === "cancel" && !s.escalation && escalationWords.test(text))
      return finish(result("No escalation pending", "There’s no escalation request to cancel."));
    if (intent === "cancel" && s.escalation) {
      if (s.escalation.phase === "done") return finish(result("Escalation status", "That request is already complete. Ask for the case status to check its outcome."));
      const cancelled = await db.query(
        `UPDATE conversation SET escalation='{"phase":"cancelled"}' WHERE id=$1 AND revision=$2 AND escalation->>'phase' IN ('choose','review','cancelled')`, [id,s.revision]);
      if (!cancelled.rowCount) throw fail(409,"The case changed. Please check its status.");
      return finish({ ...result("Escalation cancelled", "I’ve cancelled the escalation request. The existing dispute is still on file."), reviewCleared:true });
    }
    if (s.escalation && (discussingEscalation || escalationWords.test(text) || !quoteActive) && ["hold","confirm_help","confirm_status"].includes(intent)) {
      if (s.escalation.phase === "done") return finish(escalationReceipt(await read("cases", {id:s.escalation.caseId})));
      return finish(result("Escalation review", s.escalation.phase === "review"
        ? "I’m waiting for your explicit confirmation. Say I confirm to escalate the selected case, or say cancel."
        : "There’s no escalation ready for confirmation. Tell me which filed case you mean."), {confirmationTarget: s.escalation.token});
    }
    if (
      quoteActive &&
      savedQuote &&
      !plannedReads?.length &&
      ["quote", "prepayment_info", "help"].includes(intent)
    ) {
      const detail = quoteDetailReply(text, savedQuote);
      if (detail) return finish(detail, { acceptsAmount: true });
    }
    if (
      quoteActive &&
      ["cancel", "hold", "done", "confirm_help"].includes(intent) &&
      !/\b(?:dispute|case|confirm(?:ation)?)\b/i.test(text)
    ) {
      if (intent === "confirm_help") return askAmount();
      return finish(
        result(
          "Prepayment estimate paused",
          "We can come back to the estimate whenever you have an amount in mind.",
        ),
        { acceptsAmount: intent === "hold" },
      );
    }
    if (intent === "recall_question") {
      const question = s.last_turn?.question;
      return finish(
        result(
          "Your last question",
          question
            ? `You asked, “${question}”`
            : "I haven’t heard a question from you in this chat yet.",
        ),
        { remember: false },
      );
    }
    if (intent === "repeat_answer") {
      const previous = s.last_turn?.answer;
      if (s.escalation?.phase === "review" && previous?.title === "Review escalation") {
        const record = await read("cases", {id: s.escalation.caseId});
        return finish(record.status === "Open" ? escalationPreview(record, s.escalation.token) : escalationReceipt(record), {remember: false});
      }
      if (previous?.amount !== undefined && !savedQuote) return askAmount();
      if (
        (previous?.title === "Review your dispute" ||
          previous?.title === "Dispute received") &&
        (await currentAction())?.state === "accepted"
      )
        return existingCase(s.borrower, s.action, id);
      if (previous?.title === "Review your dispute") {
        const pending = await pendingReview();
        if (pending)
          return finish(channel === "voice" ? pending : previous,
            {remember:false, acceptsAmount:false, confirmationTarget:pending.action});
      }
      return finish(
        previous?.title === "Review your dispute"
          ? {
              ...previous,
              speech:
                "The payment details are in chat. You can ask me to read the payment details again.",
            }
          : (previous ??
              result(
                "Previous answer",
                "I haven’t answered a question in this chat yet.",
              )),
        {
          remember: false,
          acceptsAmount: quoteActive || previous?.amount !== undefined,
        },
      );
    }
    if (intent === "readback") {
      const preview = await pendingReview();
      if (!preview) {
        const current = await currentAction();
        if (current?.state === "accepted" && current.reviewed) {
          const details = { ...current.reviewed, payment: current.payment };
          return {
            ...result(
              "Payment on your filed dispute",
              paymentSummary(details) + " You’ve already filed this dispute.",
              [current.payment, details.policy],
            ),
            filedAction: s.action,
            readback: readbackScript(details),
            reviewCleared: true,
          };
        }
      }
      return finish(
        preview ??
          result("Review required", "Select a payment for review first."),
        { remember: false, acceptsAmount: false },
      );
    }
    if (["confirm_help", "confirm_status", "hold"].includes(intent)) {
      const current = await currentAction();
      if (
        current?.state === "accepted" &&
        s.last_turn?.answer?.title === "Already confirmed"
      ) {
        if (/^no[.! ]*$/i.test(text.trim()))
          return result(
            "You’re welcome",
            "You’re welcome. You can come back here for the case status any time.",
          );
      }
      if (current?.state === "accepted")
        return existingCase(s.borrower, s.action, id);
      if (current?.state === "confirmed")
        return result(
          "Confirmation pending",
          "I have your confirmation. I’m still waiting for the case reference. You can ask me to check it again.",
        );
      if (current?.state === "pending") {
        const inReview = (value: Result) => finish(value, {remember:false, confirmationTarget:s.action});
        if (intent === "hold")
          return inReview(result(
            "Take your time",
            "Your dispute for " +
              current.payment +
              " is still a draft. You can ask me to read the details again.",
          ));
        if (intent === "confirm_status")
          return inReview(result(
            "Awaiting confirmation",
            "Your dispute for " +
              current.payment +
              " is ready for review. I’m waiting for your confirmation to open the case.",
          ));
        return inReview(result(
          "How to confirm",
          "Once you’ve reviewed the payment details on screen or heard them aloud, say “I confirm” to open the case.",
          [],
          "Once you’ve reviewed the payment details on screen or heard them aloud, you can confirm by voice.",
        ));
      }
      return result(
        "No dispute to confirm",
        "There’s no dispute waiting for confirmation. Which payment would you like to review?",
      );
    }
    if (intent === "confirm") {
      if (!s.action)
        return result(
          "No dispute to confirm",
          "There’s no dispute waiting for confirmation. Which payment would you like to review?",
        );
      const target = disputeTarget(text);
      const outcome = await confirm(id, s.action, {
        channel,
        target,
        namesAction: Boolean(target.reference || /\b(?:case|dispute)\b/i.test(text)),
        revision: s.revision,
        reviewAtOnset,
        signal,
      });
      if (
        outcome.title === "Already confirmed" &&
        s.last_turn?.answer?.title === "Already confirmed" &&
        s.last_turn.answer.receipt === outcome.receipt
      ) {
        outcome.text =
          "It’s already confirmed. You can ask for the case reference any time. Is there anything else you’d like to check?";
        outcome.speech = outcome.text;
      }
      // A newer question may supersede the reply after the confirmation has committed.
      if (outcome.receipt)
        await db.query(
          "UPDATE conversation SET last_turn=$3 WHERE id=$1 AND revision=$2",
          [id, s.revision, { question: text, answer: outcome }],
        );
      return outcome;
    }
    if (intent === "done") {
      const current = await currentAction();
      return finish(result(
        "You’re welcome",
        current?.state === "pending"
          ? "We can leave the dispute as a draft. You can come back to it in this chat."
          : current?.state === "accepted"
            ? "You’re welcome. You can ask for your case status here any time."
            : "You’re welcome. I’m here if you need anything else.",
      ));
    }
    if (intent === "cancel") {
      const change = await db.query(
        "UPDATE pending SET state='cancelled' WHERE id=$1 AND conversation=$2 AND state='pending' RETURNING id",
        [s.action, id],
      );
      if (!change.rowCount && (await currentAction())?.state === "accepted")
        return existingCase(s.borrower, s.action, id);
      return result(
        "Dispute request",
        change.rowCount
          ? "Cancelled before submission."
          : "There is no unconfirmed request to cancel.",
      );
    }
    if (intent === "repeat")
      return savedQuote
        ? finish(savedQuote, { remember: false, acceptsAmount: true })
        : askAmount();
    const requests = followupRead ? [followupRead] :
      plannedReads ??
      (isAccountRead(intent) ? [{ kind: intent, question: text }] : []);
    if (requests.length) {
      // Share only the current turn's checked-out facts, including in-flight reads.
      const loan = () => read("loans");
      const policy = async () => {
        const rule = await read("policy", { product: "loan" });
        const key = "demo:loan:" + rule.version;
        const hit = policyBodies.get(key);
        const body = await timed(
          hit ? "policy.cache.hit" : "policy.cache.miss",
          async () =>
            hit ?? read("policy", { product: "loan", version: rule.version }),
        );
        policyBodies.set(key, body);
        return body;
      };
      const payments = () => read("payments", { product: "loan" });
      const quoted = requests.some(
        (r) => r.kind === "quote" || r.kind === "prepayment_info",
      );
      const { reply, savedQuote: newQuote, acceptsPrepaymentAmount } = await answerAccountReads(
        requests,
        amount,
        {
          loan: oncePerTurn(loan),
          policy: oncePerTurn(policy),
          payments: oncePerTurn(payments),
          policyKnowledge: oncePerTurn(() => read("policy", { view: "knowledge" })),
          contact: oncePerTurn(() => read("crm")),
          history: oncePerTurn(() => read("crm", {view: "history"})),
        },
      );
      return finish(reply, { reads: requests, quoteToSave: newQuote, acceptsAmount: quoted || acceptsPrepaymentAmount });
    }
    if (intent === "card" || intent === "dispute") {
      if (s.escalation)
        await db.query("UPDATE conversation SET escalation=NULL WHERE id=$1 AND revision=$2", [id,s.revision]);
      const target = disputeTarget(text);
      const product = target.product ?? (intent === "card" ? "card" : "loan");
      const previous = s.action ? await currentAction() : undefined;
      const clearDraft = async () => {
        await db.query(
          `UPDATE pending p SET state='cancelled' FROM conversation c WHERE p.id=$1 AND p.conversation=c.id
           AND c.id=$2 AND c.revision=$3 AND p.state='pending'`,
          [s.action, id, s.revision],
        );
      };
      if (target.ambiguous) {
        if (previous?.state === "pending") await clearDraft();
        return finish({
          ...result(
            "Which payment?",
            "I heard more than one payment. Please tell me the one reference you’d like to review.",
          ),
          reviewCleared: true,
        });
      }
      const sameSelection =
        previous?.reviewed?.product === product &&
        (!target.reference || previous?.payment === target.reference);
      if (previous?.state === "pending" && !sameSelection) await clearDraft();
      const [payments, rule] = await Promise.all([
        read("payments", { product }),
        read("policy", { product }),
      ]);
      signal?.throwIfAborted();
      const rows = payments.filter(
        (p: { status: string }) =>
          p.status === (product === "loan" ? "failed" : "posted"),
      );
      const selected = target.reference;
      const record = selected
        ? rows.find((p: { id: string }) => p.id === selected)
        : rows.length === 1
          ? rows[0]
          : null;
      if (!record) {
        if (sameSelection && previous.state === "pending") await clearDraft();
        return finish({
          ...result(
            "Payment history",
            rows.length
              ? (selected && !record
                  ? "I couldn’t find " +
                    selected +
                    " among your eligible payments. "
                  : "") +
                  "Eligible records in the last six months: " +
                  rows
                    .map(
                      (p: { id: string; amount: number; status: string }) =>
                        p.id + " " + money(p.amount) + " " + p.status,
                    )
                    .join(", ") +
                  ". Specify the record to dispute."
              : "No eligible records in the last six months.",
            rows.map((p: { id: string }) => p.id),
            selected && !record
              ? "I couldn’t find " +
                  selected +
                  " among your eligible payments. Which payment did you mean?"
              : rows.length === 1
                ? spokenMoney(rows[0].amount) +
                  " " +
                  rows[0].status +
                  ". Reference " +
                  rows[0].id +
                  "."
                : undefined,
          ),
          reviewCleared: true,
        });
      }
      // Re-selecting the same payment in this chat can recover its existing case.
      const known = (
        await db.query(
          `SELECT id,state FROM pending WHERE conversation=$1 AND payment=$2 AND state IN ('confirmed','accepted')
         ORDER BY (state='accepted') DESC LIMIT 1`,
          [id, record.id],
        )
      ).rows[0];
      if (known) {
        const selected = await db.query(
          "UPDATE conversation SET action=$3 WHERE id=$1 AND revision=$2 RETURNING id",
          [id, s.revision, known.id],
        );
        if (!selected.rowCount)
          throw fail(409, "A newer request replaced this dispute.");
        if (known.state === "accepted")
          return existingCase(s.borrower, known.id, id);
        return result(
          "Confirmation pending",
          "I have your confirmation for " +
            record.id +
            ". Say “I confirm” again to recover the receipt.",
        );
      }
      const action = randomUUID();
      const reason =
        product === "card"
          ? "Cardholder disputes a posted charge"
          : "Borrower disputes a failed payment. Any bank debit still needs verification";
      const reviewed = {
        product,
        amount: record.amount,
        status: record.status,
        description: record.description,
        policy: rule.version,
      };
      if (sameSelection && previous.state === "pending") {
        if (
          previous.payment === record.id &&
          previous.reviewed.amount === record.amount &&
          previous.reviewed.status === record.status &&
          previous.reviewed.description === record.description &&
          previous.reviewed.policy === rule.version
        )
          return finish(
            disputePreview(
              { ...reviewed, payment: record.id },
              reason,
              s.action,
            ),
          );
        await clearDraft();
      }
      const saved = await db.query(
        `WITH active AS (UPDATE conversation SET action=$3 WHERE id=$1 AND revision=$2 RETURNING id)
        INSERT INTO pending(id,conversation,payment,reason,reviewed) SELECT $3,id,$4,$5,$6 FROM active RETURNING id`,
        [id, s.revision, action, record.id, reason, reviewed],
      );
      if (!saved.rowCount)
        throw fail(409, "A newer request replaced this dispute.");
      return finish(
        disputePreview({ ...reviewed, payment: record.id }, reason, action),
      );
    }
    if (intent === "status") {
      const ref = caseSelection(text);
      if (ref.ambiguous) return finish(result("Which case status?", "Give me one case number to check."));
      const namedCase = (record: CaseRecord) => finish({
        ...result("Case status", `Case ${record.case_number} for ${record.payment} is ${record.status}.`, ["Case " + record.case_number]),
        receipt: record.id,
      });
      const activeCase = (record: CaseRecord) => finish({
        ...result(
          "Case status", `${record.id} is ${record.status} for ${record.payment}.`, [record.payment],
          `Your dispute for payment ${record.payment} is ${record.status.toLowerCase()}. The case reference is in the chat.`,
        ),
        receipt: record.id,
      });
      const filtered = Boolean(ref.reference || ref.product);
      const lastStatus = previousTitle === "Case status" ? s.last_turn?.answer?.receipt : undefined;
      const caseId = ref.uuid ?? (!filtered && !ref.number && (lastStatus ?? s.escalation?.caseId));
      if (caseId || ref.number) {
        try {
          const record = await read("cases", caseId ? {id:caseId} : {number:String(ref.number)});
          if (!caseMatches(record, ref))
            return finish(result("Case status","I couldn’t verify a case matching those details on your profile."));
          // Keep the receipt format used for the active case and repeat status reads.
          if (ref.uuid || ref.number || s.escalation?.caseId) return namedCase(record);
          return activeCase(record);
        } catch (error) {
          if ((error as {statusCode?:number}).statusCode !== 404) throw error;
          return finish(result("Case status","I couldn’t find that case on your profile."));
        }
      }
      const current = s.action ? await currentAction() : undefined;
      const currentMatches = current && (!ref.reference || ref.reference === current.payment) &&
        (!ref.product || ref.product === current.reviewed?.product);
      if (currentMatches && current.state === "pending")
        return finish(
          result(
            "Awaiting confirmation",
            "The dispute for " +
              current.payment +
              " is still a draft. You can confirm once you’ve reviewed it.",
          ), {confirmationTarget: s.action},
        );
      if (filtered && !(currentMatches && current.state === "confirmed")) {
        const matches: Array<CaseRecord & {in_chat: boolean}> = await read("cases", {
          view:"list", conversation:id,
          ...(ref.product && {product:ref.product}),
          ...(ref.reference && {payment:ref.reference}),
        });
        const inChat = matches.filter(record => record.in_chat);
        const choices = inChat.length ? inChat : matches;
        if (!choices.length) return finish(result("Case status", "I couldn’t find a filed dispute matching those details on your profile."));
        if (choices.length === 1) return namedCase(choices[0]);
        const descriptions = caseChoices(choices);
        return finish(result("Which case status?", descriptions.join(". ") + ". Which case number would you like me to check?", descriptions));
      }
      if (
        !s.last_case &&
        current?.state !== "accepted" &&
        current?.state !== "confirmed"
      )
        return finish(
          result(
            "Case status",
            "No receipt is available in this conversation yet.",
          ),
        );
      let receipt;
      try {
        receipt = await read(
          "cases",
          current?.state === "accepted" || current?.state === "confirmed"
            ? { key: s.action }
            : { id: s.last_case },
        );
      } catch (error) {
        if (
          current?.state === "confirmed" &&
          (error as { statusCode?: number }).statusCode === 404
        )
          return result(
            "Confirmation pending",
            "I have your confirmation. The case reference is still pending.",
          );
        throw error;
      }
      return activeCase(receipt);
    }
    if (quoteInput(text).standalone)
      return finish(
        result(
          "Which calculation?",
          "What would you like me to check about that amount?",
        ),
      );
    if (/\b(?:my|this|our)\s+(?:(?:current|existing|home|personal|car)\s+)?loan\b/i.test(text))
      return finish(result(
        "Which loan detail?",
        "What would you like to check about your loan? I can look up the balance, monthly instalment or interest rate.",
      ));
    return finish(
      result(
        "How can I help?",
        /^(?:hi|hello|hey|help)[.!? ]*$/i.test(text.trim())
          ? "What would you like to check about your loan, payments or servicing policies?"
          : "I don’t have verified information to answer that. I can check your loan, recent payments or published servicing policies.",
      ),
    );
  }
  return { turn, confirm, getSession };
}
