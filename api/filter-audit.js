import {lookup} from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import {BlockList} from 'node:net';

const reserved=new BlockList();
for(const subnet of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16','172.16.0.0/12','192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16','198.18.0.0/15','198.51.100.0/24','203.0.113.0/24','224.0.0.0/3']){
  const [ip,bits]=subnet.split('/');
  reserved.addSubnet(ip,+bits);
}
function validate(u){
  if(!['https:','http:'].includes(u.protocol)||u.port||u.username||u.password||u.href.length>2048||
     !/\.[a-z]{2,}$/i.test(u.hostname)||/(^|\.)(localhost|local|internal|test|invalid|example|onion)$/i.test(u.hostname)||
     /(?:add.to.cart|checkout|logout|remove.item|unsubscribe|delete.account|wc.ajax|wp.admin|\/api\/filter-audit)/i.test(decodeURIComponent(u.href))||
     [...u.searchParams.keys()].some(k=>/token|secret|password|session|signature|api.key|nonce/i.test(k)))throw Error('Use a public product or category URL');
  u.hash='';
  return u;
}
async function read(u,limit,signal,hops=0){
  validate(u);
  const {address}=await lookup(u.hostname,{family:4});
  if(reserved.check(address))throw Error('Unavailable host');
  // Pin the validated address for this request, including each redirect.
  const data=await new Promise((resolve,reject)=>{
    const req=(u.protocol==='https:'?https:http).get(u,{
      signal,agent:false,family:4,lookup:(_h,_o,cb)=>cb(null,address,4),
      headers:{'User-Agent':'SEOGlint/1.0 (+https://www.seoglint.com)','Accept-Encoding':'identity','Accept':'text/html,text/plain,application/xhtml+xml'}
    },res=>{
      const status=res.statusCode,headers=res.headers;
      res.on('error',reject);
      if([301,302,303,307,308].includes(status)&&headers.location){
        resolve({next:headers.location});res.destroy();return;
      }
      if(status!==200){resolve({status,headers,body:''});res.destroy();return}
      if(headers['content-encoding'] && headers['content-encoding']!=='identity'){reject(Error('Encoded response'));res.destroy();return}
      const chunks=[];let size=0;
      res.on('data',chunk=>{
        size+=chunk.length;
        if(size>limit){reject(Error('Response too large'));res.destroy();return}
        chunks.push(chunk);
      });
      res.on('end',()=>resolve({status,headers,body:Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error',reject);
  });
  if(data.next){
    if(hops>=4)throw Error('Redirect limit');
    return read(new URL(data.next,u),limit,signal,hops+1);
  }
  return {...data,url:u.href,hops};
}
export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  if(req.method!=='POST'||!req.headers['content-type']?.startsWith('application/json'))return res.status(405).json({error:'POST JSON required'});
  let target;
  try{target=validate(new URL(req.body.url))}catch{return res.status(400).json({error:'Enter a public HTTP(S) listing URL without actions, credentials or custom ports.'})}
  try{
    const signal=AbortSignal.timeout(8500);
    const page=await read(target,1800000,signal);
    const robots=await read(new URL('/robots.txt',page.url),520000,signal).catch(()=>null);
    const html=/^(text\/html|application\/xhtml\+xml)\b/i.test(page.headers['content-type']||'');
    res.status(200).json({url:page.url,hops:page.hops,status:page.status,html:html?page.body:null,
      xrobots:page.headers['x-robots-tag']||'',link:page.headers.link||'',
      robotsStatus:robots?.status||0,robots:robots?.status===200&&!/^\s*</.test(robots.body)?robots.body:null});
  }catch{res.status(502).json({error:'Could not read this page. Check access, redirects, timeouts or the 1.8 MB limit.'})}
}
