import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { context, timed, type Store, type Trace } from "./store.ts";

export const businessDate = "2026-11-26";
export type Fault =
  | "crm-offline"
  | "missing-event"
  | "loans-timeout"
  | "slow-payment"
  | "policy-offline"
  | "case-ack-lost"
  | "escalation-ack-lost";
export type MockProfile = {
  seed: number;
  baseMs: number;
  jitterMs: number;
  readErrorRate: number;
};
export async function startEnterprise(store: Store, profile?: MockProfile) {
  const api = Fastify();
  const secret = randomUUID();
  const faults = new Map<string, Fault>();
  const traces = new Map<string, Trace>();
  api.addHook("onRequest", (req, reply, next) => {
    if (req.headers.authorization !== secret) {
      reply.code(403).send();
      return;
    }
    const trace = traces.get(String(req.headers["x-trace"]));
    if (trace) context.run(trace, next);
    else next();
  });
  if (profile) {
    let state = profile.seed >>> 0;
    const sample = () => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return state / 4294967296;
    };
    api.addHook("preHandler", async (req, reply) => {
      if (req.url.startsWith("/crm")) return;
      const wait = profile.baseMs + Math.floor(sample() * profile.jitterMs);
      const unavailable =
        req.method === "GET" && sample() < profile.readErrorRate;
      await delay(wait);
      if (unavailable) return reply.code(503).send();
    });
  }
  type Lookup = {
    Querystring: {
      borrower: string;
      product: string;
      date: string;
      id: string;
      key: string;
      version: string;
      view: string;
      number: string;
      payment: string;
      conversation: string;
    };
  };
  const faultFor = (headers: Record<string, unknown>) =>
    faults.get(String(headers["x-run"]));
  api.get<Lookup>("/crm", async (req, reply) => {
    if (faultFor(req.headers) === "crm-offline") return reply.code(503).send();
    if (req.query.view === "history")
      return (await store.query(
        "SELECT id,happened,channel,summary FROM crm_history WHERE borrower=$1 ORDER BY happened DESC,id DESC LIMIT 10",
        [req.query.borrower],
      )).rows;
    return (
      (
        await store.query("SELECT b.id,b.name,c.email,c.phone,c.address FROM borrower b LEFT JOIN crm_contact c ON c.borrower=b.id WHERE b.id=$1", [
          req.query.borrower,
        ])
      ).rows[0] ?? reply.code(404).send()
    );
  });
  api.get<Lookup>("/loans", async (req, reply) => {
    if (faultFor(req.headers) === "loans-timeout") await delay(1500);
    const row = (
      await store.query("SELECT evidence FROM loan WHERE borrower=$1", [
        req.query.borrower,
      ])
    ).rows[0];
    if (!row) return reply.code(404).send();
    if (faultFor(req.headers) === "missing-event")
      return { ...row.evidence, event: null, change: null };
    return row.evidence;
  });
  api.get<Lookup>("/payments", async (req) => {
    if (faultFor(req.headers) === "slow-payment") await delay(750);
    return (
      await store.query(
        `SELECT id,product,status,amount,description,posted::text FROM payment
      WHERE borrower=$1 AND product=$2 AND posted BETWEEN $3::date - interval '6 months' AND $3::date ORDER BY posted DESC`,
        [req.query.borrower, req.query.product, req.query.date],
      )
    ).rows;
  });
  api.get<Lookup>("/policy", async (req, reply) => {
    if (faultFor(req.headers) === "policy-offline")
      return reply.code(503).send();
    if (req.query.view === "knowledge") {
      return (await store.query(`
        WITH current_policy AS (
          SELECT DISTINCT ON (product) product,version,effective,fee_bps FROM policy
          WHERE effective <= $1::date ORDER BY product,effective DESC,version DESC
        )
        SELECT p.product,p.version,p.fee_bps,c.topic,c.body
        FROM current_policy p JOIN policy_clause c ON c.version=p.version
        ORDER BY p.product DESC,c.topic DESC`, [req.query.date])).rows;
    }
    const rule = req.query.version
      ? (
          await store.query(
            "SELECT version,fee_bps FROM policy WHERE version=$1 AND product=$2",
            [req.query.version, req.query.product],
          )
        ).rows[0]
      : (
          await store.query(
            "SELECT version FROM policy WHERE product=$1 AND effective<=$2 ORDER BY effective DESC LIMIT 1",
            [req.query.product, req.query.date],
          )
        ).rows[0];
    return rule ?? reply.code(404).send();
  });
  api.post<{
    Body: {
      borrower: string;
      key: string;
      payment: string;
      reason: string;
      product: string;
      channel?: string;
    };
  }>("/cases", async (req, reply) => {
    const { borrower, key, payment, reason, product } = req.body;
    const receipt = await store.accept(borrower, key, payment, reason, product, req.body.channel);
    if (faultFor(req.headers) === "case-ack-lost") {
      faults.delete(String(req.headers["x-run"]));
      await delay(1400);
    }
    return reply.code(201).send(receipt);
  });
  api.post<{ Body: { borrower: string; conversation: string; token: string; channel: string; revision?: string } }>("/cases/escalate", async (req, reply) => {
    const { borrower, conversation, token, channel, revision } = req.body;
    const receipt = await store.escalate(borrower, conversation, token, channel, revision === undefined ? undefined : Number(revision));
    if (faultFor(req.headers) === "escalation-ack-lost") {
      faults.delete(String(req.headers["x-run"]));
      await delay(1400);
    }
    return reply.send(receipt);
  });
  api.get<Lookup>("/cases", async (req, reply) => {
    const { borrower, id, key } = req.query;
    if (req.query.view === "list")
      return (await store.query(
        `SELECT id,case_number,payment,status,product,
           EXISTS(SELECT 1 FROM pending p WHERE p.id=c.request_key AND p.conversation=$4) AS in_chat
         FROM service_case c
         WHERE borrower=$1 AND ($2::text IS NULL OR product=$2) AND ($3::text IS NULL OR payment=$3)
         ORDER BY in_chat DESC,case_number DESC LIMIT 6`,
        [borrower, req.query.product ?? null, req.query.payment ?? null, req.query.conversation ?? null],
      )).rows;
    const result = await store.query(
      "SELECT id,case_number,payment,status,product FROM service_case WHERE borrower=$1 AND (id=$2 OR request_key=$3 OR case_number=$4)",
      [borrower, id ?? null, key ?? null, req.query.number ?? null],
    );
    return result.rows[0] ?? reply.code(404).send();
  });
  const origin = await api.listen({ host: "127.0.0.1", port: 0 });
  async function call(
    path: string,
    params: Record<string, string>,
    run: string,
    body?: Record<string, string>,
  ) {
    const trace = context.getStore();
    const hop = randomUUID();
    if (trace) traces.set(hop, trace);
    try {
      return await timed("enterprise." + path, async () => {
        const signal = AbortSignal.timeout(1100);
        const attempt = () =>
          timed(path + ".http", () =>
            fetch(origin + "/" + path + "?" + new URLSearchParams(params), {
              method: body ? "POST" : "GET",
              headers: {
                authorization: secret,
                "x-run": run,
                "x-trace": hop,
                ...(body ? { "content-type": "application/json" } : {}),
              },
              body: body ? JSON.stringify(body) : undefined,
              signal,
            }),
          );
        let res = await attempt();
        if (!body && res.status === 503) {
          await res.body?.cancel();
          await delay(25);
          res = await attempt();
        }
        if (!res.ok)
          throw Object.assign(Error(path + " lookup unavailable"), {
            statusCode: [404,409].includes(res.status) ? res.status : 503,
          });
        return res.json();
      });
    } finally {
      traces.delete(hop);
    }
  }
  return { call, faults, close: () => api.close() };
}
export type Enterprise = Awaited<ReturnType<typeof startEnterprise>>;
