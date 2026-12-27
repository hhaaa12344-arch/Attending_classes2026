'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {testDatabase}=require('./helpers.cjs');
let db,studies,serial=3500000;
test.before(async()=>{({db,studies}=await testDatabase());});
test.after(async()=>db.pool.end());
async function fixture(){
  const stage=await db.addStage('مرحلة اختبار نهاية التقارير '+serial);
  const ss=(await db.listStageSeasons(stage.id))[0].id;
  const sub=await db.addSubject(stage.id,'مادة التقارير '+serial,'reports'+serial);
  const student=await db.createStudent(++serial,'طالب اختبار التقارير',stage.id);
  await db.confirmOfficialStudent(student.id);
  await studies.setParticipationMode(student.id,sub.id,ss,'report');
  const group=await studies.createMubahathaGroup(sub.id,ss,{title:'الأولى'});
  await db.pool.query('INSERT INTO group_memberships(student_id,group_id,subject_id,stage_season_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[student.id,group.id,sub.id,ss]);
  return {ss,sub,student,group};
}
const args=f=>[f.student.id,f.sub.id,f.ss];
async function schedule(f,date){await db.pool.query('INSERT INTO lesson_schedule_entries(stage_season_id,subject_id,lesson_date) VALUES($1,$2,$3)',[f.ss,f.sub.id,date]);}
test('last lesson week closes only after Saturday Baghdad; future schedule restores ordinary availability',async()=>{
  const f=await fixture();
  await schedule(f,'2026-12-23');
  assert.equal(await studies.getReportSubmissionBlock(...args(f),{at:'2026-12-26T23:59:59+03:00'}),null);
  assert.equal((await studies.getReportSubmissionBlock(...args(f),{at:'2026-12-27T00:00:00+03:00'})).code,'REPORTS_ENDED');
  await schedule(f,'2026-12-29');
  assert.equal(await studies.getReportSubmissionBlock(...args(f),{at:'2026-12-30T12:00:00+03:00'}),null);
});
test('Saturday lesson belongs to next teaching week; empty schedule does not close',async()=>{
  const f=await fixture();
  assert.equal(await studies.getReportSubmissionBlock(...args(f),{at:'2026-12-30T12:00:00+03:00'}),null);
  await schedule(f,'2026-12-26');
  assert.equal(await studies.getReportSubmissionBlock(...args(f),{at:'2026-12-30T12:00:00+03:00'}),null);
  assert.equal((await studies.getReportSubmissionBlock(...args(f),{at:'2027-01-03T00:00:00+03:00'})).code,'REPORTS_ENDED');
});
test('latest report visible even without historical group; rating moves it into archive and zeros are graded',async()=>{
  const f=await fixture();
  const insert=async(date,groupId)=> (await db.pool.query(
    "INSERT INTO student_reports(student_id,subject_id,stage_season_id,file_kind,note,submitted_at,group_id) VALUES($1,$2,$3,'text','تقرير محفوظ',$4,$5) RETURNING id",
    [...args(f),date,groupId])).rows[0].id;
  const old=await insert('2026-10-01',f.group.id),latest=await insert('2026-12-23',null);
  let list=await studies.listReportStudentsForGrading(f.sub.id,f.ss,{groupId:f.group.id});
  assert.equal(Number(list[0].report_count),2);
  assert.deepEqual((await studies.listStudentReports(...args(f),{status:'pending',newestFirst:true})).map(r=>r.id),[latest,old]);
  await studies.setReportItemRating(latest,'weak',42);
  assert.deepEqual((await studies.listStudentReports(...args(f),{status:'pending',newestFirst:true})).map(r=>r.id),[old]);
  assert.deepEqual((await studies.listStudentReports(...args(f),{status:'graded'})).map(r=>r.id),[latest]);
  assert.equal(Number((await studies.getReportGradingSummary(...args(f))).graded),1);
  assert.equal((await studies.getStudentReportItem(latest,...args(f))).rating,'weak');
});
test('closed material blocks direct submission and suppresses weekly reminders',async()=>{
  const f=await fixture();
  await schedule(f,'2025-12-03');
  await assert.rejects(()=>studies.submitReport(...args(f),{kind:'text',note:'تقرير لا يقبل'}),{code:'REPORTS_ENDED'});
  const row=(await studies.listStudentSubjects(f.student.id)).find(r=>r.subject_id===f.sub.id);
  assert.equal(row.reports_ended,true);
  await db.pool.query("UPDATE enrollments SET started_at='2026-09-01' WHERE student_id=$1",[f.student.id]);
  const svc=require('../weeklyReportReminders').createWeeklyReportReminders(db.pool,{sendDays:[3,4,5],lateDays:[6],tz:'Asia/Baghdad',dayNames:{3:'الأربعاء',4:'الخميس',5:'الجمعة'}});
  await svc.sweep({at:'2026-12-25T13:00:00+03:00'});
  assert.equal((await db.pool.query("SELECT 1 FROM notification_outbox WHERE dedupe_key LIKE 'weekly-report:%' AND chat_id=$1",[f.student.telegram_id])).rowCount,0);
});
