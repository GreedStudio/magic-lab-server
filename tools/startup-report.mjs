// Read-only Beijing-day report. No account identifiers or spell data are fetched.
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {summarize} from './startup-summary.mjs'

const today=new Date(Date.now()+8*3600000).toISOString().slice(0,10)
const [date=today,source='production']=process.argv.slice(2)
const start=Date.parse(date+'T00:00:00+08:00')/1000
if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!Number.isFinite(start)||
    new Date((start+28800)*1000).toISOString().slice(0,10)!==date||
    !['sandbox','production','playtest'].includes(source))throw Error('Usage: node tools/startup-report.mjs YYYY-MM-DD production|sandbox|playtest')
const db=source==='sandbox'?'SANDBOX_DB':'DB'
const query=`WITH ranked AS (
 SELECT *,row_number() OVER(PARTITION BY session_key ORDER BY attempt DESC) AS newest,
 min(first_seen) OVER(PARTITION BY session_key) AS opened
 FROM startup_attempts WHERE source='${source}'
) SELECT version,device,browser,attempt,unixepoch()-last_seen AS age,marks,metrics
 FROM ranked WHERE newest=1 AND opened>=${start} AND opened<${start+86400}`
const raw=execFileSync('node_modules/.bin/wrangler',['d1','execute',db,'--remote','--json','--command',query],
  {cwd:fileURLToPath(new URL('..',import.meta.url)),encoding:'utf8',maxBuffer:32*1024*1024,env:{...process.env,WRANGLER_HIDE_BANNER:'true'}})
const rows=JSON.parse(raw)[0].results.map(r=>({...r,marks:JSON.parse(r.marks),metrics:JSON.parse(r.metrics)}))
console.log(JSON.stringify({date,source,...summarize(rows)},null,2))
