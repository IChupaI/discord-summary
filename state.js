import initSqlJs from 'sql.js'
import fs from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'

const SQL=await initSqlJs()
export const model=process.env.GROQ_MODEL || 'openai/gpt-oss-120b'
const day=86400000
const liveTTL=20*60000, archiveTTL=7*day
export const cacheTTL=archive=>archive?archiveTTL:liveTTL
export function withCancellation(promise,signal) {
  if(!signal) return promise
  return new Promise((resolve,reject)=>{
    const stop=()=>reject(signal.reason)
    if(signal.aborted) stop()
    else signal.addEventListener('abort',stop,{once:true})
    promise.then(resolve,reject).finally(()=>signal.removeEventListener('abort',stop))
  })
}
export function openStore(file,clock=Date.now,schedule=setInterval) {
  const db=new SQL.Database(file && fs.existsSync(file)?fs.readFileSync(file):undefined)
  db.run(`CREATE TABLE IF NOT EXISTS cache(k TEXT PRIMARY KEY, digest TEXT, n INTEGER, summary TEXT, expires INTEGER);
    CREATE TABLE IF NOT EXISTS receipts(k TEXT PRIMARY KEY, value TEXT, expires INTEGER);
    CREATE TABLE IF NOT EXISTS cursors(k TEXT PRIMARY KEY, t INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS limits_owner(k TEXT PRIMARY KEY, user_id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events(t INTEGER, kind TEXT, tokens INTEGER);
    CREATE TABLE IF NOT EXISTS quota(id INTEGER PRIMARY KEY, t INTEGER, data TEXT);`)
  const version=one('PRAGMA user_version')[0]
  if(version<2) {
    // Only archived summaries and their split markers had a lifetime over 20 minutes.
    // Keep the original creation time instead of restarting the week on upgrade.
    // Version 1 databases may also contain 30-day entries written after a rollback.
    const now=clock(), reduction=30*day-archiveTTL
    const cutoff=now+(version===0?liveTTL:archiveTTL)
    db.run("UPDATE cache SET expires=expires-? WHERE expires>? OR (k LIKE '%cited-v2%' AND expires>?)",
      [reduction,cutoff,now+liveTTL])
    db.run("UPDATE receipts SET expires=expires-? WHERE k LIKE 'split:%' AND expires>?",[reduction,cutoff])
    db.run('PRAGMA auto_vacuum=FULL')
    db.run('VACUUM')
    db.run('PRAGMA user_version=2')
  }
  let dirty=false
  function save(changed=true) {
    const now=clock()
    dirty ||= changed
    for(const [sql,cutoff] of [
      ['DELETE FROM cache WHERE expires<=?',now],
      ['DELETE FROM receipts WHERE expires<=?',now],
      ['DELETE FROM events WHERE t<=?',now-day],
      ['DELETE FROM quota WHERE t<=?',now-archiveTTL]
    ]) {
      db.run(sql,[cutoff])
      if(db.getRowsModified()) dirty=true
    }
    if(file && dirty) {
      fs.writeFileSync(file+'.tmp',db.export(),{mode:0o600})
      fs.renameSync(file+'.tmp',file)
      dirty=false
    }
  }
  function one(sql,args=[]) {
    return db.exec(sql,args)[0]?.values[0] || []
  }
  // Resolve the configured account once. Never grant access based on a server nickname.
  function canViewLimits(user,username) {
    if(!username || !user?.id || user.bot) return false
    const key=createHash('sha256').update(username).digest('hex')
    const [bound]=one('SELECT user_id FROM limits_owner WHERE k=?',[key])
    if(bound) return user.id===bound
    if(user.discriminator!=='0' || user.username!==username) return false
    db.run('INSERT INTO limits_owner VALUES(?,?)',[key,user.id])
    save()
    return true
  }
  function cursorKey(user,channel) {
    return createHash('sha256').update(JSON.stringify([user,channel])).digest('hex')
  }
  function lastRead(user,channel) {
    return one('SELECT t FROM cursors WHERE k=?',[cursorKey(user,channel)])[0]
  }
  function markRead(user,channel,until) {
    db.run('INSERT INTO cursors VALUES(?,?) ON CONFLICT(k) DO UPDATE SET t=max(t,excluded.t)',
      [cursorKey(user,channel),until])
    save()
  }
  function receipt(k) {
    return one('SELECT value FROM receipts WHERE k=? AND expires>?',[k,clock()])[0]
  }
  function remember(k,value,ttl=liveTTL) {
    rememberMany([[k,value]],ttl)
  }
  function rememberMany(pairs,ttl=liveTTL) {
    const expires=clock()+Math.min(ttl,archiveTTL)
    for(const [k,value] of pairs)
      db.run('INSERT OR REPLACE INTO receipts VALUES(?,?,?)',[k,value,expires])
    save()
  }
  function event(kind,tokens=null) {
    db.run('INSERT INTO events VALUES(?,?,?)',[clock(),kind,tokens])
    save()
  }
  function record(res,tokens,{daily=false,oversize=false}={}) {
    const h=res.headers
    const get=k=>h.get('x-ratelimit-'+k)
    const retry=Number(h.get('retry-after'))
    const durations=[...(get('reset-tokens') || '').matchAll(/([\d.]+)(ms|s|m|h)/g)]
    const ms=durations.reduce((sum,[,n,unit])=>sum+Number(n)*({ms:1,s:1000,m:60000,h:3600000})[unit],0)
    const reset=clock()+(ms>0?Math.ceil(ms):60000)
    const q={requests:get('remaining-requests'),total:get('limit-requests'),
      tokens:get('remaining-tokens'),minute:get('limit-tokens'),
      reset,daily,until:res.status===429 && !oversize?(retry>0?clock()+Math.ceil(retry)*1000:daily?0:reset):0}
    db.run('INSERT OR REPLACE INTO quota VALUES(1,?,?)',[clock(),JSON.stringify(q)])
    event(res.ok?'api':'error',tokens)
    return q.until
  }
  function quota() {
    const [data]=one('SELECT data FROM quota')
    return data?JSON.parse(data):{}
  }
  function report() {
    const [t,data]=one('SELECT t,data FROM quota')
    const q=JSON.parse(data || '{}')
    const lines=['**Groq · '+model+'**']
    if(t) {
      lines.push('По данным Groq <t:'+Math.floor(t/1000)+':R>')
      if(q.requests!=null) lines.push('Остаток запросов за сутки — '+q.requests+' / '+q.total)
      if(q.tokens!=null) lines.push('Остаток токенов за минуту — '+q.tokens+' / '+q.minute)
      if(q.until>clock()) lines.push('Повторить <t:'+Math.ceil(q.until/1000)+':R>')
    } else lines.push('Данные Groq появятся после первого запроса.')
    const [calls,tokens,hits,summaries,errors,missing]=one(`SELECT count(*) FILTER(WHERE kind='api'),coalesce(sum(tokens),0),
      count(*) FILTER(WHERE kind='hit'),count(*) FILTER(WHERE kind='summary'),
      count(*) FILTER(WHERE kind='error'),count(*) FILTER(WHERE kind='api' AND tokens IS NULL)
      FROM events WHERE t>?`,[clock()-day])
    const cap=Number(process.env.GROQ_TPD || 200000)
    lines.push('**Этот бот за последние 24 часа**','Успешных запросов — '+calls+' · ошибок — '+errors,
      'Учтено токенов — '+tokens+' · ориентир на сутки — '+cap,
      'Новых и обновлённых частей сводок — '+summaries+' · из кеша — '+hits)
    if(summaries && tokens && !missing && q.requests!=null) {
      const remaining=Math.max(0,Math.floor(Math.min((cap-tokens)*summaries/tokens,Number(q.requests)*summaries/calls)))
      lines.push('По среднему расходу осталось примерно '+remaining+' частей сводок. Другие приложения и восстановление квоты не учтены.')
    }
    if(file) {
      const size=fs.statSync(file).size/1024
      lines.push('База SQLite на диске — '+size.toLocaleString('ru-RU',{maximumFractionDigits:1})+' КиБ')
    }
    return lines.join('\n')
  }
  const pending=new Map()
  // Concurrent requests may share a Groq call. Stop the call only when the
  // last subscriber leaves, and let each caller cancel independently.
  async function subscribe(task,job,signal) {
    job.users++
    try {return await withCancellation(job.promise,signal)}
    finally {
      if(--job.users===0 && pending.get(task)===job) {
        pending.delete(task)
        job.controller.abort()
      }
    }
  }
  async function cached(scope,rows,generate,archive=false,identities=rows,signal) {
    signal?.throwIfAborted()
    const k=JSON.stringify([model,scope])
    const digest=n=>createHash('sha256').update(JSON.stringify(identities.slice(0,n))).digest('hex')
    const full=digest(rows.length)
    const task=k+full
    if(pending.has(task)) return subscribe(task,pending.get(task),signal)
    const [old,n,summary]=one('SELECT digest,n,summary FROM cache WHERE k=? AND expires>?',[k,clock()])
    if(old===full) {event('hit');return summary}
    const input=n && n<rows.length && old===digest(n)
      ? [JSON.stringify({previousSummary:summary}),...rows.slice(n)] : rows
    const job={controller:new AbortController(),users:0}
    job.promise=Promise.resolve().then(()=>generate(input,job.controller.signal)).then(result=>{
      job.controller.signal.throwIfAborted()
      db.run('INSERT OR REPLACE INTO cache VALUES(?,?,?,?,?)',[k,full,rows.length,result,clock()+cacheTTL(archive)])
      event('summary')
      return result
    }).finally(()=>{if(pending.get(task)===job) pending.delete(task)})
    pending.set(task,job)
    return subscribe(task,job,signal)
  }
  save()
  const timer=file?schedule(()=>{
    try { save(false) }
    catch(error) { console.error('Ошибка очистки кеша',error.code || error.name) }
  },10*60000):null
  timer?.unref()
  function close() {
    clearInterval(timer)
    db.close()
  }
  return {canViewLimits,lastRead,markRead,cached,receipt,remember,rememberMany,record,report,quota,until:()=>quota().until || 0,close}
}
export const state=openStore(process.argv[1]?.endsWith('.test.js')?null:join(process.env.STATE_DIRECTORY || '.', 'summary.sqlite'))
