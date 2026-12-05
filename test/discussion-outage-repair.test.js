'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
process.env.BOT_TOKEN='12345:OFFLINE_TEST_ONLY';process.env.DATABASE_URL='postgresql://localhost/attendance_test_unused';process.env.ADMIN_IDS='42';
const {TAG,DATES,initSchema,createDiscussionOutageRepair}=require('../discussionOutageRepair');
let db,studies,repair,seq=730000,fixtures;
test.before(async()=>{
  ({db,studies}=await require('./helpers.cjs').testDatabase());await initSchema(db.pool);repair=createDiscussionOutageRepair(db.pool);
  fixtures={pending:await fixture(),started:await fixture(),confirmed:await fixture(),postponed:await fixture(),manual:await fixture(),blocked:await fixture(),late:await fixture(),foreign:await fixture('2026-11-27')};
  const started=await session(fixtures.started);await decision(fixtures.started,'confirmed',started.id);
  await decision(fixtures.confirmed,'confirmed');await decision(fixtures.postponed,'postponed');
  await session(fixtures.manual);
  await db.pool.query("INSERT INTO stage_calendar_blocks(stage_season_id,kind,start_date,end_date,note) VALUES($1,'discussions',$2,$2,$3)",[fixtures.blocked.ss,'2026-11-28','تعطيل مقرر']);
  await db.pool.query('UPDATE schedule_slots SET created_at=now() WHERE id=$1',[fixtures.late.slot.id]);
});
test.after(async()=>{await db.pool.end();});
async function fixture(date='2026-11-28'){
  const stage=await db.addStage('مرحلة إصلاح '+(++seq)),ss=(await db.listStageSeasons(stage.id))[0].id;
  const sub=await db.addSubject(stage.id,'مادة إصلاح '+seq,'repair'+seq),teacher=await db.addTeacher('أستاذ إصلاح '+seq);
  await db.pool.query('UPDATE teachers SET telegram_id=$2 WHERE id=$1',[teacher.id,++seq]);teacher.chat=seq;
  await db.assignTeacherToSubject(teacher.id,sub.id);
  const group=await studies.createMubahathaGroup(sub.id,ss,{title:'مجموعة '+seq});
  const slot=(await db.pool.query(`INSERT INTO schedule_slots(group_id,subject_id,stage_season_id,teacher_id,day_of_week,hour,minute,created_at)
    VALUES($1,$2,$3,$4,extract(dow from $5::date)::int,19,0,'2026-11-01') RETURNING *`,[group.id,sub.id,ss,teacher.id,date])).rows[0];
  const f={stage,ss,sub,teacher,group,slot,date,start:date+'T16:00:00Z',end:date+'T17:00:00Z'};
  f.student=await student(f);return f;
}
async function student(f,{late=false,report=false}={}){
  const st=await db.createStudent(++seq,'طالب اختبار إصلاح مباحثة',f.stage.id);
  await db.confirmOfficialStudent(st.id);
  await studies.setParticipationMode(st.id,f.sub.id,f.ss,'mubahatha');await studies.assignStudentToGroup(st.id,f.sub.id,f.ss);
  const joined=late?'2026-11-29':'2026-11-01';
  await db.pool.query('UPDATE enrollments SET started_at=$2 WHERE student_id=$1',[st.id,joined]);
  await db.pool.query('UPDATE group_memberships SET assigned_at=$2 WHERE student_id=$1',[st.id,joined]);
  await db.pool.query('UPDATE participation_modes SET joined_mubahatha_at=$2,chosen_at=$2 WHERE student_id=$1',[st.id,joined]);
  if(report)await studies.changeParticipationMode(st.id,f.sub.id,f.ss,'report');
  return st;
}
async function decision(f,value,sessionId=null){
  return db.pool.query('INSERT INTO slot_decisions(slot_id,scheduled_date,decision,session_id) VALUES($1,$2,$3,$4)',[f.slot.id,f.date,value,sessionId]);
}
async function session(f){return (await db.pool.query(`INSERT INTO mubahatha_sessions(group_id,teacher_id,held_on,opened_at,closes_at,is_closed)
  VALUES($1,$2,$3,$4,$5,true) RETURNING *`,[f.group.id,f.teacher.id,f.date,f.start,f.end])).rows[0];}
async function itemFor(f){return (await db.pool.query('SELECT * FROM discussion_repair_cases WHERE slot_id=$1',[f.slot.id])).rows[0];}
test('fixed dates only; excludes prior starts, confirms, postponements, calendar blocks and newly added slots',async()=>{
  const before=(await db.pool.query('SELECT * FROM mubahatha_sessions ORDER BY id')).rows;
  const r=await repair.queue();assert.deepEqual(r.dates,DATES);assert.equal(r.queued,1);assert.equal(r.excluded,4);
  const row=await itemFor(fixtures.pending);assert.ok(row);assert.equal(row.status,'pending');
  for(const key of ['started','confirmed','postponed','manual','blocked','late','foreign'])assert.equal(await itemFor(fixtures[key]),undefined,key);
  assert.deepEqual((await db.pool.query('SELECT * FROM mubahatha_sessions ORDER BY id')).rows,before);
  assert.equal(await studies.getSlotDecision(fixtures.manual.slot.id,fixtures.manual.date),undefined);
  assert.equal((await db.pool.query('SELECT * FROM mubahatha_attendance')).rows.length,0);
  const jobs=(await db.pool.query('SELECT * FROM notification_outbox WHERE dedupe_key LIKE $1',[TAG+':%'])).rows;
  assert.equal(jobs.length,1);assert.equal(jobs[0].expires_at,null);assert.match(jobs[0].payload[0],/هل أقمتم/);
});
test('schema repeats and restarts never repeat prompts or scan new incidents',async()=>{
  await initSchema(db.pool);assert.equal((await repair.queue()).repeated,true);
  assert.equal((await db.pool.query('SELECT * FROM notification_outbox WHERE dedupe_key LIKE $1',[TAG+':%'])).rows.length,1);
});
test('only the original teacher can confirm; no student notification before yes',async()=>{
  const r=await itemFor(fixtures.pending);
  await assert.rejects(repair.decide(r.id,fixtures.started.teacher.chat,true),{code:'FORBIDDEN'});
  await assert.rejects(repair.attend(r.id,fixtures.pending.student.telegram_id),{code:'FORBIDDEN'});
  assert.equal((await db.pool.query('SELECT * FROM discussion_repair_students')).rows.length,0);
});
test('yes restores the original session and asks only historical eligible students; no automatic attendance',async()=>{
  const f=fixtures.pending,r=await itemFor(f);await student(f,{late:true});
  const reportStudent=await student(f,{report:true}); // was a discussant at original time: still eligible historically.
  const result=await repair.decide(r.id,f.teacher.chat,true);assert.equal(result.status,'confirmed');assert.equal(result.queued,2);
  const restored=await studies.getSessionById(result.sessionId);
  assert.equal(restored.opened_at.toISOString(),new Date(f.start).toISOString());assert.equal(restored.closes_at.toISOString(),new Date(f.end).toISOString());
  assert.equal(restored.is_closed,true);assert.equal(restored.start_notifications_queued,true);
  assert.equal((await studies.getSlotDecision(f.slot.id,f.date)).decision,'confirmed');
  assert.equal((await db.pool.query('SELECT * FROM mubahatha_attendance')).rows.length,0);
  const jobs=(await db.pool.query('SELECT * FROM notification_outbox WHERE dedupe_key LIKE $1',[TAG+':student:%'])).rows;
  assert.equal(jobs.length,2);assert.ok(jobs.every(x=>x.expires_at===null));
  assert.ok(jobs.some(x=>String(x.chat_id)===String(reportStudent.telegram_id)));
  assert.equal((await repair.decide(r.id,f.teacher.chat,true)).repeated,true);
  assert.equal((await repair.decide(r.id,f.teacher.chat,false)).status,'confirmed');
});
test('student self-registration has no expiry, denies forwarded buttons, and adds both phases exactly once',async()=>{
  const f=fixtures.pending,r=await itemFor(f);
  await assert.rejects(repair.attend(r.id,fixtures.started.student.telegram_id),{code:'FORBIDDEN'});
  await db.pool.query("UPDATE discussion_repair_cases SET decided_at=now()-interval '100 days',created_at=now()-interval '101 days' WHERE id=$1",[r.id]);
  const results=await Promise.all(Array.from({length:8},()=>repair.attend(r.id,f.student.telegram_id)));
  assert.equal(results.filter(x=>x.added===2).length,1);assert.equal(results.filter(x=>x.repeated).length,7);
  const records=(await db.pool.query('SELECT * FROM mubahatha_attendance WHERE student_id=$1',[f.student.id])).rows;
  assert.deepEqual(records.map(x=>x.phase).sort(),['end','start']);assert.ok(records.every(x=>x.marked_by==='student'));
  const grades=await studies.listDiscussionAttendanceForTeacher(f.sub.id,f.ss);
  assert.ok(grades.some(x=>x.student_id===f.student.id));
  const status=await repair.status();assert.equal(status.cases[0].attended,1);
});
// Seed isolated pending cases to exercise delayed races and no answers without resending a campaign.
async function extraCase(){
  const f=await fixture('2026-11-29');
  const r=(await db.pool.query(`INSERT INTO discussion_repair_cases(tag,slot_id,scheduled_date,group_id,subject_id,stage_season_id,
    teacher_id,teacher_chat_id,subject_name,group_title,stage_name,teacher_name,original_start,original_end)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [TAG,f.slot.id,f.date,f.group.id,f.sub.id,f.ss,f.teacher.id,f.teacher.chat,f.sub.name,f.group.title,f.stage.name,f.teacher.full_name,f.start,f.end])).rows[0];
  return {f,r};
}
test('no answer records the teacher response without a session or student messages',async()=>{
  const {f,r}=await extraCase();assert.equal((await repair.decide(r.id,f.teacher.chat,false)).status,'declined');
  assert.equal((await repair.decide(r.id,f.teacher.chat,true)).status,'declined');
  assert.equal((await db.pool.query('SELECT * FROM discussion_repair_students WHERE case_id=$1',[r.id])).rows.length,0);
  assert.equal((await studies.getSlotDecision(f.slot.id,f.date)).session_id,null);
});
test('a session started after the prompt is excluded when teacher clicks yes; existing records untouched',async()=>{
  const {f,r}=await extraCase(),s=await session(f);await decision(f,'confirmed',s.id);
  const before=(await db.pool.query('SELECT * FROM mubahatha_sessions WHERE id=$1',[s.id])).rows;
  assert.equal((await repair.decide(r.id,f.teacher.chat,true)).status,'skipped');
  assert.deepEqual((await db.pool.query('SELECT * FROM mubahatha_sessions WHERE id=$1',[s.id])).rows,before);
  assert.equal((await db.pool.query('SELECT * FROM discussion_repair_students WHERE case_id=$1',[r.id])).rows.length,0);
});
test('Telegram callbacks handle expired callback acknowledgements and old messages without losing confirmation or attendance',async()=>{
  const {Telegram}=require('telegraf'),original=Telegram.prototype.callApi,replies=[];
  Telegram.prototype.callApi=async(method,p)=>{
    if(method==='answerCallbackQuery')throw {description:'Bad Request: query is too old and response timeout expired or query ID is invalid'};
    if(method==='editMessageText')throw {description:'Bad Request: message to edit not found'};
    if(method==='sendMessage')replies.push(p.text);
    return {message_id:1,chat:{id:p.chat_id,type:'private'}};
  };
  try{
    const app=require('../index');app.bot.botInfo={id:12345,is_bot:true,username:'TestBot',first_name:'test'};
    const {f,r}=await extraCase();
    const click=(chat,data)=>app.bot.handleUpdate({update_id:++seq,callback_query:{id:String(seq),from:{id:Number(chat),is_bot:false,first_name:'اختبار'},data,
      message:{message_id:4,date:Math.floor(Date.now()/1000),chat:{id:Number(chat),type:'private'},text:'سؤال المعالجة'}}});
    await click(f.teacher.chat,`outage_yes:${r.id}`);
    assert.equal((await itemFor(f)).status,'confirmed');assert.match(replies.at(-1),/حُفظ تأكيد/);
    await click(f.student.telegram_id,`outage_attend:${r.id}`);
    assert.equal((await db.pool.query('SELECT * FROM mubahatha_attendance WHERE student_id=$1',[f.student.id])).rows.length,2);
    assert.match(replies.at(-1),/سُجّل حضورك/);
  }finally{Telegram.prototype.callApi=original;}
});
test('durable sender still delivers incident notices with no expiry after 100 days',async()=>{
  await db.pool.query("UPDATE notification_outbox SET created_at=now()-interval '100 days' WHERE dedupe_key LIKE $1",[TAG+':%']);
  const sent=[];const worker=require('../outbox').createOutboxWorker(db.pool,{sendMessage:async(chat,text)=>{sent.push(text);return {message_id:1};}});
  await worker.tick({force:true});worker.stop();assert.ok(sent.some(s=>s.includes('هل أقمتم')));assert.ok(sent.some(s=>s.includes('تسجيل حضور مباحثة')));
  const pending=(await db.pool.query("SELECT * FROM notification_outbox WHERE dedupe_key LIKE $1 AND status<>'sent'",[TAG+':%'])).rows;
  assert.equal(pending.length,0);
});

test('upgrades the restrictive student FK without deleting data; permanent deletion affects only that student',async()=>{
  const {f,r}=await extraCase(),other=await student(f);
  const confirmed=await repair.decide(r.id,f.teacher.chat,true);
  await repair.attend(r.id,f.student.telegram_id);
  await repair.attend(r.id,other.telegram_id);
  // Reproduce the schema deployed before this fix and the production failure.
  await db.pool.query(`ALTER TABLE discussion_repair_students DROP CONSTRAINT discussion_repair_students_student_id_fkey;
    ALTER TABLE discussion_repair_students ADD CONSTRAINT discussion_repair_students_student_id_fkey
      FOREIGN KEY(student_id) REFERENCES students(id) ON DELETE RESTRICT;`);
  const receipts=(await db.pool.query('SELECT * FROM discussion_repair_students ORDER BY case_id,student_id')).rows;
  const cases=(await db.pool.query('SELECT * FROM discussion_repair_cases ORDER BY id')).rows;
  const otherAttendance=(await db.pool.query('SELECT * FROM mubahatha_attendance WHERE student_id=$1 ORDER BY id',[other.id])).rows;
  await assert.rejects(db.hardDeleteStudent(f.student.id),e=>['23001','23503'].includes(e.code)&&e.constraint==='discussion_repair_students_student_id_fkey');
  assert.ok(await db.getStudentById(f.student.id),'a failed delete leaves the student intact');

  await initSchema(db.pool);await initSchema(db.pool);
  assert.equal((await db.pool.query(`SELECT confdeltype FROM pg_constraint WHERE
    conrelid='discussion_repair_students'::regclass AND conname='discussion_repair_students_student_id_fkey'`)).rows[0].confdeltype,'c');
  assert.deepEqual((await db.pool.query('SELECT * FROM discussion_repair_students ORDER BY case_id,student_id')).rows,receipts,'migration and repeated startup retain every receipt');
  assert.equal(await db.hardDeleteStudent(f.student.id),true);
  assert.equal(await db.getStudentById(f.student.id),undefined);
  assert.equal((await db.pool.query('SELECT * FROM discussion_repair_students WHERE student_id=$1',[f.student.id])).rows.length,0);
  assert.equal((await db.pool.query('SELECT * FROM mubahatha_attendance WHERE student_id=$1',[f.student.id])).rows.length,0);
  assert.equal((await db.pool.query('SELECT * FROM enrollments WHERE student_id=$1',[f.student.id])).rows.length,0);
  assert.deepEqual((await db.pool.query('SELECT * FROM discussion_repair_students ORDER BY case_id,student_id')).rows,receipts.filter(x=>x.student_id!==f.student.id));
  assert.deepEqual((await db.pool.query('SELECT * FROM discussion_repair_cases ORDER BY id')).rows,cases);
  assert.deepEqual((await db.pool.query('SELECT * FROM mubahatha_attendance WHERE student_id=$1 ORDER BY id',[other.id])).rows,otherAttendance);
  assert.ok(await studies.getSessionById(confirmed.sessionId));
  await assert.rejects(db.pool.query('DELETE FROM discussion_repair_cases WHERE id=$1',[r.id]),e=>['23001','23503'].includes(e.code),'remaining receipt still protects its repair case');
  assert.equal(await db.hardDeleteStudent(f.student.id),false,'deleting an already removed student is harmless');
});
