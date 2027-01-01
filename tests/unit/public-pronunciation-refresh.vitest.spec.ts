import { NextRequest } from 'next/server';
import { beforeEach, expect, test, vi } from 'vitest';
const m=vi.hoisted(()=>({principal:vi.fn(),scope:vi.fn(),bootstrap:vi.fn(),reserve:vi.fn(),activate:vi.fn(),finish:vi.fn(),consume:vi.fn(),worker:vi.fn()}));
vi.mock('@/lib/server/api/principal',()=>({resolveApiPrincipal:m.principal}));
vi.mock('@/lib/server/documents/blobstore',()=>({isValidDocumentId:(id:string)=>/^[a-f0-9]{64}$/.test(id)}));
vi.mock('@/lib/server/tts/segments-auth',()=>({resolveUserDocumentScope:m.scope}));
vi.mock('@/lib/server/reader/bootstrap',()=>({resolveOwnedReaderPreparation:m.bootstrap}));
vi.mock('@/lib/server/admin/settings',()=>({getRuntimeConfig:async()=>({computeLimitPolicies:{}})}));
vi.mock('@/lib/server/compute-limits/admission',()=>({reserveComputeAdmission:m.reserve,activateComputeAdmission:m.activate,finishComputeAdmission:m.finish}));
vi.mock('@/lib/server/compute-limits/usage',()=>({consumeComputeUsage:m.consume}));
vi.mock('@/lib/server/compute-worker/client',()=>({isComputeWorkerAvailable:()=>true,isComputeWorkerUnavailableError:()=>false,computeWorkerRefusal:()=>null,ComputeWorkerClient:class{pronunciationRefresh=m.worker}}));
import {POST} from '@/app/api/v1/documents/[id]/playback/pronunciation-refresh/route';
import {pronunciationRefreshIdentity} from '@/lib/server/tts/pronunciation-refresh-identity';
const id='a'.repeat(64),scope={userId:'owner',storageUserId:'owner',documentVersion:1,readerType:'html',isAnonymousUser:false};
const plan={planId:'p',planSignature:'s',planObjectKey:'canonical',segments:[{ordinal:0,text:"Gand'alf"}]};
const context={params:Promise.resolve({id})};
const identity=pronunciationRefreshIdentity(scope as never,id,plan,'hash');
function req(body:object){return new NextRequest('http://localhost/api/v1/documents/'+id+'/playback/pronunciation-refresh',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})}
beforeEach(()=>{vi.clearAllMocks();m.principal.mockResolvedValue({userId:'owner',scopes:['documents:read','audio:generate']});m.scope.mockResolvedValue(scope);
  m.bootstrap.mockResolvedValue({readyPlan:{plan,request:{settings:{providerType:'kokoro-local'}},planningInput:{settingsJson:'settings',settingsHash:'hash'}}});
  m.reserve.mockResolvedValue({allowed:true,admissionId:'slot'});m.finish.mockResolvedValue(undefined);m.activate.mockResolvedValue(undefined);m.consume.mockResolvedValue({allowed:true});m.worker.mockResolvedValue({revision:'test'});});
test('owned preview is metered for admission but does not synthesize or charge characters',async()=>{
  const response=await POST(req({action:'preview',planId:'p',planSignature:'s',offset:0}),context);
  expect(response.status).toBe(200);expect(await response.json()).toMatchObject({identity});
  expect(m.worker.mock.calls[0][0]).toMatchObject({documentId:id,planObjectKey:'canonical',planIncarnation:identity,settingsJson:'settings',action:'preview',offset:0});
  expect(m.consume).not.toHaveBeenCalled();expect(m.finish).toHaveBeenCalledWith({admissionId:'slot',state:'finished'});
});
test('rejects unauthorized and stale selections without calling worker',async()=>{
  m.principal.mockResolvedValueOnce({userId:'owner',scopes:['audio:generate']});
  expect((await POST(req({action:'preview',planId:'p',planSignature:'s'}),context)).status).toBe(403);
  m.scope.mockResolvedValueOnce(null);
  expect((await POST(req({action:'preview',planId:'p',planSignature:'s'}),context)).status).toBe(404);
  expect((await POST(req({action:'preview',planId:'p',planSignature:'changed'}),context)).status).toBe(409);
  expect((await POST(req({action:'render',planId:'p',planSignature:'s',identity:'bad',ordinal:0}),context)).status).toBe(409);
  expect(m.worker).not.toHaveBeenCalled();expect(m.consume).not.toHaveBeenCalled();
});
test('render uses canonical selected text for usage and sends only the prepared identity',async()=>{
  const response=await POST(req({action:'render',planId:'p',planSignature:'s',identity,ordinal:0}),context);
  expect(response.status).toBe(200);
  expect(m.consume.mock.calls[0][0]).toMatchObject({action:'tts_synthesis',units:plan.segments[0].text.length,subject:{userId:'owner'}});
  expect(m.worker.mock.calls[0][0]).toMatchObject({documentVersion:1,planObjectKey:'canonical',planIncarnation:identity,settingsJson:'settings',action:'render',ordinal:0});
  expect(m.finish).toHaveBeenCalledWith({admissionId:'slot',state:'finished'});
});

test('correction deadline returns a retryable timeout and releases admission',async()=>{
  const deadline=new AbortController();
  const timeout=vi.spyOn(AbortSignal,'timeout').mockReturnValue(deadline.signal);
  try {
    m.worker.mockImplementationOnce(async (_input,signal:AbortSignal)=>{
      deadline.abort(new DOMException('Timed out','TimeoutError'));
      signal.throwIfAborted();
    });
    const response=await POST(req({action:'render',planId:'p',planSignature:'s',identity,ordinal:0}),context);
    expect(response.status).toBe(504);
    expect(await response.json()).toMatchObject({error:{code:'PRONUNCIATION_REFRESH_TIMEOUT'}});
    expect(m.finish).toHaveBeenCalledWith({admissionId:'slot',state:'cancelled'});
  } finally { timeout.mockRestore(); }
});
