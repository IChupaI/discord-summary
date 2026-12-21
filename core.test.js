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

import {Client, Events, MessageFlags, GuildApplicationCommandManager} from 'discord.js'
test('Slash commands, private menu, publication in source channel only, cache and /limits',async t=>{
  let client,requests=0
  const original={DISCORD_TOKEN:process.env.DISCORD_TOKEN,GROQ_API_KEY:process.env.GROQ_API_KEY}
  for(const name of Object.keys(original)) process.env[name]='offline'
  t.after(async()=>{
    for(const [name,value] of Object.entries(original)) {
      if(value===undefined) delete process.env[name]
      else process.env[name]=value
    }
    await client?.destroy()
  })
  t.mock.method(Client.prototype,'login',async function(){ client=this })
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    requests++
    const input=JSON.parse(opts.body).messages[1].content
    assert.match(input,/UserA/)
    assert.doesNotMatch(input,/youtu\.be/)
    return Response.json({choices:[{message:{content:'UserA поделился видео.'}}],usage:{total_tokens:500}})
  })
  await import('./bot.js')
  assert.equal(client.listenerCount(Events.MessageCreate),0)
  client.application={id:'123'}
  const log=t.mock.method(console,'log',()=>{})
  const registered=[]
  const server={id:'456',client,available:true}
  server.commands=new GuildApplicationCommandManager(server)
  const path='/applications/123/guilds/456/commands'
  t.mock.method(client.rest,'get',async route=>{
    assert.equal(route,path)
    return [...registered]
  })
  t.mock.method(client.rest,'post',async(route,{body})=>{
    assert.equal(route,path)
    const result={...body,id:String(registered.length+100),guild_id:server.id,application_id:'123',options:[]}
    registered.push(result)
    return result
  })
  const startup=client.listeners(Events.ClientReady).at(-1)
  await startup({user:{tag:'offline'},guilds:{cache:new Map([[server.id,server]])}})
  assert.deepEqual(registered.map(c=>c.name),['summary','limits'])
  assert.ok(registered.every(c=>c.type===1 && c.description.length>0 && c.description.length<=100))
  await client.listeners(Events.GuildCreate).at(-1)(server)
  assert.equal(registered.length,2)
  assert.equal(log.mock.calls.filter(call=>call.arguments[0].includes('Команды /summary')).length,2)
  const click=client.listeners(Events.InteractionCreate).at(-1)
  const link='https://discord.com/channels/1/2/3'
  const entry={id:'3',createdTimestamp:Date.now()-10000,content:'https://youtu.be/abcd1234',author:{username:'UserA'},url:link,attachments:new Map()}
  const posts=[]
  const channel={id:'2',type:0,name:'chat',
    send:async payload=>{posts.push(payload);return {url:'https://discord.com/channels/1/2/7'}},
    permissionsFor:actor=>({has:p=>Array.isArray(p) || actor.id!=='7'}),messages:{fetch:async()=>new Map([['3',entry]])}}
  const member={id:'4'}
  const readOnly={...channel,id:'8',permissionsFor:()=>({has:p=>Array.isArray(p)})}
  const cache=new Map([['2',channel],['8',readOnly]])
  const guild={channels:{cache,fetch:async id=>cache.get(id)},members:{me:{},fetch:async({user})=>({id:user})}}
  async function cmd(commandName) {
    let answer,flags
    await click({guild,member,user:member,commandName,inCachedGuild:()=>true,isChatInputCommand:()=>true,
      deferReply:async body=>{flags=body.flags},editReply:async body=>{answer=body},
      reply:async body=>{answer=body;flags=body.flags}})
    return {answer,flags}
  }
  async function press(customId,user=member) {
    const flags=[]
    let answer
    const respond=async body=>{answer=body}
    await click({customId,user,guild,member,isChatInputCommand:()=>false,channelId:'9',values:['2'],inCachedGuild:()=>true,
      isButton:()=>customId!=='select',isStringSelectMenu:()=>customId==='select',
      reply:respond,editReply:respond,update:respond,showModal:respond,
      deferReply:async body=>{flags.push(body.flags)}})
    if(flags.length) assert.deepEqual(flags,[MessageFlags.Ephemeral])
    return answer
  }
  const {answer:menu,flags}=await cmd('summary')
  assert.equal(flags,MessageFlags.Ephemeral)
  assert.match((await cmd('summary')).answer.content,/10 секунд/)
  const select=menu.components[0].components[0]
  assert.deepEqual(select.options.map(o=>o.value),['2'])
  const buttons=(await press(select.custom_id)).components[0].components
  assert.equal((await press(buttons[2].custom_id)).custom_id,'publish:2')
  assert.match((await press('run:2:24')).content,/устарело/)
  assert.match((await press('date:2')).content,/устарело/)
  const confirmation=await press(buttons[0].custom_id)
  assert.match(confirmation.content,/discord\.com\/channels\/1\/2\/7/)
  assert.doesNotMatch(confirmation.content,/UserA/)
  assert.equal(posts.length,1)
  const summary=posts[0]
  assert.deepEqual(summary.allowedMentions,{parse:[]})
  assert.doesNotMatch(menu.content,/UserA/)
  assert.match(summary.content,/UserA поделился видео/)
  assert.ok(summary.content.includes(link))
  assert.doesNotMatch(summary.content,/youtu\.be/)
  assert.equal(summary.flags,MessageFlags.SuppressEmbeds)
  await press(buttons[0].custom_id,{id:'5'})
  assert.equal(posts.length,2)
  assert.equal(posts[1].content.includes(link),true)
  const blocked=await press('publish:8:24',{id:'6'})
  assert.match(blocked,/Публикация отменена/)
  const fetchHistory=channel.messages.fetch
  let revoked=false
  channel.messages.fetch=async()=>{revoked=true;return fetchHistory()}
  guild.members.fetch=async()=>({id:revoked?'7':'5'})
  assert.match(await press(buttons[0].custom_id,{id:'7'}),/Публикация отменена/)
  assert.ok(revoked)
  assert.equal(posts.length,2)
  const {answer:sent,flags:limitFlags}=await cmd('limits')
  assert.equal(limitFlags,undefined)
  assert.match(sent.content,/из кеша/)
  assert.equal(requests,1)
})
