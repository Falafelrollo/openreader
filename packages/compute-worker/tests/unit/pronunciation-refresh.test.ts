import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pronunciationRefresh } from '../../src/jobs/playback/pronunciation-refresh';
const mocks=vi.hoisted(()=>({compare:vi.fn(),synthesize:vi.fn(),normalize:vi.fn()}));
vi.mock('../../src/inference/kokoro/engine',()=>({kokoroMedialApostropheChanges:mocks.compare,synthesizeKokoro:mocks.synthesize}));
vi.mock('@openreader/tts/audio-format',async original=>({...await original<typeof import('@openreader/tts/audio-format')>(),normalizeToMp3:mocks.normalize}));
const id='a'.repeat(64),planKey='synthetic';
const plan={schemaVersion:1,documentId:id,documentVersion:1,readerType:'html',segments:[
  {ordinal:0,segmentKey:'k0',text:"Don't stop.",locator:{readerType:'html',location:'1'}},
  {ordinal:1,segmentKey:'k1',text:'Don´t stop.',locator:{readerType:'html',location:'1'}},
  {ordinal:2,segmentKey:'k2',text:"Gand'alf.",locator:{readerType:'html',location:'1'}},
]};
const settingsJson=JSON.stringify({providerRef:'kokoro',providerType:'kokoro-local',ttsModel:'kokoro',voice:'am_michael',nativeSpeed:1});
const base={documentId:id,documentVersion:1,readerType:'html' as const,planObjectKey:planKey,settingsJson};
const frame=Buffer.concat([Buffer.from('fffb90c4','hex'),Buffer.alloc(413)]);
const mp3=Buffer.concat(Array.from({length:10},()=>frame));
const release=vi.fn(async()=>undefined);
const deps={
  storage:{readObject:vi.fn(async()=>new TextEncoder().encode(JSON.stringify(plan)).buffer)},
  resolveCredentials:vi.fn(async()=>({providerRef:'kokoro',providerType:'kokoro-local',apiKey:'',baseUrl:null,defaultModel:'kokoro',defaultInstructions:null})),
  acquireProviderCapacity:vi.fn(async()=>release),synthesisTimeoutMs:30000,
} as unknown as Parameters<typeof pronunciationRefresh>[1];

describe('separate pronunciation refresh clip',()=>{
  beforeEach(()=>{vi.clearAllMocks();mocks.compare.mockImplementation(async (texts:string[])=>texts.map(t=>t.includes('´')||t.includes("Gand'alf")));mocks.synthesize.mockResolvedValue({wav:Buffer.alloc(100),words:[{word:'Don´t',start:0.01,end:0.15}]});mocks.normalize.mockResolvedValue(mp3);});
  it('previews precise changed ordinals without synthesizing or writing',async()=>{
    const result=await pronunciationRefresh({...base,action:'preview',offset:0},deps);
    expect(result).toMatchObject({ordinals:[1,2],count:3,nextOffset:null});
    expect(mocks.synthesize).not.toHaveBeenCalled();expect(release).toHaveBeenCalledOnce();
  });
  it('renders exactly one selected source sentence with original text offsets',async()=>{
    const result=await pronunciationRefresh({...base,action:'render',ordinal:1},deps);
    expect(result).toMatchObject({ordinal:1,segmentKey:'k1',audio:mp3.toString('base64'),alignment:{sentence:'Don´t stop.',sentenceIndex:1}});
    expect(mocks.synthesize).toHaveBeenCalledOnce();expect(mocks.synthesize.mock.calls[0][0]).toMatchObject({text:'Don´t stop.',voice:'am_michael',speed:1});
  });
  it('rejects unchanged, wrong plan, and non-local provider',async()=>{
    await expect(pronunciationRefresh({...base,action:'render',ordinal:0},deps)).rejects.toThrow('does not need');
    await expect(pronunciationRefresh({...base,action:'render',ordinal:99},deps)).rejects.toThrow('Invalid sentence');
    await expect(pronunciationRefresh({...base,documentVersion:2,action:'preview'},deps)).rejects.toThrow('scope mismatch');
    await expect(pronunciationRefresh({...base,settingsJson:settingsJson.replace('kokoro-local','openai'),action:'preview'},deps)).rejects.toThrow('Only local');
    expect(mocks.synthesize).not.toHaveBeenCalled();
  });
});
