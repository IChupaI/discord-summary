import {state} from './state.js'
import { Client, ApplicationCommandType, GatewayIntentBits as G, Events, MessageFlags, PermissionFlagsBits as P } from 'discord.js'
import { accessible, collect, period, ask, publishBatches, deliver, cooldown } from './core.js'

const zone=process.env.TIME_ZONE || 'Europe/Moscow'
period('24',zone)
const client=new Client({intents:[G.Guilds,G.GuildMessages,G.MessageContent],
  allowedMentions:{parse:[],repliedUser:false}})
const row=(...components)=>({type:1,components})
const button=(custom_id,label)=>({type:2,style:1,custom_id,label})
const privateFlags=MessageFlags.Ephemeral
const active=new Set()
const publishing=new Set()
let sequence=0

// Only report known codes and our own source locations. Errors can contain
// Discord payloads, user content and API URLs with credentials.
function diagnostic(e) {
  const location=String(e.stack || '').match(/\n\s+at [^\n]*[\\/](core|bot|state)\.js:(\d+):\d+/)
  const code=/^(API \d{3}|groq-network|groq-timeout|empty|truncated|filtered|invalid-summary|sources|deadline)$/.test(e.message)
    ? e.message : Number.isInteger(e.code)?'Discord '+e.code
    : ['EACCES','EROFS','ENOSPC','EIO','ENOENT','ENOMEM'].includes(e.code)?e.code
    : e instanceof TypeError?'TypeError':e instanceof SyntaxError?'SyntaxError':'Error'
  return [e.stage,code,location && location[1]+'.js:'+location[2]].filter(Boolean).join(' · ')
}

function failure(e) {
  if(e.notice) return e.notice
  if(e.message==='sources') return 'Не удалось подтвердить источники сводки. Повторите команду.'
  if(e.code===50013 || e.code===50001) return 'Нет доступа к каналу. Проверьте права бота.'
  if(e.message==='API 429') {
    const label=e.daily?'Достигнут суточный лимит Groq.':'Лимит Groq. Автоматическое ожидание завершено.'
    return label+(e.until>Date.now()?' Повторите <t:'+Math.ceil(e.until/1000)+':R>.':' Повторите позже.')
  }
  if(e.message==='API 401') return 'Groq не принял ключ (401). Администратору нужно проверить GROQ_API_KEY.'
  if(e.message==='API 403') return 'Groq запретил доступ к запросу (403). Проверьте доступ проекта к модели.'
  if(e.message==='API 413') return 'Groq не принимает даже уменьшенный фрагмент сообщения.'
  if(/^API \d{3}$/.test(e.message)) return 'Groq вернул ошибку HTTP '+e.message.slice(4)+'. Этап — '+(e.stage || 'генерация')+'.'
  if(e.message==='groq-timeout') return 'Groq не ответил за 60 секунд. Попробуйте позже.'
  if(e.message==='groq-network') return 'Сервер бота не смог подключиться к Groq. Попробуйте позже.'
  if(e.message==='empty') return 'Groq вернул пустой ответ. Повторите запрос позже.'
  if(e.message==='filtered') return 'Groq отказался обработать этот фрагмент переписки.'
  if(e.message==='truncated') return 'Groq прервал генерацию на лимите длины ответа.'
  if(e.message==='invalid-summary') return 'Ответ Groq не соответствует формату сводки.'
  if(e.code==='ENOSPC') return 'На сервере бота не хватает места для записи кеша.'
  if(e.message==='deadline') return 'Истекло время ожидания. Повторите команду позже.'
  return 'Не удалось подготовить результат. Код для диагностики — `'+diagnostic(e)+'`.'
}
const menuLimited=cooldown(10000)
const runLimited=cooldown(30000)
const commands=[
  {name:'summary',description:'Выбрать источник и период, затем опубликовать пересказ здесь'},
  {name:'limits',description:'Показать в чате лимиты Groq и статистику бота за 24 часа'}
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
    console.log('Команды /summary и /limits готовы на сервере',guild.id)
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

async function handle(i) {
  const reply=content=>i.reply({content,flags:privateFlags})
  const slash=i.isChatInputCommand()
  if(slash) {
    if(!commands.some(c=>c.name===i.commandName)) return
    if(i.commandName==='summary') console.log('/summary · запрос меню')
    if(menuLimited(i.user.id+':'+i.commandName)) return reply('Подождите 10 секунд перед повтором команды.')
    if(i.commandName==='limits') return i.reply({content:state.report()})
  }
  const [action,id,value]=slash?['summary']:i.customId.split(':')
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
    const components=[row({type:3,custom_id:'select',placeholder:'Откуда взять переписку?',options})]
    const nav=[]
    if(page) nav.push(button('page:'+(page-1),'Назад'))
    if(page<last) nav.push(button('page:'+(page+1),'Далее'))
    if(nav.length) components.push(row(...nav))
    return i.editReply({content:'Выберите канал ('+(page+1)+'/'+(last+1)+'). Текст и имена участников получит Groq. Пересказ появится здесь, в <#'+i.channelId+'>.',components})
  }
  if(action==='select') {
    const channel=i.values[0]
    const notice=channel===i.channelId?'':'\nСводку увидят и те, у кого нет доступа к исходному каналу. Выбирайте период, только если перепиской можно поделиться здесь.'
    return i.update({content:'Источник — <#'+channel+'>. После выбора периода опубликую сводку в <#'+i.channelId+'>. Часовой пояс — '+zone+notice,components:[row(
      button('here:'+channel+':24','Последние 24 часа'),
      button('here:'+channel+':48','Последние 2 дня'),
      button('hereDate:'+channel,'Своя дата'))]})
  }
  if(['open','date','run','publish','publishDate'].includes(action)) return reply('Меню устарело. Используйте /summary.')
  if(action==='hereDate') return i.showModal({title:'Календарный день',custom_id:'here:'+id,
    components:[row({type:4,style:1,custom_id:'day',label:'Дата в формате ДД.ММ.ГГГГ',placeholder:'15.04.2026',required:true})]})
  if(action!=='here') return
  let range
  try {range=period(value || i.fields.getTextInputValue('day'),zone)}
  catch {return reply('Укажите существующую дату с 2015 года по сегодня в формате ДД.ММ.ГГГГ.')}
  const scope=[id,value || range[0].toISODate(),zone]
  const destination=i.channelId
  const jobKey=JSON.stringify([destination,scope])
  if(publishing.has(jobKey)) return reply('Сводка за этот период уже готовится в этом чате.')
  if(active.has(i.user.id)) return reply('Дождитесь предыдущего пересказа.')
  if(runLimited(i.user.id)) return reply('Между запросами нужно подождать 30 секунд.')
  active.add(i.user.id)
  publishing.add(jobKey)
  const deadline=Date.now()+720000
  const posted=[]
  let requested=false
  let stage='Discord'
  const requestId=++sequence
  const trace='/summary №'+requestId
  console.log(trace,'· начало')
  try {
    await i.deferReply({flags:privateFlags})
    const check=async()=>{
      const source=await i.guild.channels.fetch(id,{force:true})
      const target=destination===id?source:await i.guild.channels.fetch(destination,{force:true})
      const member=await i.guild.members.fetch({user:i.user.id,force:true})
      const bot=i.guild.members.me
      if(!accessible(source,member,bot) || !canPublish(target,member,bot))
        throw Object.assign(Error('access'),{notice:'Публикация отменена. Вам и боту нужен доступ к истории исходного канала и право писать в чате вызова.'})
      return {source,target}
    }
    stage='проверка доступа'
    const {source}=await check()
    stage='чтение канала'
    const {rows,refs,ids}=await collect(source,...range)
    if(!rows.length) return await i.editReply('За этот период сообщений участников нет.')
    const archive=!value && range[1].equals(range[0].plus({days:1}))
    const header='**Сводка из <#'+id+'>** · '+range.map(d=>d.toFormat('dd.MM.yyyy HH:mm')).join(' — ')+' ('+zone+')'
    const progress=async until=>{
      const text='Жду доступную квоту Groq. Продолжу автоматически <t:'+Math.ceil(until/1000)+':R>.'
      await i.editReply(text).catch(()=>{})
    }
    stage='подготовка сводки'
    await publishBatches({scope,rows,refs,ids,archive,
      generate:data=>{
        requested=true
        return ask(data,{deadline,onWait:progress}).catch(error=>{
          error.stage='генерация Groq'
          throw error
        })
      },
      publish:async({entries,partial})=>{
        stage='публикация в Discord'
        const {target}=await check()
        const results=await deliver(target,entries,(text,added)=>{
          const suffix=(added?' · Дополнение':'')+(partial?' · Неполная сводка':'')
          return target.send({content:header+suffix+'\n'+text,
            flags:MessageFlags.SuppressEmbeds,allowedMentions:{parse:[]}})
        })
        for(const result of results) {
          if(!posted.some(p=>p.url===result.url)) posted.push(result)
        }
        stage='подготовка сводки'
      }
    })
    stage='подтверждение в Discord'
    if(!posted.length) return await i.editReply('За этот период не нашлось содержательных обсуждений для сводки.')
    const reused=posted.filter(p=>p.reused).length
    const label=reused===posted.length?'Сводка уже есть в канале.':
      posted.length===1?'Сводка опубликована.':'Всего частей — '+posted.length+', новых — '+(posted.length-reused)+'.'
    const links=posted.map((p,n)=>'['+(posted.length===1?'Перейти к пересказу':'Часть '+(n+1))+']('+p.url+')').join(' · ')
    const shortLinks='[Начало]('+posted[0].url+') · [Последняя часть]('+posted.at(-1).url+')'
    await i.editReply({content:label+(requested?'':' Из кеша, без нового запроса к Groq.')+' <#'+destination+'> · '+(links.length<1800?links:shortLinks),
      flags:MessageFlags.SuppressEmbeds})
  } catch(e) {
    e.stage ||= stage
    console.error(trace,'· ошибка ·',diagnostic(e))
    // A cached generation can reject for callers in different channels.
    // Keep each caller's link and request number local to this interaction.
    const prefix=posted.length?'Опубликовано частей — '+posted.length+'. [Начало сводки]('+posted[0].url+'). Остальное не отправлено. ':''
    const notice=prefix+failure(e)+' · Запрос №'+requestId
    throw Object.assign(Error('summary'),{notice})
  } finally {
    console.log(trace,'· завершение')
    active.delete(i.user.id)
    publishing.delete(jobKey)
  }
}
client.on(Events.InteractionCreate,i=>{
  if(!i.inCachedGuild() || !(i.isChatInputCommand() || i.isButton() || i.isStringSelectMenu() || i.isModalSubmit())) return
  return handle(i).catch(async e=>{
    if(!e.notice && !e.stage) console.error('Ошибка команды',diagnostic(e))
    const content=failure(e)
    try {
      if(i.deferred || i.replied) await i.editReply({content,components:[]})
      else await i.reply({content,flags:privateFlags})
    } catch {console.error('Ответ недоступен')}
  })
})
if(!process.env.DISCORD_TOKEN || !process.env.GROQ_API_KEY) throw Error('Заполните .env')
await client.login(process.env.DISCORD_TOKEN)
