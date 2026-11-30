import Fastify, { LogController, type FastifyRequest } from "fastify";
import swagger from "@fastify/swagger";
import swaggerUI from "@fastify/swagger-ui";
import cookies from "@fastify/cookie";
import files from "@fastify/static";
import { randomUUID, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { openStore, context, timed, type Trace } from "./store.ts";
import { startEnterprise, type MockProfile } from "./enterprise.ts";
import { servicing, fail, type Result } from "./servicing.ts";
import { connectVoice } from "./voice.ts";
import {
  renderReadback,
  type PaymentDetails,
  type VerifiedClip,
} from "./readback.ts";

const obj = (properties: Record<string, unknown>) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const string = { type: "string", minLength: 1, maxLength: 1600 };
const uuid = { type: "string", format: "uuid" };
const readbackTtlMs = 5 * 60_000;
const readbackCacheLimit = 24;
type ReadbackRecording = {
  audio: Promise<VerifiedClip>;
  controller: AbortController;
  expiresAt?: number;
};
export async function build(
  options: {
    databaseUrl?: string;
    apiKey?: string;
    mockProfile?: MockProfile;
    requestLogs?: boolean;
    voiceConnector?: typeof connectVoice;
    readbackRenderer?: (
      details: PaymentDetails,
      signal: AbortSignal,
    ) => Promise<VerifiedClip>;
  } = {},
) {
  const db = openStore(options.databaseUrl);
  await db.migrate();
  await db.query(
    "INSERT INTO app_setting VALUES('cookie',$1) ON CONFLICT DO NOTHING",
    [randomBytes(32).toString("hex")],
  );
  const secret = (
    await db.query("SELECT value FROM app_setting WHERE key='cookie'")
  ).rows[0].value;
  const enterprise = await startEnterprise(db, options.mockProfile);
  const engine = servicing(db, enterprise, options.apiKey);
  const app = Fastify({
    bodyLimit: 100000,
    logger: options.requestLogs ?? false,
    logController: new LogController({ disableRequestLogging: true }),
  });
  app.addHook("onResponse", async (req, reply) => {
    app.log.info(
      {
        requestId: req.id,
        route: req.routeOptions.url,
        method: req.method,
        status: reply.statusCode,
        ms: reply.elapsedTime,
      },
      "http.complete",
    );
  });
  await app.register(swagger, {
    openapi: {
      info: { title: "Loan servicing", version: "1.0.0" },
      components: {
        securitySchemes: {
          session: { type: "apiKey", in: "cookie", name: "sid" },
        },
      },
    },
  });
  await app.register(swaggerUI, { routePrefix: "/docs" });
  await app.register(cookies, { secret });
  const events = new EventEmitter();
  type VoiceAttempt = { id: string; call?: Awaited<ReturnType<typeof connectVoice>> };
  const voices = new Map<string, VoiceAttempt>();
  function closeVoice(conversation: string, attemptId?: string) {
    const entry = voices.get(conversation);
    if (!entry || (attemptId && entry.id !== attemptId)) return;
    voices.delete(conversation);
    entry.call?.close();
  }
  const connect = options.voiceConnector ?? connectVoice;
  const history = new Map<string, Trace[]>();
  const readbackClips = new Map<string, ReadbackRecording>();
  const auth = (req: FastifyRequest) => {
    const c = req.unsignCookie(req.cookies.sid ?? "");
    if (!c.valid || !c.value) throw fail(401, "Select a borrower to start.");
    const displayed = req.headers["x-conversation-id"];
    if (displayed !== undefined && displayed !== c.value)
      throw fail(409, "The active borrower changed in another tab. Refresh this tab to continue.");
    return c.value;
  };
  async function traced<T>(id: string, task: () => Promise<T>) {
    const trace: Trace = { id: randomUUID(), spans: [] };
    const start = performance.now();
    let outcome = "ok";
    try {
      return await context.run(trace, task);
    } catch (error) {
      outcome = "error";
      throw error;
    } finally {
      trace.spans.push({
        operation: "turn.total",
        ms: +(performance.now() - start).toFixed(2),
        outcome,
      });
      history.set(id, [...(history.get(id) ?? []).slice(-9), trace]);
      if (history.size > 1500) history.delete(history.keys().next().value!);
    }
  }
  function verifiedAudio(id: string, details: PaymentDetails) {
    const key = JSON.stringify([
      id,
      details.payment,
      details.description,
      details.amount,
      details.status,
    ]);
    const cached = readbackClips.get(key);
    const now = Date.now();
    if (cached && (cached.expiresAt === undefined || cached.expiresAt > now)) {
      const hit = cached.expiresAt !== undefined;
      if (hit) {
        cached.expiresAt = now + readbackTtlMs;
        readbackClips.delete(key);
        readbackClips.set(key, cached);
      }
      return traced(id, () =>
        timed(
          hit ? "voice.readback.cache.hit" : "voice.readback.cache.join",
          () => cached.audio,
        ),
      );
    }
    readbackClips.delete(key);
    if (readbackClips.size >= readbackCacheLimit) {
      const ready = [...readbackClips].find(
        ([, recording]) => recording.expiresAt !== undefined,
      );
      if (!ready)
        throw fail(503, "Read-back preparation is busy. Try again shortly.");
      readbackClips.delete(ready[0]);
    }
    const controller = new AbortController();
    const recording: ReadbackRecording = {
      controller,
      audio: traced(id, () =>
        timed("voice.readback.verify", () => {
          if (options.readbackRenderer)
            return options.readbackRenderer(details, controller.signal);
          if (!options.apiKey)
            throw fail(503, "Voice read-back is unavailable.");
          return renderReadback(details, options.apiKey, controller.signal);
        }),
      ).then(
        (clip) => {
          recording.expiresAt = Date.now() + readbackTtlMs;
          return clip;
        },
        (error) => {
          readbackClips.delete(key);
          throw error;
        },
      ),
    };
    readbackClips.set(key, recording);
    return recording.audio;
  }
  app.addHook("onRequest", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    if (
      req.headers.origin &&
      new URL(req.headers.origin).host !== req.headers.host
    )
      throw fail(403, "Unexpected origin.");
  });
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode ?? 503;
    reply.code(status).send({
      error:
        status >= 500 && !req.url.includes("voice")
          ? "The servicing source is unavailable. Please try again."
          : err.message,
    });
  });
  app.get("/health", async () => {
    await db.query("SELECT 1");
    return { status: "ready" };
  });
  app.post<{ Body: { persona: string } }>(
    "/api/demo/session",
    {
      schema: {
        body: obj({ persona: { enum: ["asha", "dev"], type: "string" } }),
      },
    },
    async (req, reply) => {
      const id = randomUUID();
      const profile = await enterprise.call(
        "crm",
        { borrower: req.body.persona },
        "login",
      );
      await db.query("INSERT INTO conversation(id,borrower) VALUES($1,$2)", [
        id,
        profile.id,
      ]);
      reply.setCookie("sid", id, {
        signed: true,
        httpOnly: true,
        sameSite: "strict",
        path: "/",
      });
      return { id, name: profile.name };
    },
  );
  app.get("/api/session", async (req) => {
    const s = await engine.getSession(auth(req));
    return {
      id: s.id,
      name: s.borrower === "asha" ? "Asha" : "Dev",
      hasPreviousQuestion: Boolean(s.last_turn?.question),
      reviewedAction: s.reviewed_action,
    };
  });
  // Older browser tabs have the prompt in session storage but no server history.
  app.patch<{ Body: { question: string } }>(
    "/api/session",
    { schema: { body: obj({ question: string }) } },
    async (req, reply) => {
      const question = req.body.question.trim();
      if (!question) throw fail(400, "The previous question is empty.");
      await db.query(
        `UPDATE conversation SET last_turn=jsonb_build_object('question', $2::text)
         WHERE id=$1 AND last_turn IS NULL`,
        [auth(req), question],
      );
      return reply.code(204).send();
    },
  );
  app.post<{ Body: { text: string } }>(
    "/api/turns",
    { schema: { body: obj({ text: string }) } },
    async (req) => {
      const id = auth(req);
      return traced(id, () => engine.turn(id, req.body.text));
    },
  );
  app.post<{ Params: { id: string } }>(
    "/api/actions/:id/confirm",
    { schema: { params: obj({ id: uuid }) } },
    async (req) => {
      const id = auth(req);
      return traced(id, () => engine.confirm(id, req.params.id));
    },
  );
  app.get<{ Params: { id: string } }>(
    "/api/cases/:id",
    { schema: { params: obj({ id: uuid }) } },
    async (req) => {
      const s = await engine.getSession(auth(req));
      return enterprise.call(
        "cases",
        { borrower: s.borrower, id: req.params.id },
        s.id,
      );
    },
  );
  app.get("/api/traces", async (req) => history.get(auth(req)) ?? []);
  app.get<{ Params: { id: string } }>(
    "/api/actions/:id/readback/audio",
    { schema: { params: obj({ id: uuid }) } },
    async (req, reply) => {
      const id = auth(req);
      const {
        rows: [filed],
      } = await db.query(
        `SELECT p.payment,p.reviewed FROM pending p JOIN conversation c ON c.id=p.conversation AND c.action=p.id
         WHERE c.id=$1 AND p.id=$2 AND p.state='accepted' AND p.reviewed IS NOT NULL`,
        [id, req.params.id],
      );
      if (!filed) throw fail(409, "Choose the filed dispute you want to hear.");
      const clip = await verifiedAudio(id, {
        ...filed.reviewed,
        payment: filed.payment,
      });
      if (reply.raw.destroyed) return reply.hijack();
      if ((await engine.getSession(id)).action !== req.params.id)
        throw fail(409, "The selected dispute changed.");
      return reply.type("audio/wav").send(clip.wav);
    },
  );
  app.post<{ Params: { id: string } }>(
    "/api/actions/:id/displayed",
    { schema: { params: obj({ id: uuid }) } },
    async (req, reply) => {
      const shown = await db.query(
        `UPDATE pending p SET displayed_at=COALESCE(p.displayed_at,now())
         FROM conversation c WHERE p.id=$1 AND p.conversation=c.id AND c.id=$2
         AND c.action=p.id AND p.state='pending' AND p.reviewed IS NOT NULL RETURNING p.id`,
        [req.params.id, auth(req)],
      );
      if (!shown.rowCount) throw fail(409, "The selected dispute changed.");
      return reply.code(204).send();
    },
  );
  app.post<{ Params: { id: string } }>(
    "/api/actions/:id/readback/audio",
    { schema: { params: obj({ id: uuid }) } },
    async (req, reply) => {
      const id = auth(req);
      const action = req.params.id;
      const playbackId = randomUUID();
      const opened = await db.query(
        `UPDATE pending p SET readback_playback_id=$3, readback_ready_at=NULL
         FROM conversation c WHERE p.id=$1 AND p.conversation=c.id AND c.id=$2
         AND c.action=p.id AND p.state='pending' AND p.reviewed IS NOT NULL
         RETURNING p.payment,p.reviewed`,
        [action, id, playbackId],
      );
      const snapshot = opened.rows[0];
      if (!snapshot) throw fail(409, "The selected dispute changed.");
      const { amount, description, status } = snapshot.reviewed;
      const clip = await verifiedAudio(id, {
        amount,
        description,
        status,
        payment: snapshot.payment,
      });
      if (reply.raw.destroyed) return reply.hijack();
      const ready = await db.query(
        `UPDATE pending p SET readback_ready_at=statement_timestamp() + $4::int * interval '1 millisecond'
           FROM conversation c WHERE p.id=$1 AND p.conversation=c.id AND c.id=$2
           AND c.action=p.id AND p.state='pending' AND p.readback_playback_id=$3 RETURNING p.id`,
        [action, id, playbackId, clip.durationMs],
      );
      if (!ready.rowCount) throw fail(409, "The selected dispute changed.");
      return reply
        .header("x-readback-playback", playbackId)
        .type("audio/wav")
        .send(clip.wav);
    },
  );
  app.post<{ Params: { id: string }; Body: { playbackId: string } }>(
    "/api/actions/:id/readback",
    { schema: { params: obj({ id: uuid }), body: obj({ playbackId: uuid }) } },
    async (req, reply) => {
      const delivered = await db.query(
        `UPDATE pending p SET readback_at=COALESCE(p.readback_at,now()) FROM conversation c
         WHERE p.id=$1 AND p.conversation=c.id AND c.id=$2 AND c.action=p.id AND p.state='pending'
         AND p.readback_playback_id=$3 AND statement_timestamp() BETWEEN p.readback_ready_at
         AND p.readback_ready_at + interval '2 minutes' RETURNING p.id`,
        [req.params.id, auth(req), req.body.playbackId],
      );
      if (!delivered.rowCount)
        throw fail(409, "Complete the current payment read-back.");
      return reply.code(204).send();
    },
  );
  app.delete<{ Params: { id: string }; Body: { playbackId: string } }>(
    "/api/actions/:id/readback",
    { schema: { params: obj({ id: uuid }), body: obj({ playbackId: uuid }) } },
    async (req, reply) => {
      await db.query(
        `UPDATE pending SET readback_playback_id=NULL,readback_ready_at=NULL
         WHERE id=$1 AND conversation=$2 AND readback_playback_id=$3 AND state='pending'`,
        [req.params.id, auth(req), req.body.playbackId],
      );
      return reply.code(204).send();
    },
  );
  app.get<{ Params: { id: string } }>(
    "/api/conversations/:id/events",
    { schema: { params: obj({ id: uuid }) } },
    async (req, reply) => {
      const id = auth(req);
      if (id !== req.params.id) throw fail(403, "Conversation unavailable.");
      reply.hijack();
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
      });
      reply.raw.write(": connected\n\n");
      const send = (r: Result) =>
        reply.raw.write("data: " + JSON.stringify(r) + "\n\n");
      events.on(id, send);
      reply.raw.once("close", () => events.off(id, send));
    },
  );
  app.post<{ Body: { sdp: string; attemptId?: string } }>(
    "/api/voice/sessions",
    {
      schema: {
        body: { ...obj({ sdp: { type: "string", minLength: 3, maxLength: 80000 }, attemptId: uuid }), required: ["sdp"] },
      },
    },
    async (req) => {
      const id = auth(req);
      closeVoice(id);
      const entry: VoiceAttempt = { id: req.body.attemptId ?? randomUUID() };
      voices.set(id, entry);
      const isCurrent = () => voices.get(id) === entry;
      const superseded = () => fail(409, "This voice connection has ended.");
      try {
        const session = await engine.getSession(id);
        if (!isCurrent()) throw superseded();
        const discussingPolicy = session.last_turn?.answer?.title === "Servicing policies" ||
          session.last_turn?.answer?.parts?.at(-1)?.title === "Servicing policies";
        const priorContext =
          (session.last_turn?.quoteFollowupRevision === session.revision
            ? "The conversation is about a prepayment estimate. If the borrower gives an amount, delegate it and wait for the result. "
            : "") +
          (discussingPolicy
            ? "The borrower was asking about published servicing policies. Delegate short follow-ups about a product or rule. "
            : "") +
          (session.escalation?.phase === "review" || session.escalation?.phase === "choose"
            ? "The borrower is selecting or reviewing an existing case for escalation. Delegate their choice or confirmation and use the returned outcome."
            : session.escalation?.phase === "done"
            ? "A previous escalation request has a result. Delegate any status or repeated confirmation to verify it."
            : session.action && !session.escalation
            ? "There is a previously reviewed dispute in this conversation. Delegate confirmation or status requests."
            : "");
        const voiceStreamId = entry.id;
        const call = await connect(
          req.body.sdp,
          options.apiKey,
          (text, signal, reviewAtOnset, route) =>
            isCurrent() ? traced(id, () =>
              timed("voice.turn." + route, () => engine.turn(id, text, "voice", signal, reviewAtOnset)),
            ) : Promise.reject(superseded()),
          (r) => { if (isCurrent()) events.emit(id, { ...r, voiceStreamId }); },
          () => {
            if (isCurrent()) voices.delete(id);
          },
          priorContext,
          discussingPolicy,
        );
        if (!isCurrent()) {
          call.close();
          throw superseded();
        }
        entry.call = call;
        return { sdp: call.sdp, interruptKey: call.interruptKey, voiceStreamId };
      } catch (error) {
        if (isCurrent()) voices.delete(id);
        throw error;
      }
    },
  );
  app.post<{
    Body: {
      interruptKey: string;
      reviewAction?: string | null;
      utterance?: number;
      phase?: "end";
    };
  }>(
    "/api/voice/sessions/interrupt",
    {
      schema: {
        body: {
          ...obj({
            interruptKey: uuid,
            reviewAction: { anyOf: [uuid, { type: "null" }] },
            utterance: { type: "integer", minimum: 1 },
            phase: { type: "string", enum: ["end"] },
          }),
          required: ["interruptKey"],
        },
      },
    },
    async (req, reply) => {
      const call = voices.get(auth(req))?.call;
      if (call?.interruptKey === req.body.interruptKey)
        await call.interrupt(
          req.body.reviewAction,
          req.body.utterance,
          req.body.phase,
        );
      return reply.code(204).send();
    },
  );
  app.delete<{ Body: { attemptId: string } | undefined }>("/api/voice/sessions", async (req) => {
    closeVoice(auth(req), req.body?.attemptId);
    return { closed: true };
  });
  if (existsSync(resolve("dist/index.html")))
    await app.register(files, { root: resolve("dist") });
  app.addHook("preClose", async () => {
    for (const recording of readbackClips.values())
      recording.controller.abort();
  });
  app.addHook("onClose", async () => {
    for (const id of voices.keys()) closeVoice(id);
    await enterprise.close();
    await db.pool.end();
  });
  return { app, db, enterprise, engine };
}
