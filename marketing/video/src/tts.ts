/**
 * Voiceover synthesizer with multi-tier free fallback chain:
 *   1. Primary:   Gemini AI TTS (`gemini-2.5-flash-preview-tts`) using
 *                 round-robin key rotation across GEMINI_API_KEYS. Outputs
 *                 24kHz 16-bit mono PCM wrapped as .wav (unlocking real audio
 *                 waveform lip-sync via extractWavCadence).
 *   2. Secondary: Microsoft Edge neural TTS (`node-edge-tts`), automatically
 *                 selecting hi-IN voices for Devanagari and en-IN for Latin.
 *   3. Tertiary:  Free Google `translate_tts` fallback if Edge returns 403.
 *
 * (Optional: set TTS_PRIMARY=sarvam with SARVAM_API_KEY to put Sarvam first.)
 *
 * Clips land in public/audio/narration/ BEFORE bundle() runs so Remotion's
 * staticFile() serves them cleanly.
 */
import path from 'node:path';
import crypto from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { EdgeTTS } from 'node-edge-tts';
import { parseFile } from 'music-metadata';
import { hinglishEnabled } from './hinglish';

const NARRATION_SUBDIR = 'audio/narration';
const NARRATION_DIR = path.join(process.cwd(), 'public', NARRATION_SUBDIR);

const DEFAULT_VOICE = process.env.TTS_VOICE || 'en-IN-NeerjaNeural';
const EDGE_HINDI_VOICE = 'hi-IN-SwaraNeural';

const GEMINI_TTS_MODEL = process.env.GEMINI_TTS_MODEL || 'gemini-2.5-flash-preview-tts';
const GEMINI_TTS_SAMPLE_RATE = 24000;
const GEMINI_MAX_CONCURRENT = 3;
// The preview TTS model regularly takes 20-30s under load; 25s aborted good calls.
const GEMINI_TTS_TIMEOUT_MS = Number(process.env.GEMINI_TTS_TIMEOUT_MS || 45_000);

const SARVAM_TTS_URL = 'https://api.sarvam.ai/text-to-speech';
const SARVAM_MAX_CHARS = 2400;

/** Which synthesizer produced a clip, best first. Used to keep ONE voice per
 * video — see synthesizeNarrationSet(). */
export type TtsEngine = 'sarvam' | 'gemini' | 'edge' | 'google';
const ENGINE_TIER: Record<TtsEngine, number> = { sarvam: 0, gemini: 1, edge: 2, google: 3 };

export type NarrationClip = { src: string; durationSec: number; engine?: TtsEngine };
export type SpeakerRole = 'arjun' | 'priya' | 'narrator';

const PRONUNCIATION_FIXES: [RegExp, string][] = [
  [/\bJEE\b/g, 'J. E. E.'],
  [/\blive\b/gi, 'laiv'],
  [/\bIES\b/g, 'I. E. S.'],
  [/\bCIL\b/g, 'C. I. L.'],
];

function fixPronunciation(text: string): string {
  return PRONUNCIATION_FIXES.reduce((t, [re, sub]) => t.replace(re, sub), text);
}

function hasDevanagari(text: string): boolean {
  return /[ऀ-ॿ]/.test(text);
}

/* ── Gemini TTS Rotation & Concurrency State (CI-safe) ── */
let geminiKeyCursor = 0;
const exhaustedGeminiKeys = new Set<string>();
let activeGeminiCalls = 0;
const geminiWaitQueue: Array<() => void> = [];

async function withGeminiSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeGeminiCalls >= GEMINI_MAX_CONCURRENT) {
    await new Promise<void>((resolve) => geminiWaitQueue.push(resolve));
  }
  activeGeminiCalls++;
  try {
    return await fn();
  } finally {
    activeGeminiCalls--;
    const next = geminiWaitQueue.shift();
    if (next) next();
  }
}

function getGeminiKeys(): string[] {
  return (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean);
}

function geminiVoiceFor(speaker?: SpeakerRole): string {
  if (speaker === 'arjun') return process.env.GEMINI_TTS_VOICE_MALE || 'Puck';
  if (speaker === 'priya') return process.env.GEMINI_TTS_VOICE_FEMALE || 'Kore';
  return process.env.GEMINI_TTS_VOICE || 'Kore';
}

function geminiStylePrefix(speaker?: SpeakerRole): string {
  if (speaker === 'arjun') {
    return 'Speak briskly and naturally in an expressive Indian student voice (clear Indian English and Hinglish pronunciation): ';
  }
  if (speaker === 'priya') {
    return 'Speak warmly, briskly, and confidently like a friendly Indian exam mentor (clear Indian English and Hinglish pronunciation): ';
  }
  return 'Speak briskly and energetically at a YouTube Shorts pace with clear Indian English and Hinglish pronunciation: ';
}

/** Wraps raw 24kHz 16-bit mono PCM bytes with a standard 44-byte RIFF/WAVE header. */
function pcm24kMonoToWav(pcm: Buffer, sampleRate: number = GEMINI_TTS_SAMPLE_RATE): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20);  // Linear PCM
  header.writeUInt16LE(1, 22);  // Mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // Byte rate
  header.writeUInt16LE(2, 32);  // Block align
  header.writeUInt16LE(16, 34); // Bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function synthesizeWithGemini(
  text: string,
  name: string,
  speaker?: SpeakerRole,
): Promise<NarrationClip> {
  const allKeys = getGeminiKeys();
  const available = allKeys.filter((k) => !exhaustedGeminiKeys.has(k));
  const pool = available.length > 0 ? available : allKeys;
  if (pool.length === 0) {
    throw new Error('GEMINI_API_KEYS not set');
  }

  // Round-robin start offset spreads Promise.all bursts across keys cleanly
  const startIdx = geminiKeyCursor++ % pool.length;
  const orderedKeys = [...pool.slice(startIdx), ...pool.slice(0, startIdx)];
  const voiceName = geminiVoiceFor(speaker);
  const promptText = `${geminiStylePrefix(speaker)}${text}`;

  let lastError = 'no keys succeeded';
  for (const key of orderedKeys) {
    try {
      const wavBuf = await withGeminiSlot(async () => {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_TTS_MODEL}:generateContent?key=${key}`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: promptText }] }],
            generationConfig: {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: { prebuiltVoiceConfig: { voiceName } },
              },
            },
          }),
          signal: AbortSignal.timeout(GEMINI_TTS_TIMEOUT_MS),
        });

        const data = (await res.json().catch(() => ({}))) as {
          error?: { code?: number; status?: string; message?: string };
          candidates?: Array<{
            content?: {
              parts?: Array<{ inlineData?: { mimeType?: string; data?: string } }>;
            };
          }>;
        };

        if (res.status === 429 || res.status === 403 || data.error?.status === 'RESOURCE_EXHAUSTED') {
          exhaustedGeminiKeys.add(key);
          throw new Error(`quota/rate (${res.status}): ${data.error?.message?.slice(0, 120) || 'exhausted'}`);
        }
        if (!res.ok || data.error) {
          const msg = data.error?.message || `HTTP ${res.status}`;
          if (/quota|exhausted|rate|RESOURCE_EXHAUSTED/i.test(msg)) {
            exhaustedGeminiKeys.add(key);
          }
          throw new Error(msg);
        }

        const inline = data.candidates?.[0]?.content?.parts?.[0]?.inlineData;
        if (!inline?.data) {
          throw new Error('Gemini TTS returned no inline audio data');
        }
        const rawBytes = Buffer.from(inline.data, 'base64');
        const mime = inline.mimeType || '';
        const rateMatch = mime.match(/rate=(\d+)/);
        const rate = rateMatch ? Number(rateMatch[1]) : GEMINI_TTS_SAMPLE_RATE;

        // If Gemini already returned WAV/RIFF bytes use directly, otherwise wrap PCM -> WAV
        return rawBytes.subarray(0, 4).toString('ascii') === 'RIFF'
          ? rawBytes
          : pcm24kMonoToWav(rawBytes, rate);
      });

      const file = path.join(NARRATION_DIR, `${name}.wav`);
      writeFileSync(file, wavBuf);
      const durationSec = (await parseFile(file)).format.duration ?? 0;
      if (durationSec <= 0) throw new Error('empty Gemini TTS WAV');
      return { src: `${NARRATION_SUBDIR}/${name}.wav`, durationSec };
    } catch (e) {
      lastError = (e as Error).message;
      // Continue rotating to next key in pool
    }
  }
  throw new Error(`all ${orderedKeys.length} Gemini key(s) failed (${lastError})`);
}

async function synthesizeWithSarvam(
  text: string,
  name: string,
  apiKey: string,
  speaker?: SpeakerRole,
): Promise<NarrationClip> {
  const body: Record<string, unknown> = {
    text: text.slice(0, SARVAM_MAX_CHARS),
    target_language_code: hasDevanagari(text) ? 'hi-IN' : 'en-IN',
    model: 'bulbul:v3',
    pace: 1.08,
    speech_sample_rate: 24000,
  };
  const envVoice =
    speaker === 'arjun'
      ? process.env.SARVAM_VOICE_MALE || process.env.SARVAM_VOICE
      : speaker === 'priya'
      ? process.env.SARVAM_VOICE_FEMALE || process.env.SARVAM_VOICE
      : process.env.SARVAM_VOICE;
  if (envVoice) body.speaker = envVoice;

  const res = await fetch(SARVAM_TTS_URL, {
    method: 'POST',
    headers: { 'api-subscription-key': apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const data = (await res.json().catch(() => ({}))) as { audios?: string[]; error?: { message?: string } };
  if (!res.ok || !data.audios?.[0]) {
    throw new Error(`Sarvam TTS HTTP ${res.status}: ${data.error?.message ?? JSON.stringify(data).slice(0, 200)}`);
  }
  const file = path.join(NARRATION_DIR, `${name}.wav`);
  writeFileSync(file, Buffer.from(data.audios[0], 'base64'));
  const durationSec = (await parseFile(file)).format.duration ?? 0;
  if (durationSec <= 0) throw new Error('empty Sarvam narration file');
  return { src: `${NARRATION_SUBDIR}/${name}.wav`, durationSec };
}

/** Hindi voices whenever Hinglish narration is on, not per line: picking by
 * "does THIS line contain Devanagari" swapped hi-IN/en-IN voices mid-video
 * (English hook line vs Hinglish beats). hi-IN voices read Latin terms fine. */
function useHindiVoice(text: string): boolean {
  return hasDevanagari(text) || hinglishEnabled();
}

function edgeVoiceFor(text: string, speaker?: SpeakerRole): string {
  const hindi = useHindiVoice(text);
  if (speaker === 'arjun') return hindi ? 'hi-IN-MadhurNeural' : 'en-IN-PrabhatNeural';
  if (speaker === 'priya') return hindi ? EDGE_HINDI_VOICE : 'en-IN-NeerjaNeural';
  return hindi ? EDGE_HINDI_VOICE : DEFAULT_VOICE;
}

async function synthesizeWithEdge(text: string, name: string, speaker?: SpeakerRole): Promise<NarrationClip> {
  const file = path.join(NARRATION_DIR, `${name}.mp3`);
  const tts = new EdgeTTS({
    voice: edgeVoiceFor(text, speaker),
    outputFormat: 'audio-24khz-96kbitrate-mono-mp3',
    rate: '+8%',
    timeout: 15_000,
  });
  await tts.ttsPromise(text, file);
  const durationSec = (await parseFile(file)).format.duration ?? 0;
  if (durationSec <= 0) throw new Error('empty narration file');
  return { src: `${NARRATION_SUBDIR}/${name}.mp3`, durationSec };
}

function splitTtsChunks(text: string, maxLen: number = 175): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const chunks: string[] = [];
  let cur = '';
  for (const w of words) {
    if (cur.length + w.length + 1 > maxLen && cur.length > 0) {
      chunks.push(cur);
      cur = w;
    } else {
      cur = cur ? `${cur} ${w}` : w;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

/** Free zero-key tertiary fallback when both Gemini TTS and Edge TTS fail. */
async function synthesizeWithGoogleTts(text: string, name: string): Promise<NarrationClip> {
  const chunks = splitTtsChunks(text, 175);
  const buffers: Buffer[] = [];
  const tl = useHindiVoice(text) ? 'hi' : 'en-IN';
  for (const chunk of chunks) {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunk)}&tl=${tl}&client=tw-ob`;
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Google TTS HTTP ${res.status}`);
    }
    const arr = await res.arrayBuffer();
    buffers.push(Buffer.from(arr));
  }
  const file = path.join(NARRATION_DIR, `${name}.mp3`);
  writeFileSync(file, Buffer.concat(buffers));
  const durationSec = (await parseFile(file)).format.duration ?? 0;
  if (durationSec <= 0) throw new Error('empty Google TTS narration file');
  return { src: `${NARRATION_SUBDIR}/${name}.mp3`, durationSec };
}

async function readCachedClip(cachedName: string, ext: 'wav' | 'mp3'): Promise<NarrationClip | null> {
  const cachedFile = path.join(NARRATION_DIR, `${cachedName}.${ext}`);
  if (!existsSync(cachedFile)) return null;
  try {
    const durationSec = (await parseFile(cachedFile)).format.duration ?? 0;
    if (durationSec > 0) {
      return { src: `${NARRATION_SUBDIR}/${cachedName}.${ext}`, durationSec };
    }
  } catch {
    // Re-synthesize if corrupt
  }
  return null;
}

export type SynthesizeOptions = {
  /** Skip every engine better than this one. synthesizeNarrationSet() uses it
   * to re-voice clips down to the worst engine a video needed. */
  minEngine?: TtsEngine;
};

export async function synthesizeNarration(
  text: string,
  name: string,
  speaker?: SpeakerRole,
  opts: SynthesizeOptions = {},
): Promise<NarrationClip | null> {
  const cleaned = fixPronunciation(text.replace(/\s+/g, ' ').trim());
  if (!cleaned) return null;
  mkdirSync(NARRATION_DIR, { recursive: true });

  const minTier = opts.minEngine ? ENGINE_TIER[opts.minEngine] : 0;
  const allowed = (engine: TtsEngine) => ENGINE_TIER[engine] >= minTier;
  const tag = (clip: NarrationClip, engine: TtsEngine): NarrationClip => ({ ...clip, engine });

  const hasGemini = getGeminiKeys().length > 0;
  const sarvamKey = process.env.SARVAM_API_KEY;
  const sarvamFirst = process.env.TTS_PRIMARY === 'sarvam' && Boolean(sarvamKey);

  const geminiVoice = geminiVoiceFor(speaker);
  const geminiHash = crypto
    .createHash('sha256')
    .update(`gemini_${GEMINI_TTS_MODEL}_${geminiVoice}_${cleaned}`)
    .digest('hex')
    .slice(0, 16);
  const edgeVoice = edgeVoiceFor(cleaned, speaker);
  const fallbackHash = crypto
    .createHash('sha256')
    .update(`${speaker || 'default'}_${edgeVoice}_${cleaned}`)
    .digest('hex')
    .slice(0, 16);

  // 1. Optional Sarvam override (only if explicitly requested via TTS_PRIMARY=sarvam)
  if (sarvamFirst && sarvamKey && allowed('sarvam')) {
    const sarvamHash = crypto
      .createHash('sha256')
      .update(`sarvam_${speaker || 'default'}_${process.env.SARVAM_VOICE || 'default'}_${cleaned}`)
      .digest('hex')
      .slice(0, 16);
    const cachedSarvam = await readCachedClip(`${name}_${sarvamHash}`, 'wav');
    if (cachedSarvam) return tag(cachedSarvam, 'sarvam');
    try {
      return tag(await synthesizeWithSarvam(cleaned, `${name}_${sarvamHash}`, sarvamKey, speaker), 'sarvam');
    } catch (e) {
      console.warn(`[tts] Sarvam "${name}" failed — falling back to Gemini TTS: ${(e as Error).message}`);
    }
  }

  // 2. Primary: Gemini AI TTS (rotated GEMINI_API_KEYS -> .wav)
  if (hasGemini && allowed('gemini')) {
    const cachedGemini = await readCachedClip(`${name}_${geminiHash}`, 'wav');
    if (cachedGemini) return tag(cachedGemini, 'gemini');
    try {
      return tag(await synthesizeWithGemini(cleaned, `${name}_${geminiHash}`, speaker), 'gemini');
    } catch (e) {
      console.warn(`[tts] Gemini TTS "${name}" failed — falling back to Edge TTS: ${(e as Error).message}`);
    }
  }

  // 3. Secondary: Microsoft Edge TTS (.mp3)
  if (allowed('edge')) {
    const cachedFallback = await readCachedClip(`${name}_${fallbackHash}`, 'mp3');
    if (cachedFallback) return tag(cachedFallback, 'edge');
    try {
      return tag(await synthesizeWithEdge(cleaned, `${name}_${fallbackHash}`, speaker), 'edge');
    } catch (e) {
      console.warn(`[tts] Edge TTS "${name}" failed — falling back to Google TTS: ${(e as Error).message}`);
    }
  }

  // 4. Tertiary: Google translate_tts (.mp3) — own cache name, so a cached
  // Google clip is never mistaken for an Edge one.
  const cachedGoogle = await readCachedClip(`${name}_${fallbackHash}_g`, 'mp3');
  if (cachedGoogle) return tag(cachedGoogle, 'google');
  try {
    return tag(await synthesizeWithGoogleTts(cleaned, `${name}_${fallbackHash}_g`), 'google');
  } catch (e) {
    console.warn(`[tts] Narration "${name}" failed — continuing silent: ${(e as Error).message}`);
    return null;
  }
}

export type NarrationRequest = { text: string | null | undefined; name: string };

/**
 * Voices every line of ONE video with the same engine (hence the same voice).
 *
 * synthesizeNarration() falls back per clip, so a video whose Gemini quota ran
 * out halfway used to ship Gemini → Edge → Google voices back to back — three
 * different people narrating one 30s Short. Here, once every clip is done:
 *   1. clips that fell to a worse engine are retried ONCE from the top — most
 *      falls are transient (Gemini timeouts), and downgrading the whole video
 *      to the robotic Google voice over one slow call is the worst outcome;
 *   2. if voices still differ, the better clips are re-voiced down to the worst
 *      engine used. Re-voicing can itself fall further (Edge 403 → Google), so
 *      it loops until the set agrees.
 * Order of the result matches `items`.
 */
export async function synthesizeNarrationSet(
  items: NarrationRequest[],
  speaker?: SpeakerRole,
): Promise<(NarrationClip | null)[]> {
  const run = (item: NarrationRequest, minEngine?: TtsEngine) =>
    item.text?.trim() ? synthesizeNarration(item.text, item.name, speaker, { minEngine }) : Promise.resolve(null);

  let clips = await Promise.all(items.map((item) => run(item)));

  const tierOf = (c: NarrationClip | null) => (c?.engine ? ENGINE_TIER[c.engine] : Infinity);
  const best = Math.min(...clips.map(tierOf));
  const fallen = clips.map((c, i) => (c?.engine && tierOf(c) > best ? i : -1)).filter((i) => i >= 0);
  if (Number.isFinite(best) && fallen.length > 0) {
    console.warn(`[tts] ${fallen.length} clip(s) fell back — retrying them once before unifying voices.`);
    const retried = await Promise.all(fallen.map((i) => run(items[i]!)));
    clips = clips.map((c, i) => {
      const k = fallen.indexOf(i);
      const r = k >= 0 ? retried[k] : null;
      return r && tierOf(r) < tierOf(c) ? r : c;
    });
  }

  for (let pass = 0; pass < 3; pass++) {
    const engines = clips.filter((c): c is NarrationClip => !!c?.engine).map((c) => c.engine!);
    if (engines.length === 0) break;
    const worst = engines.reduce((a, b) => (ENGINE_TIER[b] > ENGINE_TIER[a] ? b : a));
    const mismatched = clips.map((c, i) => (c?.engine && c.engine !== worst ? i : -1)).filter((i) => i >= 0);
    if (mismatched.length === 0) break;
    console.warn(`[tts] Mixed voices in one video (${[...new Set(engines)].join(', ')}) — re-voicing ${mismatched.length} clip(s) with ${worst}.`);
    const redone = await Promise.all(mismatched.map((i) => run(items[i]!, worst)));
    clips = clips.map((c, i) => {
      const k = mismatched.indexOf(i);
      return k >= 0 ? redone[k] ?? c : c;
    });
  }
  return clips;
}
