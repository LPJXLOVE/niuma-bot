/** 登录页：邮箱验证码登录，然后授权桌面端。 */
export function loginPage(): Response {
  const html = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 NiumaBot</title>
<style>
  :root{
    color-scheme:light dark;
    --fg:#14171a;--muted:#667085;--bg:#f6f7f9;--card:#fff;--line:#e4e7ec;
    --accent:#0f9d7a;--accent-hover:#0c8567;--accent-soft:rgba(15,157,122,.1);
    --err:#d92d20;--err-bg:rgba(217,45,32,.08);--ok:#0f9d7a;--ok-bg:rgba(15,157,122,.12);
    --shadow:0 8px 30px rgba(16,24,40,.06);
  }
  @media (prefers-color-scheme:dark){
    :root{
      --fg:#f2f4f7;--muted:#98a2b3;--bg:#0d1014;--card:#151920;--line:#262d38;
      --accent:#14b88e;--accent-hover:#10a17c;--accent-soft:rgba(20,184,142,.14);
      --err:#f97066;--err-bg:rgba(249,112,102,.12);--ok:#14b88e;--ok-bg:rgba(20,184,142,.15);
      --shadow:0 12px 36px rgba(0,0,0,.45);
    }
  }
  *{box-sizing:border-box}
  body{
    margin:0;min-height:100vh;padding:24px 16px;
    font:14px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",sans-serif;
    background:var(--bg);color:var(--fg);
    display:flex;align-items:center;justify-content:center;
  }
  main{
    width:100%;max-width:380px;padding:28px 26px 24px;
    background:var(--card);border:1px solid var(--line);border-radius:16px;
    box-shadow:var(--shadow);
  }
  .brand{display:flex;align-items:center;gap:8px;margin-bottom:18px;font-size:12px;font-weight:600;letter-spacing:.02em;color:var(--muted)}
  .dot{width:8px;height:8px;border-radius:999px;background:var(--accent);display:inline-block}
  h1{font-size:20px;line-height:1.3;font-weight:600;margin:0}
  .sub{color:var(--muted);font-size:13px;margin:6px 0 18px}
  label{display:block;font-size:12px;font-weight:500;color:var(--muted);margin-bottom:6px}
  input{
    width:100%;height:42px;padding:0 12px;border:1px solid var(--line);border-radius:10px;
    background:transparent;color:inherit;font:14px inherit;outline:none;transition:border-color .15s,box-shadow .15s;
  }
  input:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--accent-soft)}
  input#code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:18px;letter-spacing:.28em;text-align:center}
  button{
    width:100%;height:42px;margin-top:12px;border:0;border-radius:10px;
    background:var(--accent);color:#fff;font:14px inherit;font-weight:500;cursor:pointer;
    transition:background .15s,opacity .15s;
  }
  button:hover:not(:disabled){background:var(--accent-hover)}
  button:disabled{opacity:.55;cursor:not-allowed}
  .row{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:12px;font-size:12px;color:var(--muted)}
  .link{width:auto;height:auto;margin:0;padding:0;background:none;color:var(--accent);font-size:12px;font-weight:500}
  .link:hover:not(:disabled){background:none;text-decoration:underline}
  .link:disabled{color:var(--muted);opacity:.7}
  .device-card{
    padding:12px 14px;border:1px solid var(--line);border-radius:12px;
    background:var(--bg);margin-bottom:6px;
  }
  .device-label{font-size:11px;color:var(--muted)}
  .device-name{font-size:15px;font-weight:600;margin-top:2px;word-break:break-all}
  .done-box{display:flex;flex-direction:column;align-items:center;text-align:center;padding:8px 0 4px}
  .check{
    width:44px;height:44px;border-radius:999px;background:var(--ok-bg);color:var(--ok);
    display:flex;align-items:center;justify-content:center;font-size:22px;font-weight:700;margin-bottom:12px;
  }
  .err{
    margin:12px 0 0;padding:8px 10px;border-radius:8px;background:var(--err-bg);color:var(--err);
    font-size:12px;line-height:1.45;
  }
  .hide{display:none}
</style></head><body><main>
  <div class="brand"><span class="dot"></span>NiumaBot</div>
  <h1 id="title">登录 NiumaBot</h1>
  <p class="sub" id="sub">使用邮箱验证码登录，为你的桌面端开启外网 Webhook 回调。</p>

  <form id="s-email">
    <label for="email">邮箱地址</label>
    <input id="email" type="email" placeholder="you@example.com" autocomplete="email" required>
    <button id="send" type="submit">发送验证码</button>
  </form>

  <form id="s-code" class="hide">
    <label for="code" id="sent">6 位验证码</label>
    <input id="code" inputmode="numeric" maxlength="6" placeholder="000000" autocomplete="one-time-code" required>
    <button id="verify" type="submit">验证并继续</button>
    <div class="row">
      <button id="back" class="link" type="button">更换邮箱</button>
      <button id="resend" class="link" type="button">重新发送</button>
    </div>
  </form>

  <section id="s-approve" class="hide">
    <div class="device-card">
      <div class="device-label">请求授权的电脑</div>
      <div class="device-name" id="device"></div>
    </div>
    <button id="approve" type="button">确认授权</button>
  </section>

  <section id="s-done" class="hide">
    <div class="done-box">
      <div class="check">✓</div>
      <p class="sub" style="margin:0;color:var(--fg)">已完成授权，现在可以切回 NiumaBot 桌面端，状态会自动更新。</p>
    </div>
  </section>

  <p class="err hide" id="err"></p>
</main><script>
const $=(id)=>document.getElementById(id);
const pair=new URLSearchParams(location.search).get('pair');
let cooldown=0,timer=null;
const setErr=(msg)=>{const el=$('err');el.textContent=msg||'';el.classList.toggle('hide',!msg);};
const show=(id)=>{for(const s of ['s-email','s-code','s-approve','s-done'])$(s).classList.toggle('hide',s!==id);setErr('');};
const api=async(path,body)=>{const r=await fetch(path,{method:body?'POST':'GET',headers:{'content-type':'application/json'},body:body?JSON.stringify(body):undefined});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||'出错了，请重试');return j;};
const fail=(e)=>{setErr(e.message);};
function startCooldown(){
  cooldown=60;
  const upd=()=>{const b=$('resend');if(cooldown>0){b.disabled=true;b.textContent=cooldown+' 秒后可重发';cooldown--;}else{b.disabled=false;b.textContent='重新发送';clearInterval(timer);timer=null;}};
  if(timer)clearInterval(timer);
  upd();
  timer=setInterval(upd,1000);
}
async function afterLogin(){
  if(!pair){$('title').textContent='已登录';$('sub').textContent='';show('s-done');return;}
  try{const p=await api('/api/pair/'+encodeURIComponent(pair));
    if(p.status!=='pending'){$('title').textContent='已授权';$('sub').textContent='';show('s-done');return;}
    $('title').textContent='授权这台电脑？';
    $('sub').textContent='授权后，这台电脑将获得专属公网 Webhook 回调地址。';
    $('device').textContent=p.deviceName;
    show('s-approve');
  }catch(e){fail(e);}
}
async function sendCode(){
  const b=$('send');b.disabled=true;setErr('');
  try{
    const r=await api('/api/auth/start',{email:$('email').value});
    $('title').textContent='输入验证码';
    $('sub').textContent='验证码已发送至 '+r.sentTo+'，10 分钟内有效。';
    $('sent').textContent='6 位验证码';
    show('s-code');
    startCooldown();
    $('code').focus();
  }catch(e){fail(e);}finally{b.disabled=false;}
}
$('s-email').onsubmit=(ev)=>{ev.preventDefault();void sendCode();};
$('resend').onclick=()=>{void sendCode();};
$('back').onclick=()=>{$('title').textContent='登录 NiumaBot';$('sub').textContent='使用邮箱验证码登录，为你的桌面端开启外网 Webhook 回调。';show('s-email');$('email').focus();};
$('s-code').onsubmit=async(ev)=>{
  ev.preventDefault();
  const b=$('verify');b.disabled=true;setErr('');
  try{await api('/api/auth/verify',{email:$('email').value,code:$('code').value});await afterLogin();}
  catch(e){fail(e);}finally{b.disabled=false;}
};
$('approve').onclick=async()=>{
  const b=$('approve');b.disabled=true;setErr('');
  try{await api('/api/pair/'+encodeURIComponent(pair)+'/approve',{});$('title').textContent='已授权';$('sub').textContent='';show('s-done');}
  catch(e){fail(e);}finally{b.disabled=false;}
};
api('/api/me').then(afterLogin).catch(()=>{});
</script></body></html>`;
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    },
  });
}
