const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3000, KEY=process.env.HOST_KEY||String(crypto.randomInt(100000,999999));
const G={phase:'lobby',i:-1,qs:[],players:new Map(),start:0,end:0,time:20};
const screens=new Set(),phones=new Set(),waiters=new Set();

function state(id){
  const q=G.qs[G.i], shown=G.phase==='reveal';
  const top=[...G.players.values()].sort((a,b)=>b.score-a.score);
  const me=G.players.get(id);
  const s={phase:G.phase,i:G.i,total:G.qs.length,left:Math.max(0,G.end-Date.now()),time:G.time,count:top.length,
    q:q&&G.phase!=='lobby'&&G.phase!=='end'?{text:q.text,options:q.options,correct:shown?q.correct:null}:null};
  if(id===null){ // main screen
    s.players=top.map(p=>({name:p.name,score:p.score,phone:p.phone,gain:p.gain}));
    s.answered=top.filter(p=>p.choice!==null).length;
    s.dist=shown?[0,1,2,3].map(n=>top.filter(p=>p.choice===n).length):null;
  } else if(me) s.me={name:me.name,score:me.score,choice:me.choice,gain:shown?me.gain:0,rank:top.indexOf(me)+1};
  return s;
}
const send=(c,id)=>c.write('data:'+JSON.stringify(state(id))+'\n\n');
function push(){screens.forEach(c=>send(c,null));phones.forEach(c=>send(c,c.pid));}
function changed(){push();[...waiters].forEach(f=>f());}

let timer;
function ask(){
  clearTimeout(timer);
  if(++G.i>=G.qs.length){G.phase='end';return changed();}
  G.players.forEach(p=>{p.choice=null;p.gain=0;});
  G.phase='question';G.start=Date.now();G.end=G.start+G.time*1000;
  timer=setTimeout(reveal,G.time*1000);changed();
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

// Each line: question | correct answer | wrong | wrong | wrong
function load(text){
  return String(text).split('\n').map(l=>l.split(/[|\t]/).map(x=>x.trim()).filter(Boolean)).filter(a=>a.length>=3).map(([t,...o])=>{
    o=o.slice(0,4);const right=o[0];
    for(let i=o.length-1;i>0;i--){const j=crypto.randomInt(i+1);[o[i],o[j]]=[o[j],o[i]];}
    return{text:t,options:o,correct:o.indexOf(right)};
  });
}

// Phone line (Yemot HaMashiach, API extension)
const clean=s=>String(s).replace(/[.\-=&,"'|]/g,' ');
let seq=0;
function yemot(u,res){
  const p=u.searchParams, call=p.get('ApiCallId')||p.get('ApiPhone'), id='tel:'+call;
  const reply=t=>{res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8'});res.end(t);};
  if(p.get('hangup')==='yes'){return reply('ok');}
  if(!G.players.has(id))join(id,'טלפון '+String(p.get('ApiPhone')||'').slice(-4),true),push();
  // newest answer variable: a_<question>_<seq>
  for(const [k,v] of p){const m=k.match(/^a_(\d+)_\d+$/);if(m&&+m[1]===G.i)answer(id,Number(v)-1);}
  const read=(msg,name,wait)=>reply(`read=t-${clean(msg)}=${name}_${++seq},no,1,1,${wait},No`);
  const respond=()=>{
    const me=G.players.get(id);
    if(!me)return reply('id_list_message=t-המשחק אופס&go_to_folder=hangup');
    if(G.phase==='question'&&me.choice===null){
      const q=G.qs[G.i];
      return read(q.text+' '+q.options.map((o,n)=>`לתשובה ${clean(o)} הקישו ${n+1}`).join(' '),'a_'+G.i,Math.max(3,Math.ceil((G.end-Date.now())/1000)));
    }
    if(G.phase==='end')return reply(`id_list_message=t-המשחק הסתיים צברתם ${me.score} נקודות&go_to_folder=hangup`);
    read(`יש לכם ${me.score} נקודות להמשך הקישו 1`,'next',10);
  };
  const me=G.players.get(id);
  if(G.phase==='question'&&me.choice===null)return respond();
  // hold the call until the next question opens (max 20 seconds)
  const done=()=>{clearTimeout(t);waiters.delete(wake);respond();};
  const wake=()=>{if(G.phase==='question'||G.phase==='end'||!G.players.has(id))done();};
  const t=setTimeout(done,20000);waiters.add(wake);
}

http.createServer((req,res)=>{
  const u=new URL(req.url,'http://x');
  if(u.pathname==='/yemot'){
    if(req.method==='POST'){let b='';req.on('data',d=>b+=d);req.on('end',()=>{new URLSearchParams(b).forEach((v,k)=>u.searchParams.append(k,v));yemot(u,res);});return;}
    return yemot(u,res);
  }
  if(u.pathname==='/events'){
    const host=u.searchParams.get('key')===KEY, set=host?screens:phones;
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','X-Accel-Buffering':'no'});
    res.pid=u.searchParams.get('id')||'';set.add(res);send(res,host?null:res.pid);
    const beat=setInterval(()=>res.write(':\n\n'),15000);
    req.on('close',()=>{clearInterval(beat);set.delete(res);});return;
  }
  if(req.method==='POST'){
    let b='';req.on('data',d=>{b+=d;if(b.length>2e5)req.destroy();});
    req.on('end',()=>{
      let d;try{d=JSON.parse(b)}catch{d={}}
      let out={ok:true};
      if(u.pathname==='/join'){
        const name=String(d.name||'').trim().slice(0,18);
        if(!name||!d.id||String(d.id).startsWith('tel:'))out={error:'כתבו שם כדי להצטרף'};
        else if([...G.players].some(([i,p])=>i!==d.id&&p.name===name))out={error:'השם תפוס, בחרו שם אחר'};
        else{if(!G.players.has(d.id))join(d.id,name,false);push();}
      } else if(u.pathname==='/answer')answer(d.id,d.choice);
      else if(u.pathname==='/host'){
        if(d.key!==KEY)out={error:'קוד מנהל שגוי'};
        else if(d.cmd==='load'){
          const qs=load(d.text);
          if(!qs.length)out={error:'לא נמצאו שאלות. בדקו את המבנה'};
          else{clearTimeout(timer);G.qs=qs;G.time=Math.min(120,Math.max(5,+d.time||20));G.i=-1;G.phase='lobby';G.players.forEach(p=>{p.score=0;p.choice=null;});changed();out.n=qs.length;}
        }
        else if(d.cmd==='next'){if(G.phase==='question')reveal();else if(G.qs.length&&G.phase!=='end')ask();}
        else if(d.cmd==='reset'){clearTimeout(timer);G.players.clear();G.i=-1;G.phase='lobby';changed();}
      }
      res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify(out));
    });return;
  }
  res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});
  res.end(fs.readFileSync(path.join(__dirname,'public','index.html')));
}).listen(PORT,()=>console.log(`שחקנים: http://localhost:${PORT}\nמסך ראשי: http://localhost:${PORT}/#screen\nקוד מנהל: ${KEY}`));
