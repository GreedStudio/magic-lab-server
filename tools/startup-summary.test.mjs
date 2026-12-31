import {summarize} from './startup-summary.mjs'
import assert from 'node:assert/strict'
const row={version:'2.5.2',device:'mobile',browser:'safari',metrics:{},attempt:1,age:400}
const data=summarize([
  {...row,marks:{ready:0,menu:4,arena:11,visible:4},attempt:2},
  {...row,marks:{ready:0,p50:200,hidden:220}},
  {...row,marks:{ready:0,visible:6},age:40},
  {...row,marks:{ready:0,webgl_error:4},age:2},
  {...row,marks:{ready:0,init:5,pack_ready:7}}
])
assert.equal(data.sessions,5)
assert.equal(data.milestones.ready,5)
assert.equal(data.retriedSessions,1)
assert.equal(data.milliseconds.total.p90,6)
assert.equal(data.milliseconds.menu_to_arena.p50,7)
for(const group of ['已进入实验场','下载已达 50%','近五分钟仍在观察','明确失败 · webgl','初始化 · account_done + engine_init'])
  assert.equal(data.lastObserved[group],1)
console.log('Startup report OK')
const g=summarize([
  {...row,marks:{ready:0,webgl_error:4}},
  {...row,marks:{ready:0,webgl_probe_error:1,webgl_error:1},metrics:{webgl_reason:'webgl_blocked'}},
  {...row,marks:{ready:0,webgl_probe_error:1,webgl_retry:502,webgl_retry_success:503,webgl:503,engine_start:600,draw_1:700,draw_2:720,draw_3:760,draw_4:770,arena:1000,webgl_context_lost:2020},metrics:{webgl_retries:1,webgl_reason:'webgl_unknown'}},
  {...row,marks:{ready:0,webgl:5,webgl_canvas_error:1000,engine_error:1001},metrics:{canvas_reason:'webgl_disabled'}},
  {...row,marks:{ready:0,webgl:6,webgl_context_lost:1200}}
])
assert.deepEqual(g.graphics,{failures:{webgl_unknown:1,webgl_blocked:1},retries:{1:1},recovered:{webgl_unknown:1},canvasErrors:{webgl_disabled:1},lost:{'进入实验场后':1,'启动或菜单':1}})
assert.equal(g.diagnostics.webgl_context_lost,2)
assert.equal(g.diagnostics.webgl_retry_success,1)
assert.equal(g.lastObserved['已进入实验场'],1)
assert.equal(g.lastObserved['明确失败 · webgl_blocked'],1)
console.log('WebGL diagnostics OK')
assert.equal(g.milliseconds.first_draw.p50,100)
assert.equal(g.milliseconds.draw_3_wait.p90,40)
const direct={...row,version:'2.5.4',marks:{ready:0,engine_start:20,scene_begin:30,scene_ready:70,draw_1:85,visible:85,arena:85}}
const directData=summarize([direct,{...direct,age:1},{...direct,marks:{...direct.marks,first_input:121}},{...row,marks:{ready:0,visible:5,arena:10}}])
assert.deepEqual(directData.interaction,{'已操作':1,'仍在观察':1,'未观察到操作':1,'旧版未记录':1})
assert.equal(directData.milestones.arena,4)
assert.equal(directData.milestones.first_input,1)
assert.equal(directData.milliseconds.scene_build.p50,40)
assert.equal(directData.milliseconds.prepare_draw.p50,15)
assert.equal(directData.milliseconds.first_interaction.p50,36)
console.log('Direct entry OK')

const detailed=summarize(['academy','meadow'].map(field=>({...direct,version:'2.5.6',marks:{
  ...direct.marks,runtime_ready:24,script_ready:29,actors_ready:36,[field+'_ready']:50,draw_submit:73
}})))
for(const [name,ms] of Object.entries({runtime:4,main_load:5,instantiate:1,actors:6,academy:14,meadow:14,
  academy_ui:20,meadow_ui:20,charge_setup:3,draw_wait:12})){
  assert.equal(detailed.milliseconds[name].p50,ms,name)
}

const play=summarize([direct,{...direct,metrics:{play_ms:0}},{...direct,
  marks:{...direct.marks,first_cast:250,workshop_open:300,workshop_input:400},
  metrics:{play_ms:500,cast_barrage:2,cast_collected:1,first_spell:'barrage'}}])
assert.equal(play.gameplay.observedSessions,2)
assert.equal(play.gameplay.untrackedSessions,1)
assert.equal(play.gameplay.castingSessions,1)
assert.equal(play.gameplay.castTotal,3)
assert.equal(play.gameplay.bySpell.barrage.casts,2)
assert.equal(play.gameplay.actionSessions.workshop_input,1)
assert.equal(play.gameplay.activeMs.total,500)
assert.equal(play.milliseconds.time_to_cast.p50,165)
