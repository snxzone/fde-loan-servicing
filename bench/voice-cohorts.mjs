import { questions, renderSpeechFile } from "./voice-fixtures.mjs";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const groups = Number(process.env.VOICE_COHORTS ?? 5),
  turns = Number(process.env.SAMPLES ?? 6);
const fixtures = await mkdtemp(join(tmpdir(), "servicing-voice-input-"));
questions.forEach(([phrase], i) =>
  renderSpeechFile(phrase, join(fixtures, i + ".wav")),
);
const results = [];
async function cohort(index) {
  const directory = await mkdtemp(join(tmpdir(), "servicing-cohort-"));
  const child = spawn(process.execPath, ["bench/browser.mjs", "voice"], {
    env: {
      ...process.env,
      BENCH_OUTPUT_DIR: directory,
      VOICE_FIXTURE_DIR: fixtures,
      SAMPLES: String(turns),
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  await new Promise((resolve, reject) => {
    child.once("close", resolve);
    child.once("error", reject);
  });
  const report = JSON.parse(
    await readFile(join(directory, "voice.json"), "utf8"),
  );
  console.log(
    "Voice cohort",
    index,
    "attempts",
    report.results.length,
    "correct cards",
    report.results.filter((r) => r.correctCard).length,
  );
  return report.results.map((row) => ({ cohort: index, ...row }));
}
for (let i = 0; i < groups; i += 2) {
  const pair = await Promise.all(
    Array.from({ length: Math.min(2, groups - i) }, (_, j) =>
      cohort(i + j + 1),
    ),
  );
  results.push(...pair.flat());
  await writeFile(
    process.env.COHORT_REPORT ?? "docs/performance/voice-cohorts.json",
    JSON.stringify({ groups, requested: groups * turns, results }, null, 2) +
      "\n",
  );
}
if (
  results.length !== groups * turns ||
  results.some((r) => !r.correctCard || !r.spokenVerified)
)
  process.exitCode = 1;
