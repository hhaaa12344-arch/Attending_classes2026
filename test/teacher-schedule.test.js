'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http');
process.env.BOT_TOKEN='12345:OFFLINE_TEST_ONLY';process.env.DATABASE_URL='postgresql://localhost/attendance_test_unused';process.env.ADMIN_IDS='42';
const {Telegram}=require('telegraf'),original=Telegram.prototype.callApi;
let db,studies,app,teacher,student,seq=841000,documentFailure=false;const sent=[];
Telegram.prototype.callApi=async function(method,p){
  if(method==='sendDocument'&&documentFailure)throw Object.assign(Error('upload aborted'),{name:'AbortError'});
  sent.push({method,...p});return {message_id:++seq,chat:{id:p.chat_id,type:'private'}};
};
test.before(async()=>{
  ({db,studies}=await require('./helpers.cjs').testDatabase());
  await require('../studentGuide').initStudentGuideSchema(db.pool);
  await require('../backups').initBackupSchema(db.pool);
  const stage=await db.addStage('مرحلة جدول الأستاذ'),ss=(await db.listStageSeasons(stage.id))[0].id;
  const sub=await db.addSubject(stage.id,'مادة جدول الأستاذ','schedule_export');
  teacher=await db.addTeacher('أستاذ الجدول التجريبي');teacher.chat=841001;
  await db.pool.query('UPDATE teachers SET telegram_id=$2 WHERE id=$1',[teacher.id,teacher.chat]);
  await db.assignTeacherToSubject(teacher.id,sub.id);
  const group=await studies.createMubahathaGroup(sub.id,ss,{title:'المجموعة الأولى'});
  await db.pool.query('INSERT INTO schedule_slots(group_id,subject_id,stage_season_id,teacher_id,day_of_week,hour,minute) VALUES($1,$2,$3,$4,6,19,15)',[group.id,sub.id,ss,teacher.id]);
  student=await db.createStudent(841002,'طالب اختبار جدول مباحثات',stage.id);await db.confirmOfficialStudent(student.id);
  app=require('../index');app.bot.botInfo={id:12345,is_bot:true,username:'TestBot',first_name:'test'};
});
test.after(async()=>{Telegram.prototype.callApi=original;await db.pool.end();});
async function send(chat,text,data){
  sent.length=0;
  const from={id:chat,is_bot:false,first_name:'اختبار'},message={message_id:++seq,date:Math.floor(Date.now()/1000),chat:{id:chat,type:'private'},text};
  await app.bot.handleUpdate(data?{update_id:++seq,callback_query:{id:String(seq),from,data,message}}:{update_id:++seq,message:{...message,from}});
}
test('teacher reads appointments directly without any upload and retains management/download buttons',async()=>{
  documentFailure=true;await send(teacher.chat,'🗓️ جدول المباحثات');documentFailure=false;
  assert.equal(sent.filter(x=>x.method==='sendDocument').length,0);
  assert.ok(sent.some(x=>x.text?.includes('مادة جدول الأستاذ')&&x.text.includes('19:15')));
  const buttons=sent.flatMap(x=>x.reply_markup?.inline_keyboard?.flat()||[]).map(x=>x.callback_data);
  assert.ok(buttons.includes('ts_download'));assert.ok(buttons.includes('ts_add'));assert.ok(buttons.includes('ts_del'));
});
test('requested download contains only that teacher schedule and a student cannot invoke it',async()=>{
  await send(teacher.chat,'','ts_download');const docs=sent.filter(x=>x.method==='sendDocument');assert.equal(docs.length,1);
  assert.match(docs[0].document.source.toString(),/مادة جدول الأستاذ/);
  assert.equal(docs[0].document.filename,'جدول_المباحثات.md');
  await send(student.telegram_id,'','ts_download');assert.ok(!sent.some(x=>x.method==='sendDocument'));
});
test('aborted optional download returns a useful reply; next timetable request still works',async()=>{
  documentFailure=true;await send(teacher.chat,'','ts_download');documentFailure=false;
  assert.ok(sent.some(x=>x.text?.includes('تعذر تنزيل ملف الجدول')));
  await send(teacher.chat,'🗓️ جدول المباحثات');assert.ok(sent.some(x=>x.text?.includes('مادة جدول الأستاذ')));
});
test('large teacher timetables split into valid Telegram messages without losing appointments',()=>{
  const slots=Array.from({length:150},(_,id)=>({day_of_week:id%7,hour:19,minute:15,stage_name:'مرحلة الدراسة',subject_name:'مادة ذات اسم طويل '+id,group_title:'مجموعة '+id}));
  const messages=require('../discussionSchedule').scheduleMessages(slots,{dayNames:studies.DAY_NAMES,formatHour:studies.formatHour});
  assert.ok(messages.length>1);assert.ok(messages.every(x=>x.length<=3500));
  assert.equal(messages.join('\n').match(/📅 /g).length,150);
});
test('real HTTP upload abort frees the queue so an interactive text reply succeeds',async()=>{
  const requests=[];const server=http.createServer(async(req,res)=>{
    for await(const chunk of req){} requests.push(req.url.split('/').at(-1));
    if(req.url.endsWith('/sendDocument'))return; // Simulate a server that never acknowledges the upload.
    res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({ok:true,result:{message_id:1}}));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const api=new Telegram('12345:LOCAL_ONLY',{apiRoot:'http://127.0.0.1:'+server.address().port});api.callApi=original.bind(api);
  const bounded=require('../backups').boundedTelegram(api,100);
  const queue=require('../telegramQueue').createTelegramQueue(bounded,{sleep:async()=>{}});
  try{
    const results=await Promise.allSettled([queue.sendDocument(1,{source:Buffer.from('جدول'),filename:'schedule.md'}),queue.sendMessage(2,'قائمة الأستاذ')]);
    assert.equal(results[0].status,'rejected');assert.equal(results[0].reason.name,'AbortError');
    assert.equal(results[1].status,'fulfilled');assert.deepEqual(requests,['sendDocument','sendMessage']);
  }finally{queue.stop();server.closeAllConnections();await new Promise(r=>server.close(r));}
});
