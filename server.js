const http=require('http'), fs=require('fs'), path=require('path');
const DATA=path.join(__dirname,'products.json');
function load(){ try{return JSON.parse(fs.readFileSync(DATA,'utf8'))}catch(e){return {products:[], settings:{}}} }
function save(d){ fs.writeFileSync(DATA, JSON.stringify(d)); }
const server=http.createServer((req,res)=>{
  if(req.url==='/api/data' && req.method==='GET'){res.writeHead(200,{'Content-Type':'application/json'});return res.end(JSON.stringify(load()))}
  if(req.url==='/api/data' && req.method==='POST'){let b='';req.on('data',c=>b+=c);req.on('end',()=>{save(JSON.parse(b));res.writeHead(200);res.end('{"ok":true}')});return}
  let file=req.url==='/'?'/index.html':req.url.split('?')[0];
  fs.readFile(path.join(__dirname,file),(e,data)=>{if(e){res.writeHead(404);return res.end('Topilmadi')}res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});res.end(data)});
});
server.listen(process.env.PORT||3000);
