import test from 'node:test'
import assert from 'node:assert/strict'
import {DateTime} from 'luxon'
import {period,collect,accessible,summarize,clean} from './core.js'
const now=DateTime.fromISO('2026-04-04T12:00Z')
test('24/48 hours',()=>{
  for(const n of [24,48]){
    const [a,b]=period(String(n),'Europe/Moscow',now)
    assert.equal(b.diff(a,'hours').hours,n)
  }
})
test('date and DST',()=>{
  const [a,b]=period('29.03.2026','Europe/Berlin',now)
  assert.equal(b.diff(a,'hours').hours,23)
  for(const d of ['31.02.2026','01.05.2026']) assert.throws(()=>period(d,'UTC',now))
})
test('both must have access',()=>{
  const c={type:0,permissionsFor:m=>({has:()=>m.ok})}
  const good={ok:true}
  assert.ok(accessible(c,good,good))
  assert.ok(!accessible(c,{},good))
  assert.ok(!accessible(c,good,{}))
})
test('links',()=>assert.equal(clean('видео https://youtu.be/123 и www.example.org'),'видео [ссылка] и [ссылка]'))
test('pagination, attachments, inclusive start, skip bots',async()=>{
  const start=now.minus({days:1})
  const data=Array.from({length:102},(_,n)=>({id:String(n),createdTimestamp:start.toMillis()+n-1,
    content:n===1?'сайт https://example.com':'текст',url:'discord/'+n,attachments:{size:n===2?1:0},author:{bot:n===3}}))
  const channel={messages:{fetch:async({before,limit})=>new Map(data.filter(m=>BigInt(m.id)<BigInt(before)).slice(-limit).map(m=>[m.id,m]))}}
  const {rows,refs}=await collect(channel,start,now)
  assert.equal(rows.length,100)
  assert.deepEqual(refs.map(r=>r.url),['discord/1','discord/2'])
  assert.ok(!rows.join('').includes('example.com'))
})
test('long summaries',async()=>{
  let calls=0
  await summarize(['a'.repeat(15000),'b'.repeat(15000)],async()=>String(++calls))
  assert.equal(calls,3)
})
test('server nickname and media without captions',async()=>{
  const data=['https://youtu.be/abcd1234',''].map((content,id)=>[id,{
    id:String(id),content,createdTimestamp:now.toMillis()-1000,author:{username:'other'},
    member:{displayName:id?'UserB':'UserA'},url:'discord/'+id,
    attachments:new Map(id?[[1,{contentType:'image/png'}]]:[])
  }])
  const result=await collect({messages:{fetch:async()=>new Map(data)}},now.minus({days:1}),now)
  assert.deepEqual(result.rows.map(r=>JSON.parse(r)),[['UserA','','видео YouTube'],['UserB','','изображение']])
  assert.equal(result.refs[0].label,'UserA — видео YouTube')
})
import {ask,cachedSummary,cooldown} from './core.js'
test('Groq request and URL filtering',async t=>{
  const original=process.env.GROQ_API_KEY
  process.env.GROQ_API_KEY='test'
  t.after(()=>{if(original===undefined) delete process.env.GROQ_API_KEY
    else process.env.GROQ_API_KEY=original})
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.equal(url,'https://api.groq.com/openai/v1/chat/completions')
    assert.equal(opts.headers.Authorization,'Bearer test')
    assert.equal(JSON.parse(opts.body).messages[1].content,'UserA')
    return Response.json({choices:[{message:{content:'UserA отправил видео https://example.org/a'}}]})
  })
  assert.equal((await ask('UserA')).trim(),'UserA отправил видео')
})
test('cache isolates channels and changes, retries failures',async()=>{
  let n=0
  const run=async()=>String(++n)
  assert.equal(await cachedSummary('a',['x'],run),'1')
  assert.equal(await cachedSummary('a',['x'],run),'1')
  assert.equal(await cachedSummary('a',['y'],run),'2')
  assert.equal(await cachedSummary('b',['x'],run),'3')
  await assert.rejects(cachedSummary('c',['x'],async()=>{throw Error('API 429')}))
  assert.equal(await cachedSummary('c',['x'],run),'4')
})
test('cooldown per user',()=>{
  const limited=cooldown(1000)
  assert.equal(limited('a'),false)
  assert.equal(limited('a'),true)
  assert.equal(limited('b'),false)
})
import {openStore} from './state.js'
import {mkdtempSync,unlinkSync,rmdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
test('persistent cache, TTL, edits, deletion, rolling window and archive',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'summary-'))
  const file=join(dir,'test.sqlite')
  let time=100000000
  let db=openStore(file,()=>time)
  const inputs=[]
  const run=async rows=>{inputs.push(rows);return 'summary'+inputs.length}
  await db.cached('24',['a','b'],run)
  db.close()
  db=openStore(file,()=>time)
  time+=1199999
  assert.equal(await db.cached('24',['a','b'],run),'summary1')
  time++
  assert.equal(await db.cached('24',['a','b'],run),'summary2')
  await db.cached('24',['a','b','c'],run)
  assert.deepEqual(inputs.at(-1),['{"previousSummary":"summary2"}','c'])
  for(const rows of [['a','edit','c'],['a','c'],['c','d']]){
    await db.cached('24',rows,run)
    assert.deepEqual(inputs.at(-1),rows)
  }
  const first=await db.cached('date',['x'],run,true)
  time+=86400000
  assert.equal(await db.cached('date',['x'],run,true),first)
  time+=29*86400000
  assert.notEqual(await db.cached('date',['x'],run,true),first)
  db.close()
  unlinkSync(file)
  rmdirSync(dir)
})
test('actual quota headers, local usage, retry time and expiry',()=>{
  let t=100000000
  const db=openStore(null,()=>t)
  db.record(new Response(null,{headers:{'x-ratelimit-remaining-requests':'99','x-ratelimit-limit-requests':'100','x-ratelimit-remaining-tokens':'6000','x-ratelimit-limit-tokens':'8000'}}),2000)
  assert.match(db.report(),/99 \/ 100/)
  assert.match(db.report(),/6000 \/ 8000/)
  assert.match(db.report(),/токенов — 2000/)
  db.record(new Response(null,{status:429,headers:{'retry-after':'32'}}))
  assert.equal(db.until(),t+32000)
  t+=86400000
  assert.match(db.report(),/токенов — 0/)
  db.close()
})
