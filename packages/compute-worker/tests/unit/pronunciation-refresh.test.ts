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
const base={documentId:id,documentVersion:1,readerType:'html' as const,planObjectKey:planKey,planIncarnation:'c'.repeat(64),settingsJson};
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
  it('maps a 25,600-sentence plan once across pages and renders; changes and cancellation bypass reuse',async()=>{
    const large={...plan,segments:Array.from({length:25_600},(_,ordinal)=>({
      ordinal,segmentKey:'k'+ordinal,text:ordinal===25_599?'Don´t stop.':'Normal sentence.',locator:{readerType:'html',location:'1'},
    }))};
    const read=vi.fn(async()=>new TextEncoder().encode(JSON.stringify(large)).buffer);
    const isolated={...deps,storage:{readObject:read}};
    const input={...base,settingsJson:JSON.stringify({...JSON.parse(settingsJson),speechText:{brackets:'both'}})};
    for(let offset=0;offset<large.segments.length;offset+=256){
      const page=await pronunciationRefresh({...input,action:'preview',offset},isolated);
      expect(page).toMatchObject({count:25_600,ordinals:offset===25_344?[25_599]:[],nextOffset:offset===25_344?null:offset+256});
    }
    expect(await pronunciationRefresh({...input,action:'render',ordinal:25_599},isolated)).toMatchObject({ordinal:25_599});
    expect(read).toHaveBeenCalledOnce();
    const stopped=new AbortController();stopped.abort();
    await expect(pronunciationRefresh({...input,action:'preview',offset:0},isolated,stopped.signal)).rejects.toThrow();
    expect(read).toHaveBeenCalledOnce();
    await pronunciationRefresh({...input,planIncarnation:'d'.repeat(64),action:'preview',offset:0},isolated);
    await pronunciationRefresh({...input,settingsJson,action:'preview',offset:0},isolated);
    expect(read).toHaveBeenCalledTimes(3);
    // The first entry was evicted; different scope cannot access cached data.
    await expect(pronunciationRefresh({...input,documentVersion:2,action:'preview'},isolated)).rejects.toThrow('scope mismatch');
    expect(read).toHaveBeenCalledTimes(4);
    await pronunciationRefresh({...input,action:'preview',offset:0},isolated);
    expect(read).toHaveBeenCalledTimes(5);
  });

});
