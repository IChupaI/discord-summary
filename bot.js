import {state} from './state.js'
import { Client, GatewayIntentBits as G, Events, MessageFlags, AttachmentBuilder } from 'discord.js'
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
client.once(Events.ClientReady,c=>console.log('Бот готов',c.user.tag))
client.on(Events.MessageCreate,async m=>{
  if(!m.guild || m.author.bot || !/^!(summary|limits)$/i.test(m.content.trim())) return
  if(menuLimited(m.author.id+":"+m.content.trim().toLowerCase())) return
  try {
    if(m.content.trim().toLowerCase()==='!limits') {
      await m.channel.send({content:state.report()})
      return
    }
    await m.channel.send({content:'Выберите канал и период. Результат увидите только вы.',
      components:[row(button('open:'+m.author.id,'Выбрать канал'))]})
  } catch {console.error('Не удалось отправить меню. Проверьте права бота.')}
})

async function handle(i) {
  const [action,id,value]=i.customId.split(':')
  const reply=content=>i.reply({content,flags:privateFlags})
  if(action==='open' || action==='page') {
    if(action==='open' && id!==i.user.id) return reply('Введите !summary для своего меню.')
    if(action==='open') await i.deferReply({flags:privateFlags})
    else await i.deferUpdate()
    const channels=[...i.guild.channels.cache.values()]
      .filter(c=>accessible(c,i.member,i.guild.members.me))
      .sort((a,b)=>a.position-b.position)
    if(!channels.length) return i.editReply({content:'Нет каналов с доступной обоим историей.',components:[]})
    const last=Math.ceil(channels.length/25)-1
    const page=action==='open'?0:Math.min(Number(id),last)
    const options=channels.slice(page*25,page*25+25).map(c=>({
      label:c.name,value:c.id,description:c.parent?.name || 'Без категории'}))
    const components=[row({type:3,custom_id:'select',placeholder:'Текстовый канал',options})]
    const nav=[]
    if(page) nav.push(button('page:'+(page-1),'Назад'))
    if(page<last) nav.push(button('page:'+(page+1),'Далее'))
    if(nav.length) components.push(row(...nav))
    return i.editReply({content:'Выберите канал ('+(page+1)+'/'+(last+1)+'). Текст и имена участников будут отправлены в Groq для пересказа.',components})
  }
  if(action==='select') {
    const channel=i.values[0]
    return i.update({content:'Канал <#'+channel+'> · '+zone,components:[row(
      button('run:'+channel+':24','Последние 24 часа'),
      button('run:'+channel+':48','Последние 2 дня'),
      button('date:'+channel,'Своя дата'))]})
  }
  if(action==='date') return i.showModal({title:'Календарный день',custom_id:'run:'+id,
    components:[row({type:4,style:1,custom_id:'day',label:'Дата в формате ДД.ММ.ГГГГ',placeholder:'15.04.2026',required:true})]})
  if(action!=='run') return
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
      return accessible(c,member,i.guild.members.me)?c:null
    }
    const denied='Нет доступа к истории канала.'
    const channel=await check()
    if(!channel) return i.editReply(denied)
    const {rows,refs}=await collect(channel,...range)
    if(!rows.length && !refs.length) return i.editReply('За этот период сообщений участников нет.')
    const archive=!value && range[1].equals(range[0].plus({days:1}))
    const scope=[id,value || range[0].toISODate(),zone]
    const summary=await cachedSummary(scope,rows,undefined,archive)
    if(!await check()) return i.editReply(denied)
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
    await i.editReply({content,files,flags:MessageFlags.SuppressEmbeds})
  } finally {active.delete(i.user.id)}
}
client.on(Events.InteractionCreate,i=>{
  if(!i.inCachedGuild() || !(i.isButton() || i.isStringSelectMenu() || i.isModalSubmit())) return
  return handle(i).catch(async e=>{
    console.error(e.name,e.code || (e.message.startsWith('API ')?e.message:'Ошибка обработки'))
    const content=e.message==='API 429'?(e.until?'Лимит Groq. Повторите <t:'+Math.ceil(e.until/1000)+':R>.':'Лимит Groq. Сервис не сообщил время ожидания.'):e.message==='API 401'?'Администратору нужно проверить GROQ_API_KEY.':'Не удалось подготовить результат. Проверьте права Discord, ключ и лимиты Groq или попробуйте позже.'
    try {
      if(i.deferred || i.replied) await i.editReply({content,components:[]})
      else await i.reply({content,flags:privateFlags})
    } catch {console.error('Ответ недоступен')}
  })
})
if(!process.env.DISCORD_TOKEN || !process.env.GROQ_API_KEY) throw Error('Заполните .env')
await client.login(process.env.DISCORD_TOKEN)
