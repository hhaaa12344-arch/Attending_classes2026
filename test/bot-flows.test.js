'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
process.env.BOT_TOKEN='12345:OFFLINE_TEST_ONLY';process.env.DATABASE_URL='postgresql://localhost/attendance_test_unused';process.env.ADMIN_IDS='42';
const {Telegram}=require('telegraf');
const messages=[];let messageId=100;
const original=Telegram.prototype.callApi;
Telegram.prototype.callApi=async function(method,payload){if(['sendMessage','editMessageText'].includes(method)&&payload.text?.length>4096)throw Error('Telegram message too long');messages.push({method,...payload});if(method==='getMe')return {id:12345,is_bot:true,username:'AttendanceTestBot',first_name:'test'};if(method==='getChat')return {id:payload.chat_id,type:'channel',title:'قناة اختبار'};return {message_id:messageId++,chat:{id:payload.chat_id,type:'private'},text:payload.text};};
const {testDatabase}=require('./helpers.cjs');
let db,studies,app,stage,student,ss,subject;
test.before(async()=>{
  ({db,studies}=await testDatabase());await require('../backups').initBackupSchema(db.pool);await require('../studentGuide').initStudentGuideSchema(db.pool);stage=await db.addStage('المرحلة التمهيدية');ss=(await db.listStageSeasons(stage.id))[0].id;subject=await db.addSubject(stage.id,'الفقه','فقه');
  student=await db.createStudent(90000,'طالب حقيقي أول ثاني',stage.id);app=require('../index');
  app.bot.botInfo={id:12345,is_bot:true,username:'AttendanceTestBot',first_name:'test'};
});
test.after(async()=>{Telegram.prototype.callApi=original;if(db)await db.pool.end();});
test('transferred account sees the same available lesson total in its report and attendance buttons',async()=>{
  const target=await db.addStage('مرحلة نقل لاتساق التقرير'),sub=await db.addSubject(target.id,'المنطق التجريبي','report_transfer');
  const moved=await db.createStudent(1999001,'طالب منقول لاتساق تقريره',stage.id);
  await db.confirmOfficialStudent(moved.id);
  const old=await db.activateLesson(sub.id),recovered=await db.activateLesson(sub.id),expired=await db.activateLesson(sub.id);
  await db.pool.query("UPDATE lessons SET activated_at=now()-interval '3 hours',active_until=now()+interval '21 hours' WHERE id=$1",[old.id]);
  await db.pool.query("UPDATE lessons SET activated_at=now()-interval '3 days',attendance_opened_at=now()-interval '20 minutes',active_until=now()+interval '23 hours' WHERE id=$1",[recovered.id]);
  await db.pool.query("UPDATE lessons SET activated_at=now()-interval '4 days',active_until=now()-interval '3 days' WHERE id=$1",[expired.id]);
  await db.updateStudentStage(moved.id,target.id);
  await send(moved.telegram_id,'','menu_today');
  let buttons=messages.flatMap(m=>m.reply_markup?.inline_keyboard?.flat()||[]).filter(b=>b.callback_data?.startsWith('attend:'));
  await send(moved.telegram_id,'','menu_previous_lessons');
  buttons.push(...messages.flatMap(m=>m.reply_markup?.inline_keyboard?.flat()||[]).filter(b=>b.callback_data?.startsWith('attend:')));
  assert.equal(buttons.length,2,JSON.stringify(messages));
  await send(moved.telegram_id,'📊 تقريري');assert.ok(messages.some(m=>m.text?.includes('المنطق التجريبي: 0 حضور من 2 درس')));
  await send(moved.telegram_id,'','attend:'+old.id);
  await send(moved.telegram_id,'📊 تقريري');assert.ok(messages.some(m=>m.text?.includes('المنطق التجريبي: 1 حضور من 2 درس')));
  await send(moved.telegram_id,'','menu_previous_lessons');
  buttons=messages.flatMap(m=>m.reply_markup?.inline_keyboard?.flat()||[]).filter(b=>b.callback_data?.startsWith('attend:'));
  assert.deepEqual(buttons.map(b=>b.callback_data),['attend:'+recovered.id]);
});

test('today grouping follows Baghdad midnight and keeps recovered or republished lectures on their original day',()=>{
  const previous={lesson_id:1,activated_at:'2026-09-26T20:59:59Z',republished_at:'2026-09-26T22:00:00Z'};
  const today={lesson_id:2,activated_at:'2026-09-26T21:00:00Z'};
  const recovered={lesson_id:3,activated_at:'2026-09-25T09:00:00Z',attendance_opened_at:'2026-09-26T22:00:00Z'};
  assert.deepEqual(app.groupAvailableLessons([previous,today,recovered],new Date('2026-09-26T23:00:00Z')),{today:[today],previous:[previous,recovered]});
});

test('today has three lessons, previous has two; republished Aqeedah retains its subject and appears only in previous lessons',async()=>{
  const target=await db.addStage('مرحلة فصل دروس اليوم'),st=await db.createStudent(1999002,'طالب لاختبار فصل الأيام',target.id);
  await db.confirmOfficialStudent(st.id);
  const a=await db.addSubject(target.id,'مسائل الاختبار','daily_a'),b=await db.addSubject(target.id,'منطق الاختبار','daily_b');
  const c=await db.addSubject(target.id,'تفسير الاختبار','daily_c'),d=await db.addSubject(target.id,'عقائد الاختبار','daily_d');
  const today=app.currentDateInTimeZone('Asia/Baghdad'),midnight=new Date(today+'T00:00:00+03:00');
  const older=[];for(const sub of [a,b]){const l=await db.activateLesson(sub.id);await db.pool.query("UPDATE lessons SET activated_at=$2,attendance_opened_at=now(),active_until=now()+interval '24 hours' WHERE id=$1",[l.id,new Date(midnight-3600000)]);older.push(l.id);}
  const current=[];for(const sub of [a,b,c]){const l=await db.activateLesson(sub.id);await db.pool.query('UPDATE lessons SET activated_at=$2 WHERE id=$1',[l.id,midnight]);current.push(l.id);}
  const aqeedah=await db.activateLesson(d.id);await db.pool.query("UPDATE lessons SET activated_at=now()-interval '3 days',active_until=now()-interval '2 days' WHERE id=$1",[aqeedah.id]);
  const buttons=()=>messages.flatMap(m=>m.reply_markup?.inline_keyboard?.flat()||[]),ids=()=>buttons().filter(b=>b.callback_data?.startsWith('attend:')).map(b=>Number(b.callback_data.split(':')[1]));
  await send(st.telegram_id,'','menu_today');assert.deepEqual(new Set(ids()),new Set(current));assert.ok(buttons().some(b=>b.callback_data==='menu_previous_lessons'&&b.text.includes('(2)')));
  await send(st.telegram_id,'','menu_previous_lessons');assert.deepEqual(new Set(ids()),new Set(older));assert.ok(buttons().some(b=>b.callback_data==='menu_today'));
  const original=await db.getLessonById(aqeedah.id);
  const reopened=await require('../lessonRecovery').createLessonRecovery(db).restoreExisting(aqeedah.id,{expectedSubjectId:d.id},42);
  assert.equal(reopened.lesson.subject_id,d.id);assert.equal(reopened.lesson.activated_at.getTime(),original.activated_at.getTime());
  await send(st.telegram_id,'','menu_previous_lessons');assert.deepEqual(new Set(ids()),new Set([...older,aqeedah.id]));assert.ok(buttons().some(b=>b.callback_data==='attend:'+aqeedah.id&&b.text.includes('عقائد الاختبار')));
  await send(st.telegram_id,'','attend:'+aqeedah.id);assert.ok(messages.some(m=>m.text?.includes('دروس سابقة متاحة للحضور')));assert.deepEqual(new Set(ids()),new Set(older));
  await send(st.telegram_id,'','menu_today');assert.deepEqual(new Set(ids()),new Set(current));
  for(const id of current)await db.markAttendance(st.id,id);
  await send(st.telegram_id,'','menu_today');assert.deepEqual(ids(),[]);assert.ok(buttons().some(b=>b.callback_data==='menu_previous_lessons'));assert.ok(messages.some(m=>m.text?.includes('لا توجد دروس منشورة اليوم')));
  for(const id of older)await db.markAttendance(st.id,id);
  await send(st.telegram_id,'','menu_previous_lessons');assert.deepEqual(ids(),[]);assert.ok(buttons().some(b=>b.callback_data==='menu_today'));
});

test('student lesson schedule shows the immediate coming Saturday on Thursday and Friday',()=>{
  for(const day of ['2026-09-24','2026-09-25'])
    assert.deepEqual(app.studentScheduleWindow(day),{startDate:'2026-09-26',endDate:'2026-09-30',label:'الأسبوع القادم'});
  for(const day of ['2026-09-26','2026-09-27','2026-09-28','2026-09-29','2026-09-30'])
    assert.deepEqual(app.studentScheduleWindow(day),{startDate:'2026-09-26',endDate:'2026-09-30',label:'هذا الأسبوع'});
  for(const day of ['2026-10-01','2026-10-02'])
    assert.deepEqual(app.studentScheduleWindow(day),{startDate:'2026-10-03',endDate:'2026-10-07',label:'الأسبوع القادم'});
});
async function send(id,text,data){messages.length=0;const from={id,is_bot:false,first_name:'test'};const message={message_id:messageId++,date:Math.floor(Date.now()/1000),from,chat:{id,type:'private'},text,...(text&&text.startsWith('/')?{entities:[{offset:0,length:text.split(/\s/)[0].length,type:'bot_command'}]}:{})};
  await app.bot.handleUpdate(data?{update_id:messageId,callback_query:{id:'cb'+messageId,from,data,message}}:{update_id:messageId,message});return messages;
}
test('bot: emergency leave appears only after normal quota; explicit admin exception approval and leave corrections work',async()=>{
  const st=await db.createStudent(1987011,'طالب إجازات طارئة للتجربة',stage.id);await db.confirmOfficialStudent(st.id);
  const buttons=()=>messages.flatMap(m=>m.reply_markup?.inline_keyboard?.flat()||[]).map(b=>b.callback_data);
  await send(st.telegram_id,'🌴 طلب إجازة');assert.ok(!buttons().includes('leave_exception'));
  await send(st.telegram_id,'','leave_exception');assert.ok(messages.some(m=>m.text?.includes('بعد استنفاد')));
  const normal=await db.requestLeave(st.id,'2020-01-01',10,null);await db.decideLeave(normal.id,true,42);const remainder=await db.requestLeave(st.id,'2020-01-11',4,null);await db.decideLeave(remainder.id,true,42);
  await send(st.telegram_id,'🌴 طلب إجازة');assert.ok(buttons().includes('leave_exception'));assert.ok(messages.some(m=>m.text?.includes('الحرجة جدًا')));
  await send(st.telegram_id,'','leave_exception');await send(st.telegram_id,'4');assert.ok(messages.some(m=>m.text?.includes('سبب طلب الاستثناء')));
  await send(st.telegram_id,'حالة صحية طارئة وحرجة');
  const l=(await db.pool.query('SELECT * FROM student_leaves WHERE student_id=$1 AND is_exception=true',[st.id])).rows[0];assert.ok(l);assert.equal(l.status,'pending');assert.ok(buttons().includes('leave_exception_approve:'+l.id));
  await send(42,'','leave_approve:'+l.id);assert.equal((await db.getLeaveById(l.id)).status,'pending');assert.ok(messages.some(m=>m.text?.includes('موافقة استثنائية')));
  await send(42,'','leave_exception_approve:'+l.id);assert.equal((await db.getLeaveById(l.id)).status,'approved');
  await send(st.telegram_id,'','admin_leave_reduce:'+l.id);assert.equal((await db.getLeaveById(l.id)).days,l.days);
  await send(42,'','admin_student_leaves:'+st.id);assert.ok(buttons().includes('admin_leave_reduce:'+l.id));
  await send(42,'','admin_leave_reduce:'+l.id);await send(42,'1');assert.equal((await db.getLeaveById(l.id)).days,1);
  await send(42,'','admin_leave_cancel:'+l.id);assert.equal((await db.getLeaveById(l.id)).status,'approved');
  await send(42,'','admin_leave_cancel_ok:'+l.id);assert.equal((await db.getLeaveById(l.id)).status,'cancelled');
  assert.equal((await db.getCurrentSeasonLeaveUsage(st.id)).approvedDays,10);
});
test('bot: /start guide has a text fallback and gates registration behind its button',async()=>{
  await send(77777,'/start');
  const screen=messages.find(m=>m.method==='sendMessage'&&m.text?.includes('دليل الطالب'));
  assert.ok(screen,'shows a usable guide before photos are uploaded');
  assert.ok(screen.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data==='guide:begin'));
  assert.ok(!messages.some(m=>m.photo?.source),'never reads a missing local onboarding image');
  await send(77777,'محمد علي حسن جعفر');
  assert.ok(messages.some(m=>m.text?.includes('اضغط زر')),'typing before pressing the button only nudges, does not register');
  assert.equal(await db.getStudentByTelegramId(77777),undefined);
  await send(77777,'','onboarding_ack');
  assert.ok(messages.some(m=>m.text?.includes('أرسل اسمك الرباعي في رسالة واحدة')&&m.text.includes('للأستاذ:')&&m.text.includes('حساب تليجرام جديدًا')));
  await send(77777,'محمد علي حسن جعفر');
  assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data?.startsWith('reg_stage:'))),'name is accepted only after the button, then registration proceeds as before');
});
test('bot: student management starts with stages, stage contents and students without requiring search',async()=>{
  await send(42,'🎓 إدارة الطلبة');assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data==='students_stage:'+stage.id)));
  await send(42,'',`students_stage:${stage.id}`);assert.ok(messages.some(m=>m.text?.includes('المرحلة التمهيدية')));
  await send(42,'',`students_page:${stage.id}:0`);assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data==='stu_select:'+student.id)));
});
test('bot: general incomplete-action notice is previewed and queued only by admin',async()=>{
  await send(42,'🎓 إدارة الطلبة');
  assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data==='students_remind_all')));
  await send(student.telegram_id,'','students_remind_all');
  assert.ok(!messages.flatMap(m=>m.reply_markup?.inline_keyboard?.flat()||[]).some(b=>b.callback_data?.startsWith('students_remind_send:')));
  await send(42,'','students_remind_all');
  const campaign=messages.flatMap(m=>m.reply_markup?.inline_keyboard?.flat()||[]).find(b=>b.callback_data?.startsWith('students_remind_send:'))?.callback_data;
  assert.ok(campaign);
  await send(42,'',campaign);
  const sent=(await db.pool.query("SELECT payload FROM notification_outbox WHERE dedupe_key LIKE 'student-incomplete:%' AND chat_id=$1",[student.telegram_id])).rows;
  assert.equal(sent.length,1);assert.match(sent[0].payload[0],/اختر نوع مشاركتك/);
  await send(42,'',campaign);
  assert.equal((await db.pool.query("SELECT 1 FROM notification_outbox WHERE dedupe_key LIKE 'student-incomplete:%' AND chat_id=$1",[student.telegram_id])).rowCount,1);
});
test('bot: an unapproved Telegram group is left until admin approves readdition',async()=>{
  const chat={id:-1009876543210,type:'supergroup',title:'مجموعة اختبار الموافقة'};
  const membership=()=>({update_id:++messageId,my_chat_member:{chat,from:{id:777,is_bot:false,first_name:'عضو'},date:Math.floor(Date.now()/1000),
    old_chat_member:{user:{id:12345,is_bot:true},status:'left'},new_chat_member:{user:{id:12345,is_bot:true},status:'administrator'}}});
  messages.length=0;await app.bot.handleUpdate(membership());
  assert.ok(messages.some(m=>m.method==='leaveChat'&&Number(m.chat_id)===chat.id));
  assert.equal((await db.pool.query('SELECT approved_at FROM approved_group_chats WHERE chat_id=$1',[chat.id])).rows[0].approved_at,null);
  messages.length=0;
  await app.bot.handleUpdate({update_id:++messageId,message:{message_id:++messageId,date:Math.floor(Date.now()/1000),
    from:{id:777,is_bot:false,first_name:'عضو'},chat,text:'/start'}});
  assert.ok(messages.some(m=>m.method==='leaveChat'&&Number(m.chat_id)===chat.id));
  await send(777,'',`group_approve:${chat.id}`);
  assert.equal((await db.pool.query('SELECT approved_at FROM approved_group_chats WHERE chat_id=$1',[chat.id])).rows[0].approved_at,null);
  await send(42,'',`group_approve:${chat.id}`);
  assert.ok((await db.pool.query('SELECT approved_at FROM approved_group_chats WHERE chat_id=$1',[chat.id])).rows[0].approved_at);
  messages.length=0;await app.bot.handleUpdate(membership());
  assert.ok(!messages.some(m=>m.method==='leaveChat'));
});
test('bot: first-use confirmation required, marking disappears and today retains reply keyboard',async()=>{
  await send(90000,'📚 دروس اليوم');assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data==='confirm_official_student')));
  await send(90000,'','confirm_official_student');assert.ok((await db.getStudentById(student.id)).official_confirmed_at);
  const menu=messages.find(m=>m.reply_markup?.keyboard);assert.ok(menu,'confirmation supplies persistent main keyboard');
  const keys=menu.reply_markup.keyboard.flat().map(b=>b.text);assert.ok(keys.includes('📊 تقرير الحضور'));assert.ok(keys.includes('🗂️ المباحثات والتقارير'));assert.ok(keys.length<=6);assert.ok(!keys.includes('📊 تقريري'));
  const saved=await db.pool.query("SELECT message_id FROM student_ui_messages WHERE student_id=$1 AND message_kind='menu'",[student.id]);assert.equal(saved.rows.length,1);
  const lesson=await db.activateLesson(subject.id,24);await send(90000,'📚 دروس اليوم');
  assert.ok(!messages.some(m=>m.method==='deleteMessage'&&Number(m.message_id)===Number(saved.rows[0].message_id)),'today never deletes the menu message');
  await send(90000,'',`attend:${lesson.id}`);assert.equal((await db.getActiveLessonsForStudent(stage.id,student.id)).length,0);
});
test('bot: unauthorized callbacks and preview writes do not mutate records',async()=>{
  await send(90000,'',`stu_archive:${student.id}`);assert.equal((await db.getStudentById(student.id)).is_active,true);
  app.previewMode.set(42,{role:'student',id:student.id,name:student.full_name});
  await send(42,'',`confirm_official_student`);assert.ok(messages.some(m=>m.method==='answerCallbackQuery'&&m.text?.includes('المعاينة')));
  await send(42,'➕ إضافة مرحلة');assert.ok(messages.some(m=>m.text?.includes('المعاينة')));
  app.previewMode.delete(42);
});
test('bot: cancel exits channel setup before interpreting another menu command',async()=>{
  await send(42,'🔗 ربط قناة بمرحلة');await send(42,'❌ إلغاء العملية');await send(42,'🎓 إدارة الطلبة');
  assert.ok(!messages.some(m=>m.text?.includes('لم أتعرف على قناة')));
  assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data==='students_stage:'+stage.id)));
});
test('bot: two channel posts with the same hashtag create two lessons and one daily notification',async()=>{
  const chat={id:-1001234567890,type:'channel',title:'قناة الاختبار',username:'class_test'};
  await db.linkChannel(stage.id,chat.id,chat.title);
  const post=id=>({message_id:id,date:Math.floor(Date.now()/1000),chat,audio:{file_id:'offline',duration:10},caption:'#فقه'});
  await app.bot.handleUpdate({update_id:8001,channel_post:post(8001)});
  await app.bot.handleUpdate({update_id:8002,channel_post:post(8002)});
  await app.bot.handleUpdate({update_id:8003,edited_channel_post:post(8001)});
  assert.equal(Number((await db.pool.query('SELECT COUNT(*) AS n FROM lessons WHERE source_chat_id=$1',[chat.id])).rows[0].n),2);
  const notices=(await db.pool.query("SELECT * FROM notification_outbox WHERE dedupe_key LIKE 'daily:%' AND chat_id=$1",[student.telegram_id])).rows;
  assert.equal(notices.length,1);
  const links=notices[0].payload[1].reply_markup.inline_keyboard.flat().filter(b=>b.url);assert.equal(links.length,1);assert.equal(links[0].url,'https://t.me/class_test');
  assert.equal(app.parseLeaveDays('١'),1);assert.equal(app.parseLeaveDays('۱'),1);assert.equal(app.parseLeaveDays('11'),null);
});
test('bot: both current and old export buttons return Markdown documents',async()=>{
  for(const prefix of ['admin_report_md','admin_report_csv']){
    await send(42,'',`${prefix}:${ss}:lessons`);
    const doc=messages.find(m=>m.method==='sendDocument');assert.ok(doc);assert.equal(doc.document.filename,`attendance-${ss}-lessons.md`);
  }
});

test('bot: backup menu is private/admin-only, works during an input step, and preview cannot access it',async()=>{
  await send(42,'🔗 ربط قناة بمرحلة');
  await send(42,'💾 النسخ الاحتياطية');
  assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data==='backup:enable')));
  assert.ok(!messages.some(m=>m.text?.includes('لم أتعرف على قناة')));
  await send(90000,'','backup:download');
  assert.ok(!messages.some(m=>m.method==='sendDocument'));
  await send(90000,'','backup:enable_confirm');
  assert.equal((await db.pool.query('SELECT enabled FROM backup_control')).rows[0].enabled,false);
  app.previewMode.set(42,{role:'student',id:student.id,name:student.full_name});
  await send(42,'','backup:enable_confirm');
  assert.equal((await db.pool.query('SELECT enabled FROM backup_control')).rows[0].enabled,false);
  app.previewMode.delete(42);
  await send(42,'↩️ رجوع');
  assert.ok(messages.some(m=>m.reply_markup?.keyboard?.flat().some(b=>(b.text||b)==='💾 النسخ الاحتياطية')));
});

test('bot: reopened monthly exam accepts an answer after the original deadline only for its student',async()=>{
  const e=(await db.pool.query(`INSERT INTO exams(subject_id,stage_season_id,exam_number,opens_at,closes_at,available_hours,status)
    VALUES($1,$2,1,now()-interval '3 days',now()-interval '2 days',24,'published') RETURNING *`,[subject.id,ss])).rows[0];
  const qs=[];for(let i=1;i<=2;i++)qs.push((await db.pool.query(`INSERT INTO exam_questions(exam_id,position,question_type,prompt,correct_answer)
    VALUES($1,$2,'tf','سؤال اختبار فتح خاص','صح') RETURNING *`,[e.id,i])).rows[0]);
  await require('../adminOverrides').createAdminOverrides(db.pool).reopenExam(e.id,{studentId:student.id,subjectId:subject.id,
    opensAt:new Date(Date.now()-60000).toISOString(),closesAt:new Date(Date.now()+3600000).toISOString()},42);
  await send(90000,'',`stex_start:${e.id}`);
  const attempt=(await db.pool.query('SELECT * FROM exam_attempts WHERE exam_id=$1 AND student_id=$2',[e.id,student.id])).rows[0];assert.ok(attempt);
  await send(90000,'',`stex_ans:${attempt.id}:${qs[0].id}:0`);
  assert.equal((await db.pool.query('SELECT * FROM exam_answers WHERE attempt_id=$1',[attempt.id])).rowCount,1);
  assert.equal((await studies.getAttemptById(attempt.id)).submitted_at,null);
  assert.ok(messages.some(m=>m.text?.includes('السؤال 2')));
  const outsider=await db.createStudent(91000,'طالب آخر لن يفتح الامتحان',stage.id);await db.pool.query('UPDATE students SET official_confirmed_at=now() WHERE id=$1',[outsider.id]);
  await send(91000,'',`stex_start:${e.id}`);assert.ok(messages.some(m=>m.text?.includes('مغلق')));
  await send(91000,'',`stex_ans:${attempt.id}:${qs[1].id}:0`);assert.ok(messages.some(m=>m.text?.includes('غير مصرح')));
  assert.equal((await db.pool.query('SELECT * FROM exam_answers WHERE attempt_id=$1',[attempt.id])).rowCount,1);
  await db.pool.query("UPDATE exam_student_windows SET opens_at=now()-interval '1 hour',closes_at=now()-interval '1 second' WHERE exam_id=$1",[e.id]);
  await send(90000,'',`stex_ans:${attempt.id}:${qs[1].id}:0`);
  assert.ok(messages.some(m=>m.text?.includes('انتهت مهلة الامتحان')));
  assert.equal((await db.pool.query('SELECT * FROM exam_answers WHERE attempt_id=$1',[attempt.id])).rowCount,1);
});
test('bot: exams are always taken through bot buttons, even when the web panel is enabled',async()=>{
  const saved={u:process.env.ADMIN_WEB_URL,e:process.env.ADMIN_WEB_ENABLED};
  process.env.ADMIN_WEB_URL='https://institute.example/admin/';process.env.ADMIN_WEB_ENABLED='true';
  let e;
  try{
    e=(await db.pool.query(`INSERT INTO exams(subject_id,stage_season_id,exam_number,opens_at,closes_at,available_hours,status)
      VALUES($1,$2,2,now()-interval '1 hour',now()+interval '1 day',24,'published') RETURNING *`,[subject.id,ss])).rows[0];
    for(let i=1;i<=2;i++)await db.pool.query(`INSERT INTO exam_questions(exam_id,position,question_type,prompt,correct_answer) VALUES($1,$2,'tf','سؤال داخل البوت','صح')`,[e.id,i]);
    messages.length=0;
    await send(90000,'',`stex_start:${e.id}`);
    assert.ok(messages.some(m=>m.text?.includes('سؤال داخل البوت')&&m.reply_markup?.inline_keyboard?.flat().some(b=>String(b.callback_data).startsWith('stex_ans:'))));
    assert.ok(!messages.some(m=>JSON.stringify(m.reply_markup||{}).includes('web_app')));
  }finally{
    if(e){await db.pool.query('DELETE FROM exam_attempts WHERE exam_id=$1',[e.id]);await db.pool.query('DELETE FROM exams WHERE id=$1',[e.id]);}
    if(saved.u===undefined)delete process.env.ADMIN_WEB_URL;else process.env.ADMIN_WEB_URL=saved.u;
    if(saved.e===undefined)delete process.env.ADMIN_WEB_ENABLED;else process.env.ADMIN_WEB_ENABLED=saved.e;
  }
});
test('bot: administrator and assigned teacher search one student, open their profile and queue private messages',async()=>{
  await send(42,'💬 التواصل مع طالب معين');assert.ok(messages.some(m=>m.text?.includes('اسم الطالب')));
  await send(42,'طالب حقيقي');assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data===`contact:select:admin:${student.id}:0`)));
  await send(42,'',`contact:select:admin:${student.id}:0`);
  assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.url===`tg://user?id=${student.telegram_id}`)));
  await send(42,'',`contact:compose:admin:${student.id}:0:0`);await send(42,'رسالة الإدارة الخاصة');
  const adminMessage=(await db.pool.query("SELECT * FROM student_contact_messages WHERE student_id=$1 AND actor_role='admin' ORDER BY id DESC LIMIT 1",[student.id])).rows[0];
  assert.equal(adminMessage.message_text,'رسالة الإدارة الخاصة');
  const teacher=(await db.pool.query("INSERT INTO teachers(full_name,telegram_id) VALUES('أستاذ المادة',80000) RETURNING *")).rows[0];
  await db.pool.query('INSERT INTO teaching_assignments(teacher_id,subject_id,stage_season_id) VALUES($1,$2,$3)',[teacher.id,subject.id,ss]);
  await send(80000,'💬 التواصل مع طالب معين');assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data===`contact:subject:${subject.id}:${ss}`)));
  await send(80000,'',`contact:subject:${subject.id}:${ss}`);await send(80000,'طالب حقيقي');
  assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data===`contact:select:teacher:${student.id}:${subject.id}`)));
  await send(80000,'',`contact:select:teacher:${student.id}:${subject.id}`);
  await send(80000,'',`contact:compose:teacher:${student.id}:${subject.id}:0`);await send(80000,'رسالة الأستاذ الخاصة');
  assert.equal((await db.pool.query("SELECT message_text FROM student_contact_messages WHERE student_id=$1 AND actor_role='teacher' ORDER BY id DESC LIMIT 1",[student.id])).rows[0].message_text,'رسالة الأستاذ الخاصة');
  const outsider=await db.createStudent(92000,'طالب خارج مادة الأستاذ', (await db.addStage('مرحلة خارجية')).id);
  await send(80000,'',`contact:select:teacher:${outsider.id}:${subject.id}`);
  assert.ok(messages.some(m=>m.method==='answerCallbackQuery'&&m.show_alert));
});

test('bot: student screens identify the student and report upload explains its weekly cadence',async()=>{
  const heading=`👤 الطالب: ${student.full_name}`;
  for(const button of ['📋 المتغيرات','📖 المباحثات والتقارير','📄 إرسال تقرير','🌴 طلب إجازة','📝 الامتحانات الشهرية','📊 تقرير الحضور']){
    await send(student.telegram_id,button);
    assert.ok(messages.some(m=>m.method==='sendMessage'&&m.text?.includes(heading)),`${button} shows the student name`);
  }
  await send(student.telegram_id,'📄 إرسال تقرير');
  assert.ok(messages.some(m=>m.text?.includes('مرة واحدة أسبوعيًا، وليس يوميًا')));
  const mode=await studies.setParticipationMode(student.id,subject.id,ss,'report');
  assert.ok(mode);
  await send(student.telegram_id,'',`rep_send:${subject.id}:${ss}`);
  assert.ok(messages.some(m=>m.text?.includes(heading)&&m.text.includes('مرة واحدة أسبوعيًا، وليس يوميًا')));
});

test('bot: mixed subject routes stay visible and stale buttons follow a single-subject admin switch',async()=>{
  const st=await db.addStage('مرحلة مسارات مختلطة'),season=(await db.listStageSeasons(st.id))[0].id;
  const a=await db.addSubject(st.id,'مادة ألف','mixed_a'),b=await db.addSubject(st.id,'مادة باء','mixed_b');
  const person=await db.createStudent(991234,'طالب مواد مختلفة للمراجعة',st.id);
  await send(person.telegram_id,'','confirm_official_student');
  await studies.createMubahathaGroup(a.id,season,{title:'ألف'});await studies.createMubahathaGroup(b.id,season,{title:'باء'});
  await studies.setParticipationMode(person.id,a.id,season,'report');await studies.setParticipationMode(person.id,b.id,season,'mubahatha');
  await studies.assignStudentToGroup(person.id,a.id,season);await studies.assignStudentToGroup(person.id,b.id,season);
  const buttons=()=>messages.flatMap(m=>m.reply_markup?.inline_keyboard?.flat()||[]).map(b=>b.callback_data);
  await send(person.telegram_id,'📖 المباحثات والتقارير');
  assert.ok(buttons().includes(`pm_subj:${a.id}:${season}`));assert.ok(buttons().includes(`pm_subj:${b.id}:${season}`));
  await send(person.telegram_id,'',`pm_subj:${a.id}:${season}`);assert.ok(buttons().includes(`rep_send:${a.id}:${season}`));assert.ok(!buttons().includes(`pm_join:${a.id}:${season}`));
  await send(person.telegram_id,'',`pm_subj:${b.id}:${season}`);assert.ok(buttons().includes(`pm_join:${b.id}:${season}`));assert.ok(!buttons().includes(`rep_send:${b.id}:${season}`));
  await send(person.telegram_id,'',`rep_send:${a.id}:${season}`);
  await studies.changeParticipationMode(person.id,a.id,season,'mubahatha',{actorId:42,expectedMode:'report'});
  await send(person.telegram_id,'نص تقرير أرسل بعد تغيير متابعة المادة إلى مباحثات');
  assert.equal((await studies.listStudentReports(person.id,a.id,season)).length,0);
  await send(person.telegram_id,'',`rep_send:${a.id}:${season}`);
  assert.ok(messages.some(m=>m.method==='answerCallbackQuery'&&m.text?.includes('لست في نظام التقارير')));
  await studies.changeParticipationMode(person.id,a.id,season,'report',{actorId:42,expectedMode:'mubahatha'});
  await send(person.telegram_id,'',`pm_join:${a.id}:${season}`);assert.ok(messages.some(m=>m.text?.includes('لست في نظام المباحثات')));
  await send(person.telegram_id,'📖 المباحثات والتقارير');assert.ok(buttons().includes(`pm_subj:${b.id}:${season}`));
  assert.equal((await studies.getParticipationMode(person.id,b.id,season)).mode,'mubahatha');
});

test('bot: teacher attendance matches discussion sessions rather than published lessons',async()=>{
  const teacher=(await db.pool.query("INSERT INTO teachers(full_name,telegram_id) VALUES('أستاذ حضور المباحثات',83000) RETURNING *")).rows[0];
  await db.pool.query('INSERT INTO teaching_assignments(teacher_id,subject_id,stage_season_id) VALUES($1,$2,$3)',[teacher.id,subject.id,ss]);
  const attendee=await db.createStudent(93000,'طالب حضور مباحثات تجريبي',stage.id);
  const group=await studies.createMubahathaGroup(subject.id,ss,{title:'مجموعة اختبار الحضور'});
  assert.ok(await studies.setParticipationMode(attendee.id,subject.id,ss,'mubahatha'));
  assert.equal((await studies.assignStudentToGroup(attendee.id,subject.id,ss)).group.id,group.id);
  await db.pool.query("UPDATE participation_modes SET joined_mubahatha_at=now()-interval '1 day' WHERE student_id=$1 AND subject_id=$2",[attendee.id,subject.id]);
  await db.pool.query("UPDATE group_memberships SET assigned_at=now()-interval '1 day' WHERE student_id=$1 AND subject_id=$2",[attendee.id,subject.id]);
  const sessions=(await db.pool.query(`INSERT INTO mubahatha_sessions(group_id,teacher_id,title,opened_at,closes_at,is_closed)
    VALUES($1,$2,'جلسة أولى',now()-interval '2 hours',now()-interval '1 hour',true),
          ($1,$2,'جلسة ثانية',now()-interval '1 hour',now(),true) RETURNING id`,[group.id,teacher.id])).rows;
  await db.pool.query("INSERT INTO mubahatha_attendance(session_id,student_id,phase) VALUES($1,$3,'start'),($1,$3,'end'),($2,$3,'start')",[sessions[0].id,sessions[1].id,attendee.id]);
  await db.activateLesson(subject.id,24);
  const attendance=await studies.listDiscussionAttendanceForTeacher(subject.id,ss);
  const row=attendance.find(r=>Number(r.student_id)===attendee.id);
  assert.deepEqual([Number(row.attended_sessions),Number(row.eligible_sessions),Number(row.incomplete_sessions)],[1,2,1]);
  await send(83000,'📊 حضور موادي');
  assert.ok(messages.some(m=>m.text?.includes('حضور مباحثات')));
  await send(83000,'',`teacher_att:${subject.id}:${ss}`);
  assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data===`teacher_att_group:${subject.id}:${ss}:${group.id}`)));
  assert.ok(!messages.some(m=>m.method==='sendDocument'));
  await send(83000,'',`teacher_att_group:${subject.id}:${ss}:${group.id}`);
  const doc=messages.find(m=>m.method==='sendDocument');
  const markdown=doc.document.source.toString('utf8');
  assert.ok(!/<\/?[a-z][^>]*>/i.test(markdown),'MD must not contain HTML markup');
  assert.ok(markdown.includes('| التقارير المرسلة | بداية بلا نهاية | الجلسات المؤهلة | الحضور المكتمل | نمط المشاركة | الطالب |'));
  assert.ok(markdown.includes('| ---: | ---: | ---: | ---: | ---: | ---: |'));
  assert.ok(markdown.includes(`| 0 | 1 | 2 | 1 | مباحثات | ${attendee.full_name} |`));
  assert.ok(!doc.document.source.toString('utf8').includes('إجمالي الدروس'));
  assert.equal(messages.filter(m=>m.method==='sendDocument').length,1);
  app.previewMode.set(42,{role:'teacher',id:teacher.id,name:teacher.full_name});
  try{
    await send(42,'',`teacher_att_group:${subject.id}:${ss}:${group.id}`);
    assert.ok(messages.some(m=>m.method==='sendDocument'));
  }finally{app.previewMode.delete(42);}
  await send(attendee.telegram_id,'',`teacher_att:${subject.id}:${ss}`);
  assert.ok(!messages.some(m=>m.method==='sendDocument'));
  const otherGroup=await studies.createMubahathaGroup(subject.id,ss,{title:'مجموعة أخرى مستقلة'});
  const other=await db.createStudent(93001,'طالب مجموعة مستقلة ثانية',stage.id);
  await studies.setParticipationMode(other.id,subject.id,ss,'mubahatha');
  await studies.moveStudentToGroup(other.id,subject.id,ss,otherGroup.id);
  await send(83000,'',`teacher_att_group:${subject.id}:${ss}:${otherGroup.id}`);
  const second=messages.find(m=>m.method==='sendDocument').document.source.toString('utf8');
  assert.ok(second.includes(other.full_name));assert.ok(!second.includes(attendee.full_name));
  await send(83000,'',`teacher_att_group:${subject.id+999}:${ss}:${group.id}`);
  assert.ok(!messages.some(m=>m.method==='sendDocument'));
});

test('bot: admin attendance button opens stages while the same student button stays personal',async()=>{
  await send(42,'📊 تقرير الحضور');
  assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data===`admin_report_stage:${stage.id}`)));
  assert.ok(!messages.some(m=>m.text?.includes('التسجيل أولًا')));
  await send(42,'',`admin_report_stage:${stage.id}`);
  await send(42,'',`admin_report_season:${ss}`);
  assert.ok(messages.some(m=>m.method==='sendDocument'&&m.document.filename.endsWith('.md')));
  const markdown=messages.find(m=>m.method==='sendDocument').document.source.toString('utf8');
  assert.ok(markdown.startsWith('# '));
  assert.ok(markdown.includes('| ---: |'));
  assert.ok(!/<\/?[a-z][^>]*>/i.test(markdown));
  await send(student.telegram_id,'📊 تقرير الحضور');
  assert.ok(messages.some(m=>m.text?.includes(student.full_name)));
  assert.ok(!messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data?.startsWith('admin_report_'))));
});

test('bot: an 88-slot admin schedule is sent as one RTL MD file within Telegram message limits',async()=>{
  const original=studies.listAllSlots;
  studies.listAllSlots=async()=>Array.from({length:88},(_,i)=>({id:i+1,day_of_week:i%7,hour:19,minute:0,
    subject_name:i===0?'<script>اسم مادة</script> | اختبار':'مادة ذات اسم طويل لاختبار جدول المباحثات '+i,stage_name:'مرحلة الدراسة ذات الاسم الطويل',group_number:i+1,group_title:'المجموعة '+(i+1),teacher_name:'أستاذ المباحثات'}));
  try{
    await send(42,'🗓️ جدول المباحثات');
    const docs=messages.filter(m=>m.method==='sendDocument');assert.equal(docs.length,1);
    const markdown=docs[0].document.source.toString('utf8');
    const tableLines=markdown.split('\n').filter(line=>line.startsWith('| '));
    assert.equal(tableLines.length,90); // header, separator, and all 88 appointments
    assert.equal(tableLines[0],'| الساعة | اليوم | الأستاذ | المجموعة | المادة | المرحلة | تسلسل |');
    assert.ok(tableLines.slice(2).every(line=>line.split(/(?<!\\)\|/).length===9),'escaped pipes must not create extra columns');
    assert.ok(!/<\/?[a-z][^>]*>/i.test(markdown));
    assert.ok(markdown.includes('&lt;script&gt;اسم مادة&lt;/script&gt; \\| اختبار'));
    assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data==='ts_add')));
  }finally{studies.listAllSlots=original;}
});

test('bot: administrator previews and confirms a deduplicated broadcast, then cancels a notified exam',async()=>{
  await send(42,'📣 رسالة جماعية');
  assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data==='broadcast:scope:all')));
  await send(42,'','broadcast:scope:all');
  assert.ok(messages.some(m=>m.text?.includes('عدد المستلمين حاليًا')));
  await send(42,'إعلان خاص باختبار الرسائل الجماعية');
  assert.ok(messages.some(m=>m.text?.includes('مراجعة الرسالة')&&m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data==='broadcast:confirm')));
  await send(42,'','broadcast:confirm');
  assert.ok(messages.some(m=>m.method==='editMessageText'&&m.text?.includes('حُفظت الرسالة الجماعية')));
  const sent=(await db.pool.query("SELECT COUNT(*)::int AS n FROM notification_outbox WHERE dedupe_key LIKE 'broadcast:%'")).rows[0].n;
  assert.ok(sent>0);
  await send(42,'','broadcast:confirm');
  assert.equal((await db.pool.query("SELECT COUNT(*)::int AS n FROM notification_outbox WHERE dedupe_key LIKE 'broadcast:%'")).rows[0].n,sent);
  const exam=await studies.createExam(subject.id,ss,null,{examNumber:2,title:'اختبار ملغى',dateIso:'2026-10-20',hours:24});
  await send(42,'',`ex_cancel:${exam.id}`);
  assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data===`ex_cancel_confirm:${exam.id}`)));
  await send(42,'',`ex_cancel_confirm:${exam.id}`);
  assert.equal((await studies.getExamById(exam.id)).status,'cancelled');
  assert.ok(messages.some(m=>m.text?.includes('أُلغي الامتحان')));
});

test('bot: teacher can edit a question and delete an untouched exam',async()=>{
  const teacher=(await db.getTeacherByTelegramId(80000));
  const exam=await studies.createExam(subject.id,ss,teacher.id,{examNumber:2,title:'موضوع أول',dateIso:'2030-01-01',hours:24});
  const question=await studies.addExamQuestion(exam.id,{type:'tf',prompt:'سؤال قديم',correct:'صح'});
  await send(80000,'',`ex_view:${exam.id}`);
  assert.ok(messages.some(m=>m.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data===`ex_edit_question:${exam.id}`)));
  await send(80000,'',`ex_edit_question:${exam.id}`);
  await send(80000,'',`ex_edit_question_pick:${question.id}`);
  await send(80000,'سؤال جديد واضح');
  await send(80000,'',`ex_edit_tfans:${question.id}:خطأ`);
  assert.equal((await studies.getQuestionById(question.id)).correct_answer,'خطأ');
  await send(80000,'',`ex_edit_title:${exam.id}`);await send(80000,'موضوع جديد');
  assert.equal((await studies.getExamById(exam.id)).title,'موضوع جديد');
  await send(80000,'',`ex_delete:${exam.id}`);await send(80000,'',`ex_delete_confirm:${exam.id}`);
  assert.equal(await studies.getExamById(exam.id),undefined);
});
test('bot: every role keeps a persistent reply keyboard that survives leaving the chat',async()=>{
  for(const [id,label] of [[42,'admin'],[80000,'teacher'],[90000,'student']]){
    await send(id,'/menu');
    const menu=messages.find(m=>m.method==='sendMessage'&&Array.isArray(m.reply_markup?.keyboard));
    assert.ok(menu,`${label} receives the main keyboard`);
    assert.equal(menu.reply_markup.is_persistent,true,`${label} keyboard must stay visible after the chat is reopened`);
    assert.equal(menu.reply_markup.resize_keyboard,true);
  }
});
test('bot: cleaning the chat never deletes the message that carries the reply keyboard',async()=>{
  const wrapped=Telegram.prototype.callApi,keyboardIds=[];
  Telegram.prototype.callApi=async function(method,payload){
    const result=await wrapped.call(this,method,payload);
    if(method==='sendMessage'&&Array.isArray(payload.reply_markup?.keyboard))keyboardIds.push(result.message_id);
    return result;
  };
  try{
    await send(42,'/menu');const current=keyboardIds.at(-1);assert.ok(current);
    // a main-menu button purges the bot's earlier messages; the keyboard carrier must survive
    await send(42,'➕ إضافة مرحلة دراسية');
    assert.ok(!messages.some(m=>m.method==='deleteMessage'&&Number(m.message_id)===current),'purge must not delete the keyboard message');
    await send(42,'❌ إلغاء العملية');
    assert.ok(!messages.some(m=>m.method==='deleteMessage'&&Number(m.message_id)===current));
    // a newer keyboard replaces the previous one only after the new one has been delivered
    await send(42,'/menu');const previous=keyboardIds.at(-1);
    await send(42,'/menu');
    const created=messages.findIndex(m=>m.method==='sendMessage'&&Array.isArray(m.reply_markup?.keyboard));
    const removed=messages.findIndex(m=>m.method==='deleteMessage'&&Number(m.message_id)===previous);
    assert.ok(created>=0&&removed>created,`old keyboard is removed after the new one is sent (send ${created}, delete ${removed})`);
    assert.ok(!messages.some(m=>m.method==='deleteMessage'&&Number(m.message_id)===keyboardIds.at(-1)),'the newest keyboard is kept');
  }finally{Telegram.prototype.callApi=wrapped;}
});
test('bot: a student menu is replaced send-first, so the chat never stays without buttons',async()=>{
  await send(90000,'↩️ رجوع');
  const before=(await db.pool.query("SELECT message_id FROM student_ui_messages WHERE student_id=$1 AND message_kind='menu'",[student.id])).rows.map(r=>Number(r.message_id));
  assert.equal(before.length,1);
  await send(90000,'↩️ رجوع');
  const created=messages.findIndex(m=>m.method==='sendMessage'&&Array.isArray(m.reply_markup?.keyboard));
  const removed=messages.findIndex(m=>m.method==='deleteMessage'&&Number(m.message_id)===before[0]);
  assert.ok(created>=0&&removed>created,`new menu first, old one deleted afterwards (send ${created}, delete ${removed})`);
  const after=(await db.pool.query("SELECT message_id FROM student_ui_messages WHERE student_id=$1 AND message_kind='menu'",[student.id])).rows.map(r=>Number(r.message_id));
  assert.equal(after.length,1);assert.notEqual(after[0],before[0]);
});

test('report evaluation opens one report, clears it from pending and shows it in archive',async()=>{
  const stage=await db.addStage('مرحلة تدفق تقييم التقرير'),ss=(await db.listStageSeasons(stage.id))[0].id;
  const subject=await db.addSubject(stage.id,'مادة تقييم التقرير','report_review');
  const st=await db.createStudent(1999901,'طالب اختبار تقييم تقرير',stage.id);
  await db.confirmOfficialStudent(st.id);
  await studies.setParticipationMode(st.id,subject.id,ss,'report');
  const [first,last]=(await db.pool.query(
    "INSERT INTO student_reports(student_id,subject_id,stage_season_id,file_kind,note,submitted_at) VALUES($1,$2,$3,'text','نص التقرير الأول','2026-10-01'),($1,$2,$3,'text','نص التقرير الأخير','2026-12-23') RETURNING id",
    [st.id,subject.id,ss])).rows;
  const item=id=>`sr_item:${id}:${st.id}:${subject.id}:${ss}`;
  const buttons=()=>messages.flatMap(m=>m.reply_markup?.inline_keyboard?.flat()||[]);
  await send(42,'',`sr_stu:${st.id}:${subject.id}:${ss}:0:0`);
  assert.deepEqual(buttons().filter(b=>b.callback_data?.startsWith('sr_item:')).map(b=>b.callback_data),[item(last.id),item(first.id)]);
  assert.ok(!messages.some(m=>m.text?.includes('نص التقرير الأخير')));
  await send(42,'',item(last.id));
  assert.ok(messages.some(m=>m.text?.includes('نص التقرير الأخير')));
  assert.ok(!messages.some(m=>m.text?.includes('نص التقرير الأول')));
  const rating=`sr_rate:${last.id}:${st.id}:${subject.id}:${ss}:good`;
  assert.ok(buttons().some(b=>b.callback_data===rating));
  await send(42,'',rating);
  assert.ok(messages.some(m=>m.text?.includes('بانتظار التقييم: 1')));
  assert.ok(buttons().some(b=>b.callback_data===item(first.id)));
  assert.ok(!buttons().some(b=>b.text?.startsWith('📄 عرض التقرير')&&b.callback_data===item(last.id)));
  await send(42,'',`sr_done:${st.id}:${subject.id}:${ss}:0:0`);
  assert.ok(buttons().some(b=>b.callback_data===item(last.id)&&b.text.includes('تم تقييمه')));
  assert.ok(!buttons().some(b=>b.callback_data===item(first.id)));
});
