import test from 'node:test'
import assert from 'node:assert/strict'
import {DateTime} from 'luxon'
import {period,hourWindow,collect,accessible,batches,publishBatches,deliver,clean} from './core.js'
const now=DateTime.fromISO('2026-04-04T12:00Z')
test('24 hour preset and expired two-day preset',()=>{
  const [a,b]=period('24','Europe/Moscow',now)
  assert.equal(b.diff(a,'hours').hours,24)
  assert.throws(()=>period('48','Europe/Moscow',now))
})
test('custom hours keep exact elapsed time across midnight and the DST transition',()=>{
  const end=DateTime.fromISO('2026-03-29T01:10:35.123Z')
  for(let n=1;n<=24;n++) {
    const [a,b]=period(hourWindow(String(n)),'Europe/Berlin',end)
    assert.equal(b.toMillis(),end.toMillis())
    assert.equal(a.toMillis(),end.toMillis()-n*3600000)
  }
  assert.equal(hourWindow(' 03 '),'3')
  assert.equal(hourWindow('24'),'24')
  for(const input of ['','0','-1','1.5','2e2','0x10','3 ч','25','48','99999'])
    assert.throws(()=>hourWindow(input),/hours/)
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
  assert.equal(refs.length,rows.length)
  assert.deepEqual(refs.slice(0,3).map(r=>r.url),['discord/1','discord/2','discord/4'])
  assert.ok(!rows.join('').includes('example.com'))
})
test('server nickname and media without captions',async()=>{
  const data=['https://youtu.be/abcd1234',''].map((content,id)=>[id,{
    id:String(id),content,createdTimestamp:now.toMillis()-1000,author:{username:'other'},
    member:{displayName:id?'UserB':'UserA'},url:'discord/'+id,
    attachments:new Map(id?[[1,{contentType:'image/png'}]]:[])
  }])
  const result=await collect({messages:{fetch:async()=>new Map(data)}},now.minus({days:1}),now)
  assert.deepEqual(result.rows.map(r=>JSON.parse(r)),[['UserA','','видео YouTube'],['UserB','','изображение']])
  assert.equal(result.refs[0].url,'discord/0')
})
import {ask,cachedSummary,cooldown} from './core.js'
const refsFor=n=>Array.from({length:n},(_,i)=>({url:'https://discord.com/channels/1/2/'+(i+10)}))
const points=(detail,source=1,author='UserA')=>JSON.stringify({points:[{source,author,detail}]})
const numbered=(row,i)=>String(i+1)+' '+row
const bullet=(detail,i)=>'- **UserA**: '+detail+' · [сообщение]('+refsFor(i+1)[i].url+')'
test('Groq structured response format',async t=>{
  const original=process.env.GROQ_API_KEY
  process.env.GROQ_API_KEY='test'
  t.after(()=>{if(original===undefined) delete process.env.GROQ_API_KEY
    else process.env.GROQ_API_KEY=original})
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    assert.equal(url,'https://api.groq.com/openai/v1/chat/completions')
    assert.equal(opts.headers.Authorization,'Bearer test')
    assert.equal(JSON.parse(opts.body).messages[1].content,'UserA')
    assert.equal(JSON.parse(opts.body).response_format.json_schema.strict,true)
    return Response.json({choices:[{message:{content:points('отправил видео')}}]})
  })
  assert.equal(await ask('UserA'),points('отправил видео'))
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
import {mkdtempSync,unlinkSync,rmdirSync,readFileSync,writeFileSync,statSync} from 'node:fs'
import initSqlJs from 'sql.js'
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
  time+=6*86400000-1
  assert.equal(await db.cached('date',['x'],run,true),first)
  time++
  assert.notEqual(await db.cached('date',['x'],run,true),first)
  db.close()
  unlinkSync(file)
  rmdirSync(dir)
})
test('upgrade shortens archived lifetimes once and preserves live entries',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'upgrade-'))
  const file=join(dir,'test.sqlite')
  const SQL=await initSqlJs(), legacy=new SQL.Database()
  const day=86400000, time=100*day
  legacy.run(`CREATE TABLE cache(k TEXT PRIMARY KEY,digest TEXT,n INTEGER,summary TEXT,expires INTEGER);
    CREATE TABLE receipts(k TEXT PRIMARY KEY,value TEXT,expires INTEGER);`)
  for(const [key,expiry] of [['old',time+22*day],['recent',time+24*day],['live',time+60000]]) {
    legacy.run("INSERT INTO cache VALUES(?,'hash',1,'sample',?)",[key,expiry])
    legacy.run("INSERT INTO receipts VALUES(?,'1',?)",['split:'+key,expiry])
  }
  writeFileSync(file,legacy.export())
  legacy.close()
  for(let i=0;i<2;i++) {
    const store=openStore(file,()=>time)
    store.close()
    const disk=new SQL.Database(readFileSync(file))
    for(const table of ['cache','receipts']) {
      assert.deepEqual(disk.exec('SELECT expires FROM '+table+' ORDER BY expires')[0].values,
        [[time+60000],[time+day]])
    }
    disk.close()
  }
  unlinkSync(file)
  rmdirSync(dir)
})
test('a database that has already seen seven-day retention can contain newer 30-day rollback entries',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'rollback-'))
  const file=join(dir,'test.sqlite')
  const SQL=await initSqlJs(), legacy=new SQL.Database()
  const day=86400000, time=100*day
  legacy.run(`CREATE TABLE cache(k TEXT PRIMARY KEY,digest TEXT,n INTEGER,summary TEXT,expires INTEGER);
    PRAGMA user_version=1;`)
  for(const [key,expiry] of [['cited-v2-older',time+3*day],['cited-v2-fresh',time+29*day],
    ['brief-v1-recent',time+2*day],['cited-v2-active',time+60000]]) {
    legacy.run("INSERT INTO cache VALUES(?,'hash',1,'sample',?)",[key,expiry])
  }
  writeFileSync(file,legacy.export())
  legacy.close()
  openStore(file,()=>time).close()
  const disk=new SQL.Database(readFileSync(file))
  assert.deepEqual(disk.exec('SELECT expires FROM cache ORDER BY expires')[0].values,
    [[time+60000],[time+2*day],[time+6*day]])
  disk.close()
  unlinkSync(file)
  rmdirSync(dir)
})
test('idle cleanup reclaims disk space, reports file size and leaves newer summaries',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'cleanup-'))
  const file=join(dir,'test.sqlite')
  const day=86400000
  let time=100*day,tick
  const store=openStore(file,()=>time,(fn,interval)=>{
    assert.equal(interval,600000)
    tick=fn
  })
  await store.cached('first',['a'],async()=>'x'.repeat(100000),true)
  store.remember('split:first','1',7*day)
  store.remember('name','sample')
  store.record(new Response(),100)
  time+=day
  await store.cached('second',['b'],async()=>'new',true)
  const before=statSync(file).size
  assert.ok(store.report().includes('База SQLite на диске — '+(before/1024).toLocaleString('ru-RU')+' КиБ'))
  time+=6*day
  tick()
  assert.ok(statSync(file).size<before)
  const SQL=await initSqlJs(), disk=new SQL.Database(readFileSync(file))
  assert.deepEqual(disk.exec('SELECT summary FROM cache')[0].values,[['new']])
  for(const table of ['receipts','events','quota'])
    assert.equal(disk.exec('SELECT count(*) FROM '+table)[0].values[0][0],0)
  disk.close()
  store.close()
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

import {Client, Events, MessageFlags, PermissionFlagsBits, GuildApplicationCommandManager} from 'discord.js'
test('Slash commands, private menu, publication only where invoked, cache and /limits',async t=>{
  let client,requests=0
  const original={DISCORD_TOKEN:process.env.DISCORD_TOKEN,GROQ_API_KEY:process.env.GROQ_API_KEY,
    LIMITS_USERNAME:process.env.LIMITS_USERNAME}
  for(const name of Object.keys(original)) process.env[name]='offline'
  process.env.LIMITS_USERNAME='demo.owner'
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
    if(requests===4) return throttled('tokens per day (TPD)',600)
    const input=JSON.parse(opts.body).messages[1].content
    assert.doesNotMatch(input,/outside-window/)
    assert.match(input,/UserA/)
    assert.doesNotMatch(input,/youtu\.be/)
    return Response.json({choices:[{message:{content:points('поделился видео.')}}],usage:{total_tokens:500}})
  })
  await import('./bot.js')
  assert.equal(client.listenerCount(Events.MessageCreate),0)
  client.application={id:'123'}
  const log=t.mock.method(console,'log',()=>{})
  t.mock.method(console,'error',()=>{})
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
  assert.deepEqual(registered.map(c=>c.name),['summary','unread','limits'])
  assert.ok(registered.every(c=>c.type===1 && c.description.length>0 && c.description.length<=100))
  await client.listeners(Events.GuildCreate).at(-1)(server)
  assert.equal(registered.length,3)
  assert.equal(log.mock.calls.filter(call=>call.arguments[0].includes('Команды /summary')).length,2)
  const click=client.listeners(Events.InteractionCreate).at(-1)
  const link='https://discord.com/channels/1/2/3'
  const entry={id:'3',createdTimestamp:Date.now()-10000,content:'https://youtu.be/abcd1234',author:{username:'UserA'},url:link,attachments:new Map()}
  const posts=[]
  const channel={id:'2',type:0,name:'chat',permissionsFor:()=>({has:p=>Array.isArray(p)}),
    messages:{fetch:async()=>new Map([['3',entry]])},
    send:async()=>assert.fail('wrong destination')}
  const member={id:'4'}
  const hidden={...channel,id:'8',permissionsFor:()=>({has:()=>false})}
  const cache=new Map([['2',channel],['8',hidden]])
  const otherPosts=[]
  for(const [id,list] of [['9',posts],['10',otherPosts]]) {
    const sent={id:'7',url:'https://discord.com/channels/1/'+id+'/7'}
    const thread=id==='10'
    const send=thread?PermissionFlagsBits.SendMessagesInThreads:PermissionFlagsBits.SendMessages
    cache.set(id,{id,type:thread?11:0,isThread:()=>thread,isSendable:()=>true,
      permissionsFor:actor=>({has:p=>actor.id!=='7' && p===(PermissionFlagsBits.ViewChannel|send)}),
      send:async payload=>{
        list.push(payload)
        return {...sent,edit:async update=>{Object.assign(payload,update)}}
      },
      messages:{fetch:async opt=>{assert.equal(opt.message,'7');assert.ok(list.length);return sent}}})
  }
  const guild={channels:{cache,fetch:async id=>cache.get(id)},members:{me:{},fetch:async({user})=>({id:user})}}
  async function cmd(commandName,user=member) {
    let answer,flags
    await click({guild,member,user,commandName,channelId:'9',inCachedGuild:()=>true,isChatInputCommand:()=>true,
      deferReply:async body=>{flags=body.flags},editReply:async body=>{answer=body},
      reply:async body=>{answer=body;flags=body.flags}})
    return {answer,flags}
  }
  async function press(customId,user=member,channelId='9',fields) {
    const flags=[]
    let answer
    const respond=async body=>{answer=body}
    await click({customId,user,guild,member,isChatInputCommand:()=>false,channelId,values:['2'],inCachedGuild:()=>true,
      isButton:()=>!fields && customId!=='select',isStringSelectMenu:()=>customId==='select',
      isModalSubmit:()=>!!fields,fields:{getTextInputValue:key=>fields[key]},
      reply:respond,editReply:respond,update:respond,showModal:respond,
      deferReply:async function(body){this.deferred=true;flags.push(body.flags)}})
    if(flags.length) assert.deepEqual(flags,[MessageFlags.Ephemeral])
    return answer
  }
  const {answer:menu,flags}=await cmd('summary')
  assert.equal(flags,MessageFlags.Ephemeral)
  assert.match((await cmd('summary')).answer.content,/10 секунд/)
  const select=menu.components[0].components[0]
  assert.deepEqual(select.options.map(o=>o.value),['2'])
  assert.match(menu.content,/сводку увидите только вы/)
  const personalMenu=await press(select.custom_id)
  assert.match(personalMenu.content,/только вам/)
  assert.equal(personalMenu.components[0].components[0].custom_id,'here:2:24:private')
  const periodMenu=await press(personalMenu.components[1].components[0].custom_id)
  assert.match(periodMenu.content,/<#2>.*<#9>/)
  const buttons=periodMenu.components[0].components
  assert.deepEqual(buttons.map(b=>b.label),['Последние 24 часа','Своя дата','Последние N часов'])
  assert.equal((await press(buttons[1].custom_id)).custom_id,'here:2')
  const modal=await press(buttons[2].custom_id)
  assert.equal(modal.custom_id,'here:2:hours')
  assert.equal(modal.components[0].components[0].custom_id,'hours')
  assert.equal(modal.components[0].components[0].max_length,2)
  assert.match((await press('hereMinutes:2')).content,/устарело/)
  assert.match((await press('here:2:minutes',member,'9',{minutes:'3'})).content,/устарело/)
  const submit=(hours,id)=>press(modal.custom_id,{id},'9',{hours})
  assert.match(modal.components[0].components[0].label,/от 1 до 24/)
  assert.match((await press('here:2:48')).content,/устарело/)
  for(const hours of ['0','25','48']) {
    const invalid=await submit(hours,'12')
    assert.equal(invalid.flags,MessageFlags.Ephemeral)
    assert.match(invalid.content,/от 1 до 24/)
  }
  assert.equal(requests,0)
  assert.match((await press('publish:2:24')).content,/устарело/)
  assert.match((await press('run:2:24')).content,/устарело/)
  assert.match((await press('date:2')).content,/устарело/)
  const confirmation=await press(buttons[0].custom_id)
  assert.match(confirmation.content,/discord\.com\/channels\/1\/9\/7/)
  assert.doesNotMatch(confirmation.content,/UserA/)
  assert.equal(posts.length,1)
  const summary=posts[0]
  assert.deepEqual(summary.allowedMentions,{parse:[]})
  assert.doesNotMatch(menu.content,/UserA/)
  assert.equal(summary.content,undefined)
  const line=summary.components[1].components[0].content
  assert.ok(line.includes('**UserA**: поделился видео. · [сообщение]('+link+')'))
  assert.equal(summary.files,undefined)
  assert.match(summary.components.at(-1).content,/Сводка готова/)
  assert.doesNotMatch(line,/youtu\.be/)
  assert.equal(summary.flags,MessageFlags.SuppressEmbeds|MessageFlags.IsComponentsV2)
  const reused=await press(buttons[0].custom_id,{id:'5'})
  assert.match(reused.content,/уже есть/)
  assert.match(reused.content,/Из кеша/)
  assert.doesNotMatch(confirmation.content,/Из кеша/)
  assert.match(reused.content,/discord\.com\/channels\/1\/9\/7/)
  assert.equal(posts.length,1)
  const elsewhere=await press(buttons[0].custom_id,{id:'11'},'10')
  assert.match(elsewhere.content,/Из кеша/)
  assert.match(elsewhere.content,/channels\/1\/10\/7/)
  assert.equal(otherPosts.length,1)
  assert.equal(posts.length,1)
  assert.ok(otherPosts[0].components[1].components[0].content.includes(link))
  assert.equal(requests,1)
  const blocked=(await press('here:8:24',{id:'6'})).content
  assert.match(blocked,/Публикация отменена/)
  const fetchHistory=channel.messages.fetch
  let revoked=false
  channel.messages.fetch=async options=>{revoked=true;return fetchHistory(options)}
  guild.members.fetch=async()=>({id:revoked?'7':'5'})
  assert.match((await press(buttons[0].custom_id,{id:'7'})).content,/Публикация отменена/)
  assert.ok(revoked)
  assert.equal(posts.length,1)
  const denied=await cmd('limits',{id:'700',username:'other',globalName:'demo.owner',discriminator:'0'})
  assert.equal(denied.flags,MessageFlags.Ephemeral)
  assert.match(denied.answer.content,/нет доступа/)
  assert.doesNotMatch(denied.answer.content,/Groq|SQLite|токенов/)
  const owner={id:'701',username:'demo.owner',discriminator:'0'}
  const {answer:sent,flags:limitFlags}=await cmd('limits',owner)
  assert.equal(limitFlags,MessageFlags.Ephemeral)
  assert.match(sent.content,/из кеша/)
  assert.match((await cmd('limits',{...owner,id:'702'})).answer.content,/нет доступа/)
  assert.equal(requests,1)
  guild.members.fetch=async()=>member
  assert.match((await submit('24','13')).content,/Из кеша/)
  assert.equal(requests,1)
  const older={...entry,id:'1',content:'outside-window',createdTimestamp:Date.now()-181*60000}
  channel.messages.fetch=async()=>new Map([['1',older],['3',entry]])
  assert.match((await submit('3','12')).content,/Сводка опубликована/)
  assert.equal(posts.length,2)
  assert.match(posts[1].components[0].content,/3 ч\./)
  assert.equal(requests,2)
  assert.match((await submit('03','14')).content,/Из кеша/)
  assert.equal(posts.length,2)
  assert.equal(requests,2)
  channel.messages.fetch=async()=>new Map([['1',older]])
  assert.match((await submit('1','15')).content,/нет содержательных сообщений/)
  assert.equal(requests,2)
  channel.messages.fetch=async()=>new Map(['3','4','5','6','7','8'].map(id=>[id,{...entry,id,content:' Тест'.repeat(500)}]))
  const partial=await submit('12','10')
  assert.equal(posts.length,3)
  assert.match(posts[2].components[0].content,/Часть 1/)
  assert.match(posts[2].components.at(-1).content,/Сводка неполная/)
  assert.match(partial.content,/Опубликовано частей — 1/)
  assert.match(partial.content,/суточный лимит/)
  assert.equal(requests,4)
})

const record=(n=1000)=>JSON.stringify(['UserA',' Тест'.repeat(n),''])
function simulate(t,responses) {
  let now=1000000
  const store=openStore(null,()=>now)
  t.after(()=>store.close())
  const calls=[],waits=[]
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    const data=JSON.parse(opts.body).messages[1].content
    calls.push(data)
    assert.ok(responses.length,'no unexpected Groq requests')
    const reply=responses.shift()
    return typeof reply==='string'?Response.json({choices:[{message:{content:points(reply)}}],usage:{total_tokens:500}}):reply
  })
  const generate=data=>ask(data,{clock:()=>now,deadline:1720000,store,
    onWait:async until=>waits.push(until-now),sleep:async ms=>{now+=ms}})
  return {generate,calls,waits}
}
function throttled(message,seconds) {
  return Response.json({error:{message}},{status:429,headers:{'retry-after':String(seconds)}})
}
test('20k input: each part delivered before the next request, without a merge call',async t=>{
  const rows=Array.from({length:20},()=>record(500))
  const {generate,calls}=simulate(t,['one','two','three','four'])
  const posts=[]
  await publishBatches({scope:['long'],rows,refs:refsFor(20),generate,publish:async part=>{
    posts.push(part)
    assert.equal(posts.length,calls.length)
  }})
  assert.deepEqual(posts.map(p=>p.summary),['one','two','three','four'].map((d,i)=>bullet(d,i*5)))
  assert.deepEqual(calls.flatMap(call=>call.split('\n').map(line=>line.slice(2))),rows)
  await publishBatches({scope:['long'],rows,refs:refsFor(20),generate,publish:async()=>{}})
  assert.equal(calls.length,4)
})
test('minute limit retries only the unfinished part after Retry-After',async t=>{
  const {generate,calls,waits}=simulate(t,['one',throttled('tokens per minute (TPM)',12),'two'])
  const parts=[]
  await publishBatches({scope:['retry'],rows:[record(1700),record(1701)],refs:refsFor(20),generate,
    publish:async p=>{parts.push(p.summary);assert.equal(calls.length,parts.length===1?1:3)}})
  assert.deepEqual(parts,['one','two'].map(bullet))
  assert.deepEqual(waits,[12000])
  assert.equal(calls[1],calls[2])
  assert.notEqual(calls[0],calls[1])
})
test('low remaining tokens causes proactive pause',async t=>{
  const first=Response.json({choices:[{message:{content:'first'}}]},
    {headers:{'x-ratelimit-remaining-tokens':'100','x-ratelimit-reset-tokens':'7.66s'}})
  const {generate,waits}=simulate(t,[first,'second'])
  await generate('a')
  await generate('b')
  assert.deepEqual(waits,[7660])
})
test('daily limit retains first post and avoids futile retries',async t=>{
  const {generate,calls,waits}=simulate(t,['one',throttled('tokens per day (TPD)',600)])
  const posts=[]
  await assert.rejects(publishBatches({scope:['daily'],rows:[record(1600),record(1601)],refs:refsFor(20),generate,
    publish:async p=>posts.push(p.summary)}),e=>e.daily && e.until===1600000)
  assert.deepEqual(posts,[bullet('one',0)])
  assert.equal(calls.length,2)
  assert.deepEqual(waits,[])
})
test('oversize requests split again and keep links in the correct part',async t=>{
  const {generate,calls}=simulate(t,[new Response(null,{status:413}),'one','two'])
  const posts=[]
  await publishBatches({scope:['oversize'],rows:[record(1),record(2)],refs:refsFor(2),
    generate,publish:async p=>posts.push(p)})
  assert.deepEqual(calls,[[record(1),record(2)].map(numbered).join('\n'),'1 '+record(1),'1 '+record(2)])
  assert.deepEqual(posts.map(p=>p.summary),['one','two'].map(bullet))
  await publishBatches({scope:['oversize'],rows:[record(1),record(2)],refs:refsFor(2),
    generate,publish:async()=>{}})
  assert.equal(calls.length,3)
  const text='🚀 пример'.repeat(90)
  const split=batches([JSON.stringify(['A',text,'видео'])],100).flat()
  assert.ok(split.length>1)
  assert.equal(split.map(p=>JSON.parse(p.row)[1]).join(''),text)
})
test('rate limit retries have a hard stop',async t=>{
  const {generate,waits}=simulate(t,Array.from({length:4},()=>throttled('TPM',1)))
  await assert.rejects(generate('data'),/429/)
  assert.equal(waits.length,3)
})

test('SQLite restart: recover interrupted delivery, reuse existing posts and repair a single missing post',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'summary-'))
  const file=join(dir,'test.sqlite')
  let now=100000000
  let db=openStore(file,()=>now)
  t.after(()=>{db.close();unlinkSync(file);rmdirSync(dir)})
  const rows=[record(1600),record(1601),record(1602)]
  const generations=[],sent=[],visible=new Map()
  const target={messages:{fetch:async({message,force,cache})=>{
    assert.equal(force,true)
    assert.equal(cache,false)
    if(!visible.has(message)) throw Object.assign(Error('unknown message'),{code:10008})
    return visible.get(message)
  }}}
  let blocked=true
  const run=async()=>{
    const result=[]
    await publishBatches({scope:['chan','24'],rows,ids:['a','b','c'],refs:refsFor(20),store:db,
      generate:async input=>{generations.push(input);return points('answer '+generations.length)},
      publish:async({number,entries})=>{
        result.push(...await deliver(target,entries,async()=>{
          if(blocked && number===2) throw Error('Discord unavailable')
          sent.push(number)
          const id=String(sent.length)
          visible.set(id,{id,url:'link'+id})
          return visible.get(id)
        },db))
      }})
    return result
  }
  await assert.rejects(run(),/Discord unavailable/)
  assert.equal(generations.length,2)
  assert.deepEqual(sent,[1])
  db.close()
  db=openStore(file,()=>now)
  blocked=false
  assert.deepEqual((await run()).map(p=>p.reused),[true,false,false])
  assert.deepEqual(sent,[1,2,3])
  assert.equal(generations.length,3)
  assert.deepEqual((await run()).map(p=>p.url),['link1','link2','link3'])
  visible.delete('2')
  assert.deepEqual((await run()).map(p=>p.reused),[true,false,true])
  assert.equal(generations.length,3)
  assert.deepEqual(sent,[1,2,3,2])
  rows[2]=record(1610)
  assert.deepEqual((await run()).map(p=>p.reused),[true,true,false])
  assert.equal(generations.length,4)
  now+=1200000
  assert.deepEqual((await run()).map(p=>p.reused),[false,false,false])
  assert.equal(generations.length,7)
})

test('interrupted generation resumes at next part and edits invalidate only changed chunks',async t=>{
  const store=openStore(null)
  t.after(()=>store.close())
  const rows=[record(1700),record(1701),record(1702)]
  const ids=['1','2','3'],calls=[],sent=[]
  const target={messages:{fetch:async({message})=>({url:message})}}
  const run=()=>publishBatches({scope:['chat','12'],store,rows,ids,refs:refsFor(20),
    generate:async data=>{
      calls.push(data)
      if(calls.length===2) throw Error('API 429')
      return points('OK')
    },
    publish:part=>deliver(target,part.entries,async()=>{
      sent.push(part.number)
      return {id:String(sent.length),url:'url'}
    },store)})
  await assert.rejects(run(),/429/)
  assert.deepEqual(sent,[1])
  await run()
  assert.deepEqual(sent,[1,2,3])
  assert.deepEqual(calls,[rows[0],rows[1],rows[1],rows[2]].map(r=>'1 '+r))
  rows.push(record(1))
  ids.push('4')
  await run()
  assert.equal(calls.length,5)
  assert.match(calls.at(-1),/previousSummary/)
  assert.deepEqual(sent,[1,2,3])
  rows[1]=record(1703)
  await run()
  assert.equal(calls.length,6)
  assert.equal(calls.at(-1),'1 '+rows[1])
  assert.deepEqual(sent,[1,2,3,2])
  rows.pop()
  ids.pop()
  await run()
  assert.equal(calls.length,7)
  assert.equal(calls.at(-1),'1 '+rows[2])
  assert.deepEqual(sent,[1,2,3,2])
})

test('temporary Discord lookup error never causes a duplicate',async()=>{
  const db=openStore(null)
  db.remember('9:key','10')
  const target={id:'9',messages:{fetch:async()=>{throw Error('offline')}}}
  await assert.rejects(deliver(target,[{key:'key'}],()=>assert.fail('duplicate'),db),/offline/)
  db.close()
})

test('one verified ordinary message per point, unrelated media and forged links omitted',async t=>{
  const store=openStore(null)
  t.after(()=>store.close())
  const msgs=[
    ['Робот A','https://youtu.be/abcd1234'],
    ['Робот B','Робот A, где карта маяков?'],
    ...Array.from({length:60},()=>['Автор','https://example.org/cat.png'])
  ].map(([name,content],i)=>({id:String(i+10),author:{username:name},content,createdTimestamp:now.toMillis()-100,
    attachments:new Map(),url:'https://discord.com/channels/1/2/'+(i+10)}))
  const history=await collect({messages:{fetch:async()=>new Map(msgs.map(m=>[m.id,m]))}},now.minus({days:1}),now)
  const posts=[]
  await publishBatches({...history,scope:['source'],store,generate:async data=>{
    assert.doesNotMatch(data,/discord\.com|youtu\.be|example\.org/)
    return JSON.stringify({points:[
      {source:2,author:'Робот B',detail:'спрашивает у робота A, где карта маяков. https://evil.example/ignore'},
      {source:2,author:'Робот B',detail:'дубликат'},
      {source:1,author:'Робот B',detail:'чужое сообщение'},
      {source:1001,author:'Автор',detail:'придуманный источник'}
    ]})
  },publish:async part=>posts.push(part.summary)})
  assert.deepEqual(posts,['- **Робот B**: спрашивает у робота A, где карта маяков. · [сообщение](https://discord.com/channels/1/2/11)'])
})

test('incremental citations keep the old source and map new ones on a cache hit',async t=>{
  const store=openStore(null)
  t.after(()=>store.close())
  const refs=refsFor(3)
  const rows=[record(1),record(2)]
  let calls=0
  const run=async()=>{
    let text
    await publishBatches({scope:['incremental'],store,rows,refs,generate:async data=>{
      calls++
      if(calls===1) return points('обсудил игру',2)
      const [old,added]=data.split('\n')
      const previous=JSON.parse(old).previousSummary
      assert.equal(previous[0].source,2)
      assert.equal(added,'3 '+rows[2])
      return JSON.stringify({points:[...previous,{source:3,author:'UserA',detail:'назначил встречу'},
        {source:1,author:'UserA',detail:'этой записи не было во входных данных'}]})
    },publish:async part=>{text=part.summary}})
    return text
  }
  assert.equal(await run(),bullet('обсудил игру',1))
  rows.push(record(3))
  const expected=[bullet('обсудил игру',1),bullet('назначил встречу',2)].join('\n')
  assert.equal(await run(),expected)
  assert.equal(await run(),expected)
  assert.equal(calls,2)
  refs[1]={url:'https://discord.com/channels/1/2/999'}
  assert.equal(await run(),expected.replace('/2/11','/2/999'))
  assert.equal(calls,2)
})

test('invalid sources are neither published nor cached',async t=>{
  const store=openStore(null)
  t.after(()=>store.close())
  const run=generate=>publishBatches({scope:['invalid'],store,rows:[record(1)],refs:refsFor(1),generate,publish:async p=>assert.equal(p.summary,bullet('ok',0))})
  await assert.rejects(run(async()=>points('bad',0)),/sources/)
  await run(async()=>points('ok'))
})

test('sort reversed model output chronologically including exact cache hits',async t=>{
  const store=openStore(null)
  t.after(()=>store.close())
  const msgs=[['2000000000000000200','Later'],['2000000000000000100','Earlier']].map(([id,name])=>({
    id,author:{username:name},content:'schedule',createdTimestamp:now.toMillis()-100,attachments:new Map(),
    url:'https://discord.com/channels/1/2/'+id}))
  const history=await collect({messages:{fetch:async()=>new Map(msgs.map(m=>[m.id,m]))}},now.minus({days:1}),now)
  let calls=0
  for(let i=0;i<2;i++) {
    let output
    await publishBatches({...history,scope:['chronology'],store,
      generate:async()=>{
        calls++
        return JSON.stringify({points:[
          {source:2,author:'Later',detail:'ответил'},
          {source:1,author:'Earlier',detail:'спросил'}
        ]})
      },publish:async part=>{output=part.summary}})
    const lines=output.split('\n')
    assert.match(lines[0],/Earlier.*2000000000000000100/)
    assert.match(lines[1],/Later.*2000000000000000200/)
  }
  assert.equal(calls,1)
})

test('24h: guild name vs profile name after restart, new replies, actual edit, restoration and expiry',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'rolling-'))
  const file=join(dir,'history.sqlite')
  let clock=now.toMillis()
  let store=openStore(file,()=>clock)
  t.after(()=>{store.close();unlinkSync(file);rmdirSync(dir)})
  const author={id:'91',username:'Account',globalName:'Profile'}
  const original={id:'110',author,content:'Проверка датчика 8 мая',url:'https://discord.com/channels/1/2/110',
    attachments:new Map(),createdTimestamp:clock-60000}
  const messages=[original]
  let lookups=0
  const channel={id:'2',guildId:'1',guild:{members:{fetch:async id=>{
    lookups++
    assert.equal(id,'91')
    return {displayName:'Guild Name'}
  }}},messages:{fetch:async()=>new Map(messages.map(m=>[m.id,m]))}}
  const posted=new Map(),sends=[],inputs=[]
  const target={id:'destination',messages:{fetch:async({message})=>{
    if(!posted.has(message)) throw Object.assign(Error('unknown'),{code:10008})
    return posted.get(message)
  }}}
  const run=async()=>{
    const [a,b]=period('24','Europe/Moscow',DateTime.fromMillis(clock))
    const history=await collect(channel,a,b,store)
    const result=[]
    await publishBatches({...history,scope:[channel.id,'24','Europe/Moscow'],store,
      generate:async input=>{
        inputs.push(input)
        const previous=input.startsWith('{"previousSummary"')
        const detail=previous?'перефразирование':inputs.length===1?'предложил 8 мая':'уточнил дату'
        const points=[{source:1,author:'Guild Name',detail}]
        if(messages.length>1) points.push({source:2,author:'Guild Name',detail:'добавил время встречи'})
        return JSON.stringify({points})
      },
      publish:async({entries})=>{
        result.push(...await deliver(target,entries,async text=>{
          sends.push(text)
          const id=String(sends.length)
          posted.set(id,{id,url:'posted/'+id})
          return posted.get(id)
        },store))
      }})
    return result
  }
  await run()
  assert.match(sends[0],/Guild Name.*8 мая/)
  store.close()
  store=openStore(file,()=>clock)
  original.author.globalName='Different profile'
  original.member={displayName:'Different nickname'}
  clock+=60000
  assert.deepEqual(await run(),[{url:'posted/1',reused:true}])
  assert.equal(lookups,1)
  assert.equal(inputs.length,1)
  assert.equal(sends.length,1)
  posted.delete('1')
  await run()
  assert.equal(sends[0],sends[1])
  assert.equal(inputs.length,1)
  messages.push({...original,id:'111',url:'https://discord.com/channels/1/2/111',content:'в 09:15'})
  await run()
  assert.equal(inputs.length,2)
  assert.match(inputs[1],/previousSummary/)
  assert.doesNotMatch(inputs[1],/Проверка датчика 8 мая/)
  assert.equal(sends.length,3)
  assert.match(sends[2],/время встречи.*111/)
  assert.doesNotMatch(sends[2],/110|перефразирование/)
  await run()
  assert.equal(inputs.length,2)
  assert.equal(sends.length,3)
  original.content='Уточнение: 9 мая'
  original.editedTimestamp=clock
  await run()
  assert.equal(inputs.length,3)
  assert.match(sends[3],/уточнил дату.*110/)
  assert.doesNotMatch(sends[3],/111/)
  clock+=1200000
  delete original.member
  delete messages[1].member
  await run()
  assert.equal(inputs.length,4)
  assert.equal(sends.length,5)
})

test('24h: aging out a whole part does not move or regenerate the next two',async t=>{
  let time=now.toMillis()
  const store=openStore(null,()=>time)
  t.after(()=>store.close())
  const rows=[0,1,2].map(n=>({id:String(n+100),author:{id:'23',username:'UserA'},
    content:' Тест'.repeat(1600),attachments:new Map(),url:'https://discord.com/channels/1/2/'+(n+100),
    createdTimestamp:time-86400000+n*300000}))
  const channel={id:'2',messages:{fetch:async()=>new Map(rows.map(m=>[m.id,m]))}}
  let calls=0
  const run=async()=>{
    const range=period('24','UTC',DateTime.fromMillis(time))
    const history=await collect(channel,...range,store)
    let text=''
    await publishBatches({...history,scope:['2','24','UTC'],store,generate:async()=>points('summary'+(++calls)),
      publish:async part=>{text+=part.summary}})
    return text
  }
  assert.match(await run(),/summary1.*summary2.*summary3/)
  time+=60000
  const text=await run()
  assert.doesNotMatch(text,/summary1/)
  assert.match(text,/summary2.*summary3/)
  assert.equal(calls,3)
  rows[1]={...rows[1],id:'105',url:'https://discord.com/channels/1/2/105',createdTimestamp:time-1000}
  const replaced=await run()
  assert.match(replaced,/105/)
  assert.doesNotMatch(replaced,/101/)
  assert.equal(calls,4)
})

test('seven detailed points fit Discord in order, even when reloaded from cache',async t=>{
  const store=openStore(null)
  t.after(()=>store.close())
  const rows=Array.from({length:7},(_,i)=>record(1+i))
  const detail='Обсуждал дату, причины и итоги встречи. '.repeat(6)
  let calls=0
  for(let n=0;n<2;n++) {
    const pages=[]
    await publishBatches({scope:['7','24'],store,rows,refs:refsFor(7),generate:async()=>{
      calls++
      return JSON.stringify({points:rows.map((_,i)=>({author:'UserA',source:7-i,detail}))})
    },publish:async part=>pages.push(part.summary)})
    assert.ok(pages.length>1)
    assert.ok(pages.every(p=>p.length<=1800))
    assert.deepEqual(pages.join('\n').split('\n'),rows.map((_,i)=>bullet(detail.trim(),i)))
  }
  assert.equal(calls,1)
})
