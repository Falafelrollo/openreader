import { createHash } from 'node:crypto';
import { normalizeToMp3, MP3_ENCODER_DELAY_SEC, MP3_FRAME_DURATION_MS, parseMp3FrameLengths } from '@openreader/tts/audio-format';
import { mapSpeechTextSegments, normalizeSpeechText, remapSpeechAlignment, speechTextSection } from '@openreader/tts/speech-text';
import { normalizeLocator, normalizeSegmentText } from '@openreader/tts/segments';
import { normalizeVoiceCustomization } from '@openreader/tts/voice-customization';
import type { ArtifactStorage } from '../../infrastructure/storage';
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
  planObjectKey: string; settingsJson: string;
  action: 'preview' | 'render'; offset?: number; ordinal?: number;
};

type Dependencies = Pick<TtsVoicePreviewDeps, 'resolveCredentials' | 'acquireProviderCapacity' | 'synthesisTimeoutMs' | 'getGenerationSettings'> & {
  storage: Pick<ArtifactStorage, 'readObject'>;
};

export class PronunciationRefreshRejected extends Error {
  constructor(public readonly reason: string) { super(reason); }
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
  const plan = await readPersistedTtsPlaybackPlanSegments(deps.storage, input.planObjectKey, input);
  if (!plan?.length) throw new PronunciationRefreshRejected('The reading plan is no longer available');
  const mapped = mapSpeechTextSegments(plan, normalizeSpeechText(settings.speechText),
    segment => speechTextSection(normalizeLocator(segment.locator as never)));
  const source = (segment: typeof plan[number]) => normalizeSegmentText(segment.text);
  const mapping = (segment: typeof plan[number]) => mapped.get(segment.ordinal) ?? { text: source(segment) };
  // No provider calls or generation during preview; model loading and
  // phonemization are still bounded by the request's admission/worker slot.
  const page = input.action === 'preview'
    ? plan.slice(input.offset ?? 0, (input.offset ?? 0) + PRONUNCIATION_REFRESH_PAGE_SIZE)
    : plan.filter(segment => segment.ordinal === input.ordinal);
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
