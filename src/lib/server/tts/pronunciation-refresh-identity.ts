import { createHash } from 'node:crypto';
import type { ResolvedSegmentDocumentScope } from './segments-auth';

export function pronunciationRefreshIdentity(scope: ResolvedSegmentDocumentScope, documentId: string,
  plan: { planId: string; planSignature: string }, settingsHash: string): string {
  return createHash('sha256').update(JSON.stringify([scope.storageUserId, documentId, scope.documentVersion,
    plan.planId, plan.planSignature, settingsHash, 'kokoro-medial-apostrophes-v1'])).digest('hex');
}
