'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHmac}=require('node:crypto');
const {testDatabase}=require('./helpers.cjs');
const {createAdminOverrides,windowDates}=require('../adminOverrides');
const {examWindowSql}=require('../examAccess');
let db,studies,ops,serial=0,server,base,token;
test.before(async()=>{
  ({db,studies}=await testDatabase());ops=createAdminOverrides(db.pool);
  server=require('../adminServer').createAdminServer({db,studies,
    adminData:require('../adminData').createAdminData(db,studies),scheduler:{},botToken:'123:test',adminIds:[42],origin:'https://test.example'});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));base='http://127.0.0.1:'+server.address().port;
  const p=new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)),user:JSON.stringify({id:42,first_name:'Test'})});
  const secret=createHmac('sha256','WebAppData').update('123:test').digest();
  p.set('hash',createHmac('sha256',secret).update([...p].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>`${k}=${v}`).join('\n')).digest('hex'));
  const r=await fetch(base+'/api/admin/auth',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({initData:p.toString()})});
  token=(await r.json()).token;assert.ok(token);
});
test.after(async()=>{if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}if(db)await db.pool.end();});
async function fixture(){
  const n=++serial,stage=await db.addStage('مرحلة اختبار الاستثناءات '+n);
  const subject=await db.addSubject(stage.id,'العقائد '+n,'عقائد'+n),target=await db.addSubject(stage.id,'الفقه '+n,'فقه'+n);
  const ss=(await db.listStageSeasons(stage.id))[0].id;
  const students=[];for(let i=0;i<3;i++)students.push(await db.createStudent(700000+n*10+i,'طالب اختبار '+n+' رقم '+i,stage.id));
  await db.pool.query("UPDATE enrollments SET started_at=now()-interval '10 days' WHERE stage_season_id=$1",[ss]);
  const lesson=await db.activateLesson(subject.id,24,'channel_schedule','https://t.me/test/12',-90000-n,12);
  await db.pool.query("UPDATE lessons SET activated_at=now()-interval '3 days',active_until=now()-interval '2 days' WHERE id=$1",[lesson.id]);
  return {stage,ss,subject,target,students,lesson:await db.getLessonById(lesson.id)};
}
async function examFixture(){
  const f=await fixture();
  const exam=(await db.pool.query(`INSERT INTO exams(subject_id,stage_season_id,exam_number,title,opens_at,closes_at,available_hours,status)
    VALUES($1,$2,1,'امتحان التجربة',now()-interval '3 days',now()-interval '2 days',24,'published') RETURNING *`,[f.subject.id,f.ss])).rows[0];
  const qs=[];for(let i=1;i<=2;i++)qs.push((await db.pool.query(`INSERT INTO exam_questions(exam_id,position,question_type,prompt,correct_answer)
    VALUES($1,$2,'tf','سؤال','صح') RETURNING *`,[exam.id,i])).rows[0]);
  return {...f,exam,qs};
}
const futureWindow=f=>({studentId:f.students[0].id,subjectId:f.subject.id,opensAt:new Date(Date.now()-60000).toISOString(),closesAt:new Date(Date.now()+3600000).toISOString(),note:'فرصة إدارية'});
async function request(path,body,method='POST',authorized=true){
  const r=await fetch(base+'/api/admin'+path,{method,headers:{'Content-Type':'application/json',...(authorized?{Authorization:'Bearer '+token}:{})},...(method==='GET'?{}:{body:JSON.stringify(body)})});
  return {status:r.status,data:await r.json()};
}
test('subject correction preserves every attendance row, source and original lesson times; reports follow the new subject',async()=>{
  const f=await fixture();
  await db.pool.query("INSERT INTO attendance(student_id,lesson_id,marking_kind) VALUES($1,$3,'admin_late'),($2,$3,'admin_late')",[f.students[0].id,f.students[1].id,f.lesson.id]);
  const before=(await db.pool.query('SELECT * FROM attendance WHERE lesson_id=$1 ORDER BY id',[f.lesson.id])).rows;
  await ops.correctSubject(f.lesson.id,{subjectId:f.target.id,expectedSubjectId:f.subject.id},42);
  assert.deepEqual((await db.pool.query('SELECT * FROM attendance WHERE lesson_id=$1 ORDER BY id',[f.lesson.id])).rows,before);
  const after=await db.getLessonById(f.lesson.id);
  for(const key of ['id','activated_at','active_until','stage_season_id','source_type','source_url','source_chat_id','source_message_id'])assert.deepEqual(after[key],f.lesson[key],key);
  assert.equal(after.subject_id,f.target.id);
  const data=await require('../lessonAttendance').createLessonAttendance(db.pool).matrix({stageId:f.stage.id});
  assert.equal(data.rows[0].attendance.find(x=>x.subject_id===f.target.id).attended,1);
  assert.equal(data.rows[0].attendance.find(x=>x.subject_id===f.subject.id).attended,0);
  const audit=(await db.pool.query("SELECT * FROM admin_audit_log WHERE entity_id=$1 AND action='correct_lesson_subject'",[f.lesson.id])).rows[0];
  assert.equal(audit.before_data.subject_id,f.subject.id);assert.equal(audit.after_data.subject_name,f.target.name);assert.equal(Number(audit.actor_id),42);assert.ok(audit.created_at);
  await assert.rejects(ops.correctSubject(f.lesson.id,{subjectId:f.subject.id,expectedSubjectId:f.subject.id},42),{code:'CONFLICT'});
});
test('correction rejects another stage and an archived season without touching attendance',async()=>{
  const f=await fixture(),other=await fixture();
  await assert.rejects(ops.correctSubject(f.lesson.id,{subjectId:other.subject.id,expectedSubjectId:f.subject.id},42));
  await db.pool.query('UPDATE stage_seasons SET is_active=false WHERE id=$1',[f.ss]);
  await assert.rejects(ops.correctSubject(f.lesson.id,{subjectId:f.target.id,expectedSubjectId:f.subject.id},42),{code:'ARCHIVED'});
  assert.equal((await db.getLessonById(f.lesson.id)).subject_id,f.subject.id);
});
test('late attendance supports one or many students, preserves existing records and times, and is idempotent',async()=>{
  const f=await fixture();
  const single=await ops.lateAttendance(f.lesson.id,{subjectId:f.subject.id,studentIds:[f.students[0].id],note:'عذر'},42);assert.equal(single.added,1);
  const saved=(await db.pool.query('SELECT * FROM attendance WHERE lesson_id=$1',[f.lesson.id])).rows[0];
  const body={subjectId:f.subject.id,studentIds:[f.students[0].id,f.students[1].id,f.students[1].id,f.students[2].id]};
  const results=await Promise.all([ops.lateAttendance(f.lesson.id,body,42),ops.lateAttendance(f.lesson.id,body,42)]);
  assert.equal(results.reduce((n,r)=>n+r.added,0),2);
  assert.deepEqual((await db.pool.query('SELECT * FROM attendance WHERE id=$1',[saved.id])).rows[0],saved);
  const rows=(await db.pool.query('SELECT * FROM attendance WHERE lesson_id=$1',[f.lesson.id])).rows;
  assert.equal(rows.length,3);assert.ok(rows.every(r=>r.marking_kind==='admin_late'&&Number(r.marked_by)===42&&r.listened_at>f.lesson.active_until));
  const after=await db.getLessonById(f.lesson.id);assert.deepEqual(after.activated_at,f.lesson.activated_at);assert.deepEqual(after.active_until,f.lesson.active_until);
  const md=await Array.fromAsync(require('../adminData').createAdminData(db,studies).attendanceMarkdown(f.ss,'lessons'));
  assert.match(md.join(''),/حضور إداري متأخر/);
});
test('late attendance rejects empty, oversized, foreign, inactive and stale-subject batches atomically',async()=>{
  const f=await fixture(),other=await fixture();
  for(const studentIds of [[],Array(501).fill(f.students[0].id),[f.students[0].id,other.students[0].id]])
    await assert.rejects(ops.lateAttendance(f.lesson.id,{subjectId:f.subject.id,studentIds},42));
  await db.pool.query('UPDATE students SET is_active=false WHERE id=$1',[f.students[1].id]);
  await assert.rejects(ops.lateAttendance(f.lesson.id,{subjectId:f.subject.id,studentIds:[f.students[0].id,f.students[1].id]},42));
  await assert.rejects(ops.lateAttendance(f.lesson.id,{subjectId:f.target.id,studentIds:[f.students[0].id]},42),{code:'CONFLICT'});
  assert.equal((await db.pool.query('SELECT * FROM attendance WHERE lesson_id=$1',[f.lesson.id])).rowCount,0);
  const open=await db.activateLesson(f.subject.id);
  await assert.rejects(ops.lateAttendance(open.id,{subjectId:f.subject.id,studentIds:[f.students[0].id]},42),{code:'NOT_EXPIRED'});
});
test('late attendance corrects a stored absence day and streak; future processing also counts administrative attendance',async()=>{
  const f=await fixture();
  await db.pool.query("UPDATE absence_monitoring_config SET started_at=now()-interval '20 days' WHERE id=1");
  await db.processCompletedAttendanceDays('Asia/Baghdad');
  const before=(await db.pool.query('SELECT * FROM student_attendance_days WHERE student_id=$1 AND stage_season_id=$2',[f.students[0].id,f.ss])).rows[0];
  assert.ok(before.is_full_absence);
  await ops.lateAttendance(f.lesson.id,{subjectId:f.subject.id,studentIds:[f.students[0].id]},42);
  const after=(await db.pool.query('SELECT * FROM student_attendance_days WHERE id=$1',[before.id])).rows[0];
  assert.equal(after.is_full_absence,false);assert.equal(after.absence_streak,0);assert.equal(after.attended_on_time_count,1);
  const g=await fixture();await ops.lateAttendance(g.lesson.id,{subjectId:g.subject.id,studentIds:[g.students[0].id]},42);
  await db.processCompletedAttendanceDays('Asia/Baghdad');
  const row=(await db.pool.query('SELECT * FROM student_attendance_days WHERE student_id=$1 AND stage_season_id=$2',[g.students[0].id,g.ss])).rows[0];
  assert.equal(row.is_full_absence,false);
});
test('removing one lesson attendance keeps other lessons and recalculates saved absence',async()=>{
  const f=await fixture();
  await db.pool.query("UPDATE absence_monitoring_config SET started_at=now()-interval '20 days' WHERE id=1");
  await db.pool.query('INSERT INTO attendance(student_id,lesson_id) VALUES($1,$2),($3,$2)',
    [f.students[0].id,f.lesson.id,f.students[1].id]);
  await db.processCompletedAttendanceDays('Asia/Baghdad');
  const listed=await ops.lessonAttendance(f.lesson.id);
  assert.equal(listed.total,2);
  const hidden=await request(`/lessons/${f.lesson.id}/attendance`,null,'GET',false);
  assert.equal(hidden.status,401);
  const removed=await request(`/lessons/${f.lesson.id}/attendance/${f.students[0].id}/remove`,{});
  assert.equal(removed.status,200);
  assert.equal((await ops.lessonAttendance(f.lesson.id)).total,1);
  assert.equal((await db.pool.query('SELECT 1 FROM attendance WHERE lesson_id=$1 AND student_id=$2',[f.lesson.id,f.students[1].id])).rowCount,1);
  const day=(await db.pool.query('SELECT * FROM student_attendance_days WHERE student_id=$1 AND stage_season_id=$2',[f.students[0].id,f.ss])).rows[0];
  assert.equal(day.attended_on_time_count,0);assert.equal(day.is_full_absence,true);assert.equal(day.absence_streak,1);
  assert.equal((await request(`/lessons/${f.lesson.id}/attendance/${f.students[0].id}/remove`,{})).status,404);
  const audit=(await db.pool.query("SELECT * FROM admin_audit_log WHERE action='remove_lesson_attendance' AND entity_id=$1",[f.lesson.id])).rows[0];
  assert.equal(audit.before_data.student_id,f.students[0].id);
});
test('exam window belongs only to the selected student: listing, starting and answers honor it',async()=>{
  const f=await examFixture(),body=futureWindow(f);
  await assert.rejects(studies.startOrResumeAttempt(f.exam.id,f.students[0].id),{code:'EXAM_CLOSED'});
  const saved=await ops.reopenExam(f.exam.id,body,42);assert.equal(saved.note,body.note);
  assert.ok((await studies.getOpenExamsForStudent(f.students[0].id)).some(e=>e.id===f.exam.id));
  assert.ok(!(await studies.getOpenExamsForStudent(f.students[1].id)).some(e=>e.id===f.exam.id));
  await assert.rejects(studies.startOrResumeAttempt(f.exam.id,f.students[1].id),{code:'EXAM_CLOSED'});
  const a=await studies.startOrResumeAttempt(f.exam.id,f.students[0].id);
  assert.ok(await studies.submitAnswer(a.id,f.qs[0].id,'صح'));
  assert.equal((await studies.startOrResumeAttempt(f.exam.id,f.students[0].id)).id,a.id);
  const exam=await studies.getExamById(f.exam.id);assert.deepEqual(exam.closes_at,f.exam.closes_at);assert.deepEqual(exam.opens_at,f.exam.opens_at);
  await db.pool.query("UPDATE exam_student_windows SET opens_at=now()-interval '1 hour',closes_at=now()-interval '1 second' WHERE exam_id=$1",[f.exam.id]);
  await assert.rejects(studies.submitAnswer(a.id,f.qs[1].id,'صح'),{code:'EXAM_CLOSED'});
});
test('incomplete submitted attempt resumes without losing answers; completed attempt cannot be retaken',async()=>{
  const f=await examFixture();await ops.reopenExam(f.exam.id,futureWindow(f),42);
  const a=await studies.startOrResumeAttempt(f.exam.id,f.students[0].id);await studies.submitAnswer(a.id,f.qs[0].id,'صح');await studies.finalizeAttempt(a.id);
  await ops.reopenExam(f.exam.id,futureWindow(f),42);
  const resumed=await studies.startOrResumeAttempt(f.exam.id,f.students[0].id);assert.equal(resumed.id,a.id);assert.deepEqual(resumed.started_at,a.started_at);
  assert.equal((await studies.getNextUnansweredQuestion(a.id)).id,f.qs[1].id);
  await studies.submitAnswer(a.id,f.qs[1].id,'صح');const done=await studies.finalizeAttempt(a.id);assert.equal(Number(done.score),5);
  await assert.rejects(ops.reopenExam(f.exam.id,futureWindow(f),42),{code:'ALREADY_SUBMITTED'});
  assert.deepEqual((await studies.getAttemptById(a.id)).submitted_at,done.submitted_at);
});
test('exact start is allowed, exact end and pre-start are denied using the database clock',async()=>{
  const f=await examFixture();await ops.reopenExam(f.exam.id,futureWindow(f),42);
  const c=await db.pool.connect();try{
    await c.query('BEGIN');
    for(const [start,end,allowed] of [["now()","now()+interval '1 hour'",true],["now()+interval '1 second'","now()+interval '1 hour'",false],["now()-interval '1 hour'","now()",false]]){
      await c.query(`UPDATE exam_student_windows SET opens_at=${start},closes_at=${end} WHERE exam_id=$1`,[f.exam.id]);
      const result=await c.query(`SELECT ${examWindowSql('e','$2')} AS allowed FROM exams e WHERE id=$1`,[f.exam.id,f.students[0].id]);
      assert.equal(result.rows[0].allowed,allowed);
    }
    await c.query('ROLLBACK');
  }finally{c.release();}
});
test('future window prevents premature timeout finalization and is not available until its start',async()=>{
  const f=await examFixture();await ops.reopenExam(f.exam.id,futureWindow(f),42);
  const a=await studies.startOrResumeAttempt(f.exam.id,f.students[0].id);
  await ops.reopenExam(f.exam.id,{...futureWindow(f),opensAt:new Date(Date.now()+600000).toISOString()},42);
  assert.equal(await studies.isExamAvailable(f.exam.id,f.students[0].id),false);
  assert.equal(await studies.finalizeAttempt(a.id,{onlyIfClosed:true}),null);
  assert.equal((await studies.getAttemptById(a.id)).submitted_at,null);
});
test('window validation rejects invalid dates, reversed intervals, missing timezones and past ends',async()=>{
  for(const body of [{opensAt:'2026-02-30T10:00:00Z',closesAt:'2026-03-01T10:00:00Z'},
    {opensAt:'2026-09-23T10:00',closesAt:'2026-09-23T11:00'},
    {opensAt:'2026-09-23T12:00:00Z',closesAt:'2026-09-23T11:00:00Z'}])assert.throws(()=>windowDates(body));
  const f=await examFixture(),g=await fixture();
  await assert.rejects(ops.reopenExam(f.exam.id,{...futureWindow(f),closesAt:new Date(Date.now()-1000).toISOString()},42));
  await assert.rejects(ops.reopenExam(f.exam.id,{...futureWindow(f),studentId:g.students[0].id},42),{code:'NOT_ENROLLED'});
  await assert.rejects(ops.reopenExam(f.exam.id,{...futureWindow(f),subjectId:f.target.id},42));
  await db.pool.query("UPDATE exams SET status='draft' WHERE id=$1",[f.exam.id]);
  await assert.rejects(ops.reopenExam(f.exam.id,futureWindow(f),42));
  assert.equal((await db.pool.query('SELECT * FROM exam_student_windows WHERE exam_id=$1',[f.exam.id])).rowCount,0);
});
test('repeatable additive migrations retain windows and late attendance',async()=>{
  const f=await examFixture();const w=await ops.reopenExam(f.exam.id,futureWindow(f),42);
  await ops.lateAttendance(f.lesson.id,{subjectId:f.subject.id,studentIds:[f.students[0].id]},42);
  await db.initSchema();await studies.initStudiesSchema();await require('../integrity').initIntegritySchema(db.pool);
  await require('../integrity').initIntegritySchema(db.pool);
  assert.deepEqual((await db.pool.query('SELECT * FROM exam_student_windows WHERE exam_id=$1',[f.exam.id])).rows[0],w);
  assert.equal((await db.pool.query('SELECT marking_kind FROM attendance WHERE lesson_id=$1',[f.lesson.id])).rows[0].marking_kind,'admin_late');
  await assert.rejects(db.pool.query('UPDATE exam_student_windows SET closes_at=opens_at WHERE exam_id=$1',[f.exam.id]),{code:'23514'});
});
test('audit failure rolls back correction, attendance and reopening completely',async()=>{
  const f=await examFixture();
  const broken=createAdminOverrides({connect:async()=>{const c=await db.pool.connect();return {release:()=>c.release(),query:(sql,args)=>{
    if(sql.startsWith('INSERT INTO admin_audit_log'))throw Error('audit unavailable');return c.query(sql,args);
  }};}});
  await assert.rejects(broken.correctSubject(f.lesson.id,{subjectId:f.target.id,expectedSubjectId:f.subject.id},42),/audit unavailable/);
  await assert.rejects(broken.lateAttendance(f.lesson.id,{subjectId:f.subject.id,studentIds:[f.students[0].id]},42),/audit unavailable/);
  await assert.rejects(broken.reopenExam(f.exam.id,futureWindow(f),42),/audit unavailable/);
  await assert.rejects(broken.reopenExam(f.exam.id,{subjectId:f.subject.id,minutes:30,opensAt:null},42,f.students[0].id),/audit unavailable/);
  assert.equal((await db.pool.query('SELECT 1 FROM notification_outbox WHERE chat_id=$1',[f.students[0].telegram_id])).rowCount,0);
  assert.equal((await db.getLessonById(f.lesson.id)).subject_id,f.subject.id);
  assert.equal((await db.pool.query('SELECT * FROM attendance WHERE lesson_id=$1',[f.lesson.id])).rowCount,0);
  assert.equal((await db.pool.query('SELECT * FROM exam_student_windows WHERE exam_id=$1',[f.exam.id])).rowCount,0);
});
test('HTTP authorization, correction, selected attendance and individual windows persist and are visible',async()=>{
  const f=await examFixture();
  for(const [path,body,method] of [[`/lessons/${f.lesson.id}/subject`,{subjectId:f.target.id,expectedSubjectId:f.subject.id},'PATCH'],
    [`/lessons/${f.lesson.id}/late-attendance`,{subjectId:f.subject.id,studentIds:[f.students[0].id]},'POST'],
    [`/exams/${f.exam.id}/student-window`,futureWindow(f),'POST']])assert.equal((await request(path,body,method,false)).status,401);
  const options=await request(`/lessons/${f.lesson.id}/admin-options`,null,'GET');assert.equal(options.status,200);assert.equal(options.data.rows.length,3);
  assert.equal((await request(`/lessons/${f.lesson.id}/subject`,{subjectId:f.target.id,expectedSubjectId:f.subject.id},'PATCH')).status,200);
  assert.equal((await request(`/lessons/${f.lesson.id}/late-attendance`,{subjectId:f.target.id,studentIds:[f.students[0].id]})).data.added,1);
  assert.equal((await request(`/exams/${f.exam.id}/student-window`,futureWindow(f))).status,200);
  const detail=await request(`/exams/${f.exam.id}`,null,'GET');assert.equal(detail.data.studentWindows.length,1);assert.equal(detail.data.studentWindows[0].student_id,f.students[0].id);
});

test('expired permission cannot be used after transfer, archival or before original exam expiry',async()=>{
  const f=await examFixture();await ops.reopenExam(f.exam.id,futureWindow(f),42);
  const a=await studies.startOrResumeAttempt(f.exam.id,f.students[0].id);
  await db.pool.query("UPDATE enrollments SET status='archived' WHERE student_id=$1 AND stage_season_id=$2",[f.students[0].id,f.ss]);
  assert.equal(await studies.isExamAvailable(f.exam.id,f.students[0].id),false);
  assert.equal((await studies.getOpenExamsForStudent(f.students[0].id)).length,0);
  await assert.rejects(studies.startOrResumeAttempt(f.exam.id,f.students[0].id),{code:'NOT_ENROLLED'});
  await assert.rejects(studies.submitAnswer(a.id,f.qs[0].id,'صح'),{code:'EXAM_CLOSED'});
  await db.pool.query('UPDATE stage_seasons SET is_active=false WHERE id=$1',[f.ss]);
  await assert.rejects(ops.reopenExam(f.exam.id,{...futureWindow(f),studentId:f.students[1].id},42),{code:'ARCHIVED'});
  const g=await examFixture();await db.pool.query("UPDATE exams SET closes_at=now()+interval '1 hour' WHERE id=$1",[g.exam.id]);
  await assert.rejects(ops.reopenExam(g.exam.id,futureWindow(g),42),{code:'INVALID_WINDOW'});
});
test('attendance closes at the boundary; student records remain unchanged and expired admin marking is accepted',async()=>{
  const f=await fixture();
  await db.pool.query('UPDATE lessons SET active_until=now() WHERE id=$1',[f.lesson.id]);
  assert.equal(await db.markAttendance(f.students[0].id,f.lesson.id),undefined);
  assert.equal((await ops.lateAttendance(f.lesson.id,{subjectId:f.subject.id,studentIds:[f.students[0].id]},42)).added,1);
});

test('reopening an exam for one student announces the future opening time to that student only',async()=>{
  const f=await examFixture();
  const opensAt=new Date(Date.now()+2*3600000).toISOString(),closesAt=new Date(Date.now()+26*3600000).toISOString();
  const body={studentId:f.students[0].id,subjectId:f.subject.id,opensAt,closesAt,note:'موعد لاحق'};
  await ops.reopenExam(f.exam.id,body,42);
  const rows=(await db.pool.query("SELECT chat_id,payload FROM notification_outbox WHERE dedupe_key LIKE $1",[`exam-reopen-student:${f.exam.id}:%`])).rows;
  assert.equal(rows.length,1);assert.equal(String(rows[0].chat_id),String(f.students[0].telegram_id));
  const text=rows[0].payload[0];assert.match(text,/أُعيد فتح الامتحان/);assert.match(text,/سيُفتح لك يوم/);assert.match(text,/بغداد/);assert.match(text,/سيصلك زر أداء الامتحان/);
  // the same window again does not duplicate the notice
  await ops.reopenExam(f.exam.id,body,42);
  assert.equal((await db.pool.query("SELECT 1 FROM notification_outbox WHERE dedupe_key LIKE $1",[`exam-reopen-student:${f.exam.id}:%`])).rowCount,1);
  // a window that starts now needs no advance notice: the regular "opened for you" notice carries the button
  const g=await examFixture();
  await ops.reopenExam(g.exam.id,futureWindow(g),42);
  assert.equal((await db.pool.query("SELECT 1 FROM notification_outbox WHERE dedupe_key LIKE $1",[`exam-reopen-student:${g.exam.id}:%`])).rowCount,0);
});
test('profile lists published exams only and grants a single timed window to the selected student',async()=>{
  const f=await examFixture(),student=f.students[0],root=`/students/${student.id}/exams`,route=root+'/'+f.exam.id+'/window';
  const params={studentId:f.students[1].id,subjectId:f.subject.id,minutes:45,opensAt:null};
  await db.pool.query(`INSERT INTO exams(subject_id,stage_season_id,exam_number,opens_at,closes_at,available_hours,status)
    VALUES($1,$2,2,now(),now()+interval '1 hour',1,'draft'),($1,$2,3,now(),now()+interval '1 hour',1,'cancelled')`,[f.subject.id,f.ss]);
  for(const [path,method] of [[root,'GET'],[route,'POST']])assert.equal((await request(path,params,method,false)).status,401);
  const list=await request(root,null,'GET');assert.equal(list.status,200);assert.equal(list.data.length,1);
  assert.equal(list.data[0].state,'eligible');assert.equal(list.data[0].total,2);assert.equal(list.data[0].answered,0);
  for(const minutes of [0,0.5,-1,43201,null])assert.equal((await request(route,{...params,minutes})).status,400);
  const saved=await request(route,params);assert.equal(saved.status,200,JSON.stringify(saved.data));
  assert.equal(saved.data.student_id,student.id);
  assert.equal(Date.parse(saved.data.closes_at)-Date.parse(saved.data.opens_at),45*60000);
  assert.equal((await request(route,params)).status,409);
  assert.equal((await ops.studentExams(student.id))[0].state,'personal');
  assert.equal(await studies.isExamAvailable(f.exam.id,student.id),true);
  assert.equal(await studies.isExamAvailable(f.exam.id,f.students[1].id),false);
  assert.equal((await db.pool.query("SELECT after_data->>'source' AS source FROM admin_audit_log WHERE action='reopen_student_exam' AND entity_id=$1",[f.exam.id])).rows[0].source,'student_profile');
});
test('a stale student profile cannot reopen a graded incomplete attempt or overwrite a future window',async()=>{
  const f=await examFixture(),student=f.students[0],route=`/students/${student.id}/exams/${f.exam.id}/window`;
  const body={subjectId:f.subject.id,minutes:30,opensAt:new Date(Date.now()+3600000).toISOString()};
  const a=(await db.pool.query(`INSERT INTO exam_attempts(exam_id,student_id,submitted_at,score,total_questions) VALUES($1,$2,now(),2.5,2) RETURNING id`,[f.exam.id,student.id])).rows[0];
  await db.pool.query("INSERT INTO exam_answers(attempt_id,question_id,answer) VALUES($1,$2,'صح'),($1,$3,NULL)",[a.id,f.qs[0].id,f.qs[1].id]);
  const [row]=await ops.studentExams(student.id);assert.equal(row.state,'submitted');assert.equal(row.answered,1);
  assert.equal((await request(route,body)).status,409);
  assert.equal(Number((await studies.getAttemptById(a.id)).score),2.5);
  const other=f.students[1].id,otherRoute=`/students/${other}/exams/${f.exam.id}/window`;
  assert.equal((await request(otherRoute,body)).status,200);
  assert.equal((await ops.studentExams(other))[0].state,'scheduled');
  const queue=await db.pool.query('SELECT payload FROM notification_outbox WHERE chat_id=$1',[f.students[1].telegram_id]);
  assert.equal(queue.rowCount,1);
  assert.match(queue.rows[0].payload[0],/سيُفتح لك يوم/);
  assert.equal(queue.rows[0].payload[1].reply_markup,undefined);
  assert.equal((await request(otherRoute,{...body,opensAt:null})).status,409);
  assert.equal(await studies.isExamAvailable(f.exam.id,other),false);
  await db.pool.query("UPDATE stage_seasons SET is_active=false WHERE id=$1",[f.ss]);
  assert.deepEqual(await ops.studentExams(other),[]);
  assert.equal((await request(otherRoute,body)).status,409);
});
test('profile accepts the current Baghdad minute, gives the full duration and rejects a previous minute',async()=>{
  const f=await examFixture(),st=f.students[0];
  // Freeze only the time read by the profile at :45, avoiding a flaky minute boundary.
  const now=new Date(Math.floor(Date.now()/60000)*60000-15000);
  const clockOps=createAdminOverrides({connect:async()=>{
    const c=await db.pool.connect();
    return {release:()=>c.release(),query:(sql,args)=>sql==='SELECT clock_timestamp() AS ts'?
      Promise.resolve({rows:[{ts:now}]}):c.query(sql,args)};
  }});
  const baghdadMinute=d=>new Date(d.getTime()+3*3600000).toISOString().slice(0,16)+':00+03:00';
  const params={subjectId:f.subject.id,minutes:45,opensAt:baghdadMinute(now)};
  await assert.rejects(clockOps.reopenExam(f.exam.id,{...params,opensAt:baghdadMinute(new Date(now-60000))},42,st.id),/وقتًا قادمًا/);
  const w=await clockOps.reopenExam(f.exam.id,params,42,st.id);
  assert.equal(+w.opens_at,+now);
  assert.equal(w.closes_at-w.opens_at,45*60000);
  assert.equal(await studies.isExamAvailable(f.exam.id,st.id),true);
  const notices=(await db.pool.query('SELECT payload FROM notification_outbox WHERE chat_id=$1',[st.telegram_id])).rows;
  assert.equal(notices.length,1);
  assert.equal(notices[0].payload[1].reply_markup.inline_keyboard[0][0].callback_data,'stex_start:'+f.exam.id);
});
test('open now queues a single start button on save, before the scheduler runs',async()=>{
  const f=await examFixture(),st=f.students[0];
  const w=await ops.reopenExam(f.exam.id,{subjectId:f.subject.id,minutes:90,opensAt:null},42,st.id);
  const read=async()=>(await db.pool.query('SELECT chat_id,payload,expires_at FROM notification_outbox WHERE dedupe_key LIKE $1',['exam-window-start:'+f.exam.id+':%'])).rows;
  const rows=await read();
  assert.equal(rows.length,1);
  assert.equal(String(rows[0].chat_id),String(st.telegram_id));
  assert.equal(+rows[0].expires_at,+w.closes_at);
  assert.equal(rows[0].payload[1].reply_markup.inline_keyboard[0][0].callback_data,'stex_start:'+f.exam.id);
  await require('../examNotifications').createExamNotifications(db.pool).tick();
  assert.equal((await read()).length,1);
  assert.equal((await studies.startOrResumeAttempt(f.exam.id,st.id,{reviewMode:true})).student_id,st.id);
});

test('teacher fees: admin-only, actual sessions, idempotent marks, confirmed reversal and audit',async()=>{
  const f=await fixture(),t=await db.addTeacher('أستاذ أجور'),other=await db.addTeacher('أستاذ بديل');
  const g=await studies.createMubahathaGroup(f.subject.id,f.ss,{title:'مجموعة الأجور'});
  const s=await studies.openSession(g.id,t.id,'مباحثة',1);
  const wrong=await studies.openSession(g.id,other.id,'مباحثة أخرى',1);
  const slot=(await db.pool.query(`INSERT INTO schedule_slots(group_id,subject_id,stage_season_id,teacher_id,day_of_week,hour)
    VALUES($1,$2,$3,$4,1,18) RETURNING id`,[g.id,f.subject.id,f.ss,t.id])).rows[0];
  await db.pool.query(`INSERT INTO slot_decisions(slot_id,scheduled_date,decision,session_id)
    VALUES($1,CURRENT_DATE,'confirmed',$2),($1,CURRENT_DATE-1,'postponed',NULL),($1,CURRENT_DATE-2,NULL,NULL),
    ($1,CURRENT_DATE-3,'confirmed',NULL)`,[slot.id,s.id]);
  const base='/teachers/'+t.id,route=base+'/discussion-fees',mark={sessionId:s.id,paid:true};
  const read=async()=>(await request(base+'/performance',null,'GET')).data;
  assert.equal((await request(route,mark,'POST',false)).status,401);
  const initial=await read();assert.equal(initial.sessions.length,4);assert.equal(initial.fees.paid,0);assert.equal(initial.fees.unpaid,1);
  assert.equal((await request(route,{...mark,sessionId:wrong.id})).status,404);
  const saved=await request(route,mark);assert.equal(saved.status,200,JSON.stringify(saved.data));
  assert.equal(saved.data.changed,1);assert.equal(saved.data.fees.paid,1);
  assert.equal((await request(route,mark)).data.changed,0);
  const feeId=(await read()).sessions.find(r=>r.session_id===s.id).fee_id;
  const remove={...mark,paid:false,feeId};
  assert.equal((await request(route,remove)).status,400);
  assert.equal((await read()).fees.paid,1);
  const undo=await request(route,{...remove,confirmed:true});
  assert.equal(undo.data.changed,1);assert.equal((await read()).fees.unpaid,1);
  assert.equal((await request(route,mark)).data.changed,1);
  assert.equal((await request(route,{...remove,confirmed:true})).status,409);
  const log=await db.pool.query("SELECT * FROM admin_audit_log WHERE entity_type='teacher' AND entity_id=$1 ORDER BY id",[t.id]);
  assert.deepEqual(log.rows.map(r=>r.action),['mark_discussion_fees','unmark_discussion_fee','mark_discussion_fees']);
  assert.ok(log.rows.every(r=>Number(r.actor_id)===42&&r.after_data.session_ids[0]===s.id));
  await db.pool.query('UPDATE schedule_slots SET teacher_id=$1 WHERE id=$2',[other.id,slot.id]);
  assert.equal((await read()).fees.paid,1);
});
test('bulk fees span older sessions, reject stale lists and preserve paid marks and other teachers',async()=>{
  const f=await fixture(),t=await db.addTeacher('أستاذ السجل الكامل'),other=await db.addTeacher('أستاذ آخر للأجور');
  const g=await studies.createMubahathaGroup(f.subject.id,f.ss,{title:'الأولى'});
  await db.pool.query(`INSERT INTO mubahatha_sessions(group_id,teacher_id,held_on,opened_at,closes_at)
    SELECT $1,$2,CURRENT_DATE-i,now()-i*interval '1 day',now()-i*interval '1 day'+interval '1 hour'
    FROM generate_series(-1,63) i`,[g.id,t.id]);
  await studies.openSession(g.id,other.id,'أستاذ آخر',1);
  const sessions=await db.getTeacherSessionLog(t.id),summary=db.discussionFeeSummary(sessions);
  assert.equal(summary.unpaid,64);assert.equal(sessions.length,65);
  await assert.rejects(db.setDiscussionFees(t.id,{sessionId:sessions[0].session_id,paid:true},42),{code:'NOT_FOUND'});
  const oldest=sessions.at(-1).session_id;
  const first=await db.setDiscussionFees(t.id,{sessionId:oldest,paid:true},42);
  await assert.rejects(db.setDiscussionFees(t.id,{paid:true,pendingKey:summary.pendingKey},42),{code:'CONFLICT'});
  const all=await db.setDiscussionFees(t.id,{paid:true,pendingKey:first.fees.pendingKey},43);
  assert.equal(all.changed,63);assert.equal(all.fees.paid,64);assert.equal(all.fees.unpaid,0);
  assert.equal(all.sessions.at(-1).fee_id,first.sessions.at(-1).fee_id);
  assert.equal(db.discussionFeeSummary(await db.getTeacherSessionLog(other.id)).unpaid,1);
  await studies.initStudiesSchema();
  assert.equal(db.discussionFeeSummary(await db.getTeacherSessionLog(t.id)).paid,64);
});
