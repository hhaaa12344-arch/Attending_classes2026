'use strict';
const {enqueueNotification}=require('./outbox');
const STUDENT_BUTTON='💬 مراسلة الأستاذ';
const TEACHER_BUTTON='💬 رسائل طلبة التقارير';
const studentNotice='📢 خدمة مراسلة أستاذ المادة لطلبة التقارير\n\nمن القائمة الرئيسية اختر «🗂️ المباحثات والتقارير» ثم «💬 مراسلة الأستاذ»، واختر المادة والأستاذ، ثم «✍️ كتابة رسالة». ستصلك إجابة الأستاذ هنا في البوت، ويمكنك فتح المحادثة والرد.\nللأسئلة الدراسية المتعلقة بالمادة فقط.';
const teacherNotice='📢 خدمة رسائل طلبة التقارير\n\nتصل إليك رسالة الطالب مع اسمه ومرحلته ومادته وصفته (مشترك بالتقارير). اضغط «عرض المحادثة» ثم «✍️ كتابة رسالة» للرد. تجد جميع المحادثات في لوحة الأستاذ تحت «💬 رسائل طلبة التقارير». إذا لم يظهر الزر أرسل /menu.';
const forbidden=()=>new Error('المحادثة غير متاحة لحسابك أو انتهى اشتراك التقارير لهذه المادة.');
const eligibleSql=`SELECT pm.id AS mode_id, st.id AS student_id, st.full_name AS student_name,
  st.telegram_id AS student_chat, tt.id AS teacher_id, tt.full_name AS teacher_name,
  tt.telegram_id AS teacher_chat, sub.name AS subject_name, sg.name AS stage_name
  FROM participation_modes pm
  JOIN students st ON st.id=pm.student_id AND st.is_active AND st.official_confirmed_at IS NOT NULL
  JOIN stage_seasons ss ON ss.id=pm.stage_season_id AND ss.is_active AND ss.stage_id=st.stage_id
  JOIN stages sg ON sg.id=ss.stage_id AND sg.stage_type<>'lessons_only'
  JOIN subjects sub ON sub.id=pm.subject_id AND sub.stage_id=ss.stage_id
  JOIN enrollments e ON e.student_id=st.id AND e.stage_season_id=ss.id AND e.status='active'
  JOIN teaching_assignments ta ON ta.subject_id=sub.id AND ta.stage_season_id=ss.id
  JOIN teachers tt ON tt.id=ta.teacher_id AND tt.is_active AND tt.telegram_id IS NOT NULL
  WHERE pm.mode='report' AND participation_enabled(sub.id,ss.id)
    AND e.started_at<=now() AND (e.ended_at IS NULL OR e.ended_at>now())`;
async function initSchema(pool){
  await pool.query(`CREATE TABLE IF NOT EXISTS report_chat_messages (
    id BIGSERIAL PRIMARY KEY,
    mode_id INTEGER NOT NULL REFERENCES participation_modes(id) ON DELETE CASCADE,
    teacher_id INTEGER NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
    sender TEXT NOT NULL CHECK(sender IN ('student','teacher')),
    body TEXT NOT NULL CHECK(char_length(body) BETWEEN 1 AND 2000),
    request_key TEXT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    read_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS report_chat_thread_idx ON report_chat_messages(mode_id,teacher_id,id DESC);
  CREATE TABLE IF NOT EXISTS report_chat_announcements (campaign TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now());`);
}
const button=(text,data)=>({text,callback_data:data});
const keyboard=(rows)=>({reply_markup:{inline_keyboard:rows}});
const threadKey=(r)=>`${r.mode_id}:${r.teacher_id}`;
function createReportMessaging(pool){
  async function eligible(c,actor,role,mode,teacher){
    if(!['student','teacher'].includes(role))throw forbidden();
    const r=(await c.query(`SELECT * FROM (${eligibleSql}) x WHERE ${role==='student'?'student_chat':'teacher_chat'}=$1 AND mode_id=$2 AND teacher_id=$3`,[actor,mode,teacher])).rows[0];
    if(!r)throw forbidden();return r;
  }
  async function list(actor,role,page=0){
    if(!['student','teacher'].includes(role))throw forbidden();
    return (await pool.query(`SELECT x.*, (SELECT count(*) FROM report_chat_messages m
      WHERE m.mode_id=x.mode_id AND m.teacher_id=x.teacher_id AND m.sender<>$2 AND m.read_at IS NULL) AS unread
      FROM (${eligibleSql}) x WHERE ${role==='student'?'student_chat':'teacher_chat'}=$1
      AND ($2='student' OR EXISTS(SELECT 1 FROM report_chat_messages m WHERE m.mode_id=x.mode_id AND m.teacher_id=x.teacher_id))
      ORDER BY unread DESC,subject_name,student_name,teacher_name,mode_id,teacher_id LIMIT 11 OFFSET $3`,[actor,role,page*10])).rows;
  }
  async function history(actor,role,mode,teacher){
    const r=await eligible(pool,actor,role,mode,teacher);
    const messages=(await pool.query('SELECT id,sender,body,created_at FROM report_chat_messages WHERE mode_id=$1 AND teacher_id=$2 ORDER BY id DESC LIMIT 20',[mode,teacher])).rows;
    return {r,messages};
  }
  async function markRead(actor,role,mode,teacher,ids){
    if(!ids.length)return;
    await eligible(pool,actor,role,mode,teacher);
    await pool.query('UPDATE report_chat_messages SET read_at=now() WHERE mode_id=$1 AND teacher_id=$2 AND sender<>$3 AND id=ANY($4::bigint[]) AND read_at IS NULL',[mode,teacher,role,ids]);
  }
  async function send({actor,role,mode,teacher,body,key}){
    body=String(body||'').trim();
    if(!body||body.length>2000)throw new Error('اكتب رسالة نصية من 1 إلى 2000 حرف.');
    const c=await pool.connect();
    try{
      await c.query('BEGIN');
      const r=await eligible(c,actor,role,mode,teacher);
      if(role==='teacher'&&!(await c.query("SELECT 1 FROM report_chat_messages WHERE mode_id=$1 AND teacher_id=$2 AND sender='student' LIMIT 1",[mode,teacher])).rows.length)throw forbidden();
      const m=(await c.query('INSERT INTO report_chat_messages(mode_id,teacher_id,sender,body,request_key) VALUES($1,$2,$3,$4,$5) ON CONFLICT(request_key) DO NOTHING RETURNING id',[mode,teacher,role,body,key])).rows[0];
      if(!m){await c.query('COMMIT');return {duplicate:true};}
      const recipient=role==='student'?'teacher':'student';
      const text=role==='student'?`📩 جاءتك رسالة من طالب مشترك بالتقارير\nالطالب: ${r.student_name}\nالمرحلة: ${r.stage_name}\nالمادة: ${r.subject_name}\n\n${body}\n\nافتح المحادثة للرد.`:`📩 رسالة من الأستاذ ${r.teacher_name}\nالمادة: ${r.subject_name}\n\n${body}\n\nافتح المحادثة للرد.`;
      await enqueueNotification(c,{key:`report-chat:${m.id}`,chatId:role==='student'?r.teacher_chat:r.student_chat,text,extra:keyboard([[button('📬 عرض المحادثة',`rc_open:${recipient}:${threadKey(r)}`)]]),priority:2});
      await c.query('COMMIT');return {id:m.id};
    }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  }
  async function announce(){
    const c=await pool.connect();
    try{
      await c.query('BEGIN');
      const lock=await c.query("INSERT INTO report_chat_announcements(campaign) VALUES('report-chat-v1') ON CONFLICT DO NOTHING RETURNING campaign");
      if(!lock.rows.length){await c.query('COMMIT');return {students:0,teachers:0};}
      const rows=(await c.query(eligibleSql)).rows;
      const students=[...new Set(rows.map(r=>String(r.student_chat)))],teachers=[...new Set(rows.map(r=>String(r.teacher_chat)))];
      for(const [role,ids,notice] of [['student',students,studentNotice],['teacher',teachers,teacherNotice]]){
        for(const id of ids) await enqueueNotification(c,{key:`report-chat-launch:${role}:${id}`,chatId:id,text:notice,extra:keyboard([[button(role==='student'?STUDENT_BUTTON:TEACHER_BUTTON,`rc_list:${role}:0`)]]),priority:8});
      }
      await c.query('COMMIT');return {students:students.length,teachers:teachers.length};
    }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  }
  function install({bot,userState,isInPreview,wakeNotifications}){
    async function guard(ctx,fn){
      if(ctx.chat?.type!=='private'||isInPreview(ctx)){
        if(ctx.callbackQuery)return ctx.answerCbQuery('هذه الميزة في الحساب الخاص فقط.',{show_alert:true});
        return ctx.reply('هذه الميزة في الحساب الخاص فقط.');
      }
      if(ctx.callbackQuery)await ctx.answerCbQuery();
      try{return await fn();}catch(e){return ctx.reply(e.message===forbidden().message?e.message:'تعذر تنفيذ العملية. حاول مرة أخرى.');}
    }
    async function showList(ctx,role,page){
      userState.delete(ctx.from.id);
      const rows=await list(ctx.from.id,role,page);
      if(!rows.length && page===0)return ctx.reply(role==='student'?'لا توجد مواد تقارير مسندة إلى أستاذ مفعّل في حسابك حاليًا.':'لا توجد رسائل من طلبة التقارير حاليًا.');
      const items=rows.slice(0,10).map(r=>[button(`${Number(r.unread)?'🔴 '+r.unread+' | ':''}${r.subject_name} — ${role==='student'?r.teacher_name:r.student_name}`.slice(0,90),`rc_open:${role}:${threadKey(r)}`)]);
      const nav=[];
      if(page>0)nav.push(button('السابق',`rc_list:${role}:${page-1}`));
      if(rows.length>10)nav.push(button('التالي',`rc_list:${role}:${page+1}`));
      if(nav.length)items.push(nav);
      return ctx.reply(role==='student'?'💬 اختر المادة والأستاذ المخصص لك في التقارير.': '💬 محادثات طلبة التقارير — اختر الطالب والمادة.',items.length?keyboard(items):undefined);
    }
    async function open(ctx,role,mode,teacher){
      userState.delete(ctx.from.id);
      const {r,messages}=await history(ctx.from.id,role,mode,teacher);
      await ctx.reply(`💬 ${r.subject_name}\nالمرحلة: ${r.stage_name}\nالطالب: ${r.student_name}\nالأستاذ: ${r.teacher_name}\n\n${messages.length?'آخر الرسائل (حتى 20):':'لا توجد رسائل بعد.'}`);
      for(const m of messages.reverse()){
        await ctx.reply(`${m.sender==='student'?'👤 الطالب':'👨‍🏫 الأستاذ'}:\n${m.body}`);
        await markRead(ctx.from.id,role,mode,teacher,[m.id]);
      }
      return ctx.reply('اختر الإجراء:',keyboard([[button('✍️ كتابة رسالة',`rc_write:${role}:${mode}:${teacher}`)],[button('↩️ المحادثات',`rc_list:${role}:0`)]]));
    }
    bot.hears(STUDENT_BUTTON,ctx=>guard(ctx,()=>showList(ctx,'student',0)));
    bot.hears(TEACHER_BUTTON,ctx=>guard(ctx,()=>showList(ctx,'teacher',0)));
    bot.action(/^rc_list:(student|teacher):(\d+)$/,ctx=>guard(ctx,()=>showList(ctx,ctx.match[1],Math.min(Number(ctx.match[2]),10000))));
    bot.action(/^rc_open:(student|teacher):(\d+):(\d+)$/,ctx=>guard(ctx,()=>open(ctx,ctx.match[1],Number(ctx.match[2]),Number(ctx.match[3]))));
    bot.action(/^rc_write:(student|teacher):(\d+):(\d+)$/,ctx=>guard(ctx,async()=>{
      const [role,mode,teacher]=[ctx.match[1],Number(ctx.match[2]),Number(ctx.match[3])];
      await eligible(pool,ctx.from.id,role,mode,teacher);
      userState.set(ctx.from.id,{action:'report_chat_compose',role,mode,teacher});
      return ctx.reply('أرسل نص الرسالة (حتى 2000 حرف)، أو اختر إلغاء.',keyboard([[button('❌ إلغاء',`rc_open:${role}:${mode}:${teacher}`)]]));
    }));
    return async function compose(ctx,state){
      return guard(ctx,async()=>{
        const body=ctx.message.text.trim();
        if(!body||body.length>2000)return ctx.reply('اكتب رسالة من 1 إلى 2000 حرف.');
        const {role,mode,teacher}=state;
        await send({actor:ctx.from.id,role,mode,teacher,body,key:`rc:${ctx.from.id}:${ctx.message.message_id}`});
        userState.delete(ctx.from.id);
        Promise.resolve(wakeNotifications()).catch(()=>{});
        await ctx.reply('✅ حُفظت رسالتك وأُدرجت للإرسال.',keyboard([[button('📬 عرض المحادثة',`rc_open:${role}:${mode}:${teacher}`)]]));
      });
    };
  }
  return {list,history,markRead,send,announce,install};
}
module.exports={initSchema,createReportMessaging,STUDENT_BUTTON,TEACHER_BUTTON};
