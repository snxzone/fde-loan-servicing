import React, { useId, useState } from "react";
import type { AnswerVisual, Comparison } from "../shared/answer.ts";
import { money } from "../server/finance.ts";

const ledgerDate = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});
const interactionTime = new Intl.DateTimeFormat("en-IN", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Kolkata",
});

function CompareValues({ data }: { data: Comparison }) {
  const heading = useId();
  const [view, setView] = useState(data.view);
  const maximum = Math.max(...data.points.map((point) => point.value));
  const format = data.unit === "paise" ? money : String;
  return (
    <figure className="answer-visual" aria-labelledby={heading}>
      <figcaption className="visual-heading">
        <span id={heading}>{data.title}</span>
        <span className="view-switch" role="group" aria-label={data.title + " view"}>
          {(["chart", "table"] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={view === option}
              onClick={() => setView(option)}
            >
              {option === "chart" ? "Chart" : "Table"}
            </button>
          ))}
        </span>
      </figcaption>
      {view === "chart" ? (
        <dl className="comparison-bars">
          {data.points.map(({ label, value }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                {format(value)}
                <span className="bar-track" aria-hidden="true">
                  <span style={{ width: (maximum ? (100 * value) / maximum : 0) + "%" }} />
                </span>
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <table className="value-table" aria-labelledby={heading}>
          <thead>
            <tr>
              {data.points.map((point) => (
                <th key={point.label} scope="col">{point.label}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr>
              {data.points.map((point) => (
                <td key={point.label}>{format(point.value)}</td>
              ))}
            </tr>
          </tbody>
        </table>
      )}
    </figure>
  );
}

export function Visual({ data }: { data: AnswerVisual }) {
  if (data.kind === "comparison") return <CompareValues data={data} />;
  if (data.kind === "interactions")
    return (
      <div className="ledger-scroll">
        <table className="ledger-table">
          <caption>Servicing interaction history</caption>
          <thead><tr><th scope="col">Date and time (IST)</th><th scope="col">Channel</th><th scope="col">Interaction</th></tr></thead>
          <tbody>{data.rows.map(row => (
            <tr key={row.id}>
              <td><time dateTime={row.happened}>{interactionTime.format(new Date(row.happened))}</time></td>
              <td>{row.channel}</td><td>{row.summary}</td>
            </tr>
          ))}</tbody>
        </table>
      </div>
    );
  if (data.kind === "payments")
    return (
      <div className="ledger-scroll">
        <table className="ledger-table">
          <caption>Loan payment history</caption>
          <thead>
            <tr>
              <th scope="col">Date</th>
              <th scope="col">Reference</th>
              <th scope="col">Status</th>
              <th scope="col">Amount</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((payment) => (
              <tr key={payment.id}>
                <td>
                  <time dateTime={payment.posted}>
                    {ledgerDate.format(new Date(payment.posted + "T00:00:00Z"))}
                  </time>
                </td>
                <th scope="row">{payment.id}</th>
                <td className="payment-status">{payment.status}</td>
                <td>{money(payment.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  return null;
}
