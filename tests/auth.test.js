'use strict';
const { test, after }=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'gx-ops-auth-'));
// 端口必须低于 Windows 动态端口起始值（默认 49152），否则会被系统临时出站连接抢占。
const port=20000+Math.floor(Math.random()*19000);
const base=`http://127.0.0.1:${port}`;
const child=spawn(process.execPath,[path.join(__dirname,'..','server.js')],{env:{...process.env,HOST:'127.0.0.1',PORT:String(port),DEMO_MODE:'0',DATA_DIR:temp,ADMIN_PASSWORD:'A_Strong_Test_Password_123'},stdio:'ignore'});
after(()=>{child.kill();fs.rmSync(temp,{recursive:true,force:true});});
async function ready(){for(let i=0;i<50;i++){try{const r=await fetch(base+'/api/health');if(r.ok)return;}catch{}await new Promise(resolve=>setTimeout(resolve,100));}throw new Error('not ready');}
test('production mode is initially empty, requires login and accepts cookie',async()=>{
 await ready();
 const unauthorized=await fetch(base+'/api/state');assert.equal(unauthorized.status,401);
 const bad=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'bad'})});assert.equal(bad.status,401);
 const login=await fetch(base+'/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'A_Strong_Test_Password_123'})});assert.equal(login.status,200);assert.ok(login.headers.get('set-cookie').includes('HttpOnly'));
 const cookie=login.headers.get('set-cookie').split(';')[0];
 const data=await fetch(base+'/api/state',{headers:{Cookie:cookie}});assert.equal(data.status,200);const state=await data.json();assert.equal(state.servers.length,0);assert.equal(state.monitors.length,0);assert.equal(state.meta.demo,false);
 const logout=await fetch(base+'/api/logout',{method:'POST',headers:{Cookie:cookie}});assert.equal(logout.status,200);
 const again=await fetch(base+'/api/state',{headers:{Cookie:cookie}});assert.equal(again.status,401);
});
