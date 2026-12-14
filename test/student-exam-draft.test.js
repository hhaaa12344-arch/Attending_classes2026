'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
process.env.BOT_TOKEN='12345:OFFLINE_TEST_ONLY';process.env.DATABASE_URL='postgresql://localhost/attendance_test_unused';process.env.ADMIN_IDS='42';
const {Telegram}=require('telegraf'),original=Telegram.prototype.callApi;const sent=[];let seq=961000;
Telegram.prototype.callApi=async(method,p)=>{sent.push({method,...p});return {message_id:++seq,chat:{id:p.chat_id,type:'private'}};};
const {createStudentExamDraft,questionView,reviewView}=require('../studentExamDraft');
let db,studies,drafts,app;
test.before(async()=>{
  ({db,studies}=await require('./helpers.cjs').testDatabase());
  await require('../studentGuide').initStudentGuideSchema(db.pool);await require('../backups').initBackupSchema(db.pool);
  drafts=createStudentExamDraft(db.pool);app=require('../index');app.bot.botInfo={id:12345,is_bot:true,username:'TestBot',first_name:'test'};
});
test.after(async()=>{Telegram.prototype.callApi=original;await db.pool.end();});
async function fixture(){
  const stage=await db.addStage('مرحلة مراجعة '+(++seq)),ss=(await db.listStageSeasons(stage.id))[0].id;
  const sub=await db.addSubject(stage.id,'مادة مراجعة '+seq,'draft'+seq);
  const st=await db.createStudent(++seq,'طالب تعديل إجابات امتحان',stage.id);await db.confirmOfficialStudent(st.id);
  const other=await db.createStudent(++seq,'طالب آخر خارج المحاولة',stage.id);await db.confirmOfficialStudent(other.id);
  const exam=(await db.pool.query(`INSERT INTO exams(subject_id,stage_season_id,exam_number,title,opens_at,closes_at,available_hours,status)
    VALUES($1,$2,1,'امتحان مراجعة',now()-interval '1 hour',now()+interval '1 hour',2,'published') RETURNING *`,[sub.id,ss])).rows[0];
  const q1=(await db.pool.query(`INSERT INTO exam_questions(exam_id,position,question_type,prompt,correct_answer)
    VALUES($1,1,'tf','سؤال أول للمراجعة','صح') RETURNING *`,[exam.id])).rows[0];
  const q2=(await db.pool.query(`INSERT INTO exam_questions(exam_id,position,question_type,prompt,options,correct_answer)
    VALUES($1,2,'mcq','سؤال ثان للمراجعة','["ألف","باء"]','باء') RETURNING *`,[exam.id])).rows[0];
  const attempt=await studies.startOrResumeAttempt(exam.id,st.id);return {st,other,exam,qs:[q1,q2],attempt};
}
async function click(st,data){
  sent.length=0;const id=Number(st.telegram_id);
  await app.bot.handleUpdate({update_id:++seq,callback_query:{id:String(seq),from:{id,is_bot:false,first_name:'طالب'},data,
    message:{message_id:++seq,date:Math.floor(Date.now()/1000),chat:{id,type:'private'},text:'الامتحان'}}});
}
const buttons=()=>sent.flatMap(x=>x.reply_markup?.inline_keyboard?.flat()||[]);
test('editing a draft replaces only its answer, recalculates correctness and never submits or reveals keys',async()=>{
  const f=await fixture();await drafts.save(f.attempt.id,f.qs[0].id,'خطأ',f.st.id);
  await drafts.save(f.attempt.id,f.qs[0].id,'صح',f.st.id);
  const rows=(await db.pool.query('SELECT * FROM exam_answers WHERE attempt_id=$1',[f.attempt.id])).rows;
  assert.equal(rows.length,1);assert.equal(rows[0].answer,'صح');assert.equal(rows[0].is_correct,true);
  const d=await drafts.get(f.attempt.id,f.st.id);assert.equal(d.answered,1);assert.equal(d.attempt.submitted_at,null);
  assert.ok(d.questions.every(q=>!('correct_answer' in q)&&!('is_correct' in q)));
  const view=questionView(d,f.qs[0].id,x=>x);assert.match(view.text,/إجابتك المحفوظة: صح/);
  assert.ok(view.rows.flat().some(b=>b.callback_data===`stex_go:${f.attempt.id}:${f.qs[1].id}`));
  await assert.rejects(drafts.save(f.attempt.id,f.qs[0].id,'ربما',f.st.id));
  assert.equal((await drafts.get(f.attempt.id,f.st.id)).questions[0].answer,'صح');
});
test('incomplete attempts cannot submit; answering the last question remains a draft until explicit submission',async()=>{
  const f=await fixture();await drafts.save(f.attempt.id,f.qs[0].id,'صح',f.st.id);
  await assert.rejects(drafts.submit(f.attempt.id,f.st.id),{code:'INCOMPLETE'});
  assert.ok(!reviewView(await drafts.get(f.attempt.id,f.st.id)).rows.flat().some(b=>b.callback_data.startsWith('stex_submit:')));
  await drafts.save(f.attempt.id,f.qs[1].id,'ألف',f.st.id);
  assert.equal((await studies.getAttemptById(f.attempt.id)).submitted_at,null);
  await drafts.save(f.attempt.id,f.qs[1].id,'باء',f.st.id);
  const result=await drafts.submit(f.attempt.id,f.st.id);assert.equal(Number(result.score),5);assert.equal(Number(result.correct_count),2);
  const again=await drafts.submit(f.attempt.id,f.st.id);assert.deepEqual(again.submitted_at,result.submitted_at);
  await assert.rejects(drafts.save(f.attempt.id,f.qs[1].id,'ألف',f.st.id),{code:'EXAM_CLOSED'});
});
test('another account cannot read, modify, navigate or submit a student attempt',async()=>{
  const f=await fixture();await assert.rejects(drafts.get(f.attempt.id,f.other.id),{code:'FORBIDDEN'});
  await assert.rejects(drafts.save(f.attempt.id,f.qs[0].id,'صح',f.other.id));
  await assert.rejects(drafts.submit(f.attempt.id,f.other.id),{code:'FORBIDDEN'});
  await click(f.other,`stex_go:${f.attempt.id}:${f.qs[0].id}`);assert.ok(sent.some(x=>x.text==='غير مصرح.'));
  assert.equal((await db.pool.query('SELECT * FROM exam_answers WHERE attempt_id=$1',[f.attempt.id])).rows.length,0);
});
test('editing respects original and individual exam deadlines; expired attempts are never reopened by navigation',async()=>{
  const f=await fixture();await drafts.save(f.attempt.id,f.qs[0].id,'صح',f.st.id);
  await db.pool.query("UPDATE exams SET closes_at=now()-interval '1 second' WHERE id=$1",[f.exam.id]);
  await assert.rejects(drafts.save(f.attempt.id,f.qs[0].id,'خطأ',f.st.id),{code:'EXAM_CLOSED'});
  await db.pool.query(`INSERT INTO exam_student_windows(exam_id,student_id,opens_at,closes_at,created_by)
    VALUES($1,$2,now()-interval '1 minute',now()+interval '5 minutes',42)`,[f.exam.id,f.st.id]);
  await drafts.save(f.attempt.id,f.qs[0].id,'خطأ',f.st.id);
  await db.pool.query("UPDATE exam_student_windows SET closes_at=now()-interval '1 second' WHERE exam_id=$1",[f.exam.id]);
  await click(f.st,`stex_go:${f.attempt.id}:${f.qs[0].id}`);
  assert.ok(sent.some(x=>x.text?.includes('انتهت مهلة الامتحان')));
  assert.ok((await studies.getAttemptById(f.attempt.id)).submitted_at);
  assert.equal((await db.pool.query('SELECT answer FROM exam_answers WHERE attempt_id=$1',[f.attempt.id])).rows[0].answer,'خطأ');
});
test('Telegram flow returns to previous questions, shows selected answers, resumes and requires final confirmation',async()=>{
  const f=await fixture();await click(f.st,`stex_start:${f.exam.id}`);assert.ok(sent.some(x=>x.text?.includes('السؤال 1')));
  await click(f.st,`stex_ans:${f.attempt.id}:${f.qs[0].id}:1`);
  assert.ok(sent.some(x=>x.text?.includes('السؤال 2')));assert.ok(buttons().some(b=>b.text.includes('السابق')));
  await click(f.st,`stex_go:${f.attempt.id}:${f.qs[0].id}`);assert.ok(sent.some(x=>x.text?.includes('إجابتك المحفوظة: خطأ')));
  await click(f.st,`stex_ans:${f.attempt.id}:${f.qs[0].id}:0`);
  await click(f.st,`stex_ans:${f.attempt.id}:${f.qs[1].id}:1`);
  assert.equal((await studies.getAttemptById(f.attempt.id)).submitted_at,null);
  assert.ok(sent.some(x=>x.text?.includes('لم يُسلَّم الامتحان بعد')));
  assert.ok(buttons().some(b=>b.callback_data===`stex_submit:${f.attempt.id}`));
  await click(f.st,`stex_start:${f.exam.id}`);assert.ok(sent.some(x=>x.text?.includes('مراجعة إجابات')));
  await click(f.st,`stex_submit:${f.attempt.id}`);assert.ok(buttons().some(b=>b.callback_data===`stex_confirm:${f.attempt.id}`));
  assert.equal((await studies.getAttemptById(f.attempt.id)).submitted_at,null);
  await click(f.st,`stex_check:${f.attempt.id}`);assert.ok(buttons().some(b=>b.callback_data.includes('stex_go:')));
  await click(f.st,`stex_confirm:${f.attempt.id}`);assert.equal(Number((await studies.getAttemptById(f.attempt.id)).score),5);
  await click(f.st,`stex_ans:${f.attempt.id}:${f.qs[0].id}:1`);
  assert.equal((await db.pool.query('SELECT answer FROM exam_answers WHERE attempt_id=$1 AND question_id=$2',[f.attempt.id,f.qs[0].id])).rows[0].answer,'صح');
});
test('simultaneous save and final submit preserve a score consistent with the persisted answers',async()=>{
  const f=await fixture();for(const q of f.qs)await drafts.save(f.attempt.id,q.id,q.correct_answer,f.st.id);
  await Promise.allSettled([drafts.submit(f.attempt.id,f.st.id),drafts.save(f.attempt.id,f.qs[0].id,'خطأ',f.st.id)]);
  const a=await studies.getAttemptById(f.attempt.id),rows=(await db.pool.query('SELECT is_correct FROM exam_answers WHERE attempt_id=$1',[a.id])).rows;
  assert.ok(a.submitted_at);assert.equal(Number(a.score),rows.filter(x=>x.is_correct).length/2*5);
});
test('a valid long question and options remain complete within Telegram message limits',async()=>{
  const f=await fixture(),options=Array.from({length:6},(_,i)=>String(i)+'خ'.repeat(299));
  await db.pool.query("UPDATE exam_questions SET question_type='mcq',prompt=$2,options=$3::jsonb,correct_answer=$4 WHERE id=$1",[f.qs[0].id,'ن'.repeat(3000),JSON.stringify(options),options[0]]);
  await click(f.st,`stex_go:${f.attempt.id}:${f.qs[0].id}`);
  const messages=sent.filter(x=>x.method==='sendMessage'||x.method==='editMessageText');
  assert.ok(messages.length>1);assert.ok(messages.every(x=>x.text.length<=3900));
  assert.ok(messages.map(x=>x.text).join('').includes('ن'.repeat(3000)));
  for(const option of options)assert.ok(messages.map(x=>x.text).join('').includes(option));
  assert.ok(messages.at(-1).reply_markup.inline_keyboard.flat().some(x=>x.callback_data.startsWith('stex_ans:')));
});
test('deadline sweep submits only review-mode attempts, respects future extensions and leaves legacy history untouched',async()=>{
  const f=await fixture(),legacy=await fixture();await drafts.save(f.attempt.id,f.qs[0].id,'صح',f.st.id);
  await db.pool.query("UPDATE exams SET closes_at=now()-interval '1 minute' WHERE id=ANY($1::int[])",[[f.exam.id,legacy.exam.id]]);
  await db.pool.query(`INSERT INTO exam_student_windows(exam_id,student_id,opens_at,closes_at,created_by)
    VALUES($1,$2,now()+interval '1 hour',now()+interval '2 hours',42)`,[f.exam.id,f.st.id]);
  assert.equal(await drafts.finalizeExpired(),0);assert.equal((await studies.getAttemptById(f.attempt.id)).submitted_at,null);
  await db.pool.query('DELETE FROM exam_student_windows WHERE exam_id=$1',[f.exam.id]);
  assert.equal(await drafts.finalizeExpired(),1);assert.ok((await studies.getAttemptById(f.attempt.id)).submitted_at);
  assert.equal(Number((await studies.getAttemptById(f.attempt.id)).score),2.5);
  assert.equal((await studies.getAttemptById(legacy.attempt.id)).submitted_at,null);
  assert.equal(await drafts.finalizeExpired(),0);
});
test('after the sweep a previous button shows the saved answer count and Baghdad submission time',async()=>{
  const f=await fixture();await drafts.save(f.attempt.id,f.qs[0].id,'صح',f.st.id);
  const d=await drafts.get(f.attempt.id,f.st.id);
  assert.match(reviewView(d).text,/الإغلاق بتوقيت بغداد/);
  assert.match(questionView(d,f.qs[1].id,x=>x).text,/الإغلاق بتوقيت بغداد/);
  await db.pool.query("UPDATE exams SET closes_at=now()-interval '1 minute' WHERE id=$1",[f.exam.id]);
  await drafts.finalizeExpired();
  const [detail]=await studies.getExamResults(f.exam.id);
  assert.equal(detail.answered,1);assert.equal(detail.at_deadline,true);
  const saved=await studies.getAttemptById(f.attempt.id);
  await click(f.st,`stex_check:${f.attempt.id}`);
  const result=sent.find(x=>x.text?.includes('وقت تسجيل التسليم'));
  assert.ok(result);assert.match(result.text,/انتهت مهلة الامتحان/);assert.match(result.text,/الإجابات المحفوظة: 1 من 2/);
  assert.ok(result.text.includes(saved.submitted_at.toLocaleString('ar-IQ',{timeZone:'Asia/Baghdad',hour12:false})));
});
test('the immediate profile button opens the first question only for the selected student',async()=>{
  const f=await fixture();
  await db.pool.query("UPDATE exams SET closes_at=now()-interval '1 minute' WHERE id=$1",[f.exam.id]);
  await require('../adminOverrides').createAdminOverrides(db.pool).reopenExam(f.exam.id,
    {subjectId:f.exam.subject_id,minutes:60,opensAt:null},42,f.other.id);
  const [notice]=(await db.pool.query("SELECT payload FROM notification_outbox WHERE chat_id=$1 AND dedupe_key LIKE 'exam-window-start:%'",[f.other.telegram_id])).rows;
  const action=notice.payload[1].reply_markup.inline_keyboard[0][0].callback_data;
  await click(f.other,action);
  assert.ok(sent.some(x=>x.text?.includes('سؤال أول للمراجعة')));
  assert.ok(buttons().some(b=>b.callback_data?.startsWith('stex_ans:')));
  await click(f.st,action);
  assert.ok(sent.some(x=>x.text?.includes('مغلق')));
});
