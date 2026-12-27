'use strict';
// أسبوع نشر الدروس يبدأ السبت؛ تقارير أسبوع الدرس الأخير تبقى متاحة حتى السبت التالي.
// لا نستنتج انتهاء المادة من جدول فارغ. الاستثناء الإداري الصريح مستقل عن الإرسال العادي.
const REPORTS_ENDED_MESSAGE = '✅ انتهى نشر دروس هذه المادة وانتهت مدة إرسال تقاريرها. تقاريرك السابقة محفوظة.';
const reportsEndedSql = (subject,season,localDate) => `COALESCE((
  SELECT ${localDate} >= (date_trunc('week',MAX(ls.lesson_date)+interval '2 days')+interval '6 days')::date
  FROM lesson_schedule_entries ls
  WHERE ls.subject_id=${subject} AND ls.stage_season_id=${season} AND ls.lessons_count>0
),false)`;
module.exports = {reportsEndedSql,REPORTS_ENDED_MESSAGE};
