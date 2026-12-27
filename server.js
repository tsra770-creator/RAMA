const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3000;
const PHONE=process.env.PHONE_NUMBER||'0795511711'; // קו הטלפון המשותף לכל המשחקים
const LEGACY_KEY=process.env.HOST_KEY||'';
const T={countdown:+process.env.T_COUNTDOWN||5000,intro:+process.env.T_INTRO||4500}; // אפשר לקצר בבדיקות

/* =================== שמירה =================== */
// Upstash אם הוגדר (נשאר גם אחרי פריסה מחדש), אחרת data.json
const URL_=process.env.UPSTASH_REDIS_REST_URL,TOK=process.env.UPSTASH_REDIS_REST_TOKEN,FILE=process.env.DATA_FILE||path.join(__dirname,'data.json');
const redis=c=>fetch(URL_,{method:'POST',headers:{Authorization:'Bearer '+TOK},body:JSON.stringify(c)}).then(r=>r.json()).then(r=>{if(r.error)throw Error(r.error);return r.result;});
const users=new Map(),sessions=new Map(),rooms=new Map();
const dirty=new Set();let flushTimer,fileStore={};
function mark(field){dirty.add(field);flushTimer??=setTimeout(flush,1500);}
const pack=field=>{
  if(field==='sess')return JSON.stringify([...sessions]);
  const k=field.slice(2);
  if(field[0]==='u')return users.has(k)?JSON.stringify(users.get(k)):null;
  const r=rooms.get(k);return r?JSON.stringify({...Object.fromEntries(KEEP.map(n=>[n,r[n]])),players:[...r.players],banned:[...r.banned]}):null;
};
async function flush(){
  flushTimer=null;const list=[...dirty];dirty.clear();
  try{
    if(URL_){for(const f of list){const v=pack(f);await redis(v===null?['HDEL','bazak2',f]:['HSET','bazak2',f,v]);}}
    else{for(const f of list){const v=pack(f);if(v===null)delete fileStore[f];else fileStore[f]=v;}fs.writeFileSync(FILE+'.tmp',JSON.stringify(fileStore));fs.renameSync(FILE+'.tmp',FILE);}
  }catch(e){console.error('שגיאת שמירה',e.message);list.forEach(mark);}
}
const KEEP=['code','uid','token','quizId','title','qs','i','phase','view','time','game','rev','locked','log','touched','created','opts','unveil'];
let legacy=null;
async function restore(){
  let all={};
  if(URL_){const a=await redis(['HGETALL','bazak2']);if(Array.isArray(a))for(let i=0;i<a.length;i+=2)all[a[i]]=a[i+1];else all=a||{};const old=await redis(['GET','bazak']);if(old)legacy=JSON.parse(old);}
  else if(fs.existsSync(FILE)){const o=JSON.parse(fs.readFileSync(FILE,'utf8'));if(o.quizzes&&!Object.keys(o).some(k=>k.startsWith('u:')))legacy=o;else all=o;}
  fileStore={...all};
  for(const [f,v] of Object.entries(all)){
    if(f==='sess')for(const [k,s] of JSON.parse(v))sessions.set(k,s);
    else if(f.startsWith('u:'))users.set(f.slice(2),JSON.parse(v));
    else if(f.startsWith('r:')){
      const o=JSON.parse(v),r=makeRoom(o.code,o.uid);Object.assign(r,o,{players:new Map(o.players),banned:new Set(o.banned)});
      if(['ready','intro','media','question'].includes(r.phase)){r.i--;r.phase='lobby';}else if(r.phase==='reveal')r.phase='lobby';
      r.players.forEach(p=>p.off=true);if(r.phase==='end')r.unveil=0;rooms.set(r.code,r);
      // אחרי הפעלה מחדש נותנים זמן להתחבר, ומי שלא חזר ללובי נמחק
      setTimeout(()=>{if(r.phase==='lobby'&&!r.locked){for(const [id,p] of r.players)if(p.off)r.players.delete(id);push(r);}},30000).unref();
    }
  }
}

/* =================== תמונות שהועלו =================== */
// נשמרות בנפרד ונטענות רק כשמבקשים, כדי שהעלייה של השרת תישאר מהירה
const MEDIA=path.join(path.dirname(FILE),'media'),mediaCache=new Map();
const TYPES={'image/jpeg':1,'image/png':1,'image/webp':1,'image/gif':1};
async function putMedia(id,v){
  if(URL_)await redis(['HSET','bazak2m',id,v]);else{fs.mkdirSync(MEDIA,{recursive:true});fs.writeFileSync(path.join(MEDIA,id),v);}
}
async function getMedia(id){
  let v=mediaCache.get(id);
  if(!v){v=URL_?await redis(['HGET','bazak2m',id]):fs.existsSync(path.join(MEDIA,id))?fs.readFileSync(path.join(MEDIA,id),'utf8'):null;
    if(v){mediaCache.set(id,v);if(mediaCache.size>60)mediaCache.delete(mediaCache.keys().next().value);}}
  return v;
}

// תמונה שאף משחק כבר לא משתמש בה נמחקת, כדי שהאחסון לא יתמלא
async function gcMedia(u){
  const used=new Set(JSON.stringify(u.quizzes).match(/\/m\/[a-f0-9]{32}/g)?.map(x=>x.slice(3)));
  for(const [id,[at]] of Object.entries(u.files||{}))if(!used.has(id)&&Date.now()-at>36e5&&![...rooms.values()].some(r=>r.qs.some(q=>q.image?.endsWith(id)))){
    delete u.files[id];mediaCache.delete(id);mark('u:'+u.id);
    try{if(URL_)await redis(['HDEL','bazak2m',id]);else fs.rmSync(path.join(MEDIA,id),{force:true});}catch(e){console.error(e.message);}
  }
}

/* =================== משתמשים =================== */
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const scrypt=(pw,salt)=>new Promise((ok,no)=>crypto.scrypt(pw,salt,32,(e,k)=>e?no(e):ok(k.toString('hex'))));
const DEFAULTS={streak:true,speed:true,read:true,lag:1,showPhone:true,phone:'',noButtons:false};
const newUser=(u,salt,hash)=>({id:crypto.randomUUID(),u,salt,hash,created:Date.now(),quizzes:{},history:[],names:{},roster:[],settings:{...DEFAULTS}});
const hits=new Map();
function limited(key,max,ms){ // הגבלת קצב, נגד ניחוש סיסמאות וקודים
  const now=Date.now(),h=(hits.get(key)||[]).filter(t=>now-t<ms);hits.set(key,h);
  return h.length>=max;
}
const hit=key=>{const h=hits.get(key)||[];h.push(Date.now());hits.set(key,h);};
const ipOf=req=>String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'').split(',').pop().trim();
const cookieOf=req=>(String(req.headers.cookie||'').match(/(?:^|;\s*)bz=([a-f0-9]{48})/)||[])[1];
const userOf=req=>{const c=cookieOf(req);if(!c)return null;const s=sessions.get(sha(c));return s&&s.exp>Date.now()?users.get(s.uid)||null:null;};
function openSession(req,res,user){
  const token=crypto.randomBytes(24).toString('hex');
  for(const [k,s] of sessions)if(s.exp<Date.now())sessions.delete(k);
  sessions.set(sha(token),{uid:user.id,exp:Date.now()+30*864e5});mark('sess');
  res.setHeader('Set-Cookie',`bz=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${req.headers['x-forwarded-proto']==='https'?'; Secure':''}`);
}

/* =================== חדרי משחק =================== */
function makeRoom(code,uid){
  return{code,uid,token:crypto.randomBytes(12).toString('hex'),quizId:'',title:'חידAI',qs:[],opts:{},i:-1,phase:'lobby',view:'answers',time:20,game:1,rev:0,locked:false,log:[],
    players:new Map(),banned:new Set(),start:0,end:0,paused:0,remain:0,created:Date.now(),touched:Date.now(),
    screens:new Set(),phones:new Set(),waiters:new Set(),timer:null,early:null};
}
function newCode(){let c;do c=String(crypto.randomInt(1000,10000));while(rooms.has(c));return c;}
const settingsOf=r=>({...DEFAULTS,...users.get(r.uid)?.settings});
const ranked=r=>[...r.players].sort((a,b)=>b[1].score-a[1].score);
const online=r=>[...r.players.values()].filter(p=>!p.off);
const allDone=r=>{const a=online(r);return a.length>0&&a.every(p=>p.choice!==null);};

function state(r,pid){
  const q=r.qs[r.i],shown=r.phase==='reveal',open=r.phase==='question';
  const all=ranked(r),S=settingsOf(r);
  const s={kosher:!!r.opts.kosher,hold:open?Math.max(0,r.start-Date.now()):0,code:r.code,phase:r.phase,paused:!!r.paused,view:r.view,i:r.i,total:r.qs.length,left:r.paused&&open?r.remain:Math.max(0,r.end-Date.now()),time:r.time,title:r.title,game:r.game,rev:r.rev,
    winners:r.opts.winners||5,sound:r.opts.sound!==false,
    type:q&&q.type,intro:r.phase==='intro'&&q?introOf(q,r):'',count:online(r).length,locked:r.locked,
    q:q&&(open||shown)?{text:q.text,options:q.options,image:q.image,video:q.video,audio:q.audio,clip:q.clip,correct:shown?q.correct:null}:r.phase==='media'&&q?{text:q.text,options:[],image:q.image,video:q.video,audio:q.audio,clip:q.clip}:null};
  if(pid===null){ // מסך ראשי
    s.phoneNumber=S.showPhone||r.opts.kosher?S.phone||PHONE:'';s.clean=!!S.noButtons;
    // טוענים מראש את התמונה/סרטון של השאלה הזו ושל הבאה
    s.preload=[r.qs[r.i],r.qs[r.i+1]].flatMap(x=>x?[x.video||x.audio||x.image]:[]).filter(Boolean);
    s.mc=r.mc&&{n:r.mc.n,act:r.mc.act,paused:r.mc.paused};
    s.players=all.map(([id,p])=>({id,name:p.name,score:p.score,phone:p.phone,off:!!p.off,gain:p.gain,streak:p.streak,
      done:p.choice!==null,choice:shown?p.choice:null,took:p.took,ok:shown&&q.correct>=0?p.choice===q.correct:null}));
    s.answered=all.filter(([,p])=>p.choice!==null).length;
    if(open&&q.correct>=0){const right=all.filter(([,p])=>p.choice===q.correct).length;s.live={right,wrong:s.answered-right};}
    if(shown)s.dist=q.options.map((_,n)=>all.filter(([,p])=>p.choice===n).length);
  }else{
    const k=all.findIndex(([id])=>id===pid);
    if(k>=0){const p=all[k][1];s.me={name:p.name,score:p.score,choice:p.choice,gain:shown?p.gain:0,streak:p.streak,rank:rankShown(r,k+1)?k+1:0};}
    s.gone=r.banned.has(pid);
  }
  return s;
}
const send=(r,c,pid)=>c.write('data:'+JSON.stringify(state(r,pid))+'\n\n');
function push(r){r.touched=Date.now();mark('r:'+r.code);r.screens.forEach(c=>send(r,c,null));r.phones.forEach(c=>send(r,c,c.pid));}
function changed(r){push(r);[...r.waiters].forEach(f=>f());}

/* =================== מהלך המשחק =================== */
const INTRO={survey:'זמן סקר!',joker:'שאלת ג׳וקר!'};
const introOf=(q,r)=>{
  if(q.intro==='none')return'';
  if(q.intro)return q.intro;
  if(r.opts.intros===false||!INTRO[q.type])return'';
  return(q.type==='survey'?r.opts.introSurvey:r.opts.introJoker)||INTRO[q.type];
};
// משתתף לא רואה את המקום שלו לפני שהוא הופיע על המסך הראשי
const rankShown=(r,rank)=>(r.phase==='reveal'&&r.view==='top')||(r.phase==='end'&&(!r.unveil||(rank>=r.unveil&&rank<=(r.opts.winners||5))));
const rankOf=(r,id)=>ranked(r).findIndex(([i])=>i===id)+1;
function autoNext(r){
  if(!r.opts.auto||r.phase!=='reveal'||r.paused)return;
  const q=r.qs[r.i],wait=r.opts.auto*1000+(q.type==='survey'&&r.view==='answers'?q.options.length*1900+1500:0);
  clearTimeout(r.timer);r.timer=setTimeout(()=>next(r),wait);
}
const stop=r=>{clearTimeout(r.timer);clearTimeout(r.early);};
function arm(r,ms){
  // מרווח חסד לשיחות טלפון: הקשה בשנייה האחרונה עוד בדרך
  const close=()=>{const late=online(r).some(p=>p.phone&&p.choice===null);if(late)r.timer=setTimeout(()=>reveal(r),1500);else reveal(r);};
  r.timer=setTimeout(close,ms);
  if(allDone(r))r.early=setTimeout(()=>reveal(r),3000);
}
function pause(r){
  if(r.phase!=='question'&&r.phase!=='lobby'&&r.phase!=='reveal')return;
  if(!r.paused){stop(r);r.paused=Date.now();r.remain=Math.max(0,r.end-r.paused);}
  else{const idle=Date.now()-r.paused;r.paused=0;if(r.phase==='question'){r.start+=idle;r.end=Date.now()+r.remain;arm(r,r.remain);}else autoNext(r);}
  changed(r);
}
function history(r){
  const u=users.get(r.uid);if(!u)return;
  const key=r.created+'-'+r.game;
  const item={key,quiz:r.quizId,title:r.title,date:new Date().toISOString(),scores:ranked(r).map(([,p])=>[p.name,p.score]),
    questions:r.log.filter(l=>!l.void).map(l=>{const q=r.qs[l.i];return{text:q?.text,options:q?.options,correct:l.correct,dist:(q?.options||[]).map((_,n)=>Object.values(l.ans).filter(a=>a[0]===n).length)};})};
  const k=u.history.findIndex(h=>h.key===key);
  if(k>=0){item.date=u.history[k].date;u.history[k]=item;}else u.history.unshift(item);
  u.history=u.history.slice(0,30);mark('u:'+u.id);
}
function finish(r){
  stop(r);r.paused=0;r.phase='end';r.unveil=(r.opts.winners||5)+1;history(r);changed(r);
  r.timer=setTimeout(()=>{r.unveil=0;changed(r);},90000); // אם אין מסך ראשי פתוח
}
function open(r){
  const q=r.qs[r.i];
  // ימות המשיח צריכה רגע להכין את ההקראה, ולכן הטלפון מקבל את השאלה קצת לפני המסך
  const lead=(r.opts.phoneRead!=='none'&&online(r).some(p=>p.phone)?(r.opts.phoneLead??1):0)*1000;
  r.phase='question';r.time=q.time;r.start=Date.now()+lead;r.end=r.start+r.time*1000;
  arm(r,lead+r.time*1000);changed(r);
}
const showSec=(q,r)=>q.show??r.opts.mediaSec;
const hasShow=(q,r)=>!!q.video||!!q.audio||(!!q.image&&showSec(q,r)>0);
function present(r){ // תמונה או סרטון בגדול, לפני שמופיעות התשובות
  const q=r.qs[r.i];
  if(!hasShow(q,r))return open(r);
  // סרטון ושמע: המסך מודיע כשהם נגמרים. הזמן הארוך כאן הוא רק לגיבוי
  const ms=q.video||q.audio?(q.clip.to?(q.clip.to-q.clip.from+30)*1000:600000):showSec(q,r)*1000;
  r.phase='media';r.mc={n:r.mc?.n||0,paused:false};r.end=Date.now()+ms;changed(r);
  r.timer=setTimeout(()=>open(r),ms);
}
function intro(r){
  if(!introOf(r.qs[r.i],r))return present(r);
  const ms=process.env.T_INTRO?T.intro:(r.opts.introSec||4.5)*1000;
  r.phase='intro';r.end=Date.now()+ms;changed(r);
  r.timer=setTimeout(()=>present(r),ms);
}
function ask(r){
  stop(r);r.paused=0;
  if(++r.i>=r.qs.length)return finish(r);
  r.players.forEach(p=>{p.choice=null;p.gain=0;p.took=0;});
  r.view='answers';r.time=r.qs[r.i].time;
  if(r.i!==0)return intro(r);
  r.phase='ready';r.end=Date.now()+T.countdown;changed(r);
  r.timer=setTimeout(()=>intro(r),T.countdown);
}
// הניקוד מחושב תמיד מחדש מתוך יומן התשובות, כך שאפשר לתקן תשובה נכונה גם בדיעבד
function recompute(r){
  r.players.forEach((p,id)=>{
    let score=0,streak=0,gain=0;
    for(const l of r.log){
      if(l.void||l.correct<0)continue;
      const a=l.ans[id];let g=0;
      if(a&&a[0]===l.correct){
        const base=l.base||1000;streak++;g=l.speed?base-base*(l.drop??.5)*Math.min(1,a[1]/(l.time*1000)):base;
        if(l.type==='joker')g*=l.mult??2;
        if(l.bonus)g+=Math.min(streak-1,l.cap??5)*(l.step??base/10);
        g=Math.round(g);
      }else streak=0;
      score+=g;if(l.i===r.i)gain=g;
    }
    p.score=Math.max(0,score+(p.bonus||0));p.streak=streak;p.gain=gain;
  });
}
function reveal(r){
  if(r.phase!=='question')return;
  stop(r);r.phase='reveal';r.view='answers';
  const q=r.qs[r.i],S=settingsOf(r);
  r.log=r.log.filter(l=>l.i!==r.i);
  r.log.push({i:r.i,correct:q.correct,type:q.type,time:r.time,speed:r.opts.speed??S.speed,bonus:r.opts.streak??S.streak,base:r.opts.points||1000,drop:(r.opts.speedDrop??50)/100,step:r.opts.streakStep??100,cap:r.opts.streakMax??5,mult:r.opts.jokerMult??2,
    ans:Object.fromEntries([...r.players].filter(([,p])=>p.choice!==null).map(([id,p])=>[id,[p.choice,p.took]]))});
  recompute(r);changed(r);autoNext(r);
}
function fixCorrect(r,i,correct){
  const q=r.qs[i],l=r.log.find(x=>x.i===i);
  if(!q||!l||q.correct<0||!Number.isInteger(correct)||correct<0||correct>=q.options.length)return{error:'אי אפשר לתקן את השאלה הזו'};
  q.correct=correct;l.correct=correct;l.void=false;r.rev++;
  recompute(r);
  // מתקנים גם בחידון השמור, לפעם הבאה
  const u=users.get(r.uid),row=u?.quizzes[r.quizId]?.rows.find(x=>String(x[0]).trim()===q.text);
  if(row){const raw=[2,3,4,5].map(n=>String(row[n]??'').trim()),at=raw.indexOf(q.options[correct]);if(at>=0){row[6]=at+1;mark('u:'+u.id);}}
  if(r.phase==='end')history(r);
  changed(r);return{ok:true};
}
function next(r){
  if(r.paused)return pause(r);
  if(r.phase==='question')return reveal(r);
  if(r.phase==='intro'){stop(r);return present(r);}
  if(r.phase==='media'){stop(r);return open(r);}
  const every=r.opts.topEvery;
  if(r.phase==='reveal'&&r.view==='answers'&&every&&(r.i+1)%every===0&&r.i+1<r.qs.length){stop(r);r.view='top';changed(r);return autoNext(r);}
  if(r.qs.length&&(r.phase==='lobby'||r.phase==='reveal'))ask(r);
}
function answer(r,id,n){
  const p=r.players.get(id),q=r.qs[r.i];
  if(r.paused||r.phase!=='question'||!p||p.choice!==null||!q||!Number.isInteger(n)||n<0||n>=q.options.length)return false;
  p.choice=n;
  // שיחת טלפון שומעת את ההקראה לפני שאפשר לענות, ולכן מקבלת זיכוי זמן
  const raw=Math.max(0,Date.now()-r.start);
  p.took=p.phone?Math.max(0,raw-settingsOf(r).lag*1000):raw;
  push(r);
  if(allDone(r))reveal(r);
  return true;
}
function join(r,id,name,phone){
  r.players.set(id,{name,phone,off:false,bonus:0,score:0,choice:null,gain:0,took:0,streak:0});
  if(r.log.length)recompute(r);
}
function freeName(r,name,id){let n=name,k=2;while([...r.players].some(([i,p])=>i!==id&&p.name===n))n=name.slice(0,15)+' '+k++;return n;}
function newRound(r){stop(r);r.paused=0;r.unveil=0;
  for(const [id,p] of r.players)if(p.off)r.players.delete(id);r.i=-1;r.game++;r.phase='lobby';r.view='answers';r.log=[];r.players.forEach(p=>{p.bonus=0;p.score=0;p.choice=null;p.gain=0;p.streak=0;});changed(r);}
function closeRoom(r){
  stop(r);rooms.delete(r.code);mark('r:'+r.code);
  r.screens.forEach(c=>c.end('data:{"closed":true}\n\n'));r.phones.forEach(c=>c.end('data:{"closed":true}\n\n'));
  [...r.waiters].forEach(f=>f());
}

// תמונה, סרטון או שמע: קישור, קובץ שהועלה לשרת, או קובץ שנשמר רק במחשב המקרין (local:)
function mediaOf(v){
  v=String(v||'').trim().slice(0,500);const m={image:'',video:'',audio:''},local=/^local:[a-f0-9]{32}\.([iva])$/.exec(v);
  if(local)m[{i:'image',v:'video',a:'audio'}[local[1]]]=v;
  else if(/^(https?:\/\/|\/m\/[a-f0-9]{32}$)/i.test(v))m[/\.(mp4|webm|ogv|mov|m4v)([?#].*)?$/i.test(v)?'video':/\.(mp3|wav|ogg|oga|m4a|aac|opus|flac)([?#].*)?$/i.test(v)?'audio':'image']=v;
  return m;
}
// הגדרות המדיה של השאלה: מאיפה עד איפה, עמעום, וכמה שניות תמונה בגדול
function mediaSettings(v){
  const p=new URLSearchParams(String(v||'')),from=num(p.get('from')??undefined,0,36000,0),to=num(p.get('to')??undefined,0,36000,0);
  return{clip:{from,to:to>from?to:0,fade:p.get('fade')==='1'},show:p.has('show')?num(p.get('show'),0,60,0):null};
}
/* שורה: שאלה, סוג, תשובה1..4, מספר נכונה, שניות, קישור לתמונה, פתיח, הגדרות מדיה */
function load(rows,time){
  return (Array.isArray(rows)?rows:[]).slice(0,300).map(row=>{
    const [t,kind,a,b,c,d,right,sec,img,pre,set]=Array.from({length:11},(_,k)=>String(row?.[k]??'').trim());
    const raw=[a,b,c,d],options=raw.filter(Boolean).map(o=>o.slice(0,200));
    const survey=/survey|סקר/i.test(kind),joker=/joker|ג.?וקר/i.test(kind);
    const n=Number(right)-1,correct=survey?-1:raw[n]?raw.slice(0,n).filter(Boolean).length:-2;
    if(!t||options.length<2||correct===-2)return null;
    return{text:t.slice(0,400),type:survey?'survey':joker?'joker':'trivia',options,correct,intro:pre.slice(0,60),
      ...mediaOf(img),...mediaSettings(set),time:num(Number(sec)||Number(time)||20,5,300,20),own:!!Number(sec)};
  }).filter(Boolean);
}

const oneOf=(v,list,d)=>list.includes(Number(v))?Number(v):d;
const num=(v,min,max,d)=>v===undefined||v===''||!Number.isFinite(Number(v))?d:Math.min(max,Math.max(min,Number(v)));
const cleanOpts=(o={})=>({time:num(o.time,5,300,20),shuffleQ:!!o.shuffleQ,shuffleA:!!o.shuffleA,
  points:Math.round(num(o.points,100,100000,1000)),
  // לא הוגדר במשחק? נשארים עם ההגדרה הכללית של החשבון
  speed:o.speed===undefined?undefined:!!o.speed,streak:o.streak===undefined?undefined:!!o.streak,
  speedDrop:Math.round(num(o.speedDrop,0,90,50)),streakStep:Math.round(num(o.streakStep,0,10000,100)),streakMax:Math.round(num(o.streakMax,1,50,5)),jokerMult:num(o.jokerMult,1,10,2),
  auto:num(o.auto,0,120,0),topEvery:oneOf(o.topEvery,[0,1,3,5,10],0),winners:oneOf(o.winners,[3,5],5),
  introSec:num(o.introSec,1,20,4.5),mediaSec:num(o.mediaSec,0,30,0),
  kosher:!!o.kosher,phoneRead:['all','question','none'].includes(o.phoneRead)?o.phoneRead:'all',phonePoints:o.phonePoints!==false,phoneLead:num(o.phoneLead,0,5,1),
  listOnly:!!o.listOnly,sound:o.sound!==false,intros:o.intros!==false,introSurvey:String(o.introSurvey||'').trim().slice(0,60),introJoker:String(o.introJoker||'').trim().slice(0,60)});
const mix=a=>{for(let i=a.length-1;i>0;i--){const j=crypto.randomInt(i+1);[a[i],a[j]]=[a[j],a[i]];}return a;};
function shuffled(qs,o={}){
  if(o.shuffleA)for(const q of qs){
    if(q.options.length<3)continue; // נכון / לא נכון נשאר בסדרו
    const right=q.options[q.correct];mix(q.options);if(q.correct>=0)q.correct=q.options.indexOf(right);
  }
  return o.shuffleQ?mix(qs):qs;
}

/* =================== נוכחות =================== */
const calls=new Map(); // שיחות טלפון פעילות
function setOff(r,id,off){
  const p=r?.players.get(id);if(!p||!!p.off===off)return;
  p.off=off;
  if(off&&r.phase==='lobby'&&!r.locked)r.players.delete(id); // לפני ההתחלה אין מה לשמור
  push(r);
}
setInterval(()=>{
  const now=Date.now();
  for(const [cid,c] of calls)if(!c.pending&&now-c.at>75000){calls.delete(cid);if(c.code&&![...calls.values()].some(x=>x.code===c.code&&x.pid===c.pid))setOff(rooms.get(c.code),c.pid,true);}
  for(const r of rooms.values())if(!r.screens.size&&!r.phones.size&&now-r.touched>24*36e5)closeRoom(r);
},5000).unref();

/* =================== קו טלפון (ימות המשיח) =================== */
// סימני פיסוק משנים אצל ימות המשיח את המנגינה של ההקראה, ולכן מנקים אותם. נקודה, מקף ו-= גם שוברים את ההודעה
const clean=s=>String(s)
  .replace(/(\d)\.(?=\d)/g,'$1 נקודה ')
  .replace(/([גזצץ])['׳’]/g,'$1\u05f3')
  .replace(/([א-ת])["״”](?=[א-ת])/g,'$1')
  .replace(/(?<!\d),|,(?!\d{3}(?!\d))/g,' ')
  .replace(/[.\-=&"'`|?!:;()\[\]{}<>*_#\r\n\t\u05be\u2013\u2014\u05f4\u201c\u201d\u2018\u2019\u2026]+/g,' ')
  .replace(/\s+/g,' ').trim();
// מספרי התשובות במילים, כדי שתשובה שהיא מספר לא תתחבר אליהם (1,100)
const NUMS=['אחת','שתיים','שלוש','ארבע'];
let varSeq=Date.now();
function yemot(u,res){
  const p=u.searchParams,num=String(p.get('ApiPhone')||'').slice(0,20),cid=String(p.get('ApiCallId')||num).slice(0,80);
  const reply=t=>{if(res.writableEnded||res.destroyed)return;res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8'});res.end(t);};
  if(!cid)return reply('go_to_folder=hangup');
  const pid='tel:'+(num||cid);
  let call=calls.get(cid);
  if(p.get('hangup')==='yes'){
    if(call){calls.delete(cid);const r=rooms.get(call.code);if(r){setOff(r,call.pid,true);if(r.phase==='question'&&allDone(r))reveal(r);}}
    return reply('ok');
  }
  const fresh=!call;
  if(fresh){call={pid,code:'',at:0,seen:new Set(),reads:new Map(),tries:0,heard:'',told:'',endTold:'',pending:null};calls.set(cid,call);}
  call.at=Date.now();
  const mine=Symbol();call.pending=mine;
  res.on('close',()=>{if(call.pending===mine)call.pending=null;});

  // messages: כל איבר הוא משפט נפרד, וביניהם ימות המשיח עושה הפסקה קצרה
  const read=(messages,kind,wait,digits=1,tag='')=>{
    const name=kind+(++varSeq);
    call.reads.set(name,tag);if(call.reads.size>40)call.reads.delete(call.reads.keys().next().value);
    call.pending=null;call.at=Date.now();
    // הכל בהודעה אחת: כל חלק נפרד מוכן ומוקרא לבדו, וזה מה שיצר את העיכוב
    reply(`read=t-${[].concat(messages).map(clean).filter(Boolean).join(', ')}=${name},no,${digits},${digits},${wait},No,yes,no,,,1,Ok,None`);
  };
  // רק ערכים חדשים, ורק של משתנים שאנחנו שאלנו
  const fresh_=[...p].filter(([k])=>/^[ck]\d+$/.test(k)&&!call.seen.has(k));
  fresh_.forEach(([k])=>call.seen.add(k));

  const askCode=msg=>read(msg||'הקישו את קוד המשחק','c',8,4);
  const enter=r=>{ // כניסה לחדר
    if(r.banned.has(pid)){calls.delete(cid);return reply('id_list_message=t-הוסרתם מהמשחק&go_to_folder=hangup');}
    const known=r.players.get(pid);
    if(!known){
      if(r.locked)return askCode('הכניסה למשחק הזה נעולה הקישו קוד אחר');
      const u_=users.get(r.uid);join(r,pid,freeName(r,u_?.names[num]||'טלפון '+(num||cid).slice(-4),pid),true);
    }
    r.players.get(pid).off=false;call.code=r.code;call.tries=0;call.heard=call.told=call.endTold='';push(r);
    return read(`ברוכים הבאים ${r.title}`,'k',1);
  };

  if(!call.code){
    const given=fresh_.filter(([k])=>k[0]==='c').pop();
    // אם השרת הופעל מחדש באמצע שיחה, משחזרים את החדר מהקוד שכבר הוקש
    const old=fresh&&[...p].filter(([k,v])=>/^c\d+$/.test(k)&&rooms.has(v)).pop();
    const code=old?old[1]:given&&call.reads.has(given[0])?given[1]:null;
    if(code===null)return askCode();
    const r=rooms.get(code);
    if(r)return enter(r);
    if(limited('code:'+(num||cid),6,600000)||++call.tries>=4){calls.delete(cid);return reply('id_list_message=t-לא נמצא משחק נסו שוב מאוחר יותר&go_to_folder=hangup');}
    hit('code:'+(num||cid));
    return askCode(/^\d{4}$/.test(code)?'הקוד שגוי נסו שוב':'');
  }

  const r=rooms.get(call.code);
  if(!r){call.code='';return askCode('המשחק נסגר להצטרפות למשחק אחר הקישו את הקוד');}
  const me=()=>r.players.get(pid);
  if(!me()){calls.delete(cid);return reply('id_list_message=t-הוסרתם מהמשחק&go_to_folder=hangup');}
  setOff(r,pid,false);
  const tag=()=>r.game+'_'+r.i;
  // הקשה נספרת רק לשאלה שבאמת הוקראה למתקשר הזה
  for(const [k,v] of fresh_){const t=call.reads.get(k);if(k[0]==='k'&&t===tag()&&/^[1-4]$/.test(v))answer(r,pid,v-1);}

  const openNow=()=>!r.paused&&r.phase==='question'&&me()?.choice===null;
  const news=()=>r.phase==='reveal'&&!r.paused&&call.told!==tag();
  const ended=()=>r.phase==='end'&&call.endTold!==String(r.game);
  const placed=()=>r.phase==='end'&&!!me()&&call.rankTold!==String(r.game)&&rankShown(r,rankOf(r,pid));
  const halted=()=>!!r.paused&&r.phase!=='end'&&call.pauseTold!==r.paused;
  const respond=()=>{
    if(rooms.get(r.code)!==r){call.code='';return askCode('המשחק נסגר להצטרפות למשחק אחר הקישו את הקוד');}
    if(!me()){calls.delete(cid);return reply('id_list_message=t-הוסרתם מהמשחק&go_to_folder=hangup');}
    // בסוף המשחק לא מנתקים: מודיעים את הניקוד וממשיכים להמתין למשחק הבא
    if(ended()){call.endTold=String(r.game);return read(`המשחק הסתיים צברתם ${me().score} נקודות`,'k',1);}
    if(placed()){call.rankTold=String(r.game);return read(`אתם במקום ${rankOf(r,pid)}`,'k',1);}
    if(halted()){call.pauseTold=r.paused;return read('המשחק בהשהיה','k',1);}
    if(openNow()){
      const q=r.qs[r.i],left=Math.max(1,Math.ceil((r.end-Date.now())/1000)),mode=settingsOf(r).read?r.opts.phoneRead||'all':'none';
      // המתנה קצרה להקשה: כך אם עברו שאלה, הטלפון מתעדכן כמעט מייד
      const wait=Math.max(1,Math.min(4,left));
      if(call.heard===tag()||mode==='none'){call.heard=tag();return read('הקישו את התשובה','k',wait,1,tag());}
      // עברו שאלה בזמן שעוד הקשיב לקודמת: אומרים לו, כדי שידע
      const skipped=call.heard&&call.told!==call.heard&&call.heard.split('_')[0]===String(r.game);
      call.heard=tag();
      const msg=[...(skipped?['שאלה חדשה']:[]),(introOf(q,r)?introOf(q,r)+' ':'')+q.text,...(mode==='all'?q.options.flatMap((o,n)=>[NUMS[n],o]):[])];
      return read(msg,'k',wait,1,tag());
    }
    if(news()){
      call.told=tag();const q=r.qs[r.i],p=me();
      return read(q.correct<0?'תודה':p.gain?(r.opts.phonePoints!==false?`נכון קיבלתם ${p.gain} נקודות`:'נכון'):'לא נכון','k',1);
    }
    read('ממתינים','k',1);
  };
  const ready=()=>rooms.get(r.code)!==r||!me()||openNow()||news()||ended()||placed()||halted();
  if(ready())return respond();
  const done=()=>{clearTimeout(t);r.waiters.delete(wake);if(call.pending===mine)respond();};
  const wake=()=>{if(ready())done();};
  const t=setTimeout(done,25000);r.waiters.add(wake);
  res.on('close',()=>{clearTimeout(t);r.waiters.delete(wake);});
}

/* =================== ממשק אישי =================== */
const mine=(u,code)=>{const r=rooms.get(String(code));return r&&r.uid===u.id?r:null;};
function roomView(r){
  return{code:r.code,token:r.token,title:r.title,phase:r.phase,opts:{kosher:!!r.opts.kosher,sound:r.opts.sound!==false},paused:!!r.paused,mediaPaused:!!r.mc?.paused,view:r.view,i:r.i,total:r.qs.length,locked:r.locked,
    questions:r.qs.map(q=>q.text),current:['ready','intro','media','question','reveal'].includes(r.phase)?r.qs[r.i]||null:null,
    played:r.log.slice().sort((a,b)=>a.i-b.i).map(l=>({i:l.i,text:r.qs[l.i]?.text,options:r.qs[l.i]?.options,correct:l.correct,survey:l.type==='survey',void:!!l.void,
      dist:(r.qs[l.i]?.options||[]).map((_,n)=>Object.values(l.ans).filter(a=>a[0]===n).length)})),
    players:ranked(r).map(([id,x])=>({id,name:x.name,score:x.score,phone:x.phone,off:!!x.off,done:x.choice!==null}))};
}
const profile=u=>({user:u.u,phone:u.settings?.phone||PHONE,sharedPhone:PHONE,images:Object.keys(u.files||{}).length,imagesKB:Object.values(u.files||{}).reduce((a,x)=>a+x[1],0),durable:!!URL_,quizzes:u.quizzes,history:u.history,names:u.names,roster:u.roster,settings:{...DEFAULTS,...u.settings},
  rooms:[...rooms.values()].filter(r=>r.uid===u.id).map(r=>({code:r.code,token:r.token,title:r.title,phase:r.phase,players:online(r).length,i:r.i,total:r.qs.length}))});
// פעולות על משחק רץ: גם מהאזור האישי וגם מהמסך הראשי
function control(r,d){
  const p=r.players.get(d.pid);
  switch(d.cmd){
    case 'next':next(r);break;
    case 'mediaend':if(r.phase==='media'&&d.n===r.i){stop(r);open(r);}break;
    // פקדי הנגינה: מהתחלה, עצירה והמשך. המסך מבצע
    case 'media':{const q=r.qs[r.i];if(!q||!(q.video||q.audio)||!['media','question','reveal'].includes(r.phase))break;
      r.mc={n:(r.mc?.n||0)+1,act:d.act==='restart'?'restart':'toggle',paused:d.act==='restart'?false:!r.mc?.paused,q:r.i};
      // בזמן עצירה שעון הגיבוי לא רץ, כדי שלא יקפוץ לתשובות
      if(r.phase==='media'){stop(r);if(!r.mc.paused)r.timer=setTimeout(()=>open(r),q.clip.to?(q.clip.to-q.clip.from+30)*1000:600000);}
      push(r);break;}
    case 'opt':{const k=d.key_;if(!['kosher','sound','auto','phoneLead','phonePoints','phoneRead','listOnly','topEvery'].includes(k))return{error:'הגדרה לא מוכרת'};
      r.opts=cleanOpts({...r.opts,[k]:d.value});
      const u=users.get(r.uid),z=u?.quizzes[r.quizId];if(z){z.opts=cleanOpts({...z.opts,[k]:d.value});mark('u:'+u.id);}changed(r);break;}
    case 'pause':pause(r);break;
    case 'top':if(r.phase==='reveal'){r.view=r.view==='top'?'answers':'top';changed(r);}break;
    case 'restart':newRound(r);break;
    case 'reset':stop(r);r.paused=0;r.players.clear();r.banned.clear();r.locked=false;r.log=[];r.game++;r.i=-1;r.phase='lobby';changed(r);break;
    case 'finish':if(r.i>=0&&r.phase!=='end')finish(r);break;
    case 'close':closeRoom(r);break;
    case 'addtime':if(r.phase==='question'&&!r.paused){stop(r);r.end+=10000;r.time+=10;arm(r,r.end-Date.now());push(r);}break;
    case 'jump':if(Number.isInteger(d.n)&&r.qs[d.n]){stop(r);r.i=d.n-1;if(r.phase==='lobby'||r.phase==='end')r.phase='reveal';ask(r);}break;
    case 'void':{const l=r.log.find(x=>x.i===(Number.isInteger(d.n)?d.n:r.i));if(l){l.void=!l.void;r.rev++;recompute(r);if(r.phase==='end')history(r);changed(r);}break;}
    case 'correct':return fixCorrect(r,d.n,d.correct);
    case 'lock':r.locked=!r.locked;push(r);break;
    case 'unveil':if(r.phase==='end'&&Number.isInteger(d.n)&&d.n>=0&&d.n<r.unveil){r.unveil=d.n;if(!d.n)stop(r);changed(r);}break;
    case 'rename':{const v=String(d.name||'').trim().slice(0,18);if(p&&v){p.name=freeName(r,v,d.pid);const u=users.get(r.uid);if(p.phone&&u){u.names[d.pid.slice(4)]=v;mark('u:'+u.id);}push(r);}break;}
    case 'score':if(p&&Number.isFinite(d.delta)){p.bonus=(p.bonus||0)+Math.max(-p.score,Math.round(d.delta));recompute(r);if(r.phase==='end')history(r);push(r);}break;
    case 'kick':if(p){r.players.delete(d.pid);r.banned.add(d.pid);changed(r);if(r.phase==='question'&&allDone(r))reveal(r);}break;
    default:return{error:'פעולה לא מוכרת'};
  }
  return{ok:true};
}
async function api(req,res,d){
  const ip=ipOf(req);
  if(d.cmd==='signup'||d.cmd==='login'){
    const name=String(d.user||'').trim().toLowerCase().slice(0,60),pw=String(d.pass||'');
    const found=[...users.values()].find(u=>u.u===name);
    if(d.cmd==='signup'){
      if(limited('signup:'+ip,8,36e5))return{error:'יותר מדי הרשמות, נסו מאוחר יותר'};
      if(name.length<3)return{error:'שם המשתמש צריך לפחות 3 תווים'};
      if(pw.length<6||pw.length>100)return{error:'הסיסמה צריכה לפחות 6 תווים'};
      if(found)return{error:'שם המשתמש תפוס'};
      if(users.size>=5000)return{error:'ההרשמה סגורה כרגע'};
      hit('signup:'+ip);
      const salt=crypto.randomBytes(16).toString('hex'),u=newUser(name,salt,await scrypt(pw,salt));
      if([...users.values()].some(x=>x.u===name))return{error:'שם המשתמש תפוס'};
      // ייבוא החידונים מהגרסה הקודמת, למי שיודע את קוד המנהל הישן
      if(legacy&&LEGACY_KEY&&d.oldKey===LEGACY_KEY){u.quizzes=legacy.quizzes||{};u.names=legacy.names||{};u.history=(legacy.history||[]).map(h=>({key:h.date,questions:[],...h}));legacy=null;}
      users.set(u.id,u);mark('u:'+u.id);openSession(req,res,u);return{ok:true,me:profile(u)};
    }
    if(limited('login:'+ip,12,6e5)||limited('login:'+name,12,6e5))return{error:'יותר מדי ניסיונות, נסו בעוד כמה דקות'};
    const hash=await scrypt(pw,found?.salt||'x');
    if(!found||!crypto.timingSafeEqual(Buffer.from(hash),Buffer.from(found.hash))){hit('login:'+ip);hit('login:'+name);return{error:'שם משתמש או סיסמה שגויים'};}
    openSession(req,res,found);return{ok:true,me:profile(found)};
  }
  const u=userOf(req);
  if(!u)return{error:'צריך להתחבר',auth:true};
  const save=()=>mark('u:'+u.id);
  let out={ok:true};
  switch(d.cmd){
    case 'me':break;
    case 'logout':{sessions.delete(sha(cookieOf(req)));mark('sess');res.setHeader('Set-Cookie','bz=; Path=/; Max-Age=0');return{ok:true};}
    case 'password':{
      const pw=String(d.pass||'');if(pw.length<6||pw.length>100)return{error:'הסיסמה צריכה לפחות 6 תווים'};
      u.salt=crypto.randomBytes(16).toString('hex');u.hash=await scrypt(pw,u.salt);save();
      for(const [k,s] of sessions)if(s.uid===u.id)sessions.delete(k);openSession(req,res,u);break;}
    case 'save':{
      const id=u.quizzes[d.id]?d.id:crypto.randomUUID();
      if(!u.quizzes[id]&&Object.keys(u.quizzes).length>=100)return{error:'הגעתם למקסימום של 100 משחקים'};
      const rows=(Array.isArray(d.rows)?d.rows:[]).slice(0,300).map(x=>Array.from({length:11},(_,k)=>String(x?.[k]??'').slice(0,500)));
      const o=d.opts||{},q={name:String(d.name||'משחק').slice(0,60),rows,updated:Date.now(),
        opts:cleanOpts(o)};
      if(JSON.stringify({...u.quizzes,[id]:q}).length>700000)return{error:'אין מקום: מחקו משחקים ישנים'};
      u.quizzes[id]=q;save();out.id=id;
      for(const r of rooms.values())if(r.uid===u.id&&r.quizId===id){
        r.opts=cleanOpts(q.opts);r.title=q.name;
        if(r.phase==='lobby'){const qs=shuffled(load(q.rows,q.opts.time),q.opts);if(qs.length)r.qs=qs;}
        else r.qs.forEach((x,i)=>{if(i>r.i&&!x.own)x.time=q.opts.time;});
        changed(r);
      }
      gcMedia(u);break;}
    case 'delete':delete u.quizzes[d.id];save();gcMedia(u);break;
    case 'upload':{
      const m=String(d.data||'').match(/^data:(image\/[a-z]+);base64,([A-Za-z0-9+\/=]+)$/);
      if(!m||!TYPES[m[1]])return{error:'אפשר להעלות רק תמונה'};
      if(m[2].length>600000)return{error:'התמונה גדולה מדי'};
      if(Object.keys(u.files||{}).length>=300)return{error:'הגעתם למקסימום של 300 תמונות'};
      if(limited('up:'+u.id,60,6e5))return{error:'יותר מדי העלאות, נסו בעוד כמה דקות'};
      hit('up:'+u.id);const id=crypto.randomBytes(16).toString('hex');await putMedia(id,d.data);(u.files??={})[id]=[Date.now(),Math.round(m[2].length*.75/1024)];save();return{ok:true,url:'/m/'+id};}
    case 'launch':{
      const z=u.quizzes[d.id];if(!z)return{error:'המשחק לא נמצא'};
      const qs=shuffled(load(z.rows,z.opts?.time),z.opts);if(!qs.length)return{error:'אין במשחק שאלות תקינות. בדקו שלכל שאלה יש 2 תשובות ותשובה נכונה'};
      // לחיצה חוזרת על 'הפעלה' לא פותחת עוד ועוד חדרים ריקים
      let r=(d.code&&mine(u,d.code))||[...rooms.values()].find(x=>x.uid===u.id&&x.quizId===d.id&&!x.players.size);
      if(!r){
        if([...rooms.values()].filter(x=>x.uid===u.id).length>=10)return{error:'יש כבר 10 משחקים פתוחים, סגרו אחד'};
        if(rooms.size>=1000)return{error:'השרת מלא כרגע'};
        r=makeRoom(newCode(),u.id);rooms.set(r.code,r);
      }
      r.qs=qs;r.title=z.name;r.quizId=d.id;r.opts=cleanOpts(z.opts);newRound(r);out={ok:true,code:r.code,token:r.token,n:qs.length};break;}
    case 'names':{
      const n={};for(const [k,v] of Object.entries(d.names||{}).slice(0,2000)){const num=String(k).replace(/\D/g,'').slice(0,15);if(num&&v)n[num]=String(v).slice(0,18);}
      u.names=n;save();break;}
    case 'roster':u.roster=[...new Set((Array.isArray(d.roster)?d.roster:[]).map(x=>String(x).trim().slice(0,18)).filter(Boolean))].slice(0,2000);save();break;
    case 'settings':{const s=d.settings||{};const o={...DEFAULTS,...u.settings};u.settings={streak:s.streak===undefined?o.streak:!!s.streak,speed:s.speed===undefined?o.speed:!!s.speed,read:!!s.read,showPhone:!!s.showPhone,lag:num(s.lag,0,5,1),phone:String(s.phone||'').replace(/[^\d*#\-]/g,'').slice(0,15),noButtons:!!s.noButtons};save();
      for(const r of rooms.values())if(r.uid===u.id)push(r);break;}
    case 'room':{const r=mine(u,d.code);return r?{ok:true,room:roomView(r)}:{error:'המשחק נסגר',closed:true};}
    default:{
      const r=mine(u,d.code);if(!r)return{error:'המשחק נסגר',closed:true};
      const o=control(r,d);return o.error?o:{ok:true,room:rooms.has(r.code)?roomView(r):null};
    }
  }
  return{...out,me:profile(u)};
}

/* =================== HTTP =================== */
const SEC={'X-Content-Type-Options':'nosniff','Referrer-Policy':'same-origin'};
const where=f=>[path.join(__dirname,f),path.join(__dirname,'public',f)].find(p=>fs.existsSync(p));
const page=(res,f,type='text/html',cache='no-cache')=>{const p=where(f);if(!p){res.writeHead(404);return res.end('missing '+f);}res.writeHead(200,{...SEC,'Content-Type':type+'; charset=utf-8','Cache-Control':cache});res.end(fs.readFileSync(p));};
const json=(res,o)=>{res.writeHead(200,{...SEC,'Content-Type':'application/json','Cache-Control':'no-store'});res.end(JSON.stringify(o));};
const body=(req,fn)=>{let b='';req.setEncoding('utf8');req.on('data',d=>{b+=d;if(b.length>1e6)req.destroy();});req.on('end',()=>Promise.resolve(fn(b)).catch(e=>{console.error(e);req.socket.destroy();}));};
// מי רשאי לשלוט במסך: בעל המשחק (מחובר) או מי שקיבל את קישור המסך
const hostOf=(req,r,token)=>!!r&&((token&&token===r.token)||userOf(req)?.id===r.uid);

const server=http.createServer({maxHeaderSize:128*1024},(req,res)=>{
  let u;try{u=new URL(req.url,'http://x');}catch{res.writeHead(400);return res.end();}
  if(u.pathname==='/yemot'){
    if(req.method==='POST')return body(req,b=>{new URLSearchParams(b).forEach((v,k)=>u.searchParams.append(k,v));yemot(u,res);});
    return yemot(u,res);
  }
  if(u.pathname==='/fonts.css')return page(res,'fonts.css','text/css','max-age=604800');
  const media=u.pathname.match(/^\/m\/([a-f0-9]{32})$/);
  if(media)return void getMedia(media[1]).then(v=>{
    const k=v&&v.match(/^data:([^;]+);base64,(.*)$/s);if(!k){res.writeHead(404);return res.end();}
    res.writeHead(200,{...SEC,'Content-Type':k[1],'Cache-Control':'public, max-age=31536000, immutable'});res.end(Buffer.from(k[2],'base64'));
  }).catch(()=>{res.writeHead(500);res.end();});
  const code=String(u.searchParams.get('code')||'');
  if(u.pathname==='/events'){
    const r=rooms.get(code),pid=String(u.searchParams.get('id')||'').slice(0,60),host=u.searchParams.has('host');
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','X-Accel-Buffering':'no'});
    if(!r||(host&&!hostOf(req,r,u.searchParams.get('key'))))return res.end('retry: 60000\ndata:{"closed":true}\n\n');
    res.pid=host?'':pid.startsWith('tel:')?'':pid;const set=host?r.screens:r.phones;set.add(res);
    if(!host){if(r.players.get(res.pid))r.players.get(res.pid).seen=Date.now();setOff(r,res.pid,false);}
    send(r,res,host?null:res.pid);
    const beat=setInterval(()=>res.write(':\n\n'),15000);
    req.on('close',()=>{clearInterval(beat);set.delete(res);
      // טלפון שנסגר: אחרי כמה שניות (לא בגלל רענון) מסומן כלא מחובר, הניקוד נשמר
      if(!host&&res.pid)setTimeout(()=>{if(rooms.get(r.code)===r&&![...r.phones].some(c=>c.pid===res.pid))setOff(r,res.pid,true);},6000).unref();});
    return;
  }
  if(u.pathname==='/room'){
    const ip=ipOf(req),r=rooms.get(code);
    if(limited('room:'+ip,30,6e5))return json(res,{error:'יותר מדי ניסיונות, נסו בעוד כמה דקות'});
    if(!r){hit('room:'+ip);return json(res,{error:'לא נמצא משחק עם הקוד הזה'});}
    const taken=new Set([...r.players.values()].map(p=>p.name)),all=users.get(r.uid)?.roster||[],listOnly=!!r.opts.listOnly&&all.length>0;
    if(r.opts.kosher)return json(res,{error:'המשחק הזה מתקיים בטלפון בלבד'});
    return json(res,{ok:true,title:r.title,listOnly,roster:all.filter(n=>!taken.has(n)).slice(0,listOnly?2000:60)});
  }
  if(req.method==='POST'){
    // רק JSON: מונע שליחת טפסים מאתרים אחרים בשם המשתמש
    if(!String(req.headers['content-type']||'').startsWith('application/json')){res.writeHead(415);return res.end();}
    return body(req,async b=>{
      let d;try{d=JSON.parse(b)||{};}catch{d={};}
      if(u.pathname==='/api')return json(res,await api(req,res,d));
      const r=rooms.get(String(d.code||''));
      if(u.pathname==='/host')return json(res,hostOf(req,r,d.key)?control(r,d):{error:'אין הרשאה למשחק הזה'});
      if(!r)return json(res,{error:'המשחק נסגר',closed:true});
      const id=String(d.id||'').slice(0,60);
      if(u.pathname==='/join'){
        const name=String(d.name||'').trim().slice(0,18);
        if(!name||id.length<8||id.startsWith('tel:'))return json(res,{error:'כתבו שם כדי להצטרף'});
        if(r.banned.has(id))return json(res,{error:'הוסרתם מהמשחק'});
        if(r.opts.kosher&&!r.players.has(id))return json(res,{error:'המשחק הזה מתקיים בטלפון בלבד'});
        const listed=users.get(r.uid)?.roster||[];
        if(r.opts.listOnly&&listed.length&&!r.players.has(id)&&!listed.includes(name))return json(res,{error:'במשחק הזה נכנסים רק עם שם מהרשימה'});
        if([...r.players].some(([i,p])=>i!==id&&p.name===name))return json(res,{error:'השם תפוס, בחרו שם אחר'});
        if(!r.players.has(id)){if(r.locked)return json(res,{error:'הכניסה למשחק נעולה'});if(r.players.size>=600)return json(res,{error:'המשחק מלא'});join(r,id,name,false);}
        r.players.get(id).off=false;push(r);return json(res,{ok:true});
      }
      // הדפדפן מודיע כשסוגרים את הכרטיסייה. השהייה קצרה כדי שרענון לא ייחשב יציאה
      if(u.pathname==='/leave'){const c=[...r.phones].filter(x=>x.pid===id);
        setTimeout(()=>{if(rooms.get(r.code)===r&&![...r.phones].some(x=>x.pid===id&&!c.includes(x)))setOff(r,id,true);},1500).unref();return json(res,{ok:true});}
      if(u.pathname==='/answer')return json(res,{ok:answer(r,id,d.choice)});
      res.writeHead(404);res.end();
    });
  }
  if(u.pathname==='/admin')return page(res,'admin.html');
  page(res,'index.html');
});
restore().then(()=>server.listen(PORT,()=>console.log(`חידAI פועל: http://localhost:${PORT}  |  אזור אישי: /admin`)))
.catch(e=>{console.error('טעינת הנתונים נכשלה',e.message);process.exit(1);});
for(const s of ['SIGTERM','SIGINT'])process.on(s,async()=>{clearTimeout(flushTimer);await flush();process.exit(0);});
