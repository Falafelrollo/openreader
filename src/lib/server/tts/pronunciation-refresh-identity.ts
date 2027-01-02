import { createHash } from 'node:crypto';
import type { ResolvedSegmentDocumentScope } from './segments-auth';

// Keep the plan identity stable across pronunciation-rule revisions. The worker
// response declares its rule revision, and correction caches validate that separately.
export function pronunciationRefreshIdentity(scope: ResolvedSegmentDocumentScope, documentId: string,
  plan: { planId: string; planSignature: string }, settingsHash: string): string {
  return createHash('sha256').update(JSON.stringify([scope.storageUserId, documentId, scope.documentVersion,
    plan.planId, plan.planSignature, settingsHash, 'kokoro-medial-apostrophes-v1'])).digest('hex');
}
