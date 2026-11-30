import { spawnSync } from "node:child_process";
import { readFileSync, renameSync } from "node:fs";

export const questions = [
  ["Why did my E M I change?", "why did my EMI change?", "278.56"],
  ["What if I prepay twenty thousand rupees?", "Prepay 20000", "5,083.08"],
  [
    "Show my failed payments for the last six months.",
    "Show failed payments",
    "8,400.00",
  ],
];

function containsSpeech(file) {
  const wav = readFileSync(file);
  if (wav.toString("ascii", 0, 4) !== "RIFF") return false;
  for (let chunk = 12; chunk + 8 <= wav.length; ) {
    const size = wav.readUInt32LE(chunk + 4);
    const start = chunk + 8;
    if (wav.toString("ascii", chunk, chunk + 4) === "data") {
      let loudFrames = 0;
      const frameBytes = 2 * 384; // 16 ms at 24 kHz
      for (
        let offset = start;
        offset + frameBytes <= Math.min(start + size, wav.length);
        offset += frameBytes
      ) {
        let energy = 0;
        for (let sample = offset; sample < offset + frameBytes; sample += 2)
          energy += (wav.readInt16LE(sample) / 32768) ** 2;
        if (Math.sqrt(energy / 384) > 0.035 && ++loudFrames >= 8) return true;
      }
      return false;
    }
    chunk = start + size + (size % 2);
  }
  return false;
}

export function renderSpeechFile(phrase, file) {
  const voice = process.env.VOICE_FIXTURE_VOICE ?? "Samantha";
  for (let attempt = 0; attempt < 3; attempt++) {
    const temp = file + ".attempt-" + attempt + ".wav";
    const args = [
      "-v",
      voice,
      "-o",
      temp,
      "--file-format=WAVE",
      "--data-format=LEI16@24000",
      phrase,
    ];
    const result = spawnSync("say", args, {
      timeout: 12000,
      killSignal: "SIGKILL",
    });
    if (result.status === 0 && containsSpeech(temp)) {
      renameSync(temp, file);
      return;
    }
  }
  throw Error(
    "Synthetic microphone fixture contained too little audible speech.",
  );
}
