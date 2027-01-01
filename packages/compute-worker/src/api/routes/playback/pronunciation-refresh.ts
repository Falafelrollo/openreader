import { z } from 'zod';
import { pronunciationRefresh, PronunciationRefreshRejected } from '../../../jobs/playback/pronunciation-refresh';
import type { ComputeWorkerRouteContext } from '../../route-context';
import { apiErrorResponseSchema, jsonSchema } from '../../schemas';
import { classifyVoicePreviewError } from './voice-preview';

const requestSchema = z.object({
  documentId: z.string().regex(/^[a-f0-9]{64}$/),
  documentVersion: z.number().int().nonnegative(),
  readerType: z.enum(['pdf', 'epub', 'html']),
  planObjectKey: z.string().min(1).max(2048),
  planIncarnation: z.string().regex(/^[a-f0-9]{64}$/),
  settingsJson: z.string().min(1).max(50000),
  action: z.enum(['preview', 'render']),
  offset: z.number().int().nonnegative().max(10_000_000).optional(),
  ordinal: z.number().int().nonnegative().max(10_000_000).optional(),
}).strict().refine(value => value.action === 'preview' ? value.ordinal === undefined : value.ordinal !== undefined && value.offset === undefined);
const revision = z.string();
const responseSchema = z.union([
  z.object({ revision, count: z.number(), ordinals: z.array(z.number()), nextOffset: z.number().nullable() }),
  z.object({ revision, ordinal: z.number(), segmentKey: z.string().nullable(), textHash: z.string(), audioHash: z.string(), audio: z.string(), durationMs: z.number(),
    alignment: z.object({ sentence: z.string(), sentenceIndex: z.number(), words: z.array(z.object({
      text: z.string(), startSec: z.number(), endSec: z.number(), charStart: z.number().optional(), charEnd: z.number().optional(),
    })) }) }),
]);

export function registerPronunciationRefreshRoute(context: ComputeWorkerRouteContext) {
  context.app.post('/v1/tts-playback/pronunciation-refresh', {
    schema: {
      body: jsonSchema(requestSchema),
      response: { 200: jsonSchema(responseSchema), 400: jsonSchema(apiErrorResponseSchema),
        409: jsonSchema(apiErrorResponseSchema), 429: jsonSchema(apiErrorResponseSchema),
        500: jsonSchema(apiErrorResponseSchema), 502: jsonSchema(apiErrorResponseSchema),
        503: jsonSchema(apiErrorResponseSchema), 504: jsonSchema(apiErrorResponseSchema) },
    },
  }, async (request, reply) => {
    const input = requestSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid pronunciation refresh request' });
    const abort = new AbortController();
    reply.raw.once('close', () => { if (!reply.raw.writableEnded) abort.abort(); });
    try {
      const result = await pronunciationRefresh(input.data, { ...context.ttsVoicePreview, storage: context.storage }, abort.signal);
      reply.header('Cache-Control', 'no-store');
      return reply.send(result);
    } catch (error) {
      if (abort.signal.aborted) return reply;
      if (error instanceof PronunciationRefreshRejected) return reply.code(409).send({ code: 'PRONUNCIATION_REFRESH_REJECTED', error: error.reason });
      const failure = classifyVoicePreviewError(error, 'Pronunciation refresh');
      if (failure.status === 429) reply.header('Retry-After', '5');
      return reply.code(failure.status).send({ code: failure.code, error: failure.error });
    }
  });
}
