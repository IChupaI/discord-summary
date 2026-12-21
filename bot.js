import {state} from './state.js'
import { Client, ApplicationCommandType, GatewayIntentBits as G, Events, MessageFlags, PermissionFlagsBits as P, AttachmentBuilder } from 'discord.js'
import { accessible, collect, period, cachedSummary, cooldown } from './core.js'

const zone=process.env.TIME_ZONE || 'Europe/Moscow'
period('24',zone)
const client=new Client({intents:[G.Guilds,G.GuildMessages,G.MessageContent],
  allowedMentions:{parse:[],repliedUser:false}})
const row=(...components)=>({type:1,components})
const button=(custom_id,label)=>({type:2,style:1,custom_id,label})
const privateFlags=MessageFlags.Ephemeral
const active=new Set()
const menuLimited=cooldown(10000)
const runLimited=cooldown(30000)
const commands=[
  {name:'summary',description:'Выбрать канал и период, затем опубликовать пересказ в выбранном канале'},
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

function canPublish(channel,member,bot) {
  return accessible(channel,member,bot) &&
    [member,bot].every(actor=>channel.permissionsFor(actor)?.has(P.SendMessages))
}

async function handle(i) {
  const reply=content=>i.reply({content,flags:privateFlags})
  const slash=i.isChatInputCommand()
  if(slash) {
    if(!commands.some(c=>c.name===i.commandName)) return
    if(menuLimited(i.user.id+':'+i.commandName)) return reply('Подождите 10 секунд перед повтором команды.')
    if(i.commandName==='limits') return i.reply({content:state.report()})
  }
  const [action,id,value]=slash?['summary']:i.customId.split(':')
  if(action==='summary' || action==='page') {
    if(slash) await i.deferReply({flags:privateFlags})
    else await i.deferUpdate()
    const channels=[...i.guild.channels.cache.values()]
      .filter(c=>canPublish(c,i.member,i.guild.members.me))
      .sort((a,b)=>a.position-b.position)
    if(!channels.length) return i.editReply({content:'Нужен канал, где вы и бот можете читать историю и отправлять сообщения.',components:[]})
    const last=Math.ceil(channels.length/25)-1
    const page=slash?0:Math.min(Number(id),last)
    const options=channels.slice(page*25,page*25+25).map(c=>({
      label:c.name,value:c.id,description:c.parent?.name || 'Без категории'}))
    const components=[row({type:3,custom_id:'select',placeholder:'Текстовый канал',options})]
    const nav=[]
    if(page) nav.push(button('page:'+(page-1),'Назад'))
    if(page<last) nav.push(button('page:'+(page+1),'Далее'))
    if(nav.length) components.push(row(...nav))
    return i.editReply({content:'Выберите канал ('+(page+1)+'/'+(last+1)+'). Текст и имена участников получит Groq. Пересказ увидят все в выбранном канале.',components})
  }
  if(action==='select') {
    const channel=i.values[0]
    return i.update({content:'Сводка появится в <#'+channel+'> сразу после выбора периода. Часовой пояс — '+zone,components:[row(
      button('publish:'+channel+':24','Последние 24 часа'),
      button('publish:'+channel+':48','Последние 2 дня'),
      button('publishDate:'+channel,'Своя дата'))]})
  }
  if(['open','date','run'].includes(action)) return reply('Меню устарело. Используйте /summary.')
  if(action==='publishDate') return i.showModal({title:'Календарный день',custom_id:'publish:'+id,
    components:[row({type:4,style:1,custom_id:'day',label:'Дата в формате ДД.ММ.ГГГГ',placeholder:'15.04.2026',required:true})]})
  if(action!=='publish') return
  let range
  try {range=period(value || i.fields.getTextInputValue('day'),zone)}
  catch {return reply('Укажите существующую дату с 2015 года по сегодня в формате ДД.ММ.ГГГГ.')}
  if(active.has(i.user.id)) return reply('Дождитесь предыдущего пересказа.')
  if(runLimited(i.user.id)) return reply('Между запросами нужно подождать 30 секунд.')
  active.add(i.user.id)
  try {
    await i.deferReply({flags:privateFlags})
    const check=async()=>{
      const c=await i.guild.channels.fetch(id,{force:true})
      const member=await i.guild.members.fetch({user:i.user.id,force:true})
      return canPublish(c,member,i.guild.members.me)?c:null
    }
    const denied='Публикация отменена. Вам и боту нужны права на чтение истории и отправку сообщений в этом канале.'
    const channel=await check()
    if(!channel) return i.editReply(denied)
    const {rows,refs}=await collect(channel,...range)
    if(!rows.length && !refs.length) return i.editReply('За этот период сообщений участников нет.')
    const archive=!value && range[1].equals(range[0].plus({days:1}))
    const scope=[id,value || range[0].toISODate(),zone]
    const summary=await cachedSummary(scope,rows,undefined,archive)
    const header='**<#'+id+'>** · '+range.map(d=>d.toFormat('dd.MM.yyyy HH:mm')).join(' — ')+' ('+zone+')'
    let content=header+'\n'+summary
    const files=[]
    if(refs.length) {
      content+='\n\n**Сообщения со ссылками и вложениями ('+refs.length+')**'
      const list=refs.map(({label,url})=>label+' · <'+url+'>').join('\n')
      if(content.length+list.length<1999) content+='\n'+list
      else {
        content+='\nПолный список в файле.'
        files.push(new AttachmentBuilder(Buffer.from(refs.map(({label,url})=>label+' '+url).join('\r\n')),{name:'discord-links.txt'}))
      }
    }
    const target=await check()
    if(!target) return i.editReply(denied)
    if(files.length && !target.permissionsFor(i.guild.members.me)?.has(P.AttachFiles))
      return i.editReply('Боту нужно право «Прикреплять файлы» в выбранном канале для отправки списка ссылок.')
    const posted=await target.send({content,files,flags:MessageFlags.SuppressEmbeds,
      allowedMentions:{parse:[]}})
    await i.editReply({content:'Опубликовано в <#'+id+'> · [Перейти к пересказу]('+posted.url+')',
      flags:MessageFlags.SuppressEmbeds})
  } finally {active.delete(i.user.id)}
}
client.on(Events.InteractionCreate,i=>{
  if(!i.inCachedGuild() || !(i.isChatInputCommand() || i.isButton() || i.isStringSelectMenu() || i.isModalSubmit())) return
  return handle(i).catch(async e=>{
    console.error(e.name,e.code || (e.message.startsWith('API ')?e.message:'Ошибка обработки'))
    const content=e.code===50013 || e.code===50001?'Нет доступа к выбранному каналу. Проверьте права бота.':e.message==='API 429'?(e.until?'Лимит Groq. Повторите <t:'+Math.ceil(e.until/1000)+':R>.':'Лимит Groq. Сервис не сообщил время ожидания.'):e.message==='API 401'?'Администратору нужно проверить GROQ_API_KEY.':'Не удалось подготовить результат. Проверьте права Discord, ключ и лимиты Groq или попробуйте позже.'
    try {
      if(i.deferred || i.replied) await i.editReply({content,components:[]})
      else await i.reply({content,flags:privateFlags})
    } catch {console.error('Ответ недоступен')}
  })
})
if(!process.env.DISCORD_TOKEN || !process.env.GROQ_API_KEY) throw Error('Заполните .env')
await client.login(process.env.DISCORD_TOKEN)
