const http=require('http'), fs=require('fs'), path=require('path'), https=require('https');
const DATA=path.join(__dirname,'products.json');
function load(){ try{return JSON.parse(fs.readFileSync(DATA,'utf8'))}catch(e){return {products:[], settings:{}}} }
function save(d){ fs.writeFileSync(DATA, JSON.stringify(d)); }
function sendTelegram(text){
  const token=process.env.BOT_TOKEN, chat=process.env.ADMIN_CHAT_ID;
  if(!token||!chat) return;
  const data=JSON.stringify({chat_id:chat, text:text});
  const req=https.request({hostname:'api.telegram.org', path:`/bot${token}/sendMessage`, method:'POST', headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(data)}}, res=>{});
  req.on('error',()=>{}); req.write(data); req.end();
}
const server=http.createServer((req,res)=>{
  if(req.url==='/api/data' && req.method==='GET'){res.writeHead(200,{'Content-Type':'application/json'});return res.end(JSON.stringify(load()))}
  if(req.url==='/api/data' && req.method==='POST'){let b='';req.on('data',c=>b+=c);req.on('end',()=>{save(JSON.parse(b));res.writeHead(200);res.end('{"ok":true}')});return}
  if(req.url==='/api/order' && req.method==='POST'){let b='';req.on('data',c=>b+=c);req.on('end',()=>{
    try{
      const o=JSON.parse(b);
      const items=(o.items||[]).map(i=>`${i.name} x ${i.qty} - ${i.price} сомонӣ`).join('\n');
      const msg=`🛒 ЯНГИ БУЮРТМА #${o.id||''}\n\n${items}\n\nЖами: ${o.total||''} сомонӣ\nТўлов: ${o.payment||''}\nМанзил: ${o.address||''}\nТелефон: ${o.phone||''}\nИсм: ${o.name||''}`;
      sendTelegram(msg);
    }catch(e){}
    res.writeHead(200);res.end('{"ok":true}');
  });return}
  let file=req.url==='/'?'/index.html':req.url.split('?')[0];
  fs.readFile(path.join(__dirname,file),(e,data)=>{if(e){res.writeHead(404);return res.end('Topilmadi')}res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(data)});
});
server.listen(process.env.PORT||3000);
