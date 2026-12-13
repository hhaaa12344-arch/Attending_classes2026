'use strict';
const {positiveInt,appError}=require('./integrity');
function createStudentExamDraft(pool){
  const transactions=require('./academicTransactions').createAcademicTransactions(pool);
  async function get(attemptId,studentId){
    const attempt=(await pool.query(`SELECT a.id,a.exam_id,a.student_id,a.submitted_at,a.score,a.correct_count,a.total_questions,
      e.exam_number,e.max_score,e.title,sub.name AS subject_name,
      greatest(e.closes_at AT TIME ZONE 'UTC',w.closes_at) AS deadline FROM exam_attempts a
      JOIN exams e ON e.id=a.exam_id JOIN subjects sub ON sub.id=e.subject_id
      LEFT JOIN exam_student_windows w ON w.exam_id=e.id AND w.student_id=a.student_id
      WHERE a.id=$1 AND a.student_id=$2`,[positiveInt(attemptId),positiveInt(studentId)])).rows[0];
    if(!attempt)throw appError('غير مصرح.','FORBIDDEN',403);
    if(attempt.submitted_at)return {attempt,questions:[],answered:0};
    if(!await transactions.isExamAvailable(attempt.exam_id,studentId))throw appError('الامتحان غير متاح الآن.','EXAM_CLOSED');
    // Never select correctness or answer keys into a live student's view.
    const questions=(await pool.query(`SELECT q.id,q.question_type,q.prompt,q.options,q.position,ans.answer
      FROM exam_questions q LEFT JOIN exam_answers ans ON ans.question_id=q.id AND ans.attempt_id=$1
      WHERE q.exam_id=$2 ORDER BY q.position,q.id`,[attemptId,attempt.exam_id])).rows;
    return {attempt,questions,answered:questions.filter(q=>q.answer!==null).length};
  }
  async function save(attemptId,questionId,answer,studentId){
    // Owner, deadline, submission and choice are checked again under the attempt lock.
    return transactions.submitAnswer(positiveInt(attemptId),positiveInt(questionId),answer,
      {studentId:positiveInt(studentId),replace:true,reviewMode:true});
  }
  async function submit(attemptId,studentId){
    return transactions.finalizeAttempt(positiveInt(attemptId),
      {studentId:positiveInt(studentId),requireComplete:true,requireOpen:true});
  }
  async function finalizeExpired(){
    const attempts=(await pool.query(`SELECT a.id,a.student_id FROM exam_attempts a JOIN exams e ON e.id=a.exam_id
      WHERE a.review_mode=true AND a.submitted_at IS NULL AND e.status='published' AND e.closes_at<=now()
        AND NOT EXISTS(SELECT 1 FROM exam_student_windows w WHERE w.exam_id=e.id AND w.student_id=a.student_id AND w.closes_at>now())
      ORDER BY a.id LIMIT 100`)).rows;
    let finalized=0;
    for(const a of attempts)if(await transactions.finalizeAttempt(a.id,{onlyIfClosed:true,studentId:a.student_id}))finalized++;
    return finalized;
  }
  return {get,save,submit,finalizeExpired};
}
const optionsFor=q=>q.question_type==='tf'?['صح','خطأ']:(Array.isArray(q.options)?q.options:JSON.parse(q.options||'[]'));
function deadlineText(attempt){
  return attempt.deadline?'\n⏰ الإغلاق بتوقيت بغداد: '+new Date(attempt.deadline).toLocaleString('ar-IQ',{timeZone:'Asia/Baghdad',hour12:false})+'، ثم تُحتسب الإجابات المحفوظة تلقائيًا.':'';
}
function questionView(draft,questionId,limitText){
  const {questions,attempt}=draft;
  const index=questions.findIndex(q=>q.id===questionId),q=questions[index];
  if(!q)throw appError('استُبعد السؤال. افتح مراجعة الإجابات.','QUESTION_REMOVED');
  const view=require('./examQuestionView').buildExamQuestionView({header:`السؤال ${index+1} من ${questions.length}:`,prompt:q.prompt,
    options:optionsFor(q),callbackFor:i=>`stex_ans:${attempt.id}:${q.id}:${i}`,limitText});
  view.text+=q.answer!==null?`\n\nإجابتك المحفوظة: ${q.answer}\nيمكنك اختيار إجابة أخرى قبل التسليم.`:'\n\nلم تحفظ إجابة لهذا السؤال بعد.';
  view.text+=deadlineText(attempt);
  const nav=[];
  if(index>0)nav.push({text:'⬅️ السابق',callback_data:`stex_go:${attempt.id}:${questions[index-1].id}`});
  if(index<questions.length-1)nav.push({text:'التالي ➡️',callback_data:`stex_go:${attempt.id}:${questions[index+1].id}`});
  if(nav.length)view.rows.push(nav);
  view.rows.push([{text:'📋 مراجعة الإجابات',callback_data:`stex_check:${attempt.id}`}]);
  return view;
}
function reviewView(draft){
  const {attempt,questions,answered}=draft;
  const rows=[];
  for(let i=0;i<questions.length;i+=5)rows.push(questions.slice(i,i+5).map((q,n)=>({
    text:`${i+n+1} ${q.answer!==null?'✅':'⬜'}`,callback_data:`stex_go:${attempt.id}:${q.id}`})));
  if(questions.length&&answered===questions.length)rows.push([{text:'📤 تسليم نهائي',callback_data:`stex_submit:${attempt.id}`}]);
  const missing=questions.map((q,i)=>q.answer===null?i+1:null).filter(Boolean);
  const text=`📋 مراجعة إجابات الامتحان\n${attempt.subject_name} — الشهري ${attempt.exam_number}\n\nحُفظت إجابات ${answered} من ${questions.length} سؤالًا.`+
    (missing.length?`\nأسئلة لم تُجب عنها: ${missing.join('، ')}`:'\nأجبت عن جميع الأسئلة. لم يُسلَّم الامتحان بعد.')+
    '\n\n✅ مجاب · ⬜ غير مجاب\nاضغط رقم أي سؤال لمراجعة إجابتك وتعديلها. تُحفظ التعديلات حتى تختار التسليم النهائي أو ينتهي وقت الامتحان.'+deadlineText(attempt);
  return {text,rows};
}
module.exports={createStudentExamDraft,questionView,reviewView,optionsFor};
