'use strict';
// One explicitly authorized incident. Dates never roll forward with server time.
const TAG='discussion-outage-2026-11-28-29';
const DATES=['2026-11-28','2026-11-29'];
const {positiveInt,appError}=require('./integrity');
const {enqueueNotification}=require('./outbox');
async function initSchema(pool){
  await pool.query(`
    CREATE TABLE IF NOT EXISTS discussion_repair_campaigns (
      tag TEXT PRIMARY KEY, scanned_at TIMESTAMPTZ NOT NULL DEFAULT now(), summary JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS discussion_repair_cases (
      id SERIAL PRIMARY KEY, tag TEXT NOT NULL REFERENCES discussion_repair_campaigns(tag),
      slot_id INTEGER NOT NULL REFERENCES schedule_slots(id) ON DELETE RESTRICT,
      scheduled_date DATE NOT NULL, group_id INTEGER NOT NULL REFERENCES mubahatha_groups(id) ON DELETE RESTRICT,
      subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE RESTRICT,
      stage_season_id INTEGER NOT NULL REFERENCES stage_seasons(id) ON DELETE RESTRICT,
      teacher_id INTEGER NOT NULL REFERENCES teachers(id) ON DELETE RESTRICT,
      teacher_chat_id BIGINT NOT NULL, subject_name TEXT NOT NULL, group_title TEXT NOT NULL,
      stage_name TEXT NOT NULL, teacher_name TEXT NOT NULL,
      original_start TIMESTAMP NOT NULL, original_end TIMESTAMP NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','declined','skipped')),
      session_id INTEGER REFERENCES mubahatha_sessions(id) ON DELETE RESTRICT,
      decided_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE(tag,slot_id,scheduled_date)
    );
    CREATE TABLE IF NOT EXISTS discussion_repair_students (
      case_id INTEGER NOT NULL REFERENCES discussion_repair_cases(id) ON DELETE RESTRICT,
      student_id INTEGER NOT NULL REFERENCES students(id) ON DELETE CASCADE,
      telegram_id BIGINT NOT NULL, marked_at TIMESTAMPTZ,
      PRIMARY KEY(case_id,student_id)
    );
    -- A confirmed permanent student deletion must remove this student's repair
    -- receipt too, just like their attendance/enrollment records. Keep the case,
    -- teacher decision and every other student's receipt protected and intact.
    DO $repair_student_delete$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_constraint
        WHERE conrelid='discussion_repair_students'::regclass
          AND conname='discussion_repair_students_student_id_fkey'
          AND confdeltype<>'c') THEN
        ALTER TABLE discussion_repair_students
          DROP CONSTRAINT discussion_repair_students_student_id_fkey;
        ALTER TABLE discussion_repair_students
          ADD CONSTRAINT discussion_repair_students_student_id_fkey
          FOREIGN KEY(student_id) REFERENCES students(id) ON DELETE CASCADE;
      END IF;
    END $repair_student_delete$;`);
}
function createDiscussionOutageRepair(pool){
  async function transaction(fn){
    const c=await pool.connect();
    try{await c.query('BEGIN');const r=await fn(c);await c.query('COMMIT');return r;}
    catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  }
  const day=value=>value instanceof Date?value.toISOString().slice(0,10):String(value).slice(0,10);
  function context(r){
    return `المادة: ${r.subject_name}\nالمرحلة: ${r.stage_name}\nالمجموعة: ${r.group_title}\nالموعد الأصلي: ${day(r.scheduled_date)} الساعة ${new Date(r.original_start).toLocaleTimeString('ar-IQ',{timeZone:'Asia/Baghdad',hour:'2-digit',minute:'2-digit',hour12:false})} (بغداد)`;
  }
  async function audit(c,actor,action,r,details){
    await c.query(`INSERT INTO admin_audit_log(actor_id,action,entity_type,entity_id,after_data)
      VALUES($1,$2,'discussion_repair',$3,$4::jsonb)`,[actor,action,r.id,JSON.stringify({campaign:TAG,...details})]);
  }
  // Lock the same decision row used by the ordinary scheduler/teacher action.
  async function lockOccurrence(c,r){
    await c.query(`INSERT INTO slot_decisions(slot_id,scheduled_date) VALUES($1,$2)
      ON CONFLICT(slot_id,scheduled_date) DO NOTHING`,[r.slot_id,r.scheduled_date]);
    return (await c.query('SELECT * FROM slot_decisions WHERE slot_id=$1 AND scheduled_date=$2 FOR UPDATE',
      [r.slot_id,r.scheduled_date])).rows[0];
  }
  async function alreadyStarted(c,r,decision){
    if(decision.session_id||decision.decision)return true; // Includes intentional postponements.
    return (await c.query(`SELECT id FROM mubahatha_sessions WHERE group_id=$1
      AND opened_at<$3 AND closes_at>$2 LIMIT 1`,[r.group_id,r.original_start,r.original_end])).rowCount>0;
  }
  async function queue(){
    return transaction(async c=>{
      await c.query('SELECT pg_advisory_xact_lock(912611,29)');
      const done=(await c.query('SELECT summary FROM discussion_repair_campaigns WHERE tag=$1',[TAG])).rows[0];
      if(done)return {...done.summary,repeated:true};
      const rows=(await c.query(`WITH dates AS (SELECT unnest($1::date[]) AS day)
        SELECT sl.id AS slot_id,sl.group_id,sl.subject_id,sl.stage_season_id,sl.teacher_id,
          t.telegram_id AS teacher_chat_id,t.full_name AS teacher_name,sub.name AS subject_name,
          discussion_group_label(g.id) AS group_title,sg.name AS stage_name,dates.day AS scheduled_date,
          ((dates.day+make_time(sl.hour,sl.minute,0)) AT TIME ZONE 'Asia/Baghdad') AT TIME ZONE 'UTC' AS original_start,
          ((dates.day+make_time(sl.hour,sl.minute,0)+make_interval(hours=>sl.duration_hours)) AT TIME ZONE 'Asia/Baghdad') AT TIME ZONE 'UTC' AS original_end
        FROM schedule_slots sl CROSS JOIN dates
        JOIN mubahatha_groups g ON g.id=sl.group_id AND g.is_active=true
        JOIN stage_seasons ss ON ss.id=sl.stage_season_id AND ss.is_active=true
        JOIN stages sg ON sg.id=ss.stage_id AND sg.is_active=true
        JOIN subjects sub ON sub.id=sl.subject_id
        JOIN teachers t ON t.id=sl.teacher_id AND t.is_active=true AND t.telegram_id IS NOT NULL
        WHERE sl.is_active=true AND EXTRACT(DOW FROM dates.day)::int=sl.day_of_week
          AND participation_enabled(sl.subject_id,sl.stage_season_id)
          AND sl.created_at<=(((dates.day+make_time(sl.hour,sl.minute,0)) AT TIME ZONE 'Asia/Baghdad') AT TIME ZONE 'UTC')
          AND ((dates.day+make_time(sl.hour,sl.minute,0)) AT TIME ZONE 'Asia/Baghdad')<=now()
          AND NOT EXISTS(SELECT 1 FROM stage_calendar_blocks b WHERE b.stage_season_id=ss.id AND dates.day BETWEEN b.start_date AND b.end_date)
        ORDER BY sl.id,dates.day FOR SHARE OF sl,g,ss,sg,t`,[DATES])).rows;
      const summary={dates:DATES,considered:rows.length,excluded:0,queued:0,cases:[],excludedCases:[]};
      await c.query('INSERT INTO discussion_repair_campaigns(tag,summary) VALUES($1,$2::jsonb)',[TAG,JSON.stringify(summary)]);
      for(const r of rows){
        let decision=(await c.query('SELECT * FROM slot_decisions WHERE slot_id=$1 AND scheduled_date=$2',[r.slot_id,r.scheduled_date])).rows[0]||{};
        // An already-started occurrence is read-only, even when it has no slot decision row.
        const started=await alreadyStarted(c,r,decision);
        if(!started)decision=await lockOccurrence(c,r);
        if(started||await alreadyStarted(c,r,decision)){
          summary.excluded++;
          summary.excludedCases.push({teacher:r.teacher_name,subject:r.subject_name,group:r.group_title,
            date:day(r.scheduled_date),reason:decision.decision||'existing_session'});
          continue;
        }
        const item=(await c.query(`INSERT INTO discussion_repair_cases(tag,slot_id,scheduled_date,group_id,subject_id,
          stage_season_id,teacher_id,teacher_chat_id,subject_name,group_title,stage_name,teacher_name,original_start,original_end)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
          [TAG,r.slot_id,r.scheduled_date,r.group_id,r.subject_id,r.stage_season_id,r.teacher_id,r.teacher_chat_id,
            r.subject_name,r.group_title,r.stage_name,r.teacher_name,r.original_start,r.original_end])).rows[0];
        await enqueueNotification(c,{key:`${TAG}:teacher:${item.id}`,chatId:r.teacher_chat_id,priority:2,
          mark:{kind:'discussion_outage',caseId:item.id,role:'teacher'},
          text:`🔧 معالجة تعذّر تسجيل المباحثات\n\nأستاذنا الكريم، لم نجد بدءًا مسجلًا لهذا الموعد خلال فترة العطل. هل أقمتم هذه المباحثة فعلًا؟\n\n${context(r)}\n\nعند اختيار «نعم» نرسل لطلبة هذه المباحثة زر تسجيل حضورهم بأنفسهم. هذا السؤال وفرصة الحضور التصحيحية بلا مهلة انتهاء.`,
          extra:{reply_markup:{inline_keyboard:[[{text:'نعم، أقمت المباحثة',callback_data:`outage_yes:${item.id}`}],
            [{text:'لا، لم أقمها',callback_data:`outage_no:${item.id}`}]]}}});
        await audit(c,0,'discussion_repair_prompt',item,{slotId:r.slot_id,date:day(r.scheduled_date),teacherId:r.teacher_id});
        summary.queued++;summary.cases.push({id:item.id,teacher:r.teacher_name,subject:r.subject_name,group:r.group_title,date:day(r.scheduled_date)});
      }
      await c.query('UPDATE discussion_repair_campaigns SET summary=$2::jsonb WHERE tag=$1',[TAG,JSON.stringify(summary)]);
      return summary;
    });
  }
  async function decide(id,chatId,yes){
    id=positiveInt(id);chatId=positiveInt(chatId);
    return transaction(async c=>{
      const r=(await c.query(`SELECT r.* FROM discussion_repair_cases r JOIN teachers t ON t.id=r.teacher_id
        WHERE r.id=$1 AND r.tag=$2 AND r.teacher_chat_id=$3 AND t.telegram_id=$3 AND t.is_active=true FOR UPDATE OF r`,[id,TAG,chatId])).rows[0];
      if(!r)throw appError('هذه المعالجة ليست مسندة إلى حسابك.','FORBIDDEN',403);
      if(r.status!=='pending')return {status:r.status,repeated:true};
      const d=await lockOccurrence(c,r);
      if(await alreadyStarted(c,r,d)){
        await c.query("UPDATE discussion_repair_cases SET status='skipped',decided_at=now() WHERE id=$1",[id]);
        await audit(c,chatId,'discussion_repair_skipped',r,{reason:'already_started_or_decided'});
        return {status:'skipped'};
      }
      if(!yes){
        await c.query("UPDATE discussion_repair_cases SET status='declined',decided_at=now() WHERE id=$1",[id]);
        await c.query(`UPDATE slot_decisions SET decision='postponed',decided_at=now(),decided_by=$3,
          reason='أكد الأستاذ عدم إقامة المباحثة ضمن معالجة العطل' WHERE slot_id=$1 AND scheduled_date=$2`,[r.slot_id,r.scheduled_date,chatId]);
        await audit(c,chatId,'discussion_repair_declined',r,{});
        return {status:'declined'};
      }
      // A closed historical session, never a new live discussion and never a changed deadline.
      const session=(await c.query(`INSERT INTO mubahatha_sessions(group_id,teacher_id,title,held_on,opened_at,closes_at,
          is_closed,start_notifications_queued,end_notifications_queued)
        VALUES($1,$2,$3,$4,$5,$6,true,true,true) RETURNING *`,
        [r.group_id,r.teacher_id,`${r.subject_name} — معالجة عطل ${day(r.scheduled_date)}`,r.scheduled_date,r.original_start,r.original_end])).rows[0];
      await c.query(`UPDATE slot_decisions SET decision='confirmed',decided_at=now(),decided_by=$3,session_id=$4,
        reason='تأكيد الأستاذ انعقاد المباحثة ضمن معالجة العطل' WHERE slot_id=$1 AND scheduled_date=$2`,[r.slot_id,r.scheduled_date,chatId,session.id]);
      await c.query("UPDATE discussion_repair_cases SET status='confirmed',decided_at=now(),session_id=$2 WHERE id=$1",[id,session.id]);
      // Historical membership, enrollment and participation at the ORIGINAL time; new joiners cannot enter.
      const students=(await c.query(`WITH memberships AS (
        SELECT student_id,group_id,assigned_at,NULL::timestamp AS ended_at FROM group_memberships
        UNION ALL SELECT student_id,group_id,assigned_at,ended_at FROM group_membership_history)
        INSERT INTO discussion_repair_students(case_id,student_id,telegram_id)
        SELECT DISTINCT $1::int,st.id,st.telegram_id FROM memberships m JOIN students st ON st.id=m.student_id
        JOIN enrollments en ON en.student_id=st.id AND en.stage_season_id=$3
        WHERE m.group_id=$2 AND m.assigned_at<=$4 AND (m.ended_at IS NULL OR m.ended_at>$4)
          AND en.started_at<=$4 AND (en.ended_at IS NULL OR en.ended_at>$4)
          AND st.is_active=true AND st.telegram_id IS NOT NULL AND was_in_mubahatha(st.id,$5,$3,$4)
        ON CONFLICT DO NOTHING RETURNING student_id,telegram_id`,[id,r.group_id,r.stage_season_id,r.original_start,r.subject_id])).rows;
      for(const student of students)await enqueueNotification(c,{key:`${TAG}:student:${id}:${student.student_id}`,
        chatId:student.telegram_id,priority:2,mark:{kind:'discussion_outage',caseId:id,role:'student'},
        text:`🔧 تسجيل حضور مباحثة تعذّر تسجيلها أثناء العطل\n\nأكد الأستاذ إقامة المباحثة التالية:\n${context(r)}\n\nإن كنت قد حضرت هذه المباحثة فعلًا، اضغط «تسجيل حضوري». ضغطة واحدة تكفي، وهذه الفرصة التصحيحية بلا مهلة انتهاء.`,
        extra:{reply_markup:{inline_keyboard:[[{text:'✅ تسجيل حضوري',callback_data:`outage_attend:${id}`}]]}}});
      await audit(c,chatId,'discussion_repair_confirmed',r,{sessionId:session.id,students:students.length});
      return {status:'confirmed',queued:students.length,sessionId:session.id};
    });
  }
  async function attend(id,chatId){
    id=positiveInt(id);chatId=positiveInt(chatId);
    return transaction(async c=>{
      const r=(await c.query(`SELECT r.*,a.student_id,a.marked_at FROM discussion_repair_cases r
        JOIN discussion_repair_students a ON a.case_id=r.id JOIN students st ON st.id=a.student_id
        WHERE r.id=$1 AND r.tag=$2 AND r.status='confirmed' AND a.telegram_id=$3
          AND st.telegram_id=$3 AND st.is_active=true FOR UPDATE OF a FOR SHARE OF r`,[id,TAG,chatId])).rows[0];
      if(!r)throw appError('هذه المعالجة ليست متاحة لهذا الحساب.','FORBIDDEN',403);
      const rows=(await c.query(`INSERT INTO mubahatha_attendance(session_id,student_id,phase,marked_by,admin_note)
        SELECT $1,$2,phase,'student','تسجيل ذاتي ضمن معالجة عطل 28 و29 نوفمبر 2026'
        FROM unnest(ARRAY['start','end']) phase ON CONFLICT(session_id,student_id,phase) DO NOTHING RETURNING phase`,[r.session_id,r.student_id])).rows;
      await c.query('UPDATE discussion_repair_students SET marked_at=COALESCE(marked_at,now()) WHERE case_id=$1 AND student_id=$2',[id,r.student_id]);
      if(rows.length)await audit(c,chatId,'discussion_repair_attendance',r,{sessionId:r.session_id,studentId:r.student_id,records:rows.length});
      return {added:rows.length,repeated:!rows.length};
    });
  }
  async function status(){
    const campaign=(await pool.query('SELECT * FROM discussion_repair_campaigns WHERE tag=$1',[TAG])).rows[0]||null;
    const cases=(await pool.query(`SELECT r.id,r.teacher_name,r.subject_name,r.group_title,r.scheduled_date,r.status,r.session_id,
      (SELECT COUNT(*)::int FROM discussion_repair_students a WHERE a.case_id=r.id) AS students,
      (SELECT COUNT(*)::int FROM discussion_repair_students a WHERE a.case_id=r.id AND marked_at IS NOT NULL) AS attended
      FROM discussion_repair_cases r WHERE r.tag=$1 ORDER BY r.id`,[TAG])).rows;
    const deliveries=(await pool.query(`SELECT status,COUNT(*)::int AS count FROM notification_outbox
      WHERE dedupe_key LIKE $1 GROUP BY status`,[TAG+':%'])).rows;
    return {campaign,cases,deliveries};
  }
  return {queue,decide,attend,status};
}
module.exports={TAG,DATES,initSchema,createDiscussionOutageRepair};
