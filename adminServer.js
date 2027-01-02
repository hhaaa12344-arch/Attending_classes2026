'use strict';
const http=require('node:http');
const fs=require('node:fs/promises');
const path=require('node:path');
const {Readable}=require('node:stream');
const {pipeline}=require('node:stream/promises');
const {validateInitData,createSessions,createBrowserTickets}=require('./adminAuth');
const {positiveInt,appError,validScore,pageOptions}=require('./integrity');
const {enqueueNotification}=require('./outbox');

async function readJson(req) {
  if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))throw appError('أرسل البيانات بصيغة JSON.','CONTENT_TYPE',415);
  let size=0;const chunks=[];
  for await(const chunk of req){size+=chunk.length;if(size>32768)throw appError('الطلب أكبر من الحد المسموح.','TOO_LARGE',413);chunks.push(chunk);}
  try{const result=JSON.parse(Buffer.concat(chunks).toString());if(!result||Array.isArray(result)||typeof result!=='object')throw Error();return result;}
  catch{throw appError('بيانات غير صالحة.');}
}
function createAdminServer({db,studies,adminData,scheduler,botToken,adminIds,origin,wakeNotifications,onPrepAccountSaved}) {
  const overrides=require('./adminOverrides').createAdminOverrides(db.pool);
  const extraLessons=require('./extraLessons').createExtraLessons(db,{tz:studies.SCHEDULE_TZ});
  const reportGrants=require('./reportGrants').createReportGrants(db.pool,{tz:studies.SCHEDULE_TZ,acceptDays:[...new Set([...studies.REPORT_SEND_DAYS,...studies.REPORT_LATE_DAYS])]});
  const discussionAttendance=require('./discussionAttendance').createDiscussionAttendance(db.pool);
  const discussionOutageRepair=require('./discussionOutageRepair').createDiscussionOutageRepair(db.pool);
  const lessonRecovery=require('./lessonRecovery').createLessonRecovery(db);
  const scheduledFallback=require('./scheduledFallback').createScheduledFallback(db);
  const historicalRepair=require('./historicalLessonRepair').createHistoricalLessonRepair(db);
  const studentContact=require('./studentContact').createStudentContact(db.pool);
  const oneTimeCohortMove=require('./oneTimeCohortMove').createOneTimeCohortMove(db.pool);
  const oneTimeLessonCleanup=require('./oneTimeLessonCleanup').createOneTimeLessonCleanup(db.pool);
  const scheduleBatchImport=require('./scheduleBatchImport').createScheduleBatchImport(db.pool);
  const sessions=createSessions();const browserTickets=createBrowserTickets(sessions);const authLimits=new Map();let active=0;
  const teacherWeb=require('./teacherWeb').createTeacherWeb({db,studies,scheduler,botToken,origin,readJson});
  const json=(res,code,value)=>{res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(value));};
  async function audit(actor,action,type,id,before,after) {
    await db.pool.query(`INSERT INTO admin_audit_log(actor_id,action,entity_type,entity_id,before_data,after_data)
      VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb)`,[actor,action,type,id,JSON.stringify(before??null),JSON.stringify(after??null)]);
  }
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self' https://telegram.org; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org");
    let acquired=false;
    try{
      const url=new URL(req.url,'http://local.invalid');
      if(url.pathname==='/prep22'||url.pathname.startsWith('/prep22/'))return await prepPortal(req,res,url,db,botToken,origin,json,onPrepAccountSaved);
      if(await teacherWeb(req,res,url))return;
      const files={'/admin':'index.html','/admin/':'index.html','/admin/app.js':'app.js','/admin/styles.css':'styles.css'};
      if(req.method==='GET'&&files[url.pathname]) {
        const filename=files[url.pathname];res.setHeader('Content-Type',filename.endsWith('.js')?'text/javascript; charset=utf-8':filename.endsWith('.css')?'text/css; charset=utf-8':'text/html; charset=utf-8');
        if(filename==='app.js')return res.end((await fs.readFile(path.join(__dirname,'admin',filename),'utf8'))+'\n;('+prepAdminMenu.toString()+')();');
        return res.end(await fs.readFile(path.join(__dirname,'admin',filename)));
      }
      if(req.method==='GET'&&url.pathname==='/healthz')return json(res,200,{ok:true});
      if(!url.pathname.startsWith('/api/admin/'))throw appError('الصفحة غير موجودة.','NOT_FOUND',404);
      if(req.headers.origin&&req.headers.origin!==origin)throw appError('مصدر الطلب غير مسموح.','FORBIDDEN',403);
      if(active>=16)throw appError('اللوحة مشغولة لحظيًا. حاول مجددًا.','BUSY',503);
      active++;acquired=true;
      if(req.method==='POST'&&['/api/admin/auth','/api/admin/browser-auth'].includes(url.pathname)){
        const key=req.socket.remoteAddress;const now=Date.now();
        for(const [ip,r]of authLimits)if(r.until<=now)authLimits.delete(ip);
        const limit=authLimits.get(key)||{count:0,until:now+60000};
        if(++limit.count>30)throw appError('محاولات دخول كثيرة. انتظر دقيقة.','RATE_LIMIT',429);
        authLimits.set(key,limit);
        const body=await readJson(req);
        if(url.pathname==='/api/admin/browser-auth')return json(res,200,browserTickets.redeem(body.ticket));
        const user=validateInitData(body.initData,botToken,adminIds);
        return json(res,200,{token:sessions.issue(user),user});
      }
      const token=/^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization||'')?.[1];
      const actor=sessions.get(token);
      if(!actor||!adminIds.includes(actor.id))throw appError('أعد فتح لوحة الإدارة من البوت.','UNAUTHORIZED',401);
      const route=url.pathname.slice('/api/admin'.length);const q=Object.fromEntries(url.searchParams);
      let result,m;
      if(req.method==='POST'&&route==='/browser-ticket')return json(res,200,{ticket:browserTickets.issue(token)});
      if(req.method==='POST'&&route==='/logout'){sessions.revoke(token);return json(res,200,{ok:true});}
      if(req.method==='POST'&&/^\/prep22\/\d+\/register$/.test(route)){
        if(req.headers.origin!==origin)throw appError('مصدر الطلب غير مسموح.','FORBIDDEN',403);
        const id=positiveInt(route.split('/')[2]);
        const body=await readJson(req);
        if(body.confirmed!==true)throw appError('أكد تسجيل الحساب نيابةً عن الطالب.');
        const validated=validatePrep22Credentials(body.email,body.password);
        if(validated.error)throw appError(validated.error);
        if(body.password!==body.passwordConfirmation)throw appError('كلمتا المرور غير متطابقتين.');
        const c=await db.pool.connect();
        let saved;
        try{
          await c.query('BEGIN');
          const r=await c.query(`UPDATE prep22_accounts f SET email=$2,encrypted=$3,saved_at=now()
            FROM students s JOIN enrollments e ON e.student_id=s.id AND e.stage_season_id=3 AND e.status='active'
            JOIN stage_seasons ss ON ss.id=e.stage_season_id AND ss.stage_id=s.stage_id AND ss.is_active
            WHERE f.student_id=$1 AND f.student_id=s.id AND f.telegram_id=s.telegram_id AND s.is_active
              AND f.email IS NULL AND f.encrypted IS NULL
            RETURNING f.student_id,f.telegram_id,f.email,f.saved_at`,[id,validated.mail,portalSecret(botToken,id,body.password)]);
          if(!r.rowCount)throw appError('الطالب غير مشمول أو أن بيانات الحساب مسجلة مسبقًا. حدّث القائمة.','CONFLICT',409);
          saved=r.rows[0];
          // Transactional audit contains neither email nor password nor encrypted material.
          await c.query(`INSERT INTO admin_audit_log(actor_id,action,entity_type,entity_id,before_data,after_data)
            VALUES($1,'prep22_admin_register','student',$2,NULL,$3::jsonb)`,[actor.id,id,JSON.stringify({registered:true,source:'admin'})]);
          await c.query('COMMIT');
        }catch(err){
          await c.query('ROLLBACK');
          if(err.code==='23505')throw appError('البريد مستخدم لحساب آخر.','CONFLICT',409);
          throw err;
        }finally{c.release();}
        notifyPrepSaved(onPrepAccountSaved,saved.student_id,Number(saved.telegram_id));
        return json(res,200,{id:saved.student_id,email:saved.email,saved_at:saved.saved_at});
      }
      if(req.method==='POST'&&route==='/prep22/registered.md'){
        if(req.headers.origin!==origin)throw appError('مصدر الطلب غير مسموح.','FORBIDDEN',403);
        const body=await readJson(req);
        if(body.confirmed!==true||body.purpose!=='create-study-account')throw appError('يجب تأكيد تنزيل بيانات إنشاء الحسابات.','BAD_REQUEST',400);
        const {content,count}=await prep22RegisteredMarkdown(db.pool,botToken);
        await audit(actor.id,'prep22_export_registered','stage_season',3,null,{purpose:'create-study-account',count});
        res.setHeader('Content-Type','text/markdown; charset=utf-8');
        res.setHeader('Content-Disposition','attachment; filename="prep22-registered.md"');
        return res.end(content);
      }
      if(req.method==='POST'&&/^\/prep22\/\d+\/provision-password$/.test(route)){
        if(req.headers.origin!==origin)throw appError('مصدر الطلب غير مسموح.','FORBIDDEN',403);
        const id=positiveInt(route.split('/')[2]);
        const body=await readJson(req);
        if(body.purpose!=='create-study-account')throw appError('يجب تأكيد غرض إنشاء حساب الموقع الدراسي.','BAD_REQUEST',400);
        const row=(await db.pool.query(`SELECT f.encrypted FROM prep22_accounts f
          JOIN students s ON s.id=f.student_id AND s.telegram_id=f.telegram_id AND s.is_active
          JOIN enrollments e ON e.student_id=s.id AND e.stage_season_id=3 AND e.status='active'
          JOIN stage_seasons ss ON ss.id=e.stage_season_id AND ss.stage_id=s.stage_id AND ss.is_active
          WHERE f.student_id=$1 AND f.email IS NOT NULL AND f.encrypted IS NOT NULL`,[id])).rows[0];
        if(!row)throw appError('لا توجد بيانات حساب محفوظة لهذا الطالب المشمول.','NOT_FOUND',404);
        let password;
        try{password=portalSecret(botToken,id,row.encrypted,true);}catch{throw appError('تعذر تجهيز كلمة المرور. راجع إعدادات التشفير.','NOT_AVAILABLE',409);}
        // Record the individual provisioning action, never the password or encrypted value.
        await audit(actor.id,'prep22_provision_password','student',id,null,{purpose:'create-study-account'});
        return json(res,200,{password});
      }

      if(req.method==='GET'){
        if(route==='/prep22')return json(res,200,(await db.pool.query(`SELECT s.id,s.full_name,f.email,f.saved_at
          FROM prep22_accounts f JOIN students s ON s.id=f.student_id AND s.telegram_id=f.telegram_id AND s.is_active
          JOIN enrollments e ON e.student_id=s.id AND e.stage_season_id=3 AND e.status='active'
          JOIN stage_seasons ss ON ss.id=e.stage_season_id AND ss.stage_id=s.stage_id AND ss.is_active
          ORDER BY s.full_name,s.id`)).rows);
        if(route==='/stages')result=await adminData.stages(q.seasonId?positiveInt(q.seasonId):null);
        else if(route==='/discussion-outage-repair')result=await discussionOutageRepair.status();
        else if(/^\/stages\/\d+$/.test(route))result=await adminData.stage(positiveInt(route.split('/')[2]),q.seasonId?positiveInt(q.seasonId):null);
        else if(route==='/lesson-attendance.md'){
          const content=await adminData.lessonAttendanceMarkdown(q);
          res.setHeader('Content-Type','text/markdown; charset=utf-8');
          res.setHeader('Content-Disposition',`attachment; filename="lesson-attendance-${positiveInt(q.stageId)}.md"`);
          res.end(content);return;
        }
        else if(/^\/lessons\/\d+\/admin-options$/.test(route))result=await overrides.options('lesson',positiveInt(route.split('/')[2]),q);
        else if(/^\/exams\/\d+\/admin-options$/.test(route))result=await overrides.options('exam',positiveInt(route.split('/')[2]),q);
        else if(/^\/sessions\/\d+\/admin-options$/.test(route))result=await discussionAttendance.options(positiveInt(route.split('/')[2]),q);
        else if(route==='/lesson-publication-repair')result=await historicalRepair.preview(positiveInt(q.stageId));
        else if(route==='/lesson-management')result=await adminData.managedItems('lessons',q);
        else if(route==='/session-management')result=await adminData.managedItems('sessions',q);
        else if(route==='/lesson-attendance')result=await adminData.lessonAttendance(q);
        else if(route==='/students')result=await adminData.students(q);
        else if(route==='/one-time-lesson-cleanup/status')result={completed:await oneTimeLessonCleanup.completed()};
        else if(route==='/one-time-lesson-cleanup')result=await oneTimeLessonCleanup.preview();
        else if(route==='/one-time-cohort-move')result=await oneTimeCohortMove.status();
        else if(route==='/student-contact')result=await studentContact.search({actorId:actor.id,role:'admin',q:q.q||'',page:q.page||0});
        else if(/^\/student-contact\/\d+$/.test(route))result=await studentContact.history({actorId:actor.id,role:'admin',studentId:positiveInt(route.split('/')[2])});
        else if((m=/^\/students\/(\d+)\/exams$/.exec(route)))result=await overrides.studentExams(positiveInt(m[1]));
        else if(/^\/students\/\d+\/missing-lessons$/.test(route))result=await overrides.studentMissingLessons(positiveInt(route.split('/')[2]));
        else if(/^\/students\/\d+$/.test(route)){const sid=positiveInt(route.split('/')[2]);result=await adminData.student(sid);result.reportGrants=await reportGrants.listForStudent(sid);}
        else if(route==='/leaves')result=await adminData.leaves(q);
        else if(route==='/reports')result=await adminData.reports(q);
        else if(route==='/sessions')result=await adminData.sessions(positiveInt(q.seasonId));
        else if(route==='/schedule')result=await studies.listStageSeasonSlots(positiveInt(q.seasonId));
        else if(route==='/schedule-batch-import')result=await scheduleBatchImport.status();
        else if(route==='/lesson-schedule')result=await db.getLessonSchedule(positiveInt(q.stageSeasonId));
        else if(route==='/lesson-schedule/audit')result=await db.getLessonScheduleAudit(positiveInt(q.stageSeasonId));
        else if(route==='/exam-date-check'){
          const seasonId=positiveInt(q.stageSeasonId);
          positiveInt(q.subjectId);
          const date=String(q.dateIso||'');
          if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||Number.isNaN(Date.parse(`${date}T00:00:00Z`))||new Date(`${date}T00:00:00Z`).toISOString().slice(0,10)!==date)
            throw appError('تاريخ الامتحان غير صالح.');
          const exceptId=q.exceptId?positiveInt(q.exceptId):null;
          const {findExamDayConflict}=require('./examDayPolicy');
          // المرحلة والموسم نفسيهما؛ قد يكون الحجز لمادة مختلفة.
          const other=await findExamDayConflict(db.pool,seasonId,date,exceptId);
          result={available:!other,conflictingExamNumber:other?Number(other.exam_number):null,
            conflictingSubjectName:other?.subject_name||null};
        }
        else if(/^\/exams\/\d+$/.test(route)){
          const id=positiveInt(route.split('/')[2]);const exam=await studies.getExamById(id);
          if(!exam)throw appError('الامتحان غير موجود.','NOT_FOUND',404);
          const studentWindows=(await db.pool.query(`SELECT w.*,st.full_name FROM exam_student_windows w
            JOIN students st ON st.id=w.student_id WHERE w.exam_id=$1 ORDER BY w.updated_at DESC`,[id])).rows;
          result={...exam,questions:await studies.listExamQuestions(id),studentWindows,results:await studies.getExamResults(id)};
        }
        else if(route==='/exams')result=(await db.pool.query(`SELECT e.*,sub.name AS subject_name FROM exams e JOIN subjects sub ON sub.id=e.subject_id
          WHERE e.stage_season_id=$1 ORDER BY sub.name,e.exam_number`,[positiveInt(q.seasonId)])).rows;
        else if(route==='/teachers')result=(await db.listTeachers()).map(t=>({id:t.id,full_name:t.full_name,phone:t.phone,is_active:t.is_active,linked:Boolean(t.telegram_id),linked_at:t.linked_at,active_subject_count:Number(t.active_subject_count),link_code:t.telegram_id?null:t.link_code}));
        else if(/^\/teachers\/\d+\/subjects$/.test(route))result=await db.listTeacherSubjects(positiveInt(route.split('/')[2]));
        else if(/^\/teachers\/\d+\/performance$/.test(route)){
          const id=positiveInt(route.split('/')[2]);
          const [sessions,reportStats,examStats]=await Promise.all([db.getTeacherSessionLog(id),db.getTeacherReportStats(id),db.getTeacherExamStats(id)]);
          result={sessions,reportStats,examStats,fees:db.discussionFeeSummary(sessions)};
        }
        else if((m=/^\/stage-seasons\/(\d+)\/grouping-impact$/.exec(route)))result=await adminData.groupingImpact(positiveInt(m[1]),q.grouped==='true'?true:q.grouped==='false'?false:undefined);
        else if(route==='/seasons')result=await db.listSeasons();
        else if(route==='/stats/stage-breakdown')result=await db.getStageStudentBreakdown();
        else if(route==='/stats/watchlist'){
          const watchlist=await db.getAbsenceWatchlist();
          const missed=await db.getMissedLessonsBySubject(watchlist.map(w=>w.student_id));
          result=watchlist.map(w=>({...w,missed_subjects:missed.filter(m=>m.student_id===w.student_id).map(({subject_name,total_lessons,attended})=>({subject_name,total_lessons,attended,missed:total_lessons-attended}))}));
        }
        else if(route==='/audit'){const p=pageOptions(q.page||0,25);result=(await db.pool.query('SELECT * FROM admin_audit_log ORDER BY id DESC LIMIT $1 OFFSET $2',[p.size,p.offset])).rows;}
        else if(route==='/notifications')result=(await db.pool.query('SELECT status,COUNT(*) AS count FROM notification_outbox GROUP BY status')).rows;
        else if((m=/^\/sessions\/(\d+)\/notifications$/.exec(route)))result=await adminData.sessionNotifications(positiveInt(m[1]));
        else if(route==='/lessons')result=await db.getRecentLessonsForStage(positiveInt(q.stageId),q.limit?positiveInt(q.limit):15);
        else if((m=/^\/lessons\/(\d+)\/attendance$/.exec(route)))result=await overrides.lessonAttendance(positiveInt(m[1]),q);
        else if(route==='/channel-diagnostics'){
          const [alerts,channels,deep]=await Promise.all([
            db.listUnlinkedChannelAlerts(),db.listChannelsWithStage(),db.getDeepChannelDiagnostics()
          ]);
          result={
            alerts,channels,deep,
            summary:{
              total:deep.length,
              ok:deep.filter(x=>x.health==='ok').length,
              warn:deep.filter(x=>x.health==='warn').length,
              error:deep.filter(x=>x.health==='error').length,
              unknown:deep.filter(x=>x.health==='unknown').length
            }
          };
        }
        else if(route==='/attendance.md'||route==='/attendance.csv'){
          if(!['lessons','discussions'].includes(q.kind||'lessons'))throw appError('نوع التصدير غير صالح.');
          const markdown=route.endsWith('.md');
          res.setHeader('Content-Type',markdown?'text/markdown; charset=utf-8':'text/csv; charset=utf-8');res.setHeader('Content-Disposition',`attachment; filename="attendance-${positiveInt(q.seasonId)}-${q.kind||'lessons'}.${markdown?'md':'csv'}"`);
          const stream=markdown?adminData.attendanceMarkdown(positiveInt(q.seasonId),q.kind||'lessons'):adminData.attendanceCsv(positiveInt(q.seasonId),q.kind||'lessons');
          await pipeline(Readable.from(stream),res);return;
        }
        else throw appError('الصفحة غير موجودة.','NOT_FOUND',404);
      } else if(req.method==='POST'||req.method==='PATCH') {
        const body=await readJson(req);
        if(route==='/student-contact'&&req.method==='POST')result=await studentContact.send({...body,actorId:actor.id,role:'admin'});
        else if(route==='/lesson-publication-repair'&&req.method==='POST'){
          result=await historicalRepair.apply(positiveInt(body.stageId),body.token,actor.id);
          if(result.applied&&wakeNotifications)Promise.resolve().then(wakeNotifications).catch(err=>console.error('Corrected lesson delivery failed:',err.code||'DELIVERY_ERROR'));
        }
        else if(route==='/one-time-lesson-cleanup'&&req.method==='POST')result=await oneTimeLessonCleanup.execute(body,actor.id);
        else if(route==='/one-time-cohort-move'&&req.method==='POST')result=await oneTimeCohortMove.execute(body.studentIds,actor.id);
        else if((m=/^\/students\/(\d+)$/.exec(route))&&req.method==='PATCH')result=await adminData.updateStudent(positiveInt(m[1]),body,actor.id);
        else if((m=/^\/students\/(\d+)\/subjects\/(\d+)\/participation$/.exec(route))&&req.method==='PATCH'){
          if(!Object.prototype.hasOwnProperty.call(body,'expectedMode'))throw appError('أعد تحميل نوع المتابعة الحالي.');
          result=await studies.changeParticipationMode(positiveInt(m[1]),positiveInt(m[2]),positiveInt(body.seasonId),body.mode,{actorId:actor.id,expectedMode:body.expectedMode});
        }
        else if((m=/^\/subjects\/(\d+)$/.exec(route))&&req.method==='PATCH')result=await adminData.updateSubject(positiveInt(m[1]),body,actor.id);
        else if((m=/^\/stage-seasons\/(\d+)\/participation-settings$/.exec(route))&&req.method==='PATCH'){
          if(!body.expectedSettings)throw appError('أعد تحميل إعدادات الموسم قبل الحفظ.','CONFLICT',409);
          if(body.grouped!==body.expectedSettings.grouped&&body.confirmGroupingChange!==true)throw appError('راجع تغيير تقسيم الطلبة وأكّد آثاره أولًا.');
          result=await adminData.saveParticipationSettings(positiveInt(m[1]),body,actor.id);
        }
        else if((m=/^\/teachers\/(\d+)\/discussion-fees$/.exec(route))&&req.method==='POST')
          result=await db.setDiscussionFees(positiveInt(m[1]),body,actor.id);
        else if(route==='/teachers'&&req.method==='POST'){
          if(typeof body.fullName!=='string'||body.fullName.trim().length<3||body.fullName.length>200)throw appError('اسم الأستاذ غير صالح.');
          if(body.phone&&(typeof body.phone!=='string'||body.phone.length>30))throw appError('رقم الهاتف غير صالح.');
          result=await db.addTeacher(body.fullName.trim(),body.phone?.trim()||null);
          await audit(actor.id,'create_teacher','teacher',result.id,null,{full_name:result.full_name});
        }
        else if((m=/^\/teachers\/(\d+)$/.exec(route))&&req.method==='PATCH'){
          const id=positiveInt(m[1]);const before=await db.getTeacherById(id);
          if(!before)throw appError('الأستاذ غير موجود.','NOT_FOUND',404);
          if(typeof body.fullName!=='string'||body.fullName.trim().length<3||body.fullName.length>200)throw appError('اسم الأستاذ غير صالح.');
          result=await db.updateTeacherName(id,body.fullName.trim());
          await audit(actor.id,'update_teacher','teacher',id,{full_name:before.full_name},{full_name:result.full_name});
        }
        else if((m=/^\/teachers\/(\d+)\/toggle$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]);if(typeof body.active!=='boolean')throw appError('الحالة غير صالحة.');
          const before=await db.getTeacherById(id);if(!before)throw appError('الأستاذ غير موجود.','NOT_FOUND',404);
          result=await db.setTeacherActive(id,body.active);
          await audit(actor.id,'toggle_teacher','teacher',id,{is_active:before.is_active},{is_active:result.is_active});
        }
        else if((m=/^\/teachers\/(\d+)\/regenerate-code$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]);const before=await db.getTeacherById(id);if(!before)throw appError('الأستاذ غير موجود.','NOT_FOUND',404);
          const updated=await db.regenerateTeacherCode(id);result={id:updated.id,link_code:updated.link_code};
          await audit(actor.id,'regenerate_code','teacher',id,null,{regenerated:true});
        }
        else if((m=/^\/assignments\/(\d+)\/remove$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]);result={removed:await db.unassignTeacherFromSubject(id)};
          if(result.removed)await audit(actor.id,'unassign_teacher','assignment',id,null,result);
        }
        else if((m=/^\/groups\/(\d+)$/.exec(route))&&req.method==='PATCH'){
          const id=positiveInt(m[1]);const before=await studies.getGroupById(id);
          if(!before)throw appError('المجموعة غير موجودة.','NOT_FOUND',404);
          result=await studies.updateGroupSettings(id,body);
          await audit(actor.id,'update_group','group',id,before,result);
        }
        else if((m=/^\/students\/(\d+)\/stage$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]),stageId=positiveInt(body.stageId);const before=await db.getStudentById(id);
          await db.updateStudentStage(id,stageId);result={id,stageId};
          await audit(actor.id,'move_stage','student',id,{stage_id:before.stage_id},result);
        }
        else if(route==='/assignments'&&req.method==='POST'){
          const teacher=await db.getTeacherById(positiveInt(body.teacherId));
          if(!teacher?.is_active)throw appError('اختر أستاذًا نشطًا.');
          result=await db.assignTeacherToSubject(teacher.id,positiveInt(body.subjectId));
          if(result)await audit(actor.id,'assign_teacher','subject',Number(body.subjectId),null,{teacher_id:teacher.id});
        }
        else if(route==='/stage-calendar'&&req.method==='POST'){
          const stageSeasonId=positiveInt(body.stageSeasonId);
          result=await db.addStageCalendarBlock(stageSeasonId,body);
          await audit(actor.id,'add_stage_calendar_block','stage_calendar_block',result.id,null,result);
        }
        else if((m=/^\/stage-calendar\/(\d+)\/remove$/.exec(route))&&req.method==='POST'){
          const stageSeasonId=positiveInt(body.stageSeasonId),id=positiveInt(m[1]);
          result={removed:await db.removeStageCalendarBlock(stageSeasonId,id)};
          if(!result.removed)throw appError('التعطيل غير موجود في هذه المرحلة.','NOT_FOUND',404);
          await audit(actor.id,'remove_stage_calendar_block','stage_calendar_block',id,result.removed,{removed:true});
        }
        else if(route==='/lesson-schedule'&&req.method==='POST'){
          result=await db.setLessonScheduleEntry(positiveInt(body.stageSeasonId),positiveInt(body.subjectId),body.lessonDate,body.checked===true);
          await audit(actor.id,body.checked===true?'set_lesson_schedule':'remove_lesson_schedule','lesson_schedule',
            Number(body.subjectId),null,{stage_season_id:Number(body.stageSeasonId),lesson_date:body.lessonDate,checked:body.checked===true});
        }
        else if(route==='/lesson-schedule/count'&&req.method==='POST'){
          result=await db.setLessonScheduleCount(positiveInt(body.stageSeasonId),positiveInt(body.subjectId),body.lessonDate,body.count);
          await audit(actor.id,'set_lesson_schedule_count','lesson_schedule',Number(body.subjectId),null,{stage_season_id:Number(body.stageSeasonId),lesson_date:body.lessonDate,count:Number(body.count),companions_created:result.companions_created});
        }
        else if(route==='/schedule'&&req.method==='POST'){
          result=await studies.addScheduleSlot(positiveInt(body.groupId),{dayOfWeek:body.dayOfWeek,hour:body.hour,minute:body.minute,teacherId:positiveInt(body.teacherId)});
          await audit(actor.id,'create_slot','slot',result.slot.id,null,result.slot);
        }
        else if(route==='/schedule-batch-import'&&req.method==='POST')result=await scheduleBatchImport.execute(actor.id);
        else if((m=/^\/schedule\/(\d+)\/remove$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]);result={removed:await studies.removeScheduleSlot(id)};
          if(result.removed)await audit(actor.id,'remove_slot','slot',id,null,result);
        }
        else if(route==='/exams'&&req.method==='POST'){
          const subjectId=positiveInt(body.subjectId),seasonId=positiveInt(body.seasonId),teacherId=positiveInt(body.teacherId);
          const allowed=(await db.pool.query(`SELECT 1 FROM teaching_assignments ta JOIN teachers t ON t.id=ta.teacher_id AND t.is_active=true
            JOIN subjects sub ON sub.id=ta.subject_id JOIN stage_seasons ss ON ss.id=ta.stage_season_id AND ss.is_active=true AND ss.stage_id=sub.stage_id
            JOIN stages st ON st.id=ss.stage_id AND st.stage_type<>'lessons_only'
            WHERE ta.teacher_id=$1 AND ta.subject_id=$2 AND ta.stage_season_id=$3`,[teacherId,subjectId,seasonId])).rows[0];
          if(!allowed)throw appError('اختر مادة وأستاذًا مسندًا إليها في الموسم النشط.');
          if(typeof body.title!=='string'||body.title.length>150||!/^\d{4}-\d{2}-\d{2}$/.test(body.dateIso||''))throw appError('عنوان أو تاريخ غير صالح.');
          result=await studies.createExam(subjectId,seasonId,teacherId,body);
          await audit(actor.id,'create_exam','exam',result.id,null,result);
        }
        else if((m=/^\/exams\/(\d+)\/(question|publish|postpone|cancel)$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]);const before=await studies.getExamById(id);
          if(!before||(await db.pool.query('SELECT 1 FROM stage_seasons WHERE id=$1 AND is_active=true',[before.stage_season_id])).rowCount!==1)throw appError('الامتحان غير موجود أو موسمه مؤرشف.');
          if(m[2]==='question')result=await studies.addExamQuestion(id,body);
          else if(m[2]==='publish')result=await studies.publishExam(id);
          else if(m[2]==='cancel')result=await studies.cancelExam(id,actor.id,body.reason);
          else {if(!/^\d{4}-\d{2}-\d{2}$/.test(body.dateIso||''))throw appError('التاريخ غير صالح.');result=await studies.postponeExam(id,body.dateIso,before.available_hours,body.time);}
          await audit(actor.id,'exam_'+m[2],'exam',id,{status:before.status},m[2]==='question'?{question_id:result.id}:result);
        }
        else if((m=/^\/questions\/(\d+)\/remove$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]);const removedQuestion=await studies.getQuestionById(id);result={removed:await studies.deleteExamQuestion(id)};
          if(result.removed)await audit(actor.id,'remove_question','question',id,removedQuestion,result);
        }
        else if((m=/^\/exams\/(\d+)\/(update|delete)$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]),before=await studies.getExamById(id);
          result=m[2]==='update'?await studies.updateExam(id,body):await studies.deleteExam(id);
          await audit(actor.id,m[2]+'_exam','exam',id,before,result);
        }
        else if((m=/^\/questions\/(\d+)\/correct$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]),question=await studies.getQuestionById(id);
          if(!question)throw appError('السؤال غير موجود.','NOT_FOUND',404);
          const exam=await studies.getExamById(question.exam_id);
          if(!exam||(await db.pool.query('SELECT 1 FROM stage_seasons WHERE id=$1 AND is_active=true',[exam.stage_season_id])).rowCount!==1)
            throw appError('الامتحان غير موجود أو موسمه مؤرشف.');
          result=await studies.correctExamQuestion(id,{action:body.action,correct:body.correct},actor.id);
        }
        else if((m=/^\/questions\/(\d+)\/update$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]),before=await studies.getQuestionById(id);
          result=await studies.updateExamQuestion(id,body);
          await audit(actor.id,'update_question','question',id,before,result);
        }
        else if((m=/^\/leaves\/(\d+)\/decision$/.exec(route))&&req.method==='POST'){
          if(typeof body.approve!=='boolean')throw appError('حدد الموافقة أو الرفض.');
          const id=positiveInt(m[1]);result=await db.decideLeave(id,body.approve,actor.id,{exceptionApproval:body.exceptionApproval===true});
          if(!result)throw appError('سبق اتخاذ قرار في الطلب. حدّث الصفحة.','CONFLICT',409);
        }
        else if((m=/^\/leaves\/(\d+)$/.exec(route))&&req.method==='PATCH'){
          result=await db.adjustLeave(positiveInt(m[1]),{days:body.days,expectedDays:body.expectedDays,expectedStatus:body.expectedStatus},actor.id);
        }
        else if((m=/^\/leaves\/(\d+)\/cancel$/.exec(route))&&req.method==='POST'){
          result=await db.adjustLeave(positiveInt(m[1]),{cancel:true,expectedDays:body.expectedDays,expectedStatus:body.expectedStatus},actor.id);
        }
        else if((m=/^\/stages\/(\d+)\/registration-visibility$/.exec(route))&&req.method==='PATCH'){
          const id=positiveInt(m[1]);
          if(typeof body.visible!=='boolean')throw appError('حالة ظهور المرحلة للتسجيل الجديد غير صالحة.');
          const before=await db.getStageById(id);
          if(!before)throw appError('المرحلة غير موجودة.','NOT_FOUND',404);
          result=await db.setStageRegistrationVisible(id,body.visible);
          await audit(actor.id,'toggle_stage_registration_visibility','stage',id,
            {registration_visible:before.registration_visible},{registration_visible:result.registration_visible});
        }
        else if((m=/^\/students\/(\d+)\/group$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]);const group=await studies.getGroupById(positiveInt(body.groupId));
          if(!group)throw appError('المجموعة غير موجودة.');
          const before=await studies.getStudentGroup(id,group.subject_id,group.stage_season_id);
          result=await studies.moveStudentToGroup(id,group.subject_id,group.stage_season_id,group.id);
          await audit(actor.id,'move_group','student',id,before,result);
        }
        else if((m=/^\/reports\/(\d+)\/score$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]);const before=(await db.pool.query(`SELECT r.* FROM student_reports r JOIN stage_seasons ss ON ss.id=r.stage_season_id AND ss.is_active=true WHERE r.id=$1`,[id])).rows[0];
          if(!before)throw appError('التقرير غير موجود أو موسمه مؤرشف.');
          result=await studies.setReportItemRating(id,String(body.rating||''),actor.id);
          await audit(actor.id,'grade_report','report',id,before,result);
        }
        else if((m=/^\/reports\/(\d+)\/replace$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]);
          const {before,after,wasGraded}=await studies.adminReplaceReport(id,body.note);
          await audit(actor.id,'replace_report','report',id,{kind:before.file_kind,note:before.note,rating:before.rating,score:before.score},{kind:after.file_kind,note:after.note});
          const stamp=Date.now();
          if(before.telegram_id)await enqueueNotification(db.pool,{key:`report-replaced:${id}:${stamp}`,chatId:before.telegram_id,
            text:`✏️ صحّحت إدارة المعهد نص تقريرك في مادة «${before.subject_name}». يمكنك مراجعته من «تقييمات تقاريري».`});
          for(const t of (await db.listSubjectTeachers(before.subject_id)).filter(t=>t.telegram_id))
            await enqueueNotification(db.pool,{key:`report-replaced:${id}:${stamp}:t${t.teacher_id}`,chatId:t.telegram_id,
              text:`✏️ عدّلت الإدارة تقرير الطالب ${before.full_name} في مادة «${before.subject_name}»${wasGraded?' وأُلغي تقييمه السابق؛ يرجى إعادة تقييمه':''}.`});
          result={replaced:true,wasGraded};
        }
        else if((m=/^\/reports\/(\d+)\/delete$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]);
          const deleted=await studies.deleteReport(id,actor.id);
          await audit(actor.id,'delete_report','report',id,{student_id:deleted.student_id,subject_id:deleted.subject_id,rating:deleted.rating,score:deleted.score,submitted_at:deleted.submitted_at,note:deleted.note},null);
          if(deleted.telegram_id)await enqueueNotification(db.pool,{key:`report-deleted:${id}:${Date.now()}`,chatId:deleted.telegram_id,
            text:`🗑️ حذفت إدارة المعهد تقريرك في مادة «${deleted.subject_name}» لتتمكن من إرسال التقرير الصحيح.\n\nافتح «🗂️ المباحثات والتقارير» ثم «📄 إرسال تقرير»، واختر المادة وأرسل تقريرك في أي يوم؛ سيُحتسب لأسبوع التقرير المحذوف.`});
          result={deleted:true,wasGraded:!!deleted.was_graded};
        }
        else if((m=/^\/reports\/(\d+)\/send$/.exec(route))&&req.method==='POST'){
          const r=(await db.pool.query('SELECT * FROM student_reports WHERE id=$1',[positiveInt(m[1])])).rows[0];
          if(!r)throw appError('التقرير غير موجود.');
          result=await enqueueNotification(db.pool,{key:`admin-report:${actor.id}:${r.id}:${Math.floor(Date.now()/60000)}`,chatId:actor.id,
            method:r.file_kind==='document'?'sendDocument':r.file_kind==='photo'?'sendPhoto':'sendMessage',text:r.telegram_file_id||r.note||'تقرير بلا نص',extra:r.telegram_file_id?{caption:r.group_title_snapshot||'تقرير قديم بلا مجموعة'}:{}});
          result={queued:true};
        }
        else if((m=/^\/sessions\/(\d+)\/end$/.exec(route))&&req.method==='POST'){
          result=await scheduler.openEnd(positiveInt(m[1]));if(!result||result.status==='unavailable')throw appError(result?.message||'انتهت مهلة الجلسة.','CONFLICT',409);
          if(result.status==='opened')await audit(actor.id,'end_session','session',Number(m[1]),null,result);
        }
        else if(route==='/stages'&&req.method==='POST'){
          if(typeof body.name!=='string'||body.name.trim().length<2||body.name.length>100)throw appError('اسم المرحلة غير صالح.');
          result=await db.addStage(body.name.trim());await audit(actor.id,'create_stage','stage',result.id,null,result);
        }
        else if(route==='/subjects'&&req.method==='POST'){
          if(typeof body.name!=='string'||body.name.trim().length<2||body.name.length>100||typeof body.hashtag!=='string'||body.hashtag.length>100)throw appError('بيانات المادة غير صالحة.');
          result=await db.addSubject(positiveInt(body.stageId),body.name.trim(),body.hashtag);await audit(actor.id,'create_subject','subject',result.id,null,result);
        }
        else if(route==='/groups'&&req.method==='POST'){
          if(typeof body.title!=='string'||body.title.length>100)throw appError('اسم المجموعة غير صالح.');
          if(positiveInt(body.capacity)>10000)throw appError('السعة لا تتجاوز 10000 طالب.');
          if(body.inviteLink&&!/^https:\/\/t\.me\/[A-Za-z0-9_+/?=-]+$/.test(body.inviteLink))throw appError('رابط المجموعة يجب أن يكون رابط تليجرام https://t.me/');
          result=await studies.createMubahathaGroup(positiveInt(body.subjectId),positiveInt(body.seasonId),{title:body.title,capacity:positiveInt(body.capacity),inviteLink:body.inviteLink||null});
          await audit(actor.id,'create_group','group',result.id,null,result);
        }
        else if((m=/^\/sessions\/(\d+)\/selected-attendance$/.exec(route))&&req.method==='POST')result=await discussionAttendance.mark(positiveInt(m[1]),body,actor.id);
        else if((m=/^\/pending-lessons\/(\d+)\/restore$/.exec(route))&&req.method==='POST'){
          result=await lessonRecovery.restore(positiveInt(m[1]),positiveInt(body.subjectId),{actorId:actor.id,originalPublishedAt:body.originalPublishedAt,targetScheduleDate:body.scheduleDate});
          if(wakeNotifications)Promise.resolve().then(wakeNotifications).catch(err=>console.error('Lesson recovery delivery failed:',err.code||'DELIVERY_ERROR'));
        }
        else if(route==='/lessons/extra'&&req.method==='POST'){
          result=await extraLessons.activate(positiveInt(body.subjectId),actor.id);
          if(wakeNotifications)Promise.resolve().then(wakeNotifications).catch(err=>console.error('Extra lesson delivery failed:',err.code||'DELIVERY_ERROR'));
        }
        else if(route==='/scheduled-lessons/link'&&req.method==='POST')result=await scheduledFallback.linkExisting({stageSeasonId:body.stageSeasonId,subjectId:body.subjectId,scheduleDate:body.scheduleDate,lessonId:body.lessonId,actorId:actor.id});
        else if(route==='/scheduled-lessons/activate'&&req.method==='POST'){
          result=await scheduledFallback.activateManually({stageSeasonId:body.stageSeasonId,subjectId:body.subjectId,scheduleDate:body.scheduleDate,actorId:actor.id,notice:lessonRecovery.notice});
          if(wakeNotifications)Promise.resolve().then(wakeNotifications).catch(err=>console.error('Scheduled lesson delivery failed:',err.code||'DELIVERY_ERROR'));
        }
        else if((m=/^\/sessions\/(\d+)\/(reopen|retry-notifications|mark-all|cancel)$/.exec(route))&&req.method==='POST'){
          result=await adminData.manageSession(positiveInt(m[1]),m[2],actor.id);
          if(wakeNotifications&&['reopen','retry-notifications'].includes(m[2])){
            Promise.resolve().then(wakeNotifications).catch(err=>console.error('Reopened attendance delivery failed:',err.code||'DELIVERY_ERROR'));
          }
        }
        else if((m=/^\/lessons\/(\d+)\/republish$/.exec(route))&&req.method==='POST'){
          result=await lessonRecovery.restoreExisting(positiveInt(m[1]),body,actor.id);
          if(wakeNotifications)Promise.resolve().then(wakeNotifications).catch(err=>console.error('Lesson republish delivery failed:',err.code||'DELIVERY_ERROR'));
        }
        else if((m=/^\/lessons\/(\d+)\/subject$/.exec(route))&&req.method==='PATCH')result=await overrides.correctSubject(positiveInt(m[1]),body,actor.id);
        else if((m=/^\/lessons\/(\d+)\/late-attendance$/.exec(route))&&req.method==='POST')result=await overrides.lateAttendance(positiveInt(m[1]),body,actor.id);
        else if((m=/^\/students\/(\d+)\/report-week-grant$/.exec(route))&&req.method==='POST'){
          result=await reportGrants.grant(positiveInt(m[1]),body,actor.id);
          if(wakeNotifications)Promise.resolve().then(wakeNotifications).catch(err=>console.error('Report grant delivery failed:',err.code||'DELIVERY_ERROR'));
        }
        else if((m=/^\/report-week-grants\/(\d+)\/cancel$/.exec(route))&&req.method==='POST')result=await reportGrants.cancel(positiveInt(m[1]),actor.id);
        else if((m=/^\/students\/(\d+)\/late-attendance$/.exec(route))&&req.method==='POST')result=await overrides.studentLateAttendance(positiveInt(m[1]),body,actor.id);
        else if((m=/^\/lessons\/(\d+)\/attendance\/(\d+)\/remove$/.exec(route))&&req.method==='POST')
          result=await overrides.removeLessonAttendance(positiveInt(m[1]),positiveInt(m[2]),actor.id);
        else if((m=/^\/students\/(\d+)\/exams\/(\d+)\/window$/.exec(route))&&req.method==='POST')
          result=await overrides.reopenExam(positiveInt(m[2]),body,actor.id,positiveInt(m[1]));
        else if((m=/^\/exams\/(\d+)\/student-window$/.exec(route))&&req.method==='POST')result=await overrides.reopenExam(positiveInt(m[1]),body,actor.id);
        else if((m=/^\/exams\/(\d+)\/reopen-missing$/.exec(route))&&req.method==='POST')result=await overrides.reopenExamForMissing(positiveInt(m[1]),body,actor.id);
        else if((m=/^\/lessons\/(\d+)\/reopen$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]);
          const reopened=await db.reopenLesson(id);
          if(!reopened)throw appError('لا يمكن إعادة الفتح: الدرس غير موجود أو موسمه مؤرشف أو مضت 24 ساعة على نشره.','EXPIRED',409);
          result=reopened;await audit(actor.id,'reopen_lesson','lesson',id,null,{active_until:reopened.active_until});
        }
        else if((m=/^\/lessons\/(\d+)\/mark-all$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]);const added=await db.markAllPresentForLesson(id,actor.id);
          result={added};await audit(actor.id,'mark_all_present','lesson',id,null,{added});
        }
        else if((m=/^\/lessons\/(\d+)\/cancel$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]);const cancelled=await db.cancelLesson(id);
          if(!cancelled)throw appError('الدرس غير موجود.','NOT_FOUND',404);
          result={ok:true};await audit(actor.id,'cancel_lesson','lesson',id,cancelled,null);
        }
        else if((m=/^\/channels\/(\d+)\/unlink$/.exec(route))&&req.method==='POST'){
          const id=positiveInt(m[1]);await db.unlinkChannel(id);
          result={ok:true};await audit(actor.id,'unlink_channel','channel',id,null,null);
        }
        else throw appError('العملية غير متاحة في هذه الواجهة.','NOT_FOUND',404);
      }else throw appError('طريقة طلب غير مسموحة.','METHOD_NOT_ALLOWED',405);
      return json(res,200,result??null);
    }catch(e){
      if(res.headersSent){res.destroy();return;}
      const businessMessage=/^[\p{Script=Arabic}]/u.test(e.message||'');
      const status=e.status||(['23505','23503'].includes(e.code)?409:businessMessage?400:500);
      if(status===500)console.error('Admin API error:',e.code||e.name);
      json(res,status,{error:status===500?'تعذر إتمام العملية. أعد المحاولة أو راجع سجل التشغيل.':e.status||businessMessage?e.message:'السجل مكرر أو مرتبط ببيانات أخرى.',code:e.code||'SERVER_ERROR'});
    }finally{if(acquired)active--;}
  });
  server.requestTimeout=15000;server.headersTimeout=10000;server.keepAliveTimeout=5000;
  return server;
}
async function startAdminServer(options) {
  const configured=new URL(process.env.ADMIN_WEB_URL||'');
  if(configured.protocol!=='https:'||configured.username||configured.password||!['/admin','/admin/'].includes(configured.pathname)||configured.search||configured.hash)throw new Error('ADMIN_WEB_URL must be a public HTTPS /admin/ URL');
  const server=createAdminServer({...options,origin:configured.origin});
  const port=Number(process.env.PORT||3000);
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Invalid PORT');
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'0.0.0.0',resolve);});return server;
}
module.exports={createAdminServer,startAdminServer,readJson,prep22RegisteredMarkdown,createPrep22Reminders,prep22AccountStatus};

const portalCrypto=require('node:crypto');
function portalSecret(token,id,value,open=false){
  const key=portalCrypto.hkdfSync('sha256',Buffer.from(token),Buffer.from('prep-22-v1'),Buffer.from(String(id)),32);
  if(!open){
    const iv=portalCrypto.randomBytes(12), cipher=portalCrypto.createCipheriv('aes-256-gcm',key,iv);
    const data=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64');
  }
  const buf=Buffer.from(value,'base64'), cipher=portalCrypto.createDecipheriv('aes-256-gcm',key,buf.subarray(0,12));
  cipher.setAuthTag(buf.subarray(12,28));
  return Buffer.concat([cipher.update(buf.subarray(28)),cipher.final()]).toString('utf8');
}
async function prep22RegisteredMarkdown(pool,botToken){
  const rows=(await pool.query(`SELECT s.id,s.full_name,ss.stage_name_snapshot AS stage_name,f.email,f.encrypted,f.saved_at
    FROM prep22_accounts f
    JOIN students s ON s.id=f.student_id AND s.telegram_id=f.telegram_id AND s.is_active
    JOIN enrollments e ON e.student_id=s.id AND e.stage_season_id=3 AND e.status='active'
    JOIN stage_seasons ss ON ss.id=e.stage_season_id AND ss.stage_id=s.stage_id AND ss.is_active
    WHERE f.email IS NOT NULL AND f.encrypted IS NOT NULL ORDER BY s.full_name,s.id`)).rows;
  let records;
  try{
    records=rows.map(r=>({student_id:r.id,full_name:r.full_name,stage:r.stage_name||'المرحلة التمهيدية',email:r.email,
      password:portalSecret(botToken,r.id,r.encrypted,true),registered_at:r.saved_at}));
  }catch{throw appError('تعذر تجهيز كلمة مرور أحد الحسابات. لم يُنزّل الملف. راجع إعدادات التشفير.','NOT_AVAILABLE',409);}
  // JSON within a Markdown fence preserves every character of each original password.
  const payload=JSON.stringify(records,null,2);
  const fence='`'.repeat(Math.max(3,...(payload.match(/`+/g)||[]).map(x=>x.length+1)));
  const content='# حسابات الموقع الدراسي — التمهيدي، الدورة 22\n\nعدد الطلبة المسجلين المشمولين: '+records.length+
    '\n\nخاص بالإدارة: يحتوي على كلمات مرور الموقع الدراسي. يستخدم لإنشاء الحسابات فقط، ويحذف بعد انتهاء العمل.\n\n'+fence+'json\n'+payload+'\n'+fence+'\n';
  return {content,count:records.length};
}
// Status lookup returns only the menu state, never account credentials.
async function prep22AccountStatus(pool,studentId,telegramId){
  const row=(await pool.query(`SELECT (f.email IS NOT NULL AND f.encrypted IS NOT NULL) AS saved
    FROM prep22_accounts f JOIN students s ON s.id=f.student_id AND s.telegram_id=f.telegram_id AND s.is_active
    JOIN enrollments e ON e.student_id=s.id AND e.stage_season_id=3 AND e.status='active'
    JOIN stage_seasons ss ON ss.id=e.stage_season_id AND ss.stage_id=s.stage_id AND ss.is_active
    WHERE s.id=$1 AND s.telegram_id=$2`,[studentId,telegramId])).rows[0];
  return row?(row.saved?'saved':'pending'):null;
}
// Only the explicitly enrolled final-exam cohort, never other preparatory students.
const prep22PendingSql=`SELECT s.id AS student_id,s.telegram_id
  FROM prep22_accounts f
  JOIN students s ON s.id=f.student_id AND s.telegram_id=f.telegram_id AND s.is_active
  JOIN enrollments e ON e.student_id=s.id AND e.stage_season_id=3 AND e.status='active'
  JOIN stage_seasons ss ON ss.id=e.stage_season_id AND ss.stage_id=s.stage_id AND ss.is_active
  WHERE f.email IS NULL AND f.encrypted IS NULL`;
function createPrep22Reminders(pool,{url,tz='Asia/Baghdad',hour=18}){
  const text='📌 تذكير من شؤون الطلبة\n\nأنت مشمول بأداء الامتحانات النهائية، ولم تسجل بيانات حسابك في الموقع الدراسي بعد.\nيرجى إدخال بريدك الإلكتروني وكلمة مرور جديدة خاصة بموقع المعهد من الزر أدناه.\nسيتم إشعارك بعد تفعيل الحساب.';
  const extra={reply_markup:{inline_keyboard:[[{text:'🎓 إعداد الحساب الدراسي',web_app:{url}}]]}};
  const dateInfo=async(at)=>(await pool.query(`SELECT to_char(t.at AT TIME ZONE $1,'YYYY-MM-DD') AS day,
    EXTRACT(HOUR FROM t.at AT TIME ZONE $1)::int AS hour,
    (((t.at AT TIME ZONE $1)::date+1)::timestamp AT TIME ZONE $1) AS expires
    FROM (SELECT COALESCE($2::timestamptz,now()) AS at) t`,[tz,at])).rows[0];
  async function sweep({at=null}={}){
    const today=await dateInfo(at);
    if(today.hour<hour)return {queued:0};
    const rows=(await pool.query(prep22PendingSql+' ORDER BY s.id')).rows;
    let queued=0;
    for(const row of rows){
      const r=await enqueueNotification(pool,{key:'prep22-reminder:'+today.day+':'+row.student_id,
        chatId:row.telegram_id,text,extra,expiresAt:today.expires});
      queued+=r.rowCount;
    }
    return {queued,eligible:rows.length};
  }
  async function prepareNotification(job,{at=null}={}){
    const match=/^prep22-reminder:(\d{4}-\d{2}-\d{2}):(\d+)$/.exec(job.dedupe_key);
    if(!match)return null;
    const today=await dateInfo(at);
    if(today.day!==match[1]||today.hour<hour)return null;
    const row=(await pool.query(prep22PendingSql+' AND s.id=$1',[Number(match[2])])).rows[0];
    if(!row||String(row.telegram_id)!==String(job.chat_id))return null;
    return [text,extra];
  }
  return {sweep,prepareNotification};
}
const portalHtml=`<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>حساب الموقع الدراسي</title><link rel="stylesheet" href="/prep22/style.css">
<script defer src="https://telegram.org/js/telegram-web-app.js?63"></script><script defer src="/prep22/student.js"></script>
<main><small>معهد تراث الأنبياء • المرحلة التمهيدية</small><h1 id="account-title">حساب الموقع الدراسي</h1>
<p id="status" role="status">جارٍ التحقق من حساب تليغرام…</p>
<form hidden id="entry" method="post"><label>البريد الإلكتروني<input type="email" dir="ltr" id="mail" required maxlength="254" autocomplete="email"></label>
<label>كلمة مرور جديدة للموقع الدراسي<input type="password" dir="ltr" id="pwd" minlength="6" maxlength="128" required autocomplete="new-password"></label>
<p>اختر ستة أحرف أو أرقام على الأقل. لا تستخدم كلمة مرور بريدك أو تليغرام. ستستخدم إدارة المعهد كلمة مرور الموقع هذه لإنشاء حسابك الدراسي، ويمكنها تنزيل البيانات في ملف خاص بالإدارة لإنشاء الحسابات، بما في ذلك عبر محادثة البوت الخاصة بالإدارة. تحفظ البيانات مشفّرة في السيرفر.</p>
<label>تأكيد كلمة المرور<input type="password" dir="ltr" id="again" required autocomplete="new-password"></label>
<button id="save">حفظ بيانات الحساب</button></form>
<section hidden id="view"><p>البريد الإلكتروني</p><b id="address" dir="ltr"></b>
<p>كلمة المرور</p><input type="password" dir="ltr" id="secret" readonly autocomplete="off"><button id="show">عرض كلمة المرور</button>
<p>تستخدم الإدارة كلمة مرور الموقع لغرض إنشاء حسابك الدراسي. للتصحيح، تواصل مع شؤون الطلبة.</p><a href="https://edu.turathalanbiaa.com/login">الدخول إلى الموقع بعد التفعيل</a></section></main></html>`;
const portalCss='body{background:#f5f7f5;color:#183731;font:17px/1.65 Tahoma,Arial,sans-serif;margin:0}main{max-width:440px;margin:auto;padding:28px 20px}h1{font-size:24px}small,a{color:#156557}input,button{display:block;box-sizing:border-box;font:inherit;padding:11px;border:1px solid #bccdc7;border-radius:10px;width:100%;margin:6px 0 18px}button{background:#17594e;color:white;cursor:pointer}p{font-size:15px}b{overflow-wrap:anywhere}';
function portalClient(){
  const web=window.Telegram?.WebApp, el=id=>document.getElementById(id), note=t=>el('status').textContent=t;
  web?.ready(); web?.expand();
  let timer;
  function hide(){el('secret').type='password';el('secret').value='';el('show').textContent='عرض كلمة المرور';clearTimeout(timer);}
  document.addEventListener('visibilitychange',hide);
  async function call(action,fields={}){
    if(!web?.initData)throw Error('افتح حسابك من زر البوت داخل تليغرام.');
    const response=await fetch('/prep22/account',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({initData:web.initData,action,...fields})});
    const data=await response.json();
    if(!response.ok)throw Error(data.error||'أعد فتح النموذج من البوت.');
    return data;
  }
  function render(data){
    el('entry').hidden=!!data.email;el('view').hidden=!data.email;
    el('address').textContent=data.email||'';
    el('account-title').textContent=data.email?'عرض الحساب الدراسي':'إعداد الحساب الدراسي';
    note(data.email?'تم حفظ بياناتكم. سنشعركم عند تفعيل الحساب على الموقع الدراسي.':'أدخل بريدك الإلكتروني وكلمة مرور جديدة للامتحانات النهائية، ثم اضغط حفظ بيانات الحساب.');
  }
  el('entry').onsubmit=async e=>{
    e.preventDefault();
    if(el('pwd').value!==el('again').value)return note('كلمتا المرور غير متطابقتين.');
    el('save').disabled=true;
    try{render(await call('save',{email:el('mail').value,password:el('pwd').value}));el('entry').reset();}
    catch(err){note(err.message);}finally{el('save').disabled=false;}
  };
  el('show').onclick=async()=>{
    if(el('secret').value)return hide();
    el('show').disabled=true;
    try{const data=await call('show');if(document.hidden)return;el('secret').type='text';el('secret').value=data.password;el('show').textContent='إخفاء كلمة المرور';timer=setTimeout(hide,15000);}
    catch(err){note(err.message);}finally{el('show').disabled=false;}
  };
  call('read').then(render).catch(err=>note(err.message));
}
function validatePrep22Credentials(email,password){
  const mail=typeof email==='string'?email.trim().toLowerCase():'';
  if(mail.length>254||!/^[_a-z0-9.+%-]+@[a-z0-9.-]+\.[a-z]{2,63}$/.test(mail)||mail.includes('..'))return {error:'أدخل بريدًا إلكترونيًا صحيحًا.'};
  if(typeof password!=='string'||Array.from(password).length<6||password.length>128||/\s/.test(password))return {error:'أدخل ستة أحرف أو أرقام على الأقل دون فراغات.'};
  return {mail};
}
function notifyPrepSaved(callback,studentId,telegramId){
  if(typeof callback==='function')void Promise.resolve()
    .then(()=>callback({studentId,telegramId}))
    .catch(err=>console.warn('Prep22 menu refresh failed',err.code||err.name));
}
async function prepPortal(req,res,url,db,botToken,origin,json,onPrepAccountSaved){
  const path=url.pathname;
  if(req.method==='GET'){
    const asset=new Map([['/prep22',['text/html',portalHtml]],['/prep22/style.css',['text/css',portalCss]],['/prep22/student.js',['text/javascript','('+portalClient.toString()+')()']]]).get(path);
    if(!asset)return json(res,404,{});
    res.setHeader('Content-Type',asset[0]+'; charset=utf-8');return res.end(asset[1]);
  }
  if(req.method!=='POST'||path!=='/prep22/account'||req.headers.origin!==origin)return json(res,403,{});
  try{
    const {initData,action,email,password}=await readJson(req);
    let actor;
    try{
      const uid=JSON.parse(new URLSearchParams(initData).get('user')).id;
      actor=validateInitData(initData,botToken,[uid]);
    }catch{return json(res,403,{error:'أعد فتح النموذج من زر البوت داخل تليغرام.'});}
    const access=await db.pool.query(`SELECT f.student_id,f.email FROM prep22_accounts f JOIN students s ON s.id=f.student_id AND s.telegram_id=f.telegram_id JOIN enrollments e ON e.student_id=s.id AND e.stage_season_id=3 AND e.status='active' JOIN stage_seasons ss ON ss.id=e.stage_season_id AND ss.stage_id=s.stage_id AND ss.is_active WHERE s.is_active AND f.telegram_id=$1`,[actor.id]);
    const row=access.rows[0];
    if(!row)return json(res,403,{error:'هذا النموذج مخصص للمشمولين من طلبة التمهيدي. راجع شؤون الطلبة.'});
    if(action==='read')return json(res,200,{email:row.email});
    if(action==='show'&&row.email){
      const result=await db.pool.query('SELECT encrypted FROM prep22_accounts WHERE student_id=$1 AND telegram_id=$2',[row.student_id,actor.id]);
      return json(res,200,{password:portalSecret(botToken,row.student_id,result.rows[0].encrypted,true)});
    }
    if(action!=='save')return json(res,400,{});
    const validated=validatePrep22Credentials(email,password);
    if(validated.error)return json(res,400,{error:validated.error});
    const mail=validated.mail;
    const result=await db.pool.query(`UPDATE prep22_accounts SET email=$1,encrypted=$2,saved_at=now() WHERE student_id=$3 AND telegram_id=$4 AND email IS NULL RETURNING email`,[mail,portalSecret(botToken,row.student_id,password),row.student_id,actor.id]);
    if(!result.rowCount)return json(res,409,{error:'سُجل الحساب مسبقًا. أعد فتح النموذج.'});
    notifyPrepSaved(onPrepAccountSaved,row.student_id,actor.id);
    return json(res,200,{email:mail});
  }catch(err){return json(res,err.code==='23505'?409:400,{error:err.code==='23505'?'البريد مستخدم. راجع شؤون الطلبة.':'تعذر إكمال الطلب. أعد فتح النموذج أو راجع شؤون الطلبة.'});}
}

function prepAdminMenu(){
  const nav=document.querySelector('.sidebar nav');
  if(!nav)return;
  const btn=document.createElement('button');
  btn.className='nav';btn.dataset.prep22='1';btn.textContent='حسابات التمهيدي 22';nav.append(btn);
  btn.onclick=async()=>{
    try{
      const request=++sequence;
      const rows=await api('/prep22');
      if(request!==sequence)return;
      view='prep22';currentStage=null;setNav('prep22');btn.classList.add('active');
      document.querySelector('#breadcrumb').textContent='المعهد / حسابات التمهيدي';
      let saved=rows.filter(r=>r.email).length;
      setContent(head('حسابات التمهيدي • الدورة 22')+
        '<p id="prep22-counts"></p>'+ 
        '<p>يمكن تسجيل حساب الطالب غير المسجّل نيابةً عنه، أو نسخ وتنزيل بيانات الحسابات المكتملة لإنشائها في الموقع الدراسي.</p>'+
        '<p><a href="https://hz.turathalanbiaa.com/student/create/1" target="_blank" rel="noopener noreferrer">فتح إضافة طالب في الموقع الدراسي</a></p>'+
        '<label>بحث باسم الطالب أو بريده <input id="prep22-search" type="search" autocomplete="off"></label> <label>الحالة <select id="prep22-ready"><option value="pending" selected>بانتظار التسجيل</option><option value="saved">المسجّلون</option><option value="all">الكل</option></select></label>'+
        '<p><button type="button" class="primary" id="prep22-export">تنزيل بيانات المسجّلين (MD)</button></p>'+
        '<section id="prep22-manual" class="detail-section" hidden><h2 id="prep22-manual-title"></h2>'+
        '<form id="prep22-manual-form" autocomplete="off"><label>بريد الطالب الإلكتروني<input id="prep22-mail" type="email" dir="ltr" maxlength="254" required autocomplete="off"></label>'+
        '<label>كلمة مرور جديدة خاصة بالموقع الدراسي<input id="prep22-pwd" type="password" dir="ltr" minlength="6" maxlength="128" required autocomplete="new-password"></label>'+
        '<label>تأكيد كلمة المرور<input id="prep22-again" type="password" dir="ltr" minlength="6" maxlength="128" required autocomplete="new-password"></label>'+
        '<p>لا تستخدم كلمة مرور بريد الطالب أو تليغرام. سيظهر الحساب للطالب بعد الحفظ ويُشعر بذلك.</p>'+
        '<div class="form-actions"><button type="button" id="prep22-generate">توليد كلمة مرور جديدة</button> <button type="submit" class="primary" id="prep22-manual-save">حفظ بيانات الحساب</button> <button type="button" id="prep22-manual-cancel">إلغاء</button></div></form></section>'+
        '<p id="prep22-status" role="status"></p>'+
        '<div class="table-wrap"><table><thead><tr><th>رقم الطالب</th><th>الاسم</th><th>البريد الإلكتروني</th><th>الحالة</th><th>إنشاء الحساب</th></tr></thead><tbody id="prep22-rows"></tbody></table></div>');
      const root=document.querySelector('#prep22-rows'), search=document.querySelector('#prep22-search'), ready=document.querySelector('#prep22-ready'), status=document.querySelector('#prep22-status');
      const exportButton=document.querySelector('#prep22-export');
      const countLabel=document.querySelector('#prep22-counts'), manual=document.querySelector('#prep22-manual'), form=document.querySelector('#prep22-manual-form');
      const mail=document.querySelector('#prep22-mail'), pwd=document.querySelector('#prep22-pwd'), again=document.querySelector('#prep22-again');
      const saveButton=document.querySelector('#prep22-manual-save'), cancelButton=document.querySelector('#prep22-manual-cancel');
      let selected=null;
      function updateCounts(){
        saved=rows.filter(r=>r.email).length;
        countLabel.textContent='المشمولون '+rows.length+'، سجّلوا بياناتهم '+saved+'، المتبقون '+(rows.length-saved);
        exportButton.disabled=!saved;
      }
      function closeManual(){selected=null;form.reset();manual.hidden=true;}
      cancelButton.onclick=closeManual;
      document.querySelector('#prep22-generate').onclick=()=>{
        const alphabet='ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
        const bytes=crypto.getRandomValues(new Uint32Array(12));
        const generated=Array.from(bytes,n=>alphabet[n%alphabet.length]).join('');
        pwd.value=generated;again.value=generated;
        status.textContent='تم توليد كلمة مرور جديدة خاصة بالموقع.';
      };
      form.onsubmit=async event=>{
        event.preventDefault();event.stopPropagation();
        if(!selected||saveButton.disabled)return;
        if(pwd.value!==again.value){status.textContent='كلمتا المرور غير متطابقتين.';return;}
        const row=selected;
        saveButton.disabled=true;cancelButton.disabled=true;
        try{
          if(!await confirmAction('تأكيد تسجيل بيانات الحساب نيابةً عن الطالب: '+row.full_name+'؟'))return;
          if(request!==sequence||selected!==row)return;
          const data=await api('/prep22/'+row.id+'/register',{email:mail.value,password:pwd.value,passwordConfirmation:again.value,confirmed:true},'POST');
          if(request!==sequence)return;
          row.email=data.email;row.saved_at=data.saved_at;
          closeManual();updateCounts();draw();
          status.textContent='تم حفظ بيانات حساب الطالب '+row.full_name+' وإضافته إلى قائمة المسجلين.';
        }catch(err){status.textContent=err.message||'تعذر حفظ الحساب.';}
        finally{saveButton.disabled=false;cancelButton.disabled=false;}
      };
      updateCounts();
      exportButton.onclick=async()=>{
        if(exportButton.disabled)return;
        exportButton.disabled=true;
        try{
          if(!await confirmAction('يتضمن الملف كلمات مرور الموقع الدراسي الأصلية لجميع المسجلين المشمولين. احفظه في مكان آمن واحذفه بعد إنشاء الحسابات. هل تريد تنزيله؟'))return;
          if(request!==sequence)return;
          status.textContent='جارٍ تجهيز الملف…';
          const blob=await api('/prep22/registered.md',{purpose:'create-study-account',confirmed:true},'POST','blob');
          if(request!==sequence)return;
          const url=URL.createObjectURL(blob), link=document.createElement('a');
          link.href=url;link.download='prep22-registered.md';link.click();setTimeout(()=>URL.revokeObjectURL(url),10000);
          status.textContent='تم تجهيز ملف بيانات المسجلين بصيغة MD. احذفه بعد انتهاء العمل.';
        }catch(err){status.textContent=err.message||'تعذر تجهيز الملف.';}
        finally{exportButton.disabled=!saved;}
      };
      function draw(){
        const q=search.value.trim().toLowerCase();
        const matched=rows.filter(r=>(ready.value==='all'||(ready.value==='saved'?!!r.email:!r.email))&&(!q||[r.id,r.full_name,r.email].some(v=>String(v||'').toLowerCase().includes(q))));
        root.innerHTML=matched.map(r=>'<tr><td>'+esc(r.id)+'</td><td>'+esc(r.full_name)+'</td><td dir="ltr">'+esc(r.email||'—')+'</td><td>'+(r.email?'حُفظت البيانات':'بانتظار التسجيل')+'</td><td>'+(r.email?'<button type="button" data-prep-email="'+esc(r.id)+'">نسخ البريد</button> <button type="button" data-prep-password="'+esc(r.id)+'">نسخ كلمة مرور الموقع</button>':'<button type="button" data-prep-register="'+esc(r.id)+'">إدخال بيانات الحساب</button>')+'</td></tr>').join('');
        if(!matched.length)root.innerHTML='<tr><td colspan="5">لا توجد نتائج مطابقة.</td></tr>';
      }
      search.oninput=draw;ready.onchange=draw;
      root.addEventListener('click',async event=>{
        const register=event.target.closest('button[data-prep-register]');
        if(register){
          if(saveButton.disabled)return;
          const row=rows.find(r=>String(r.id)===register.dataset.prepRegister&&!r.email);
          if(!row)return;
          closeManual();selected=row;manual.hidden=false;
          document.querySelector('#prep22-manual-title').textContent='إدخال حساب: '+row.full_name;
          manual.scrollIntoView?.({block:'nearest'});mail.focus();return;
        }

        const control=event.target.closest('button[data-prep-email],button[data-prep-password]');
        if(!control)return;
        const id=control.dataset.prepEmail||control.dataset.prepPassword;
        const row=rows.find(r=>String(r.id)===id&&r.email);
        if(!row)return;
        if(!navigator.clipboard?.writeText){status.textContent='افتح لوحة الإدارة في متصفح يدعم الحافظة عبر HTTPS.';return;}
        control.disabled=true;
        status.textContent='جارٍ النسخ…';
        try{
          if(control.dataset.prepEmail){await navigator.clipboard.writeText(row.email);}
          else if(typeof ClipboardItem==='function'&&navigator.clipboard.write){
            // Keep the browser user gesture active; the secret is retrieved only for this one clipboard write.
            await navigator.clipboard.write([new ClipboardItem({'text/plain':api('/prep22/'+id+'/provision-password',{purpose:'create-study-account'},'POST').then(data=>new Blob([data.password],{type:'text/plain'}))})]);
          }else{
            const data=await api('/prep22/'+id+'/provision-password',{purpose:'create-study-account'},'POST');
            await navigator.clipboard.writeText(data.password);
          }
          status.textContent=control.dataset.prepEmail?'تم نسخ البريد للطالب '+row.full_name:'تم نسخ كلمة مرور الموقع للطالب '+row.full_name+'؛ الصقها في الحقلين مباشرة ثم امسح الحافظة.';
        }catch(err){status.textContent='تعذر النسخ. تحقّق من صلاحية الحافظة وافتح اللوحة في متصفح حديث.';}
        finally{control.disabled=false;}
      });
      draw();
    }catch(err){notify(err.message,true);}
  };
}
