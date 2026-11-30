const frameMs = 16;
const echoTailMs = 250;
const speechGapMs = 420;
const clipEchoTailSeconds = 0.5;

export function classifyClipInput(
  clip: Float32Array,
  sampleRate: number,
  microphoneLength: number,
) {
  const stride = Math.max(1, Math.round(sampleRate / 3000));
  const reference = new Float32Array(Math.floor(clip.length / stride));
  const energy = new Float64Array(reference.length + 1);
  const fullEnergy = new Float64Array(reference.length + 1);
  const microphone = new Float32Array(Math.floor(microphoneLength / stride));
  const maxLag = Math.ceil((clipEchoTailSeconds * sampleRate) / stride);
  const levelWindow = Math.max(1, Math.floor(512 / stride));
  const lagTolerance = Math.ceil((0.025 * sampleRate) / stride);
  let echo: { lag: number; gain: number; residual: number; at: number } | undefined;
  function average(samples: Float32Array, start: number) {
    let sum = 0;
    for (let j = 0; j < stride; j++) sum += samples[start + j];
    return sum / stride;
  }
  // The coarse match locates the echo. Refine its alignment within one bin
  // before measuring speech energy that the returned speaker signal cannot explain.
  function residualRatio(samples: Float32Array, coarseStart: number) {
    const step = Math.max(1, Math.floor(stride / 4));
    const start = Math.max(0, coarseStart - stride);
    const stop = Math.min(clip.length - samples.length, coarseStart + stride);
    let power = 0;
    for (let i = 0; i < samples.length; i += step) power += samples[i] ** 2;
    if (!power) return 0;
    let explained = 0;
    for (let offset = start; offset <= stop; offset++) {
      let cross = 0, refPower = 0;
      for (let i = 0; i < samples.length; i += step) {
        const ref = clip[offset + i];
        cross += ref * samples[i];
        refPower += ref * ref;
      }
      if (refPower) explained = Math.max(explained, cross * cross / refPower);
    }
    return Math.sqrt(Math.max(0, 1 - explained / power));
  }
  for (let i = 0; i < reference.length; i++) {
    reference[i] = average(clip, i * stride);
    energy[i + 1] = energy[i] + reference[i] ** 2;
    fullEnergy[i + 1] = fullEnergy[i];
    for (let j = 0; j < stride; j++)
      fullEnergy[i + 1] += clip[i * stride + j] ** 2;
  }
  return (
    samples: Float32Array,
    elapsedSeconds: number,
    playedSeconds = elapsedSeconds,
  ): "echo" | "caller" | "unknown" => {
    const offset = samples.length - microphone.length * stride;
    let micEnergy = 0;
    for (let i = 0; i < microphone.length; i++) {
      microphone[i] = average(samples, offset + i * stride);
      micEnergy += microphone[i] ** 2;
    }
    if (!micEnergy) return "unknown";
    const n = microphone.length;
    const elapsed = Math.floor((elapsedSeconds * sampleRate) / stride);
    const latest = Math.min(
      reference.length,
      Math.floor((playedSeconds * sampleRate) / stride),
    );
    // Compare the shape of the recent microphone signal at possible acoustic delays.
    // The normalization keeps the test independent of speaker volume and microphone gain.
    let bestScore = 0;
    let bestStart = 0;
    for (
      let start = Math.max(0, elapsed - n - maxLag);
      start <= latest - n;
      start++
    ) {
      const refEnergy = energy[start + n] - energy[start];
      if (refEnergy < n * 0.004 ** 2) continue;
      let cross = 0;
      for (let i = 0; i < n; i++) cross += microphone[i] * reference[start + i];
      const score = cross ** 2 / (micEnergy * refEnergy);
      if (score > bestScore) {
        bestScore = score;
        bestStart = start;
      }
    }
    if (bestScore >= 0.72 ** 2) {
      const end = bestStart + n;
      const lag = elapsed - end;
      const level = rms(samples);
      const residual = residualRatio(samples, bestStart * stride - offset);
      const knownPath = echo && elapsedSeconds - echo.at < 0.65 &&
        Math.abs(lag - echo.lag) <= lagTolerance ? echo : undefined;
      if (knownPath && residual * level > 0.025 && residual > knownPath.residual + 0.18)
        return "caller";
      if (bestScore >= 0.8 ** 2) {
        const referenceRms = Math.sqrt(
          (fullEnergy[end] - fullEnergy[bestStart]) / (n * stride),
        );
        const gain = level / referenceRms;
        if (
          !echo ||
          Math.abs(lag - echo.lag) <= lagTolerance ||
          elapsedSeconds - echo.at > 0.11
        )
          echo = {
            lag,
            gain,
            residual: knownPath ? 0.9 * knownPath.residual + 0.1 * residual : residual,
            at: elapsedSeconds,
          };
      }
      return "echo";
    }
    if (!echo || elapsedSeconds - echo.at > 0.65) return "unknown";
    // A brief noisy consonant may break waveform matching. Use the learned delay
    // and level through that gap, then require waveform evidence again.
    const echoEnd = elapsed - echo.lag;
    let referencePower = 0;
    for (
      let end = Math.max(levelWindow, echoEnd - lagTolerance);
      end <= Math.min(latest, echoEnd + lagTolerance);
      end++
    ) {
      referencePower = Math.max(
        referencePower,
        fullEnergy[end] - fullEnergy[end - levelWindow],
      );
    }
    const seen = Math.sqrt(referencePower / (levelWindow * stride)) * echo.gain;
    const observed = rms(samples.subarray(-512));
    if (observed > Math.max(0.025, seen * 1.2 + 0.01)) return "caller";
    return seen > 0.009 && elapsedSeconds - echo.at <= 0.11 ? "echo" : "unknown";
  };
}

function rms(samples: Float32Array) {
  let sum = 0;
  for (const value of samples) sum += value * value;
  return Math.sqrt(sum / samples.length);
}

/**
 * Keep the microphone open between replies. While the speaker is active,
 * reject residual echo and let sustained near-end speech interrupt the reply.
 */
export async function protectPlayback(
  microphone: MediaStream,
  output: HTMLAudioElement,
  onSpeech: () => void,
  onSpeechEnd?: () => void,
) {
  const context = new AudioContext();
  try {
    await context.resume();
  } catch (error) {
    await context.close();
    throw error;
  }
  const source = context.createMediaStreamSource(microphone);
  const micLevel = context.createAnalyser();
  const speakerLevel = context.createAnalyser();
  const clipLevel = context.createAnalyser();
  micLevel.fftSize = 2048;
  speakerLevel.fftSize = clipLevel.fftSize = 512;
  const delayed = context.createDelay();
  // Preserve the first syllable while the detector decides whether to interrupt.
  delayed.delayTime.value = 0.085;
  const gate = context.createGain();
  const upstream = context.createMediaStreamDestination();
  source.connect(micLevel);
  source.connect(delayed).connect(gate).connect(upstream);

  const micSamples = new Float32Array(micLevel.fftSize);
  const micTail = micSamples.subarray(-speakerLevel.fftSize);
  const speakerSamples = new Float32Array(speakerLevel.fftSize);
  function speakerRms(analyser: AnalyserNode) {
    analyser.getFloatTimeDomainData(speakerSamples);
    return rms(speakerSamples);
  }

  let speaker: MediaStreamAudioSourceNode | undefined;
  let readback = false;
  let clipPlaying = false;
  let clipEcho:
    | { match: ReturnType<typeof classifyClipInput>; start: number; end: number }
    | undefined;
  let lastSpeech = -Infinity;
  let speaking = false;
  let consecutive = 0;
  let closed = false;
  const recentSpeaker = new Float32Array(Math.ceil(echoTailMs / frameMs));
  let frame = 0;
  output.muted = true;

  const timer = window.setInterval(() => {
    const now = performance.now();
    recentSpeaker[frame++ % recentSpeaker.length] = clipPlaying
      ? speakerRms(clipLevel)
      : speaker && !output.muted
        ? speakerRms(speakerLevel)
        : 0;
    const peak = Math.max(...recentSpeaker);
    const hearingReply = peak > 0.009;
    micLevel.getFloatTimeDomainData(micSamples);
    const local = rms(micTail);
    const audioTime = context.currentTime;
    if (clipEcho && audioTime - clipEcho.end > clipEchoTailSeconds)
      clipEcho = undefined;
    const clipInput =
      local > 0.009 &&
      clipEcho?.match(
        micSamples,
        audioTime - clipEcho.start,
        Math.min(audioTime, clipEcho.end) - clipEcho.start,
      );
    const threshold = hearingReply && clipInput !== "caller"
      ? Math.max(0.025, peak * 1.05 + 0.008)
      : 0.025;
    consecutive = local > threshold && clipInput !== "echo" ? consecutive + 1 : 0;
    if (consecutive >= 3) {
      if (now - lastSpeech > speechGapMs) {
        speaking = true;
        output.muted = true;
        onSpeech();
      }
      lastSpeech = now;
    }
    if (speaking && now - lastSpeech > speechGapMs) {
      speaking = false;
      onSpeechEnd?.();
    }
    gate.gain.value =
      (!hearingReply && !clipEcho) || now - lastSpeech <= speechGapMs ? 1 : 0;
  }, frameMs);

  return {
    microphone: upstream.stream,
    setSpeaker(stream: MediaStream) {
      speaker?.disconnect();
      speaker = context.createMediaStreamSource(stream);
      speaker.connect(speakerLevel);
    },
    allowReply() {
      if (!readback && !closed) output.muted = false;
    },
    setReadback(active: boolean) {
      if (closed) return;
      readback = active;
      if (active) output.muted = true;
    },
    async playReadback(
      wav: ArrayBuffer,
      signal: AbortSignal,
      onStart: () => void,
    ) {
      const decoded = await context.decodeAudioData(wav);
      await context.resume();
      signal.throwIfAborted();
      const clip = context.createBufferSource();
      clip.buffer = decoded;
      clip.connect(clipLevel);
      clip.connect(context.destination);
      const echo = {
        match: classifyClipInput(
          decoded.getChannelData(0),
          context.sampleRate,
          micSamples.length,
        ),
        start: context.currentTime,
        end: Infinity,
      };
      return new Promise<void>((resolve, reject) => {
        let guard: number | undefined;
        const finish = () => {
          window.clearTimeout(guard);
          signal.removeEventListener("abort", interrupt);
          clip.onended = null;
          clip.disconnect();
          clipPlaying = false;
        };
        const interrupt = () => {
          echo.end = context.currentTime;
          clip.stop();
          finish();
          reject(signal.reason);
        };
        signal.addEventListener("abort", interrupt, { once: true });
        clip.onended = () => {
          echo.end = context.currentTime;
          clipPlaying = false;
          // The microphone detector samples multiple frames. Keep it armed at the playback boundary.
          guard = window.setTimeout(() => {
            finish();
            resolve();
          }, 100);
        };
        clipPlaying = true;
        clipEcho = echo;
        echo.start = context.currentTime;
        clip.start();
        onStart();
      });
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      output.muted = true;
      upstream.stream.getTracks().forEach((track) => track.stop());
      void context.close();
    },
  };
}
