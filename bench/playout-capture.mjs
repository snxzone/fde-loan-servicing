// Optional measurement for synthetic callers. Capture only the gated reply track.
export function installOutputCapture() {
  window.attachOutputCapture = (context, source) => {
    const processor = context.createScriptProcessor(2048, 1, 1);
    const silent = context.createGain();
    silent.gain.value = 0;
    source.connect(processor).connect(silent).connect(context.destination);
    let frames = [];
    window.resetOutputCapture = () => { frames = []; };
    processor.onaudioprocess = (event) => {
      const meter = window.meter;
      if (!meter.end || performance.now() < meter.end) return;
      const audio = document.querySelector("audio");
      const input = event.inputBuffer.getChannelData(0);
      const samples = new Int16Array(input.length);
      if (audio && !audio.muted && audio.volume > 0) {
        for (let i = 0; i < input.length; i++)
          samples[i] = Math.round(Math.max(-1, Math.min(1, input[i])) * 32767);
      }
      frames.push(samples);
    };
    window.takeOutputCapture = () => {
      const size = frames.reduce((n, f) => n + f.length, 0);
      const pcm = new Int16Array(size);
      let pos = 0;
      for (const frame of frames) { pcm.set(frame, pos); pos += frame.length; }
      const first = pcm.findIndex(v => Math.abs(v) > 0.012 * 32767);
      frames = [];
      const bytes = new Uint8Array(pcm.buffer);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 8192)
        binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return { pcm: btoa(binary), rate: context.sampleRate, first };
    };
  };
}

export function makeWav(pcm, rate) {
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// Independent recognition of the audible browser track, for synthetic test callers only.
export async function transcribePlayout(bytes, name) {
  const form = new FormData();
  form.set("file", new Blob([bytes], { type: "audio/wav" }), name);
  form.set("model", "whisper-1");
  form.set("language", "en");
  form.set("response_format", "verbose_json");
  form.set("timestamp_granularities[]", "word");
  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST", headers: { Authorization: "Bearer " + process.env.OPENAI_API_KEY },
    body: form, signal: AbortSignal.timeout(45000),
  });
  if (!res.ok) throw Error("Playback verification returned HTTP " + res.status);
  return res.json();
}
