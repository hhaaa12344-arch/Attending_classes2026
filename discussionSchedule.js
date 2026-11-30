'use strict';
// Keep reading a small timetable independent of Telegram's multipart file uploads.
function scheduleMessages(slots,{dayNames,formatHour}){
  const heading='🗓️ جدول مباحثاتك الأسبوعي\nجميع المواعيد بتوقيت بغداد.';
  const messages=[];let text=heading;
  for(const s of slots){
    const block=`\n\n📅 ${dayNames[s.day_of_week]} — ${formatHour(s.hour,s.minute)}\n${s.stage_name}\n${s.subject_name} — ${s.group_title||s.group_number||''}`;
    if(text.length+block.length>3500){messages.push(text);text=heading;}
    text+=block;
  }
  if(slots.length)messages.push(text);
  return messages;
}
module.exports={scheduleMessages};
