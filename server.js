const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3000, KEY=process.env.HOST_KEY||String(crypto.randomInt(100000,999999));
const G={phase:'lobby',i:-1,qs:[],players:new Map(),start:0,end:0,time:20};
G.names={};G.quizzes={};G.history=[];G.title='בזק!';
// Storage: Upstash Redis when configured, otherwise data.json (lost when a free host restarts)
const URL_=process.env.UPSTASH_REDIS_REST_URL,TOK=process.env.UPSTASH_REDIS_REST_TOKEN,FILE=path.join(__dirname,'data.json');
const redis=c=>fetch(URL_,{method:'POST',headers:{Authorization:'Bearer '+TOK},body:JSON.stringify(c)}).then(r=>r.json()).then(r=>{if(r.error)throw Error(r.error);return r.result;});
const KEEP=['names','quizzes','history','title','qs','i','phase','time','game'];
let dirty;
function save(){dirty??=setTimeout(async()=>{dirty=null;const d=JSON.stringify({...Object.fromEntries(KEEP.map(k=>[k,G[k]])),players:[...G.players]});
  try{URL_?await redis(['SET','bazak',d]):fs.writeFileSync(FILE,d);}catch(e){console.error('שגיאת שמירה',e.message);}},1500);}
async function restore(){
  const d=URL_?await redis(['GET','bazak']):fs.existsSync(FILE)&&fs.readFileSync(FILE,'utf8');
  if(!d)return;const o=JSON.parse(d);KEEP.forEach(k=>{if(o[k]!==undefined)G[k]=o[k];});G.players=new Map(o.players);
  if(G.phase==='question'||G.phase==='ready'){G.i--;G.phase='lobby';}else if(G.phase==='reveal')G.phase='lobby';
}
G.game=Date.now()%100000;
const screens=new Set(),phones=new Set(),waiters=new Set();

function state(id){
  const q=G.qs[G.i], shown=G.phase==='reveal';
  const top=[...G.players.values()].sort((a,b)=>b.score-a.score);
  const me=G.players.get(id);
  const s={phase:G.phase,i:G.i,total:G.qs.length,left:Math.max(0,G.end-Date.now()),time:G.time,title:G.title,type:q&&q.type,count:top.length,
    q:q&&G.phase!=='lobby'&&G.phase!=='end'?{text:q.text,options:q.options,correct:shown?q.correct:null}:null};
  if(id===null){ // main screen
    s.players=top.map(p=>({id:[...G.players].find(e=>e[1]===p)[0],name:p.name,score:p.score,phone:p.phone,gain:p.gain}));
    s.answered=top.filter(p=>p.choice!==null).length;
    s.named=Object.keys(G.names).length;
    s.dist=shown?[0,1,2,3].map(n=>top.filter(p=>p.choice===n).length):null;
  } else if(me) s.me={name:me.name,score:me.score,choice:me.choice,gain:shown?me.gain:0,rank:top.indexOf(me)+1};
  return s;
}
const send=(c,id)=>c.write('data:'+JSON.stringify(state(id))+'\n\n');
function push(){save();screens.forEach(c=>send(c,null));phones.forEach(c=>send(c,c.pid));}
function changed(){push();[...waiters].forEach(f=>f());}

let timer;
function ask(){
  clearTimeout(timer);
  if(++G.i>=G.qs.length){G.phase='end';G.history=[{title:G.title,date:new Date().toISOString(),scores:[...G.players.values()].map(p=>[p.name,p.score]).sort((a,b)=>b[1]-a[1])},...G.history].slice(0,50);return changed();}
  G.players.forEach(p=>{p.choice=null;p.gain=0;});
  G.time=G.qs[G.i].time;G.phase='ready';G.end=Date.now()+3000;changed();
  timer=setTimeout(()=>{G.phase='question';G.start=Date.now();G.end=G.start+G.time*1000;timer=setTimeout(reveal,G.time*1000);changed();},3000);
}
function reveal(){
  if(G.phase!=='question')return;
  clearTimeout(timer);G.phase='reveal';
  G.players.forEach(p=>{
    if(p.choice===G.qs[G.i].correct){p.gain=Math.round(1000-500*Math.min(1,(p.at-G.start)/(G.time*1000)));p.score+=p.gain;}
  });
  changed();
}
function answer(id,n){
  const p=G.players.get(id);
  if(!p||G.phase!=='question'||p.choice!==null||![0,1,2,3].includes(n)||n>=G.qs[G.i].options.length)return;
  p.choice=n;p.at=Date.now();push();
  if([...G.players.values()].every(x=>x.choice!==null))reveal();
}
const join=(id,name,phone)=>G.players.set(id,{name,phone,score:0,choice:null,gain:0,at:0});

// Row: question, type, answer1..4, correct number (1-4), seconds
function load(rows,time){
  return (Array.isArray(rows)?rows:[]).map(r=>{
    const [t,type,a,b,c,d,right,sec]=r.map(x=>String(x??'').trim());
    const options=[a,b,c,d].filter(Boolean),survey=/survey|סקר/i.test(type),correct=survey?-1:Number(right)-1;
    if(!t||options.length<2||(!survey&&!options[correct]))return null;
    return{text:t,type:survey?'survey':'trivia',options,correct,time:Math.min(120,Math.max(5,Number(sec)||Number(time)||20))};
  }).filter(Boolean);
}

// Phone line (Yemot): the caller never presses anything except answers
const clean=s=>String(s).replace(/[.\-=&,"'|]/g,' ');
let seq=0;const told=new Map();
function yemot(u,res){
  const p=u.searchParams,num=p.get('ApiPhone')||p.get('ApiCallId'),id='tel:'+num;
  const reply=t=>{res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8'});res.end(t);};
  if(p.get('hangup')==='yes')return reply('ok');
  if(G.banned?.has(id))return reply('go_to_folder=hangup');
  if(!G.players.has(id)){join(id,G.names[num]||'טלפון '+String(num).slice(-4),true);push();}
  const pre=`a_${G.game}_${G.i}_`;
  for(const [k,v] of p)if(k.startsWith(pre))answer(id,Number(v)-1);
  const read=(msg,name,wait)=>reply(`read=t-${clean(msg)}=${name}${++seq},no,1,1,${wait},No,yes,no,,,1,Ok,None`);
  const open=()=>G.phase==='question'&&G.players.get(id)?.choice===null;
  const news=()=>G.phase==='reveal'&&told.get(id)!==G.game+'_'+G.i;
  const respond=()=>{
    const me=G.players.get(id);
    if(!me)return reply('go_to_folder=hangup');
    if(open()){const q=G.qs[G.i];return read(q.text+' '+q.options.map((o,n)=>`${o} הקישו ${n+1}`).join(' '),`a_${G.game}_${G.i}_`,Math.max(2,Math.ceil((G.end-Date.now())/1000)));}
    if(G.phase==='end')return reply(`id_list_message=t-המשחק הסתיים צברתם ${me.score} נקודות&go_to_folder=hangup`);
    if(news()){told.set(id,G.game+'_'+G.i);return read((G.qs[G.i].correct<0?'תודה':me.gain?'תשובה נכונה':'לא הפעם')+` יש לכם ${me.score} נקודות`,'w_',1);}
    read('ממתינים','w_',1);
  };
  const ready=()=>open()||news()||G.phase==='end'||!G.players.has(id);
  if(ready())return respond();
  const done=()=>{clearTimeout(t);waiters.delete(wake);respond();};
  const wake=()=>{if(ready())done();};
  const t=setTimeout(done,20000);waiters.add(wake);
}

const server=http.createServer((req,res)=>{
  const u=new URL(req.url,'http://x');
  if(u.pathname==='/yemot'){
    if(req.method==='POST'){let b='';req.on('data',d=>b+=d);req.on('end',()=>{new URLSearchParams(b).forEach((v,k)=>u.searchParams.append(k,v));yemot(u,res);});return;}
    return yemot(u,res);
  }
  if(u.pathname==='/admin'){
    if(req.method!=='POST'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(fs.readFileSync(path.join(__dirname,'public','admin.html')));}
    let b='';req.on('data',d=>{b+=d;if(b.length>2e6)req.destroy();});
    return req.on('end',()=>{
      let d;try{d=JSON.parse(b)}catch{d={}}
      let out={ok:true};
      if(d.key!==KEY)out={error:'קוד מנהל שגוי'};
      else if(d.cmd==='save'){const id=d.id||crypto.randomUUID();G.quizzes[id]={name:String(d.name||'חידון').slice(0,60),rows:d.rows||[]};out.id=id;save();}
      else if(d.cmd==='delete'){delete G.quizzes[d.id];save();}
      else if(d.cmd==='launch'){const z=G.quizzes[d.id],qs=z?load(z.rows):[];
        if(!qs.length)out={error:'אין בחידון שאלות תקינות'};
        else{clearTimeout(timer);G.qs=qs;G.title=z.name;G.i=-1;G.game++;G.phase='lobby';G.players.forEach(p=>{p.score=0;p.choice=null;});changed();out.n=qs.length;}}
      else out={quizzes:G.quizzes,history:G.history,durable:!!URL_};
      res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(out));
    });
  }
  if(u.pathname==='/events'){
    const host=u.searchParams.get('key')===KEY, set=host?screens:phones;
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','X-Accel-Buffering':'no'});
    res.pid=u.searchParams.get('id')||'';set.add(res);send(res,host?null:res.pid);
    const beat=setInterval(()=>res.write(':\n\n'),15000);
    req.on('close',()=>{clearInterval(beat);set.delete(res);});return;
  }
  if(req.method==='POST'){
    let b='';req.on('data',d=>{b+=d;if(b.length>2e6)req.destroy();});
    req.on('end',()=>{
      let d;try{d=JSON.parse(b)}catch{d={}}
      let out={ok:true};
      if(u.pathname==='/join'){
        const name=String(d.name||'').trim().slice(0,18);
        if(!name||!d.id||String(d.id).startsWith('tel:'))out={error:'כתבו שם כדי להצטרף'};
        else if([...G.players].some(([i,p])=>i!==d.id&&p.name===name))out={error:'השם תפוס, בחרו שם אחר'};
        else if(G.banned?.has(d.id))out={error:'הוסרתם מהמשחק'};
        else{if(!G.players.has(d.id))join(d.id,name,false);push();}
      } else if(u.pathname==='/answer')answer(d.id,d.choice);
      else if(u.pathname==='/host'){
        if(d.key!==KEY)out={error:'קוד מנהל שגוי'};
        else if(d.cmd==='load'){
          const qs=load(d.rows,d.time);
          if(!qs.length)out={error:'לא נמצאו שאלות תקינות'};
          else{clearTimeout(timer);G.qs=qs;G.i=-1;G.game++;G.phase='lobby';G.players.forEach(p=>{p.score=0;p.choice=null;});changed();out.n=qs.length;}
        }
        else if(d.cmd==='names'){
          for(const [n,v] of Object.entries(d.names||{})){const k=String(n).replace(/\D/g,'');if(k&&v){G.names[k]=String(v).slice(0,18);const p=G.players.get('tel:'+k);if(p)p.name=G.names[k];}}
          push();
        }
        else if(d.cmd==='rename'){const p=G.players.get(d.pid),v=String(d.name||'').trim().slice(0,18);if(p&&v){p.name=v;if(p.phone)G.names[d.pid.slice(4)]=v;push();}}
        else if(d.cmd==='kick'){G.players.delete(d.pid);(G.banned??=new Set()).add(d.pid);changed();}
        else if(d.cmd==='next'){if(G.phase==='question')reveal();else if(G.qs.length&&G.phase!=='end')ask();}
        else if(d.cmd==='reset'){clearTimeout(timer);G.players.clear();G.banned?.clear();G.game++;G.i=-1;G.phase='lobby';changed();}
      }
      res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(out));
    });return;
  }
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
  res.end(fs.readFileSync(path.join(__dirname,'public','index.html')));
});
restore().then(()=>server.listen(PORT,()=>console.log(`ניהול: http://localhost:${PORT}/admin\nמסך ראשי: http://localhost:${PORT}/#screen`)))
.catch(e=>{console.error('טעינת הנתונים נכשלה',e.message);process.exit(1);});
