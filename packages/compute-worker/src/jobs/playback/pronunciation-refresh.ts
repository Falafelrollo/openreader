import { createHash } from 'node:crypto';
import { normalizeToMp3, MP3_ENCODER_DELAY_SEC, MP3_FRAME_DURATION_MS, parseMp3FrameLengths } from '@openreader/tts/audio-format';
import { mapSpeechTextSegments, normalizeSpeechText, remapSpeechAlignment, speechTextSection } from '@openreader/tts/speech-text';
import { normalizeLocator, normalizeSegmentText } from '@openreader/tts/segments';
import { normalizeVoiceCustomization } from '@openreader/tts/voice-customization';
import type { ArtifactStorage } from '../../infrastructure/storage';
import type { TtsPlaybackSegmentInput } from './plan';
import type { SpokenText } from '@openreader/tts/speech-text';
import { kokoroMedialApostropheChanges, synthesizeKokoro } from '../../inference/kokoro/engine';
import { mapWordsToSentenceOffsets } from '../../inference/whisper/timestamps';
import { parseTtsSettings, readPersistedTtsPlaybackPlanSegments } from './plan';
import { resolveEffectiveTtsSettings } from './provider-settings';
import { withAbortableTimeout } from './segment-generation';
import { stripId3Tag } from './ffmpeg-export';
import type { TtsVoicePreviewDeps } from './voice-preview';

export const PRONUNCIATION_REFRESH_REVISION = 'kokoro-medial-apostrophes-v1';
export const PRONUNCIATION_REFRESH_PAGE_SIZE = 256;
export type PronunciationRefreshRequest = {
  documentId: string; documentVersion: number; readerType: 'pdf' | 'epub' | 'html';
  planObjectKey: string; planIncarnation: string; settingsJson: string;
  action: 'preview' | 'render'; offset?: number; ordinal?: number;
};

type Dependencies = Pick<TtsVoicePreviewDeps, 'resolveCredentials' | 'acquireProviderCapacity' | 'synthesisTimeoutMs' | 'getGenerationSettings'> & {
  storage: Pick<ArtifactStorage, 'readObject'>;
};

export class PronunciationRefreshRejected extends Error {
  constructor(public readonly reason: string) { super(reason); }
}

// Artifacts are immutable within a plan incarnation. The same canonical key
// can be rebuilt after cache eviction, so include the owned operation identity.
// Public requests independently resolve the current owned
// plan before calling this worker. Never key by document or ordinal alone.
const PLAN_CACHE_TTL_MS = 180_000;
const PLAN_CACHE_LIMIT = 2;
const PLAN_CACHE_BYTES = 96 * 1024 * 1024;
type MappedPlan = { plan: TtsPlaybackSegmentInput[]; byOrdinal: Map<number, TtsPlaybackSegmentInput>; mapped: Map<number, SpokenText> };
type CachedPlan = MappedPlan & { expires: number; bytes: number };
const planCaches = new WeakMap<Dependencies['storage'], Map<string, CachedPlan>>();

async function mappedRefreshPlan(input: PronunciationRefreshRequest, deps: Dependencies,
  settings: ReturnType<typeof parseTtsSettings>, signal?: AbortSignal): Promise<MappedPlan> {
  signal?.throwIfAborted();
  const cacheKey = createHash('sha256').update(JSON.stringify([input.planObjectKey, input.documentId,
    input.documentVersion, input.readerType, input.planIncarnation, input.settingsJson])).digest('hex');
  let cache = planCaches.get(deps.storage);
  if (!cache) { cache = new Map(); planCaches.set(deps.storage, cache); }
  const now = Date.now();
  for (const [key, entry] of cache) if (entry.expires <= now) cache.delete(key);
  const hit = cache.get(cacheKey);
  if (hit) {
    cache.delete(cacheKey);
    cache.set(cacheKey, { ...hit, expires: now + PLAN_CACHE_TTL_MS });
    return hit;
  }
  const plan = await readPersistedTtsPlaybackPlanSegments(deps.storage, input.planObjectKey, input);
  signal?.throwIfAborted();
  if (!plan?.length) throw new PronunciationRefreshRejected('The reading plan is no longer available');
  const mapped = mapSpeechTextSegments(plan, normalizeSpeechText(settings.speechText),
    segment => speechTextSection(normalizeLocator(segment.locator as never)));
  const byOrdinal = new Map(plan.map(segment => [segment.ordinal, segment]));
  signal?.throwIfAborted();
  // Conservative memory estimate, including source offsets and locator objects.
  const bytes = plan.reduce((n, segment) => n + 384 + 2 * (segment.text.length +
    (segment.segmentKey?.length ?? 0) + JSON.stringify(segment.locator ?? null).length), 0)
    + [...mapped.values()].reduce((n, value) => n + 128 + value.text.length * 2 + (value.sourceOffsets?.length ?? 0) * 8, 0);
  const result = { plan, mapped, byOrdinal };
  if (bytes <= PLAN_CACHE_BYTES) {
    cache.delete(cacheKey);
    let used = [...cache.values()].reduce((n, entry) => n + entry.bytes, 0);
    while (cache.size && (cache.size >= PLAN_CACHE_LIMIT || used + bytes > PLAN_CACHE_BYTES)) {
      const oldest = cache.keys().next().value!;
      used -= cache.get(oldest)!.bytes;
      cache.delete(oldest);
    }
    cache.set(cacheKey, { ...result, bytes, expires: Date.now() + PLAN_CACHE_TTL_MS });
  }
  return result;
}

/**
 * Produces a separate corrected fragment, not a mutation of the canonical
 * timeline or an export. The caller can keep the existing audio until it
 * validates the replacement. All source text and settings come from the
 * prepared, owned plan, not from a client-supplied sentence or voice.
 */
export async function pronunciationRefresh(input: PronunciationRefreshRequest, deps: Dependencies, signal?: AbortSignal) {
  const settings = parseTtsSettings(input.settingsJson);
  if (settings.providerType !== 'kokoro-local') throw new PronunciationRefreshRejected('Only local Kokoro playback is supported');
  if (settings.audioStorageFormat && settings.audioStorageFormat !== 'mp3') {
    throw new PronunciationRefreshRejected('Selective refresh currently requires MP3 playback');
  }
  const credentials = await deps.resolveCredentials(settings.providerRef, signal ? { signal } : {});
  if (credentials.providerType !== 'kokoro-local') throw new PronunciationRefreshRejected('Only local Kokoro playback is supported');
  const effective = resolveEffectiveTtsSettings(settings, credentials);
  const { plan, mapped, byOrdinal } = await mappedRefreshPlan(input, deps, settings, signal);
  const source = (segment: typeof plan[number]) => normalizeSegmentText(segment.text);
  const mapping = (segment: typeof plan[number]) => mapped.get(segment.ordinal) ?? { text: source(segment) };
  // No provider calls or generation during preview; model loading and
  // phonemization are still bounded by the request's admission/worker slot.
  const selected = input.ordinal === undefined ? undefined : byOrdinal.get(input.ordinal);
  const page = input.action === 'preview'
    ? plan.slice(input.offset ?? 0, (input.offset ?? 0) + PRONUNCIATION_REFRESH_PAGE_SIZE)
    : selected === undefined ? [] : [selected];
  if (input.action === 'render' && page.length !== 1) throw new PronunciationRefreshRejected('Invalid sentence ordinal');
  if (input.action === 'preview' && (input.offset ?? 0) >= plan.length) throw new PronunciationRefreshRejected('Invalid preview offset');
  const release = await (deps.acquireProviderCapacity?.({ providerRef: credentials.providerRef, characters: input.action === 'render' ? source(page[0]!).length : 1, signal }) ?? Promise.resolve(async () => undefined));
  const timeoutMs = Math.min(90_000, deps.getGenerationSettings?.().ttsUpstreamTimeoutMs ?? deps.synthesisTimeoutMs);
  try {
    const changes = await withAbortableTimeout(() => kokoroMedialApostropheChanges(page.map(segment => mapping(segment).text), effective.voice), timeoutMs, 'pronunciation refresh preview', signal);
    const revision = PRONUNCIATION_REFRESH_REVISION;
    if (input.action === 'preview') {
      const next = (input.offset ?? 0) + page.length;
      return { revision, count: plan.length, ordinals: page.filter((_, n) => changes[n]).map(segment => segment.ordinal), nextOffset: next < plan.length ? next : null };
    }
    const segment = page[0]!;
    if (!changes[0]) throw new PronunciationRefreshRejected('This sentence does not need the pronunciation refresh');
    const spoken = mapping(segment);
    if (!spoken.text.trim() || spoken.text.length > 2000) throw new PronunciationRefreshRejected('Sentence too long for selective refresh');
    const { wav, words } = await withAbortableTimeout(synthesisSignal => synthesizeKokoro({
      text: spoken.text, voice: effective.voice, speed: effective.nativeSpeed,
      customization: normalizeVoiceCustomization(effective.voiceCustomization),
    }, synthesisSignal), timeoutMs, 'pronunciation refresh synthesis', signal);
    const audio = stripId3Tag(await normalizeToMp3(wav, signal));
    if (!audio.length || audio.length > 3_200_000) throw new PronunciationRefreshRejected('Correction audio exceeds the cache limit');
    const frames = parseMp3FrameLengths(audio);
    if (!frames.length || frames.reduce((sum, size) => sum + size, 0) !== audio.length) throw new PronunciationRefreshRejected('Invalid MP3 frames');
    const durationMs = Math.round(frames.length * MP3_FRAME_DURATION_MS);
    if (durationMs <= 0 || durationMs > 180_000) throw new PronunciationRefreshRejected('Invalid correction duration');
    const aligned = remapSpeechAlignment(source(segment), spoken, {
      ...mapWordsToSentenceOffsets(spoken.text, words.map(word => ({
        word: word.word, start: word.start + MP3_ENCODER_DELAY_SEC, end: word.end + MP3_ENCODER_DELAY_SEC,
      }))), sentenceIndex: segment.ordinal,
    });
    if (!aligned.words.length) throw new PronunciationRefreshRejected('Correction word timings unavailable');
    return { revision, ordinal: segment.ordinal, segmentKey: segment.segmentKey,
      textHash: createHash('sha256').update(source(segment)).digest('hex'),
      audioHash: createHash('sha256').update(audio).digest('hex'),
      audio: audio.toString('base64'), durationMs, alignment: aligned };
  } finally { await release().catch(() => undefined); }
}
