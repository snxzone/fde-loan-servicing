import type { Result } from "./answer.ts";

export type VoiceReply = Result & {
  voicePrompt: string;
  voiceStartMs: number;
  voiceEndMs: number;
  voiceStreamId?: string;
};

function cleanTranscript(text: string) {
  return text
    .replace(/\[[^\]]*(?:\]|$)/g, "")
    .replace(/\((?:background noise|noise|music|silence|inaudible|unintelligible|crosstalk|breath\w*|sniff\w*|cough\w*|laugh\w*)(?:\)|$)/gi, "");
}

// Live can stream a sound annotation across deltas, or leave it unfinished.
export class SpeechDeltas {
  private insideAnnotation = false;
  private lastEnd = -1;

  start() {
    this.insideAnnotation = false;
  }

  read(text: string, start: number, end: number) {
    if (start - this.lastEnd > 2000) this.start();
    this.lastEnd = end;
    const opening = text.indexOf("[");
    const closing = text.indexOf("]");
    if (this.insideAnnotation || (closing !== -1 && (opening === -1 || closing < opening))) {
      if (closing === -1) return "";
      text = text.slice(closing + 1);
    }
    this.insideAnnotation = text.lastIndexOf("[") > text.lastIndexOf("]");
    return cleanTranscript(text);
  }
}

export function hasSpeechContent(text: string) {
  const words = cleanTranscript(text).toLowerCase().match(/[\p{L}\p{N}]+/gu);
  return Boolean(words?.some((word) => !/^(?:u+h+|u+m+|e+rm+|hm+|m+h*m+|ah+)$/.test(word)));
}

// Both Live connections report offsets on the same input-audio timeline.
export class VoiceTranscript {
  private chunks: { start: number; end: number; text: string; utterance: number }[] = [];
  private utterance = 0;
  private through = -1;
  private filter = new SpeechDeltas();

  start() {
    this.utterance++;
    this.filter.start();
  }
  add(start: number, end: number, text: string) {
    if (end <= this.through) return;
    const cleaned = this.filter.read(text, start, end);
    if (!cleaned) return;
    this.chunks.push({ start, end, text: cleaned, utterance: this.utterance });
  }
  prompts(before = Infinity) {
    const groups = new Map<number, string>();
    for (const chunk of this.chunks) {
      if (chunk.start < before)
        groups.set(chunk.utterance, (groups.get(chunk.utterance) ?? "") + chunk.text);
    }
    return [...groups.values()].map((s) => s.trim()).filter(hasSpeechContent);
  }
  acknowledge(from: number, through: number) {
    if (through <= this.through) return;
    const interrupted = this.prompts(from);
    this.through = through;
    this.chunks = this.chunks.filter((c) => c.start >= through && c.end > through);
    return interrupted;
  }
}
