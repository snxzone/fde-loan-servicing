// Align an independent transcript to acoustic onset in each synthetic reply.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { transcribePlayout } from "./playout-capture.mjs";

const [report, directory, output] = process.argv.slice(2);
if (!output || !process.env.OPENAI_API_KEY)
  throw Error("Usage: node --env-file=.env bench/verify-playout.mjs <voice.json> <WAV directory> <output.json>");
const turns = JSON.parse(await readFile(report, "utf8")).results;
const results = [];
for (const row of turns) {
  if (!row.capture || row.capture.firstSoundMs < 0 || !row.firstAudioMs)
    throw Error("Missing acoustic capture for the requested measurement");
  const bytes = await readFile(join(directory, row.capture.name));
  const data = await transcribePlayout(bytes, row.capture.name);
  const offset = row.firstAudioMs - row.capture.firstSoundMs;
  results.push({
    journey: row.journey, cardMs: row.cardMs, firstAudioMs: row.firstAudioMs,
    originalPlayoutEstimateMs: row.firstUsefulPlayoutEstimateMs,
    transcript: data.text,
    words: data.words.map(({word, start, end}) => ({
      word, startMs: Math.round(offset + 1000 * start), endMs: Math.round(offset + 1000 * end),
    })),
  });
  await writeFile(output, JSON.stringify({ model: "whisper-1", results }, null, 2) + "\n");
}
