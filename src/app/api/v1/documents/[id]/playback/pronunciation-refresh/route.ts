import { randomUUID } from 'node:crypto';
import { pronunciationRefreshIdentity } from '@/lib/server/tts/pronunciation-refresh-identity';
import { NextRequest, NextResponse } from 'next/server';
import { readApiJson } from '@/lib/server/api/body';
import { apiRequest } from '@/lib/server/api/request';
import { apiErrorResponse } from '@/lib/server/api/responses';
import { ComputeWorkerClient, isComputeWorkerAvailable, computeWorkerRefusal } from '@/lib/server/compute-worker/client';
import { isValidDocumentId } from '@/lib/server/documents/blobstore';
import { resolveOwnedReaderPreparation } from '@/lib/server/reader/bootstrap';
import { resolveUserDocumentScope } from '@/lib/server/tts/segments-auth';
import { getRuntimeConfig } from '@/lib/server/admin/settings';
import { activateComputeAdmission, finishComputeAdmission, reserveComputeAdmission } from '@/lib/server/compute-limits/admission';
import { consumeComputeUsage } from '@/lib/server/compute-limits/usage';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return apiRequest(request, 'audio:generate', async principal => {
    if (!principal.scopes.includes('documents:read')) return apiErrorResponse(403, 'INSUFFICIENT_SCOPE', 'This request also needs documents:read.');
    const documentId = (await context.params).id.trim().toLowerCase();
    if (!isValidDocumentId(documentId)) return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid document ID.');
    const scope = await resolveUserDocumentScope(principal, documentId);
    if (!scope) return apiErrorResponse(404, 'DOCUMENT_NOT_FOUND', 'Document not found.');
    if (!isComputeWorkerAvailable()) return apiErrorResponse(503, 'COMPUTE_WORKER_REQUIRED', 'Compute worker is required.');
    const body = await readApiJson(request, 4096);
    const { planId, planSignature, action, offset, ordinal, identity } = body;
    const validNumber = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 10_000_000;
    if (typeof planId !== 'string' || typeof planSignature !== 'string' || (action !== 'preview' && action !== 'render')
      || (action === 'preview' && (ordinal !== undefined || (offset !== undefined && !validNumber(offset))))
      || (action === 'render' && (!validNumber(ordinal) || offset !== undefined || typeof identity !== 'string')))
      return apiErrorResponse(400, 'REQUEST_INVALID', 'Invalid pronunciation refresh selection.');
    const preparation = await resolveOwnedReaderPreparation(request, documentId, scope, { throwAdmissionLimit: true });
    if (preparation instanceof Response) return preparation;
    if ('result' in preparation) return apiErrorResponse(409, 'PLAYBACK_PLAN_CHANGED', 'Prepare the current reading plan first.');
    const { plan, request: playbackRequest, planningInput } = preparation.readyPlan;
    if (plan.planId !== planId || plan.planSignature !== planSignature || !plan.planObjectKey)
      return apiErrorResponse(409, 'PLAYBACK_PLAN_CHANGED', 'The reading plan changed.');
    if (playbackRequest.settings.providerType !== 'kokoro-local' || playbackRequest.settings.audioStorageFormat)
      return apiErrorResponse(400, 'REQUEST_INVALID', 'Select local Kokoro MP3 playback first.');
    const { settingsJson, settingsHash } = planningInput;
    const refreshIdentity = pronunciationRefreshIdentity(scope, documentId, { planId, planSignature }, settingsHash);
    if (action === 'render' && identity !== refreshIdentity)
      return apiErrorResponse(409, 'PLAYBACK_PLAN_CHANGED', 'The pronunciation refresh selection changed.');
    const selected = action === 'render' ? plan.segments.find(segment => segment.ordinal === ordinal) : undefined;
    if (action === 'render' && (!selected || selected.text.length > 2000)) return apiErrorResponse(400, 'REQUEST_INVALID', 'Sentence is unavailable or too long for this refresh.');
    const { computeLimitPolicies: policy } = await getRuntimeConfig();
    const subject = { userId: scope.userId, isAnonymous: scope.isAnonymousUser };
    const id = randomUUID();
    const limited = (retryAfterMs: number) => apiErrorResponse(429, 'COMPUTE_ADMISSION_RATE_LIMITED', 'Refresh temporarily limited.', { retryAfterMs });
    const admission = await reserveComputeAdmission({ policy, action: 'tts_playback', requestKey: 'tts-refresh:' + id, subject });
    if (!admission.allowed || !admission.admissionId) return limited(admission.retryAfterMs);
    let state: 'finished' | 'cancelled' = 'cancelled';
    // Bound the upstream request within the 120-second admission lease. The
    // PC bridge waits 150 seconds; Android waits 180 seconds.
    const deadline = AbortSignal.timeout(105_000);
    const signal = AbortSignal.any([request.signal, deadline]);
    try {
      await activateComputeAdmission({ admissionId: admission.admissionId, leaseSeconds: 120 });
      if (selected) {
        const usage = await consumeComputeUsage({ policy, action: 'tts_synthesis', metric: 'characters', units: selected.text.length,
          eventKey: 'tts_refresh:v1:' + id, subject, admissionId: admission.admissionId });
        if (!usage.allowed) return limited(usage.retryAfterMs);
      }
      const result = await new ComputeWorkerClient().pronunciationRefresh({
        documentId, documentVersion: scope.documentVersion, readerType: scope.readerType,
        planObjectKey: plan.planObjectKey, planIncarnation: refreshIdentity, settingsJson, action, ...(action === 'preview' ? { offset: typeof offset === 'number' ? offset : 0 } : { ordinal: ordinal as number }),
      }, signal);
      state = 'finished';
      return NextResponse.json({ ...(result as object), identity: refreshIdentity }, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (error) {
      const refusal = computeWorkerRefusal(error);
      if (deadline.aborted || refusal?.status === 504) return apiErrorResponse(504, 'PRONUNCIATION_REFRESH_TIMEOUT', 'Pronunciation correction took too long. Retry this sentence; existing audio was kept.');
      if (refusal?.code === 'PRONUNCIATION_REFRESH_REJECTED') return apiErrorResponse(409, refusal.code, 'Sentence is not eligible for this refresh.');
      throw error;
    } finally { await finishComputeAdmission({ admissionId: admission.admissionId, state }).catch(() => undefined); }
  });
}
