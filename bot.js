import {state,cacheTTL,withCancellation} from './state.js'
import {randomUUID} from 'node:crypto'
import {DateTime} from 'luxon'
import { Client, ApplicationCommandType, GatewayIntentBits as G, Events, MessageFlags, PermissionFlagsBits as P } from 'discord.js'
import { accessible, collect, expandContext, period, hourWindow, maxHours, ask, publishBatches, deliver, cooldown } from './core.js'

const zone=process.env.TIME_ZONE || 'Europe/Moscow'
const limitsUser=process.env.LIMITS_USERNAME?.trim()
period('24',zone)
const client=new Client({intents:[G.Guilds,G.GuildMessages,G.MessageContent],
  allowedMentions:{parse:[],repliedUser:false}})
const row=(...components)=>({type:1,components})
const button=(custom_id,label)=>({type:2,style:1,custom_id,label})
const privateFlags=MessageFlags.Ephemeral
const active=new Map()
const publishing=new Set()

function failure(e) {
  if(e.message==='sources') return 'Не удалось подтвердить источники сводки. Повторите команду.'
  if(e.notice) return e.notice
  if(e.code===50013 || e.code===50001) return 'Нет доступа к каналу. Проверьте права бота.'
  if(e.message==='API 429') {
    const label=e.daily?'Достигнут суточный лимит Groq.':'Лимит Groq. Автоматическое ожидание завершено.'
    return label+(e.until>Date.now()?' Повторите <t:'+Math.ceil(e.until/1000)+':R>.':' Повторите позже.')
  }
  if(e.message==='API 401') return 'Администратору нужно проверить GROQ_API_KEY.'
  if(e.message==='API 413') return 'Groq не принимает даже уменьшенный фрагмент сообщения.'
  if(e.message==='deadline') return 'Истекло время ожидания. Повторите команду позже.'
  return 'Не удалось подготовить результат. Проверьте права Discord, ключ и лимиты Groq или попробуйте позже.'
}
const menuLimited=cooldown(10000)
const runLimited=cooldown(30000)
const commands=[
  {name:'summary',description:'Выбрать источник и период, затем опубликовать пересказ здесь'},
  {name:'unread',description:'Личная сводка с последнего запроса в выбранном канале'},
  {name:'limits',description:'Личный отчёт о лимитах Groq и статистике бота для владельца'}
]
const registering=new Set()
async function register(guild) {
  if(!guild.available || registering.has(guild.id)) return
  registering.add(guild.id)
  try {
    const existing=await guild.commands.fetch()
    for(const spec of commands) {
      const current=existing.find(c=>c.type===ApplicationCommandType.ChatInput && c.name===spec.name)
      if(!current) await guild.commands.create({...spec,type:ApplicationCommandType.ChatInput})
      else if(current.description!==spec.description || current.options.length)
        await guild.commands.edit(current.id,{description:spec.description,options:[]})
    }
    console.log('Команды /summary, /unread и /limits готовы на сервере',guild.id)
  } catch(e) {
    console.error('Ошибка регистрации команд на сервере',guild.id,e.code || e.name,
      'Проверьте Guild Install и applications.commands.')
  } finally {registering.delete(guild.id)}
}
client.once(Events.ClientReady,async c=>{
  console.log('Бот готов',c.user.tag)
  for(const guild of c.guilds.cache.values()) await register(guild)
})
client.on(Events.GuildCreate,register)
client.on(Events.GuildAvailable,guild=>{if(client.isReady()) return register(guild)})

function canPublish(target,member,bot) {
  if(!target?.isSendable()) return false
  const send=target.isThread()?P.SendMessagesInThreads:P.SendMessages
  return [member,bot].every(actor=>actor && target.permissionsFor(actor)?.has(P.ViewChannel | send))
}

function periodMenu(i,channel,personal) {
  const mode=personal?':private':''
  const warning=channel===i.channelId?'':'\nСводку увидят и те, у кого нет доступа к исходному каналу.'
  const visibility=personal?'Сводка будет видна только вам.':'После выбора периода опубликую сводку в <#'+i.channelId+'>.'+warning
  return i.update({content:'Источник — <#'+channel+'>. '+visibility+'\nЧасовой пояс — '+zone,components:[
    row(button('here:'+channel+':24'+mode,'Последние 24 часа'),
      button('hereDate:'+channel+mode,'Своя дата'),button('hereHours:'+channel+mode,'Последние N часов')),
    row({type:2,style:2,custom_id:'visibility:'+channel+(personal?':public':':private'),
      label:personal?'Опубликовать в чате':'Только для меня'})
  ]})
}

async function sourceAccess(i,id) {
  const source=await i.guild.channels.fetch(id,{force:true})
  const member=await i.guild.members.fetch({user:i.user.id,force:true})
  if(!accessible(source,member,i.guild.members.me))
    throw Object.assign(Error('access'),{notice:'Публикация отменена. Нет доступа к истории исходного канала.'})
  return {source,member}
}

function contextButton(i,source,personal,entries) {
  const token=randomUUID()
  const data={source,destination:i.channelId,owner:personal?i.user.id:null,items:entries.map(e=>e.context)}
  state.remember('context:'+token,JSON.stringify(data),cacheTTL(true))
  return [row({type:2,style:2,label:'Добавить контекст',custom_id:'context:'+token})]
}

async function showContext(i,token,selecting) {
  await i.deferReply({flags:privateFlags})
  const saved=state.receipt('context:'+token)
  if(!saved) return i.editReply('Срок действия кнопки истёк. Запросите новую сводку.')
  const {source:id,destination,owner,items}=JSON.parse(saved)
  if(destination!==i.channelId || (owner && owner!==i.user.id)) return i.editReply('Эта сводка недоступна.')
  const {source}=await sourceAccess(i,id)
  if(!selecting && items.length>1) {
    const options=items.map((item,n)=>({label:(n+1)+'. '+item.label,value:String(n)}))
    return i.editReply({content:'Выберите пункт сводки. Подробности увидите только вы.',
      components:[row({type:3,custom_id:'expand:'+token,placeholder:'Выберите пункт',options})]})
  }
  const index=selecting?Number(i.values[0]):0
  if(!Number.isInteger(index) || !items[index]) return i.editReply('Пункт недоступен.')
  const content=await expandContext(source,items[index])
  await sourceAccess(i,id)
  return i.editReply({content,flags:MessageFlags.SuppressEmbeds,allowedMentions:{parse:[]}})
}

async function handle(i) {
  const reply=content=>i.reply({content,flags:privateFlags})
  const slash=i.isChatInputCommand()
  if(slash) {
    if(!commands.some(c=>c.name===i.commandName)) return
    if(i.commandName==='limits' && !state.canViewLimits(i.user,limitsUser))
      return reply('У вас нет доступа к этой команде.')
    if(menuLimited(i.user.id+':'+i.commandName)) return reply('Подождите 10 секунд перед повтором команды.')
    if(i.commandName==='limits') return reply(state.report())
  }
  let [action,id,value,visibility]=slash?['summary']:i.customId.split(':')
  if(action==='cancel') {
    const job=active.get(i.user.id)
    if(!job || job.token!==id || job.controller.signal.aborted)
      return reply('Эта генерация уже завершена или недоступна.')
    job.controller.abort()
    return i.deferUpdate()
  }
  if(action==='context' || action==='expand') return showContext(i,id,action==='expand')
  const unread=slash?i.commandName==='unread':action==='unreadSelect' || (action==='page' && value==='unread')
  const pageMode=unread?':unread':''
  if(action==='summary' || action==='page') {
    if(slash) await i.deferReply({flags:privateFlags})
    else await i.deferUpdate()
    const channels=[...i.guild.channels.cache.values()]
      .filter(c=>accessible(c,i.member,i.guild.members.me))
      .sort((a,b)=>a.position-b.position)
    if(!channels.length) return i.editReply({content:'Нужен канал, где вы и бот можете читать историю.',components:[]})
    const last=Math.ceil(channels.length/25)-1
    const page=slash?0:Math.min(Number(id),last)
    const options=channels.slice(page*25,page*25+25).map(c=>({
      label:c.name,value:c.id,description:c.parent?.name || 'Без категории'}))
    const components=[row({type:3,custom_id:unread?'unreadSelect':'select',placeholder:'Откуда взять переписку?',options})]
    const nav=[]
    if(page) nav.push(button('page:'+(page-1)+pageMode,'Назад'))
    if(page<last) nav.push(button('page:'+(page+1)+pageMode,'Далее'))
    if(nav.length) components.push(row(...nav))
    const tip=unread?'Сводка только для вас с момента последнего успешного запроса в этом канале. Если отметки нет, возьму последние 24 часа.':'По умолчанию пересказ появится в <#'+i.channelId+'>. Можно выбрать «Только для меня».'
    return i.editReply({content:'Выберите канал ('+(page+1)+'/'+(last+1)+'). Текст и имена участников получит Groq. '+tip,components})
  }
  if(action==='select') return periodMenu(i,i.values[0],false)
  if(action==='visibility') return periodMenu(i,id,value==='private')
  if(action==='unreadSelect') id=i.values[0]
  const personal=unread || visibility==='private'
  const modalMode=value==='private'?':private':''
  if(['open','date','run','publish','publishDate','hereMinutes'].includes(action) ||
    (action==='here' && value && !['24','hours'].includes(value)))
    return reply('Меню устарело. Используйте /summary.')
  if(action==='hereDate') return i.showModal({title:'Календарный день',custom_id:value==='private'?'here:'+id+'::private':'here:'+id,
    components:[row({type:4,style:1,custom_id:'day',label:'Дата в формате ДД.ММ.ГГГГ',placeholder:'15.04.2026',required:true})]})
  if(action==='hereHours') return i.showModal({title:'Сводка за последние N часов',custom_id:'here:'+id+':hours'+modalMode,
    components:[row({type:4,style:1,custom_id:'hours',label:'Количество часов от 1 до '+maxHours,
      placeholder:'Например, 3',min_length:1,max_length:2,required:true})]})
  if(action!=='here' && !unread) return
  let range,windowKey=value
  if(unread) {
    const end=DateTime.now().setZone(zone)
    const last=state.lastRead(i.user.id,id)
    range=[last?DateTime.fromMillis(last,{zone}):end.minus({hours:24}),end]
    windowKey=last?'unread-'+last:'24'
  } else try {
    if(value==='hours') windowKey=hourWindow(i.fields.getTextInputValue('hours'))
    const input=windowKey || i.fields.getTextInputValue('day').trim()
    if(!windowKey && !/^\d{2}\.\d{2}\.\d{4}$/.test(input)) throw Error('date')
    range=period(input,zone)
  } catch {
    return reply(value==='hours'?'Введите целое число часов от 1 до '+maxHours+'.':
      'Укажите существующую дату с 2015 года по сегодня в формате ДД.ММ.ГГГГ.')
  }
  const scope=[id,windowKey || range[0].toISODate(),zone]
  const destination=i.channelId
  const jobKey=JSON.stringify([destination,scope,personal?i.user.id:null])
  if(publishing.has(jobKey)) return reply('Сводка за этот период уже готовится в этом чате.')
  if(active.has(i.user.id)) return reply('Дождитесь предыдущего пересказа.')
  if(runLimited(i.user.id)) return reply('Между запросами нужно подождать 30 секунд.')
  const token=randomUUID(),controller=new AbortController()
  const {signal}=controller
  const cancel=row({type:2,style:4,label:'Отменить',custom_id:'cancel:'+token})
  active.set(i.user.id,{token,controller})
  publishing.add(jobKey)
  const deadline=Date.now()+720000
  const posted=[]
  let requested=false,privatePosts=0,firstPrivate
  try {
    await i.deferReply({flags:privateFlags})
    await i.editReply({content:'Читаю сообщения и готовлю сводку…',components:[cancel]})
    const check=async()=>{
      signal.throwIfAborted()
      const {source,member}=await withCancellation(sourceAccess(i,id),signal)
      if(personal) return {source}
      const target=destination===id?source:await withCancellation(i.guild.channels.fetch(destination,{force:true}),signal)
      if(!canPublish(target,member,i.guild.members.me))
        throw Object.assign(Error('access'),{notice:'Публикация отменена. Нет права писать в чат вызова. Выберите «Только для меня».'})
      return {source,target}
    }
    const {source}=await check()
    const {rows,refs,ids}=await collect(source,...range,state,signal)
    signal.throwIfAborted()
    const archive=!windowKey && range[1].equals(range[0].plus({days:1}))
    const mark=()=>{if(!archive) state.markRead(i.user.id,id,range[1].toMillis())}
    const noEvents=async()=>{
      await i.editReply({content:unread?'Новых содержательных сообщений нет.':'За этот период нет содержательных сообщений участников.',components:[]})
      signal.throwIfAborted()
      mark()
    }
    if(!rows.length) return await noEvents()
    const duration=value==='hours'?' · '+windowKey+' ч.':''
    const header='**Сводка из <#'+id+'>**'+duration+' · '+range.map(d=>d.toFormat('dd.MM.yyyy HH:mm')).join(' — ')+' ('+zone+')'
    const progress=async until=>{
      if(privatePosts || signal.aborted) return
      const text='Готово частей — '+posted.length+'. Жду доступную квоту Groq. Продолжу автоматически <t:'+Math.ceil(until/1000)+':R>.'
      await i.editReply({content:text}).catch(()=>{})
    }
    await publishBatches({scope,rows,refs,ids,archive,signal,
      generate:(data,options)=>{
        requested=true
        return ask(data,{deadline,onWait:progress,signal:options.signal})
      },
      publish:async({entries,number,multipart})=>{
        const {target}=await check()
        signal.throwIfAborted()
        const body=(text,added,selected)=>{
          const suffix=(added?' · Дополнение':'')+(multipart?' · Часть '+number:'')
          return {content:header+suffix+'\n'+text,components:contextButton(i,id,personal,selected),
            flags:MessageFlags.SuppressEmbeds,allowedMentions:{parse:[]}}
        }
        if(personal) {
          const message=body(entries.map(e=>e.line).join('\n'),false,entries)
          if(!privatePosts) {
            await i.editReply({...message,components:[...message.components,cancel]})
            firstPrivate=message
          } else await i.followUp({...message,flags:privateFlags|MessageFlags.SuppressEmbeds})
          privatePosts++
          return
        }
        const results=await deliver(target,entries,(text,added,selected)=>target.send(body(text,added,selected)),state,signal)
        for(const result of results) {
          if(!posted.some(p=>p.url===result.url)) posted.push(result)
        }
      }
    })
    signal.throwIfAborted()
    if(privatePosts) {
      await i.editReply(firstPrivate)
      signal.throwIfAborted()
      mark()
      return
    }
    if(!posted.length) return await noEvents()
    const reused=posted.filter(p=>p.reused).length
    const label=reused===posted.length?'Сводка уже есть в канале.':
      posted.length===1?'Сводка опубликована.':'Всего частей — '+posted.length+', новых — '+(posted.length-reused)+'.'
    const links=posted.map((p,n)=>'['+(posted.length===1?'Перейти к пересказу':'Часть '+(n+1))+']('+p.url+')').join(' · ')
    const shortLinks='[Начало]('+posted[0].url+') · [Последняя часть]('+posted.at(-1).url+')'
    await i.editReply({content:label+(requested?'':' Из кеша, без нового запроса к Groq.')+' <#'+destination+'> · '+(links.length<1800?links:shortLinks),
      flags:MessageFlags.SuppressEmbeds,components:[]})
    signal.throwIfAborted()
    mark()
  } catch(e) {
    const cancelled=signal.aborted
    const stopped='Генерация остановлена. Уже отправленные части останутся доступны.'
    if(privatePosts) {
      await i.editReply(firstPrivate)
      await i.followUp({content:cancelled?stopped:'Готово частей — '+privatePosts+'. '+failure(e),flags:privateFlags})
      return
    }
    if(cancelled) return await i.editReply({content:posted.length?stopped:'Генерация отменена.',components:[]})
    if(posted.length) {
      const notice='Опубликовано частей — '+posted.length+'. [Начало сводки]('+posted[0].url+'). Остальное не отправлено. '+failure(e)
      throw Object.assign(Error('partial'),{notice})
    }
    throw e
  } finally {active.delete(i.user.id);publishing.delete(jobKey)}
}
client.on(Events.InteractionCreate,i=>{
  if(!i.inCachedGuild() || !(i.isChatInputCommand() || i.isButton() || i.isStringSelectMenu() || i.isModalSubmit())) return
  return handle(i).catch(async e=>{
    if(!e.notice) console.error(e.name,e.code || (e.message.startsWith('API ')?e.message:'Ошибка обработки'))
    const content=failure(e)
    try {
      if(i.deferred || i.replied) await i.editReply({content,components:[]})
      else await i.reply({content,flags:privateFlags})
    } catch {console.error('Ответ недоступен')}
  })
})
if(!process.env.DISCORD_TOKEN || !process.env.GROQ_API_KEY) throw Error('Заполните .env')
await client.login(process.env.DISCORD_TOKEN)
