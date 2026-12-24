const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3000, KEY=process.env.HOST_KEY||String(crypto.randomInt(100000,999999));

const G={phase:'lobby',view:'answers',i:-1,qs:[],players:new Map(),start:0,end:0,time:20,locked:false,
  names:{},quizzes:{},history:[],title:'בזק!',banned:new Set(),game:Date.now()%100000,
  settings:{phone:'',streak:true,speed:true}};

/* ---------- שמירה: Upstash אם הוגדר, אחרת data.json ---------- */
const URL_=process.env.UPSTASH_REDIS_REST_URL,TOK=process.env.UPSTASH_REDIS_REST_TOKEN,FILE=path.join(__dirname,'data.json');
const redis=c=>fetch(URL_,{method:'POST',headers:{Authorization:'Bearer '+TOK},body:JSON.stringify(c)}).then(r=>r.json()).then(r=>{if(r.error)throw Error(r.error);return r.result;});
const KEEP=['names','quizzes','history','title','qs','i','phase','time','game','settings','locked'];
let dirty;
function save(){dirty??=setTimeout(async()=>{dirty=null;
  const d=JSON.stringify({...Object.fromEntries(KEEP.map(k=>[k,G[k]])),players:[...G.players],banned:[...G.banned]});
  try{URL_?await redis(['SET','bazak',d]):fs.writeFileSync(FILE,d);}catch(e){console.error('שגיאת שמירה',e.message);}},1500);}
async function restore(){
  const d=URL_?await redis(['GET','bazak']):fs.existsSync(FILE)&&fs.readFileSync(FILE,'utf8');
  if(!d)return;const o=JSON.parse(d);
  KEEP.forEach(k=>{if(o[k]!==undefined)G[k]=k==='settings'?{...G.settings,...o[k]}:o[k];});
  G.players=new Map(o.players);G.banned=new Set(o.banned);
  if(G.phase==='question'||G.phase==='ready'){G.i--;G.phase='lobby';}else if(G.phase==='reveal')G.phase='lobby';
}

/* ---------- מצב ושידור ---------- */
const screens=new Set(),phones=new Set(),waiters=new Set();
const ranked=()=>[...G.players].sort((a,b)=>b[1].score-a[1].score);

function state(id){
  const q=G.qs[G.i], shown=G.phase==='reveal';
  const all=ranked();
  const s={phase:G.phase,view:G.view,i:G.i,total:G.qs.length,left:Math.max(0,G.end-Date.now()),time:G.time,title:G.title,game:G.game,
    type:q&&q.type,count:all.length,locked:G.locked,
    q:q&&(G.phase==='question'||shown)?{text:q.text,options:q.options,image:q.image,correct:shown?q.correct:null}:null};
  if(id===null){ // מסך ראשי
    s.phoneNumber=G.settings.phone;
    s.players=all.map(([pid,p])=>({id:pid,name:p.name,score:p.score,phone:p.phone,gain:p.gain,prev:p.prevRank,streak:p.streak,
      done:p.choice!==null,ok:shown&&q.correct>=0?p.choice===q.correct:null}));
    s.answered=all.filter(([,p])=>p.choice!==null).length;
    if(shown){
      s.dist=q.options.map((_,n)=>all.filter(([,p])=>p.choice===n).length);
      const f=all.filter(([,p])=>p.choice===q.correct).sort((a,b)=>a[1].took-b[1].took)[0];
      s.fastest=f?{name:f[1].name,sec:(f[1].took/1000).toFixed(1)}:null;
    }
  } else {
    const k=all.findIndex(([pid])=>pid===id);
    if(k>=0){const p=all[k][1];s.me={name:p.name,score:p.score,choice:p.choice,gain:shown?p.gain:0,streak:p.streak,rank:k+1};}
  }
  return s;
}
const send=(c,id)=>c.write('data:'+JSON.stringify(state(id))+'\n\n');
function push(){save();screens.forEach(c=>send(c,null));phones.forEach(c=>send(c,c.pid));}
function changed(){push();[...waiters].forEach(f=>f());}

/* ---------- מהלך המשחק ---------- */
let timer,early;
const stop=()=>{clearTimeout(timer);clearTimeout(early);};
const active=()=>[...G.players.values()].filter(p=>!p.off);
const allDone=()=>active().length>0&&active().every(p=>p.choice!==null);

function finish(){
  stop();G.phase='end';
  G.history=[{title:G.title,date:new Date().toISOString(),scores:ranked().map(([,p])=>[p.name,p.score])},...G.history].slice(0,50);
  changed();
}
function ask(){
  stop();
  if(++G.i>=G.qs.length)return finish();
  G.players.forEach(p=>{p.choice=null;p.gain=0;p.took=0;});
  const q=G.qs[G.i];
  const wait=q.type==='joker'?5000:G.i===0?5000:3000;
  G.time=q.time;G.phase='ready';G.view='answers';G.end=Date.now()+wait;G.start=G.end;
  changed();
  timer=setTimeout(()=>{
    G.phase='question';G.start=Date.now();G.end=G.start+G.time*1000;
    // מרווח חסד לשיחות טלפון: הקשה בשנייה האחרונה עוד בדרך
    const close=()=>{const late=active().some(p=>p.phone&&p.choice===null);if(late)timer=setTimeout(reveal,1500);else reveal();};
    timer=setTimeout(close,G.time*1000);
    if(allDone())early=setTimeout(reveal,3000);
    changed();
  },wait);
}
function reveal(){
  if(G.phase!=='question')return;
  stop();G.phase='reveal';G.view='answers';
  const q=G.qs[G.i];
  ranked().forEach(([,p],k)=>p.prevRank=k+1);
  G.players.forEach(p=>{
    if(q.correct<0)return;
    if(p.choice===q.correct){
      p.streak=(p.streak||0)+1;
      let pts=G.settings.speed?1000-500*Math.min(1,p.took/(G.time*1000)):1000;
      if(q.type==='joker')pts*=2;
      if(G.settings.streak)pts+=Math.min(p.streak-1,5)*100;
      p.gain=Math.round(pts);p.score+=p.gain;
    } else p.streak=0;
  });
  changed();
}
function next(){
  if(G.phase==='question')return reveal();
  if(G.phase==='reveal'&&G.qs[G.i].correct>=0){
    if(G.view==='answers'){G.view='board';return changed();}
    if(G.view==='board'){G.view='top';return changed();}
  }
  if(G.qs.length&&(G.phase==='lobby'||G.phase==='reveal'))ask();
}
function answer(id,n){
  const p=G.players.get(id),q=G.qs[G.i];
  if(!p||p.choice!==null||!q||!Number.isInteger(n)||n<0||n>=q.options.length)return;
  if(G.phase!=='question'&&!(G.phase==='ready'&&p.phone))return;
  p.choice=n;
  // שיחת טלפון שומעת את ההקראה לפני שאפשר לענות, ולכן מקבלת זיכוי זמן
  const raw=Math.max(0,Date.now()-G.start);
  p.took=p.phone?Math.max(Math.min(raw,1500),raw-(p.lag||0)):raw;
  push();
  if(G.phase==='question'&&allDone())reveal();
}
const join=(id,name,phone)=>G.players.set(id,{name,phone,score:0,choice:null,gain:0,took:0,streak:0,prevRank:0});
function newRound(){stop();G.i=-1;G.game++;G.phase='lobby';G.players.forEach(p=>{p.score=0;p.choice=null;p.gain=0;p.streak=0;p.prevRank=0;});changed();}

/* שורה: שאלה, סוג, תשובה1..4, מספר נכונה, שניות, קישור לתמונה */
function load(rows,time){
  return (Array.isArray(rows)?rows:[]).map(r=>{
    const [t,kind,a,b,c,d,right,sec,img]=Array.from({length:9},(_,k)=>String(r?.[k]??'').trim());
    const raw=[a,b,c,d],options=raw.filter(Boolean);
    const survey=/survey|סקר/i.test(kind),joker=/joker|ג.?וקר/i.test(kind);
    const n=Number(right)-1,correct=survey?-1:raw[n]?raw.slice(0,n).filter(Boolean).length:-2;
    if(!t||options.length<2||correct===-2)return null;
    return{text:t,type:survey?'survey':joker?'joker':'trivia',options,correct,
      image:/^https?:\/\//i.test(img)?img:'',time:Math.min(120,Math.max(5,Number(sec)||Number(time)||20))};
  }).filter(Boolean);
}

/* ---------- קו טלפון (ימות המשיח) ---------- */
const clean=s=>String(s).replace(/[.\-=&,"'|]/g,' ');
const speechMs=t=>Math.round(t.length/13*1000)+500; // הערכת משך ההקראה
let seq=0;const told=new Map(),heard=new Map(),line=new Map();
function yemot(u,res){
  const p=u.searchParams,num=p.get('ApiPhone')||p.get('ApiCallId'),id='tel:'+num;
  const reply=t=>{if(res.writableEnded||res.destroyed)return;res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8'});res.end(t);};
  const known=G.players.get(id);
  if(p.get('hangup')==='yes'){if(known){known.off=true;heard.delete(id);if(G.phase==='question'&&allDone())reveal();else push();}return reply('ok');}
  if(!num||G.banned.has(id))return reply('go_to_folder=hangup');
  const isNew=!known;
  const enter=()=>{if(G.players.has(id))return true;if(G.locked)return false;join(id,G.names[num]||'טלפון '+String(num).slice(-4),true);push();return true;};
  if(!enter())return reply('id_list_message=t-הכניסה למשחק נעולה&go_to_folder=hangup');
  G.players.get(id).off=false;
  const mine=++seq;line.set(id,mine); // רק הבקשה האחרונה של כל מתקשר פעילה
  const pre=`a_${G.game}_${G.i}_`;
  for(const [k,v] of p)if(k.startsWith(pre))answer(id,Number(v)-1);
  const read=(msg,name,wait)=>reply(`read=t-${clean(msg)}=${name}${++seq},no,1,1,${wait},No,yes,no,,,1,Ok,None`);
  const tag=()=>G.game+'_'+G.i;
  const open=()=>(G.phase==='question'||G.phase==='ready')&&G.players.get(id)?.choice===null;
  const fresh=()=>open()&&heard.get(id)!==tag();
  const news=()=>G.phase==='reveal'&&told.get(id)!==tag();
  const left=()=>(G.phase==='ready'?G.end+G.time*1000:G.end)-Date.now();
  const respond=()=>{
    if(G.banned.has(id))return reply('go_to_folder=hangup');
    if(!enter())return reply('go_to_folder=hangup');
    const me=G.players.get(id);
    if(open()){
      const q=G.qs[G.i],first=heard.get(id)!==tag();
      const msg=first?(q.type==='joker'?'שאלת ג\'וקר ניקוד כפול ':'')+q.text+' '+q.options.map((o,n)=>`${o} הקישו ${n+1}`).join(' '):'הקישו את התשובה';
      const say=speechMs(msg);
      if(first){heard.set(id,tag());me.lag=Math.max(0,say-Math.max(0,G.start-Date.now()));}
      // ההמתנה להקשה מתחילה אחרי ההקראה, לכן מקזזים את משך ההקראה כדי שהתוצאה תגיע בזמן
      return read(msg,`a_${G.game}_${G.i}_`,Math.max(3,Math.ceil((left()-say)/1000)+1));
    }
    if(G.phase==='end')return reply(`id_list_message=t-המשחק הסתיים צברתם ${me.score} נקודות&go_to_folder=hangup`);
    if(news()){told.set(id,tag());
      const k=ranked().findIndex(([pid])=>pid===id)+1;
      return read((G.qs[G.i].correct<0?'תודה':me.gain?'תשובה נכונה':'לא הפעם')+` יש לכם ${me.score} נקודות מקום ${k}`,'w_',1);}
    read('ממתינים','w_',1);
  };
  const ready=()=>fresh()||news()||G.phase==='end'||G.banned.has(id)||!G.players.has(id);
  // מתקשר חדש שומע ברוכים הבאים מיד, במקום שקט עד השאלה
  if(isNew&&!open()&&G.phase!=='end')return read('ברוכים הבאים '+(G.names[num]||'')+' הצטרפתם למשחק המתינו לשאלה','w_',1);
  // מי שעוד לא ענה ויש זמן מקבל תזכורת מיד, בלי שקט
  if(ready()||(open()&&left()>3000))return respond();
  const done=()=>{clearTimeout(t);waiters.delete(wake);if(line.get(id)===mine)respond();};
  const wake=()=>{if(ready())done();};
  const t=setTimeout(done,20000);waiters.add(wake);
  res.on('close',()=>{clearTimeout(t);waiters.delete(wake);});
}

/* ---------- HTTP ---------- */
const page=(res,f)=>{res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-cache'});res.end(fs.readFileSync(path.join(__dirname,'public',f)));};
const json=(res,o)=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(o));};
const body=(req,fn)=>{let b='';req.setEncoding('utf8');req.on('data',d=>{b+=d;if(b.length>2e6)req.destroy();});req.on('end',()=>fn(b));};

function admin(d){
  const launch=(rows,title)=>{const qs=load(rows);if(!qs.length)return{error:'אין בחידון שאלות תקינות'};G.qs=qs;G.title=title;newRound();return{ok:true,n:qs.length};};
  const p=G.players.get(d.pid);
  switch(d.cmd){
    case 'save':{const id=d.id||crypto.randomUUID();G.quizzes[id]={name:String(d.name||'חידון').slice(0,60),rows:Array.isArray(d.rows)?d.rows:[]};save();return{ok:true,id};}
    case 'delete':delete G.quizzes[d.id];save();break;
    case 'launch':{const z=G.quizzes[d.id];return z?launch(z.rows,z.name):{error:'החידון לא נמצא'};}
    case 'next':next();break;
    case 'restart':newRound();break;
    case 'finish':if(G.i>=0&&G.phase!=='end')finish();break;
    case 'reset':stop();G.players.clear();G.banned.clear();G.locked=false;G.game++;G.i=-1;G.phase='lobby';changed();break;
    case 'lock':G.locked=!G.locked;push();break;
    case 'settings':{const s=d.settings||{};G.settings={phone:String(s.phone||'').slice(0,20),streak:!!s.streak,speed:!!s.speed};push();break;}
    case 'names':
      for(const [n,v] of Object.entries(d.names||{})){const k=String(n).replace(/\D/g,'');if(k&&v){G.names[k]=String(v).slice(0,18);const x=G.players.get('tel:'+k);if(x)x.name=G.names[k];}}
      push();break;
    case 'rename':{const v=String(d.name||'').trim().slice(0,18);if(p&&v){p.name=v;if(p.phone)G.names[d.pid.slice(4)]=v;push();}break;}
    case 'score':if(p&&Number.isFinite(d.delta)){p.score=Math.max(0,p.score+Math.round(d.delta));push();}break;
    case 'kick':G.players.delete(d.pid);G.banned.add(d.pid);changed();if(G.phase==='question'&&allDone())reveal();break;
  }
  return{ok:true,quizzes:G.quizzes,history:G.history,names:G.names,settings:G.settings,durable:!!URL_,
    live:{phase:G.phase,view:G.view,i:G.i,total:G.qs.length,title:G.title,locked:G.locked,
      players:ranked().map(([id,x])=>({id,name:x.name,score:x.score,phone:x.phone,off:!!x.off,done:x.choice!==null}))}};
}

const server=http.createServer((req,res)=>{
  const u=new URL(req.url,'http://x');
  if(u.pathname==='/yemot'){
    if(req.method==='POST')return body(req,b=>{new URLSearchParams(b).forEach((v,k)=>u.searchParams.append(k,v));yemot(u,res);});
    return yemot(u,res);
  }
  if(u.pathname==='/events'){
    const host=u.searchParams.get('key')===KEY, set=host?screens:phones;
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','X-Accel-Buffering':'no'});
    res.pid=u.searchParams.get('id')||'';set.add(res);send(res,host?null:res.pid);
    const beat=setInterval(()=>res.write(':\n\n'),15000);
    req.on('close',()=>{clearInterval(beat);set.delete(res);});return;
  }
  if(req.method==='POST')return body(req,b=>{
    let d;try{d=JSON.parse(b)||{}}catch{d={}}
    if(u.pathname==='/join'){
      const name=String(d.name||'').trim().slice(0,18),id=String(d.id||'');
      if(!name||!id||id.startsWith('tel:'))return json(res,{error:'כתבו שם כדי להצטרף'});
      if(G.banned.has(id))return json(res,{error:'הוסרתם מהמשחק'});
      if([...G.players].some(([i,p])=>i!==id&&p.name===name))return json(res,{error:'השם תפוס, בחרו שם אחר'});
      if(!G.players.has(id)){if(G.locked)return json(res,{error:'הכניסה למשחק נעולה'});join(id,name,false);}
      push();return json(res,{ok:true});
    }
    if(u.pathname==='/answer'){answer(String(d.id),d.choice);return json(res,{ok:true});}
    if(u.pathname==='/admin')return json(res,d.key===KEY?admin(d):{error:'קוד מנהל שגוי'});
    res.writeHead(404);res.end();
  });
  if(u.pathname==='/admin')return page(res,'admin.html');
  page(res,'index.html');
});
restore().then(()=>server.listen(PORT,()=>console.log(`קוד מנהל: ${process.env.HOST_KEY?'(מוגדר ב-HOST_KEY)':KEY}\nניהול: http://localhost:${PORT}/admin\nמסך ראשי: http://localhost:${PORT}/#screen`)))
.catch(e=>{console.error('טעינת הנתונים נכשלה',e.message);process.exit(1);});
