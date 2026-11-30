import WebSocket from "ws";
import { randomUUID } from "node:crypto";
import { parsePaise, spokenMoney } from "./amount.ts";
import { referenceCode, spokenReference } from "./payment-reference.ts";
import { timed } from "./store.ts";

export const liveModel = process.env.VOICE_MODEL ?? "gpt-live-1.1";
export const liveVoice = { voice: "marin" } as const;
const sampleRate = 24000;
const bytesPerMs = (2 * sampleRate) / 1000;

export type PaymentDetails = {
  payment: string;
  description: string;
  amount: number;
  status: string;
};

export type VerifiedClip = { wav: Buffer; durationMs: number };

export function readbackScript(details: PaymentDetails) {
  const reference = spokenReference(details.payment);
  return `${details.description}. Reference ${reference}. Amount ${spokenMoney(details.amount)}. Status ${details.status}.`;
}

function spokenAmount(text: string) {
  const value = text.trim().replace(/[.!?,]+$/, "");
  const decimal = value.match(/^(?:₹|rs\.?)\s*([\d,]+(?:\.\d{1,2})?)$/i);
  if (decimal) return parsePaise(decimal[1], true);
  const parts = value.match(
    /^(.+?)\s+(?:indian\s+)?rupees?(?:\s+and\s+(.+?)\s+pais[ae])?$/i,
  );
  if (!parts) return null;
  const whole = parsePaise(parts[1].replace(/^₹\s*/, ""), true);
  if (whole === null || !parts[2]) return whole;
  const fraction = parsePaise(parts[2], true);
  if (fraction === null || fraction % 100 || fraction >= 10000 || whole % 100)
    return null;
  return whole + fraction / 100;
}

export function matchesReadback(transcript: string, details: PaymentDetails) {
  const fields = transcript
    .normalize("NFKC")
    .trim()
    .match(
      /^(.+?)\breference\b\s*[:,-]?\s*(?:is\s+)?(.+?)\bamount\b\s*[:,-]?\s*(?:is\s+)?(.+?)\b(?:ledger\s+)?status\b\s*[:,-]?\s*(?:is\s+)?(.+)$/is,
    );
  const words = (value: string) =>
    value
      .toLowerCase()
      .replace(/\binstallment\b/g, "instalment")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  return Boolean(
    fields &&
    words(fields[1]) === words(details.description) &&
    referenceCode(fields[2]) === referenceCode(details.payment) &&
    spokenAmount(fields[3]) === details.amount &&
    words(fields[4]) === words(details.status),
  );
}

function encodeWav(pcm: Buffer) {
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(pcm.length + 36, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return {
    wav: Buffer.concat([header, pcm]),
    durationMs: Math.ceil(pcm.length / bytesPerMs),
  };
}

async function captureReadback(
  key: string,
  script: string,
  parent: AbortSignal,
) {
  const signal = AbortSignal.any([parent, AbortSignal.timeout(17000)]);
  signal.throwIfAborted();
  const socket = new WebSocket("wss://api.openai.com/v1/live/sessions", {
    headers: { Authorization: "Bearer " + key },
    handshakeTimeout: 6000,
  });
  return new Promise<{ clip: VerifiedClip; transcript: string }>(
    (resolve, reject) => {
      const chunks: Buffer[] = [];
      const silence = Buffer.alloc(100 * bytesPerMs).toString("base64");
      let inputTimer: ReturnType<typeof setInterval> | undefined;
      let tailTimer: ReturnType<typeof setTimeout> | undefined;
      let transcript = "";
      let collected = 0;
      let firstVoice = -1;
      let lastVoice = 0;
      let settled = false;
      const send = (event: Record<string, unknown>) =>
        socket.send(JSON.stringify(event));
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(tailTimer);
        clearInterval(inputTimer);
        signal.removeEventListener("abort", abort);
        if (socket.readyState === WebSocket.OPEN) {
          send({ type: "session.close" });
          setTimeout(() => socket.terminate(), 1200).unref();
        } else if (socket.readyState === WebSocket.CONNECTING)
          socket.terminate();
        if (error) {
          reject(error);
          return;
        }
        const pcm = Buffer.concat(chunks);
        // Keep leading and trailing room for consonants at the speech boundary.
        resolve({
          transcript,
          clip: encodeWav(
            pcm.subarray(
              Math.max(0, firstVoice - 200 * bytesPerMs),
              lastVoice + 250 * bytesPerMs,
            ),
          ),
        });
      };
      const abort = () =>
        finish(new Error("Read-back recording cancelled or timed out."));
      signal.addEventListener("abort", abort, { once: true });
      socket.once("open", () =>
        send({
          type: "session.start",
          session: {
            model: liveModel,
            audio: {
              format: { type: "audio/pcm", rate: sampleRate },
              output: liveVoice,
            },
            instructions:
              "You are a voice for payment reviews. Read only the review supplied by the application and stay silent after it.",
          },
        }),
      );
      socket.on("message", (raw) => {
        if (settled) return;
        try {
          const event = JSON.parse(raw.toString());
          if (event.type === "error") {
            finish(
              new Error("GPT-Live could not record the verified read-back."),
            );
            return;
          }
          if (event.type === "session.started") {
            send({
              type: "session.instructions.append",
              event_id: randomUUID(),
              delegation_id: null,
              content:
                "Start speaking immediately in English. Read the following payment review exactly once, without an introduction. After the last word, remain silent. " +
                script,
            });
            inputTimer = setInterval(
              () =>
                send({ type: "session.input_audio.append", audio: silence }),
              100,
            );
            return;
          }
          let activity = false;
          if (
            event.type === "session.output_transcript.delta" &&
            typeof event.delta === "string"
          ) {
            transcript += event.delta;
            activity = true;
          } else if (
            event.type === "session.output_audio.delta" &&
            typeof event.delta === "string"
          ) {
            const chunk = Buffer.from(event.delta, "base64");
            if (
              collected + chunk.length > 18000 * bytesPerMs ||
              chunk.length % 2
            ) {
              finish(
                new Error("GPT-Live returned an invalid read-back recording."),
              );
              return;
            }
            let energy = 0;
            for (let i = 0; i < chunk.length; i += 2)
              energy += (chunk.readInt16LE(i) / 32768) ** 2;
            if (energy > (chunk.length / 2) * 0.006 ** 2) {
              if (firstVoice < 0) firstVoice = collected;
              lastVoice = collected + chunk.length;
              activity = true;
            }
            chunks.push(chunk);
            collected += chunk.length;
          }
          if (activity) {
            clearTimeout(tailTimer);
            if (firstVoice >= 0) {
              const reportedStatus =
                /\bstatus[\s:,-]+(?:is\s+)?\w+[.!?\s]*$/i.test(transcript);
              // Cut off a malformed take after a longer quiet period so it can be rejected and retried.
              tailTimer = setTimeout(
                () => finish(),
                reportedStatus ? 750 : 1800,
              );
            }
          }
        } catch {
          finish(new Error("GPT-Live returned an invalid read-back event."));
        }
      });
      socket.on("error", () =>
        finish(new Error("Read-back connection failed.")),
      );
      socket.once("close", () =>
        finish(new Error("Read-back connection closed early.")),
      );
    },
  );
}

export async function renderReadback(
  details: PaymentDetails,
  key: string,
  signal: AbortSignal,
): Promise<VerifiedClip> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
  const script = readbackScript(details);
  let failure: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { clip, transcript } = await timed("voice.readback.record", () =>
        captureReadback(key, script, deadline),
      );
      await timed("voice.readback.check_transcript", async () => {
        if (!matchesReadback(transcript, details))
          throw new Error(
            "The Live transcript omitted or changed a payment detail.",
          );
      });
      await timed("voice.readback.check_audio", async () => {
        const form = new FormData();
        form.append(
          "file",
          new Blob([new Uint8Array(clip.wav)], { type: "audio/wav" }),
          "payment.wav",
        );
        form.append("model", "gpt-transcribe");
        form.append("languages[]", "en");
        const checked = await fetch(
          "https://api.openai.com/v1/audio/transcriptions",
          {
            method: "POST",
            headers: { Authorization: "Bearer " + key },
            body: form,
            signal: AbortSignal.any([deadline, AbortSignal.timeout(7500)]),
          },
        );
        if (!checked.ok) throw new Error("The speech check was unavailable.");
        const actual = (await checked.json()) as { text?: string };
        if (
          typeof actual.text !== "string" ||
          !matchesReadback(actual.text, details)
        )
          throw new Error("The recording did not match every payment detail.");
      });
      return clip;
    } catch (error) {
      deadline.throwIfAborted();
      failure = error;
    }
  }
  throw failure;
}
