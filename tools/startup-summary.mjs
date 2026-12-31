// 'Last observed' never implies a crash or an intentional exit. Login and
// engine/pack initialization run concurrently, so show all unfinished tasks.
function last({marks:m,age,metrics}){
  if('arena' in m)return '已进入实验场'
  if('webgl_context_lost' in m)return '游戏画布丢失图形上下文'
  if('webgl_canvas_error' in m)return '游戏画布创建异常 · '+(metrics.canvas_reason||'webgl_unknown')
  if('webgl_error' in m&&metrics.webgl_reason)return '明确失败 · '+metrics.webgl_reason
  for(const stage of ['webgl','download','unpack','pack_ready','engine_init','engine','startup']){
    if(stage+'_error' in m)return '明确失败 · '+stage+(metrics.failed_asset?' · '+metrics.failed_asset:'')
  }
  if(age<300)return '近五分钟仍在观察'
  if('board' in m)return '已打开排行榜，未观察到进入实验场'
  if('menu' in m)return '已显示菜单，未观察到进入实验场'
  if('visible' in m)return '加载已完成，未观察到进入实验场'
  if('engine_ready' in m)return '素材预热'
  if('draw_submit' in m)return '等待绘制完成'
  if('scene_ready' in m)return '等待首次绘制'
  if('academy_ready' in m||'meadow_ready' in m)return '初始化界面与装备'
  if('actors_ready' in m)return '创建场地与靶子'
  if('scene_begin' in m)return '构建场景'
  if('script_ready' in m)return '实例化主场景'
  if('runtime_ready' in m)return '加载主场景依赖'
  if('engine_start' in m)return '引擎启动'
  if('audio_start' in m)return '音频初始化'
  if('init' in m){
    const pending=['account_done','engine_init','pack_ready'].filter(k=>!(k in m))
    return '初始化 · '+(pending.join(' + ')||'启动参数')
  }
  if('webgl_probe_error' in m&&!('webgl' in m))return '图形检测中断'
  for(const n of [100,75,50,25,10])if('p'+n in m)return '下载已达 '+n+'%'
  return 'download' in m?'下载不足 10%':'启动检查'
}
function counts(rows,name){
  const result={}
  for(const row of rows){
    const key=name(row)
    result[key]=(result[key]||0)+1
  }
  return result
}
function gameplay(rows){
  const entered=rows.filter(r=>'arena' in r.marks)
  const observed=entered.filter(r=>Number.isInteger(r.metrics.play_ms))
  const cast=observed.filter(r=>'first_cast' in r.marks)
  const totals=key=>observed.reduce((sum,r)=>sum+(r.metrics[key]||0),0)
  const skills=['barrage','meteor','swords','created','collected','other']
  const count=key=>observed.filter(r=>key in r.marks).length
  const active=observed.map(r=>r.metrics.play_ms).filter(n=>n>0).sort((a,b)=>a-b)
  return {
    observedSessions:observed.length, untrackedSessions:entered.length-observed.length,
    castingSessions:cast.length, firstSpell:counts(cast,r=>r.metrics.first_spell),
    castTotal:skills.reduce((n,k)=>n+totals('cast_'+k),0),
    bySpell:Object.fromEntries(skills.map(k=>[k,{casts:totals('cast_'+k),
      sessions:observed.filter(r=>r.metrics['cast_'+k]>0).length}])),
    actionSessions:Object.fromEntries(['spell_switch','book_open','board_open','workshop_open',
      'workshop_input','random_submit','random_success','board_like','board_collect','board_voice','workshop_submit','workshop_success'].map(k=>[k,count(k)])),
    activeMs:{total:totals('play_ms'),positiveSessions:active.length,p50:active[Math.ceil(active.length*.5)-1]??null}
  }
}
export function summarize(rows){
  const times={}
  for(const [label,start,end] of [
    ['time_to_cast','arena','first_cast'],['time_to_workshop','arena','workshop_open'],
    ['book_sync','login_start','book_ready'],['graphics','ready','webgl'],['download','download','p100'],['account','login_start','account_done'],
    ['wasm_unpack','wasm_start','wasm_done'],['pck_unpack','pck_start','pck_done'],
    ['engine_init','init','engine_init'],['engine_start','engine_start','engine_ready'],
    ['runtime','engine_start','runtime_ready'],['main_load','runtime_ready','script_ready'],
    ['instantiate','script_ready','scene_begin'],['actors','scene_begin','actors_ready'],
    ['academy','actors_ready','academy_ready'],['meadow','actors_ready','meadow_ready'],
    ['academy_ui','academy_ready','scene_ready'],['meadow_ui','meadow_ready','scene_ready'],
    ['charge_setup','scene_ready','draw_submit'],['draw_wait','draw_submit','draw_1'],
    ['before_scene','engine_start','scene_begin'],['scene_build','scene_begin','scene_ready'],
    ['prepare_draw','scene_ready','draw_1'],['first_interaction','visible','first_input'],
    ['first_draw','engine_start','draw_1'],['draw_2_wait','draw_1','draw_2'],
    ['draw_3_wait','draw_2','draw_3'],['draw_4_wait','draw_3','draw_4'],
    ['warm_wait','engine_ready','visible'],['total',null,'visible'],['menu_to_arena','menu','arena']
  ]){
    const a=rows.map(({marks:m})=>m[end]-(start?m[start]:0)).filter(t=>t>=0).sort((a,b)=>a-b)
    if(a.length)times[label]={n:a.length,p50:a[Math.ceil(a.length*.5)-1],p90:a[Math.ceil(a.length*.9)-1]}
  }
  const stages=['ready','webgl','download','p10','p25','p50','p75','p100','login_ok','book_ready','engine_init','runtime_ready','script_ready','scene_begin','actors_ready','academy_ready','meadow_ready','scene_ready','draw_submit','engine_ready','visible','menu','board','arena','first_input']
  const diagnostics=['webgl_probe_error','webgl_retry','webgl_retry_success','webgl_error','webgl_canvas_error','webgl_context_lost','retry','book_error','login_error','storage_error','auth_error','warm_timeout','audio_off','audio_fallback','hidden']
  const tally=keys=>Object.fromEntries(keys.map(k=>[k,rows.filter(r=>k in r.marks).length]))
  return {sessions:rows.length,retriedSessions:rows.filter(r=>r.attempt>1).length,
    gameplay:gameplay(rows),milestones:tally(stages),lastObserved:counts(rows,last),diagnostics:tally(diagnostics),milliseconds:times,
    interaction:counts(rows.filter(r=>'visible' in r.marks),r=>{
      if(!('scene_begin' in r.marks))return '旧版未记录'
      if('first_input' in r.marks)return '已操作'
      return r.age<300?'仍在观察':'未观察到操作'
    }),
    graphics:{
      failures:counts(rows.filter(r=>'webgl_error' in r.marks),r=>r.metrics.webgl_reason||'webgl_unknown'),
      retries:counts(rows.filter(r=>r.metrics.webgl_retries),r=>r.metrics.webgl_retries),
      recovered:counts(rows.filter(r=>'webgl_retry_success' in r.marks),r=>r.metrics.webgl_reason||'webgl_unknown'),
      canvasErrors:counts(rows.filter(r=>'webgl_canvas_error' in r.marks),r=>r.metrics.canvas_reason||'webgl_unknown'),
      lost:counts(rows.filter(r=>'webgl_context_lost' in r.marks),r=>'arena' in r.marks&&r.marks.webgl_context_lost>=r.marks.arena?'进入实验场后':'启动或菜单')
    },
    breakdown:counts(rows,r=>[r.version,r.device,r.browser,last(r)].join(' · '))}
}
