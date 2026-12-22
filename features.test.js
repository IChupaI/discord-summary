import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,unlinkSync,rmdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DateTime} from 'luxon'
import {Client,Events,MessageFlags,MessagePayload,ComponentType} from 'discord.js'
import {ask,collect,publishBatches,expandContext} from './core.js'
import {openStore,state} from './state.js'

function message(id,content,ago=1000,name='Demo') {
  return {id:String(id),channelId:'20',url:'https://discord.com/channels/10/20/'+id,
    createdTimestamp:Date.now()-ago,author:{username:name,id:name},content,attachments:new Map()}
}
function history(messages) {
  return {id:'20',type:0,position:0,name:'source',permissionsFor:()=>({has:()=>true}),
    messages:{fetch:async opts=>{
      if(!opts.message) return new Map(messages.map(m=>[m.id,m]))
      const item=messages.find(m=>m.id===opts.message)
      if(!item) throw Object.assign(Error('missing'),{code:10008})
      return item
    }}}
}

test('standalone reactions, greetings and duplicates are skipped, answers, dates and media survive',async()=>{
  const texts=['Привет всем!','😂','<:custom:1234>','спасибо','Да','Нет','12:00','12:00','https://example.org','Привет, когда выезд?']
  const messages=texts.map((text,n)=>message(101+n,text,5000-n))
  const end=DateTime.now()
  const result=await collect(history(messages),end.minus({hours:1}),end)
  assert.deepEqual(result.rows.map(row=>JSON.parse(row)[1]),['Да','Нет','12:00','','Привет, когда выезд?'])
  assert.equal(JSON.parse(result.rows[3])[2],'ссылка')
})

test('dialogues, bold highlights and validated references agree on replay',async t=>{
  const store=openStore(null)
  t.after(()=>store.close())
  const a=message(101,'Когда встречаемся?',7000,'Pilot')
  const b=message(102,'В 12:00',6000,'Sky')
  b.reference={channelId:'20',messageId:a.id}
  const c=message(103,'Ещё нужна карта',1000,'Nova')
  const end=DateTime.now()
  const data=await collect(history([a,b,c]),end.minus({hours:1}),end,store)
  const posts=[]
  let requests=0
  for(let n=0;n<2;n++) await publishBatches({...data,scope:['20','24'],store,generate:async input=>{
    requests++
    assert.equal(JSON.parse(input.split('\n')[1].slice(2))[3],1)
    return JSON.stringify({points:[
      {source:3,author:'Nova',detail:'попросил карту.',highlight:'придуманная дата',related:[]},
      {source:2,author:'Sky',detail:'договорились встретиться в 12:00.',highlight:'12:00',related:[1,1,2,900]},
      {source:1,author:'Pilot',detail:'повтор'}
    ]})
  },publish:async part=>posts.push(part)})
  assert.equal(requests,1)
  assert.deepEqual(posts[0],posts[1])
  assert.equal(posts[0].entries.length,2)
  assert.match(posts[0].summary,/Sky.*Pilot.*\*\*12:00\*\*.*102\)\n- .*Nova/)
  assert.doesNotMatch(posts[0].summary,/придуманная|повтор/)
  const ctx=posts[0].entries[0].context
  assert.deepEqual(ctx.linked,['102','101'])
  assert.match(await expandContext(history([a,b]),ctx),/Когда встречаемся.*101\)\n.*12:00.*102\)/)
  assert.match(await expandContext(history([a]),ctx),/удалена/)
})

test('limits access fails closed and stays bound to the same account across restarts',()=>{
  const dir=mkdtempSync(join(tmpdir(),'limits-')),file=join(dir,'test.sqlite')
  const name='demo.owner'
  const owner={id:'1000000000000000001',username:name,discriminator:'0'}
  let store=openStore(file)
  assert.equal(store.canViewLimits(owner,undefined),false)
  assert.equal(store.canViewLimits({...owner,bot:true},name),false)
  assert.equal(store.canViewLimits({...owner,discriminator:'1234'},name),false)
  assert.equal(store.canViewLimits({...owner,username:'other',displayName:name},name),false)
  assert.equal(store.canViewLimits(owner,name),true)
  store.close()
  store=openStore(file,()=>Date.now()+8*86400000)
  assert.equal(store.canViewLimits({...owner,username:'changed'},name),true)
  assert.equal(store.canViewLimits({...owner,id:'1000000000000000002'},name),false)
  assert.equal(store.canViewLimits(owner,''),false)
  store.close()
  unlinkSync(file)
  rmdirSync(dir)
})

test('unread timestamps survive a restart and are separate from expiring context records',()=>{
  let t=1000000000
  const dir=mkdtempSync(join(tmpdir(),'unread-')),file=join(dir,'test.sqlite')
  let store=openStore(file,()=>t)
  store.markRead('a','1',t)
  store.markRead('a','1',t-1)
  store.remember('context:example','demo',7*86400000)
  store.close()
  t+=7*86400000
  store=openStore(file,()=>t)
  assert.equal(store.receipt('context:example'),undefined)
  assert.equal(store.lastRead('a','1'),1000000000)
  assert.equal(store.lastRead('b','1'),undefined)
  assert.equal(store.lastRead('a','2'),undefined)
  store.close()
  unlinkSync(file)
  rmdirSync(dir)
})

test('private mode and unread never publish, context verifies permissions and menu ownership',async t=>{
  let client,readable=true,sendable=true
  const calls=[],publicPosts=[],followups=[],initialStatus=[]
  process.env.DISCORD_TOKEN='offline'
  process.env.GROQ_API_KEY='offline'
  t.mock.method(Client.prototype,'login',async function(){client=this})
  t.after(async()=>client?.destroy())
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    const data=JSON.parse(opts.body).messages[1].content
    calls.push(data)
    if(data.includes('failure-test')) return new Response(null,{status:401})
    const points=data.split('\n').slice(0,2).map((_,i)=>({source:i+1,author:'Demo',detail:'сообщение '+(i+1),related:[],highlight:''}))
    return Response.json({choices:[{message:{content:JSON.stringify({points})}}]})
  })
  await import('./bot.js')
  const click=client.listeners(Events.InteractionCreate).at(-1)
  const entries=[message(101,'Проверка двигателя',8000),message(102,'Запуск в полдень',6000)]
  const source=history(entries)
  source.permissionsFor=()=>({has:()=>readable})
  const target={id:'30',type:0,isSendable:()=>sendable,isThread:()=>false,permissionsFor:()=>({has:()=>true}),
    send:async msg=>{publicPosts.push(msg);return {id:'90',url:'link'}}}
  const guild={channels:{cache:new Map([['20',source]]),fetch:async id=>id==='20'?source:target},
    members:{me:{},fetch:async({user})=>({id:user})}}
  async function run(customId,user='a',values=['20'],fields) {
    let output,flags
    const slash=customId.startsWith('/')
    const select=['select','unreadSelect'].includes(customId) || customId.startsWith('expand:')
    const respond=async body=>{output=body}
    await click({guild,customId,values,channelId:'30',user:{id:user},member:{id:user},commandName:customId.slice(1),
      fields:{getTextInputValue:k=>fields[k]},inCachedGuild:()=>true,isChatInputCommand:()=>slash,
      isStringSelectMenu:()=>select,isButton:()=>!select && !fields,isModalSubmit:()=>!!fields,
      deferReply:async function(body){this.deferred=true;flags=body.flags},
      reply:respond,editReply:respond,update:respond,showModal:respond,
      followUp:async msg=>{
        initialStatus.push(msg.components.at(-1).content)
        followups.push(msg)
        return {id:String(followups.length-1)}
      },
      webhook:{editMessage:async(id,update)=>{followups[id].components=update.components}}})
    if(flags!==undefined) assert.equal(flags,MessageFlags.Ephemeral)
    return output
  }
  const first=(menu,n=0)=>menu.components[n].components[0]
  const privateMenu=await run('select')
  assert.equal(first(privateMenu,1).label,'Опубликовать в чате')
  assert.match(privateMenu.content,/только вам/)
  const buttons=privateMenu.components[0].components
  assert.equal((await run(buttons[1].custom_id)).custom_id,'here:20::private')
  const hours=await run(buttons[2].custom_id)
  assert.equal(hours.custom_id,'here:20:hours:private')
  sendable=false
  await run(hours.custom_id,'a',[],{hours:'24'})
  const hidden=followups[0]
  const payload=new MessagePayload({client},hidden).resolveBody().body
  assert.ok(payload.flags & MessageFlags.IsComponentsV2)
  assert.ok(payload.flags & MessageFlags.Ephemeral)
  assert.equal(payload.content,undefined)
  const sections=payload.components.filter(c=>c.type===ComponentType.Section)
  assert.equal(sections.length,2)
  for(const [index,section] of sections.entries()) {
    assert.match(section.components[0].content,/Demo.*сообщение.*discord\.com/)
    assert.equal(section.accessory.type,ComponentType.Button)
    assert.equal(section.accessory.label,'Добавить контекст')
    assert.ok(section.accessory.custom_id.endsWith(':'+index))
  }
  assert.equal(publicPosts.length,0)
  assert.equal(calls.length,1)
  const contextId=sections[1].accessory.custom_id
  assert.match(await run(contextId,'b'),/недоступна/)
  const excerpts=await run(contextId,'a')
  assert.equal(excerpts.components,undefined)
  assert.match(excerpts.content,/Запуск в полдень.*\[сообщение\].*102/)
  assert.match(excerpts.content,/Проверка двигателя.*\[рядом\].*101/)
  assert.deepEqual(excerpts.allowedMentions,{parse:[]})
  readable=false
  assert.match((await run(contextId,'a')).content,/доступ/)
  readable=true
  assert.equal(calls.length,1)
  const unread=first(await run('/unread','b'))
  assert.equal(unread.custom_id,'unreadSelect')
  await run(unread.custom_id,'b')
  assert.match(followups[1].components[1].components[0].content,/Demo/)
  assert.equal(calls.length,1)
  assert.ok(state.lastRead('b','20'))
  assert.equal(publicPosts.length,0)
  sendable=true
  const initial=await run('select','c')
  const shared=await run(first(initial,1).custom_id,'c')
  assert.equal(first(shared,1).label,'Только для меня')
  assert.deepEqual(await run(first(shared,1).custom_id,'c'),initial)
  const confirmed=await run(first(initial,1).custom_id,'c')
  await run(first(confirmed).custom_id,'c')
  assert.equal(publicPosts.length,1)
  assert.deepEqual(await run('select','c'),privateMenu)
  const publicButton=publicPosts[0].components[1].accessory
  assert.equal(publicButton.label,'Добавить контекст')
  assert.match((await run(publicButton.custom_id,'d')).content,/Проверка двигателя.*\[сообщение\].*101/)
  state.markRead('e','20',entries[1].createdTimestamp)
  await run('unreadSelect','e')
  assert.match(calls.at(-1),/Запуск в полдень/)
  assert.doesNotMatch(calls.at(-1),/Проверка двигателя/)
  assert.equal(publicPosts.length,1)
  const last=Date.now()-5000
  state.markRead('f','20',last)
  entries.push(message(103,'failure-test'))
  const errorLog=t.mock.method(console,'error',()=>{})
  const failed=await run('unreadSelect','f')
  assert.equal(errorLog.mock.calls.length,1)
  errorLog.mock.restore()
  assert.match(failed.content,/GROQ_API_KEY/)
  assert.equal(state.lastRead('f','20'),last)
  entries.splice(0,entries.length,...[0,1,2].map(n=>message(110+n,' Тест'.repeat(1700+n))))
  await run('here:20:24:private','g')
  assert.equal(followups.length,6)
  assert.match(initialStatus.at(-3),/Готовлю продолжение/)
  assert.match(initialStatus.at(-2),/Готовлю продолжение/)
  assert.match(initialStatus.at(-1),/Сводка готова/)
  assert.equal(followups.at(-3).components.at(-1).type,ComponentType.Section)
  assert.equal(followups.at(-2).components.at(-1).type,ComponentType.Section)
  assert.match(followups.at(-1).components.at(-1).content,/Сводка готова/)
  assert.ok(followups.every(m=>(m.flags & MessageFlags.Ephemeral)!==0))
  assert.equal(publicPosts.length,1)
})

test('public progress finishes on the last visible post even when the remaining batch is empty',async t=>{
  let client,calls=0
  const posts=[],edits=[]
  const source=history([message(501,' Тест'.repeat(1700),9000),message(502,' Тест'.repeat(1701),7000)])
  const target={id:'40',isSendable:()=>true,isThread:()=>false,permissionsFor:()=>({has:()=>true}),
    send:async msg=>{
      posts.push(msg)
      return {id:'91',url:'link',edit:async update=>edits.push(update)}
    }}
  const guild={channels:{fetch:async id=>id==='20'?source:target},members:{me:{},fetch:async()=>({})}}
  t.mock.method(Client.prototype,'login',async function(){client=this})
  t.after(async()=>client?.destroy())
  process.env.DISCORD_TOKEN='offline'
  process.env.GROQ_API_KEY='offline'
  t.mock.method(globalThis,'fetch',async()=>{
    calls++
    if(calls===2) assert.match(posts[0].components.at(-1).content,/Готовлю продолжение/)
    const points=calls===1?[{source:1,author:'Demo',detail:'проверил запуск',highlight:'',related:[]}]:[]
    return Response.json({choices:[{message:{content:JSON.stringify({points})}}]})
  })
  await import('./bot.js?empty-tail')
  const click=client.listeners(Events.InteractionCreate).at(-1)
  await click({guild,customId:'here:20:hours',channelId:'40',user:{id:'tail'},fields:{getTextInputValue:()=>'7'},
    inCachedGuild:()=>true,isChatInputCommand:()=>false,isButton:()=>false,isStringSelectMenu:()=>false,
    isModalSubmit:()=>true,deferReply:async function(){this.deferred=true},editReply:async()=>{}})
  assert.equal(calls,2)
  assert.equal(posts.length,1)
  assert.equal(edits.length,1)
  assert.match(edits[0].components.at(-1).content,/Сводка готова/)
  assert.deepEqual(edits[0].components[1],posts[0].components[1])
})

test('cancelling one subscriber keeps the shared generation alive and caches it',async t=>{
  const store=openStore(null)
  t.after(()=>store.close())
  let release,shared,calls=0
  const generate=(_input,signal)=>{
    calls++
    shared=signal
    return new Promise(resolve=>{release=resolve})
  }
  const abort=new AbortController()
  const run=signal=>store.cached('scope',['one'],generate,false,['id'],signal)
  const first=run(abort.signal),second=run()
  abort.abort()
  await assert.rejects(first,{name:'AbortError'})
  assert.equal(shared.aborted,false)
  release('done')
  assert.equal(await second,'done')
  assert.equal(await run(),'done')
  assert.equal(calls,1)
})

test('cancellation interrupts quota sleep and history lookup without another request',async t=>{
  const store=openStore(null)
  t.after(()=>store.close())
  const wait=new AbortController()
  let calls=0
  const promise=ask('demo',{signal:wait.signal,store,send:async()=>{
    calls++
    throw Object.assign(Error('API 429'),{until:Date.now()+60000})
  },onWait:async()=>wait.abort()})
  await assert.rejects(promise,{name:'AbortError'})
  assert.equal(calls,1)
  const stop=new AbortController(),end=DateTime.now()
  const job=collect({messages:{fetch:()=>new Promise(()=>{})}},end.minus({hours:1}),end,store,stop.signal)
  stop.abort()
  await assert.rejects(job,{name:'AbortError'})
})

test('stop button aborts Groq, protects ownership and preserves unread position and already sent parts',{timeout:5000},async t=>{
  let client,calls=0,cancelId,started,notified=0
  const messages=[1,2,3].map(n=>message(800+n,' Проверка'.repeat(1600+n)))
  const source=history(messages)
  source.id='70'
  const guild={channels:{fetch:async()=>source},members:{me:{},fetch:async()=>({})}}
  const user={id:'stop-owner'}
  const interaction={user,guild,channelId:'30',inCachedGuild:()=>true,isChatInputCommand:()=>false,
    isButton:()=>false,isStringSelectMenu:()=>true}
  process.env.DISCORD_TOKEN='offline'
  process.env.GROQ_API_KEY='offline'
  t.mock.method(Client.prototype,'login',async function(){client=this})
  t.after(async()=>client?.destroy())
  const waiting=new Promise(resolve=>{started=resolve})
  let http
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    calls++
    if(calls===1) return Response.json({choices:[{message:{content:JSON.stringify({points:[
      {source:1,author:'Demo',detail:'проверил запуск',highlight:'',related:[]}]})}}]})
    http=opts.signal
    started()
    return new Promise((resolve,reject)=>http.addEventListener('abort',()=>reject(http.reason),{once:true}))
  })
  await import('./bot.js?stop')
  const click=client.listeners(Events.InteractionCreate).at(-1)
  const edits=[],notices=[]
  const bookmark=Date.now()-60000
  state.markRead(user.id,'70',bookmark)
  const job=click({...interaction,customId:'unreadSelect',values:['70'],
    deferReply:async function(){this.deferred=true},
    editReply:async body=>{
      edits.push(body)
      const stop=body.components?.flatMap(r=>r.components).find(b=>b?.label==='Отменить')
      if(stop) cancelId=stop.custom_id
    },followUp:async msg=>{notices.push(msg);return {id:'1'}},
    webhook:{editMessage:async(id,update)=>{notices[0].components=update.components}}})
  await waiting
  assert.match(cancelId,/^cancel:/)
  const cancel=async who=>{
    let answer
    await click({...interaction,user:who,isButton:()=>true,customId:cancelId,
      deferUpdate:async()=>{notified++},reply:async msg=>{answer=msg}})
    return answer
  }
  assert.match((await cancel({id:'another'})).content,/недоступна/)
  assert.equal(http.aborted,false)
  await cancel(user)
  await job
  assert.equal(notified,1)
  assert.equal(http.aborted,true)
  assert.equal(calls,2)
  assert.match(notices[0].components[1].components[0].content,/проверил запуск/)
  assert.equal(edits.at(-1).components.length,0)
  assert.ok(notices[0].flags & MessageFlags.Ephemeral)
  assert.match(notices[0].components.at(-1).content,/остановлена/)
  assert.equal(state.lastRead(user.id,'70'),bookmark)
  assert.match((await cancel(user)).content,/завершена/)
})
