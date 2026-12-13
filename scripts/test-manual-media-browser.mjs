// Local CRM UI with synthetic HTTP responses. No authenticated profile/provider is used.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
const origin=new URL(process.env.QEVORA_BROWSER_URL??'');
assert.equal(origin.hostname,'127.0.0.1');assert(['3107','3108'].includes(origin.port));assert.equal(origin.protocol,'http:');
assert.equal(process.env.QEVORA_SYNTHETIC_BROWSER,'1');
const variant=process.env.QEVORA_HISTORY_VARIANT;assert(['legacy','paginated'].includes(variant));
const {chromium}=await import(pathToFileURL(resolve(process.env.QEVORA_PLAYWRIGHT_PATH,'index.mjs')).href);
const output=resolve(process.env.QEVORA_BROWSER_OUTPUT);await mkdir(output,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.QEVORA_BROWSER_EXECUTABLE??(process.platform==='win32'?'C:/Program Files/Google/Chrome/Application/chrome.exe':'/usr/bin/google-chrome'),headless:true,
  args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream','--enable-precise-memory-info','--disable-background-timer-throttling','--disable-renderer-backgrounding']});
const syntheticMessage=i=>({id:'m'+String(i).padStart(6,'0'),direction:i%2?'outbound':'inbound',body:'Synthetic history '+i+' '+'x'.repeat(180),
  createdAt:new Date(1700000000000+Math.floor(i/10)*1000).toISOString(),type:'text',status:i%3?'read':'sent',readAt:i%3?new Date(1).toISOString():null,senderType:i%2?'agent':'customer',
  mediaUrl:null,mediaId:null,fileName:null,mimeType:null,templateName:null,templateLanguage:null,templateVariables:null,providerMessageId:null,replyTo:null});
const company={id:'synthetic-company',name:'Synthetic Company'},user={id:'synthetic-user',name:'Synthetic Operator',email:'synthetic@invalid.test',role:'ADMIN'};
function conversation(id,messages){return {id,status:'OPEN',channelId:'synthetic-channel',channel:'whatsapp:synthetic-channel',agent:user,
  createdAt:new Date(1700000000000).toISOString(),updatedAt:new Date(1800000000000).toISOString(),unreadCount:0,inboundEventSequence:'0',aiPaused:true,aiMode:'OFF',tags:[],
  lastMessageAt:messages.at(-1)?.createdAt??null,lastMessagePreview:messages.at(-1)?.body??'',lastReadAt:null,lastInboundMessageAt:new Date().toISOString(),
  contact:{id:'synthetic-contact-'+id,name:id==='c'?'Synthetic Customer':'Other Synthetic',phone:'SYNTHETIC',cpf:null,email:null,temperature:'COLD',tags:[]},lastMessage:messages.at(-1)??null,messages};}
async function prepare(n,{mobile=false,clock=false,viewport=null}={}){
  // Next dev uses eval; production CSP is preserved in the repo and is not under test here.
  const context=await browser.newContext({viewport:viewport??(mobile?{width:390,height:844}:{width:1440,height:1000}),serviceWorkers:'block',permissions:['clipboard-read','clipboard-write','microphone'],bypassCSP:false});
  await context.addInitScript(()=>{
    const revoke = URL.revokeObjectURL.bind(URL);
    window.__revokedPreviewUrls = [];
    URL.revokeObjectURL = url => { window.__revokedPreviewUrls.push(url); revoke(url); };
    class SyntheticEvents extends EventTarget {static instances=[];static created=0;onopen=null;onerror=null;constructor(){super();SyntheticEvents.created++;SyntheticEvents.instances.push(this);setTimeout(()=>this.onopen?.(new Event('open')),0);}close(){SyntheticEvents.instances=SyntheticEvents.instances.filter(x=>x!==this);}}
    window.EventSource=SyntheticEvents;window.__syntheticEvents=SyntheticEvents;
  });
  const page=await context.newPage();if(clock)await page.clock.install();
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  let data=Array.from({length:n},(_,i)=>syntheticMessage(i)),version=0,offline=false,denied=false,olderDelay=0,uncertainOnce=false,sends=0;
  const intentions=new Map(),mediaIntentions=new Map();let mediaAcceptances=0,mediaPosts=0,mediaReconciles=0,mediaPending=true,mediaDelay=0;
  const mediaRequests=[];
  let sessionCompany=company;
  const counts=[],apiCounts=[],tokens=new Map();let serial=0;
  const token=(offset,head,mode)=>{const id=String(++serial);tokens.set(id,{offset,head,mode,version});return id;};
  await context.route('**/*',async route=>{
    const request=route.request(),url=new URL(request.url());
    if(url.protocol==='data:'||url.protocol==='blob:')return route.continue();
    if(url.origin!==origin.origin)return route.abort('blockedbyclient');
    if(!url.pathname.startsWith('/api/'))return route.continue();
    const path=url.pathname,params=url.searchParams,selected=path.startsWith('/api/conversations/c')&&!path.includes('/read');
    if(selected&&offline)return route.abort('failed');
    let status=200,body={};
    const c=conversation('c',data),metadata={...c,messages:[],lastMessage:null};
    if(path==='/api/auth/session')body=sessionCompany?{company:sessionCompany,user}:{};
    else if(path==='/api/auth/logout')sessionCompany=null;
    else if(path==='/api/auth/login'){sessionCompany={...company,id:'synthetic-company-2'};data=Array.from({length:n},(_,i)=>syntheticMessage(i));body={company:sessionCompany,user};}
    else if(path==='/api/reference')body={origins:[],stages:[],tags:[],users:[user]};
    else if(path==='/api/settings/ai')body={settings:{mode:'OFF'}};
    else if(path==='/api/users/me/status')body={status:{userId:user.id,availabilityStatus:'ONLINE',updatedAt:new Date(1700000000000).toISOString(),lastSeenAt:new Date(1700000000000).toISOString(),fallback:false}};
    else if(path==='/api/settings/lead-assignment')body={settings:{mode:'CLAIM_FIRST',onlineOnly:true,allowAttendantClaim:true,maxOpenPerAttendant:null}};
    else if(path==='/api/users/attendants')body={attendants:[]};
    else if(path==='/api/contacts')body={contacts:[]};
    else if(path==='/api/channels')body={channels:[{id:'synthetic-channel',name:'Synthetic WhatsApp',provider:'meta',type:'whatsapp',status:'ACTIVE',displayPhone:'SYNTHETIC'}]};
    else if(path==='/api/channels/available')body={channels:[]};
    else if(path==='/api/channels/status')body={};
    else if(path==='/api/notifications')body={notifications:[],unreadCount:0};
    else if(path==='/api/settings/tags')body={tags:[]};
    else if(path==='/api/conversations')body={conversations:[{...metadata,lastMessage:c.lastMessage},conversation('other',[])],statusCounts:{OPEN:2,PENDING:0,BOT:0,SOLD:0,RESOLVED:0},hasMore:false,nextCursor:null};
    else if(path==='/api/conversations/c/read')body={readAck:{id:'c',inboundEventSequence:'0',lastReadAt:new Date().toISOString(),unreadCount:0}};
    else if((path==='/api/channels/synthetic-channel/messages'||path==='/api/conversations/c/messages')&&request.method()==='POST'){
      const input=request.postDataJSON();let accepted=intentions.get(input.intentId);
      if(!accepted&&!input.reconcileOnly){sends++;accepted={...syntheticMessage(data.length),id:'manual-text:'+input.intentId,direction:'outbound',createdAt:new Date().toISOString(),body:input.body,manualTextIntentId:input.intentId,providerMessageId:'synthetic-provider-'+input.intentId};data.push(accepted);intentions.set(input.intentId,accepted);}
      if(uncertainOnce){uncertainOnce=false;status=503;body={error:'Resultado incerto sintético. Verifique sem reenviar.',delivery:{intentId:input.intentId,state:'ACCEPTED',canRetry:false}};}
      else body={conversation:{...conversation('c',data),messages:request.headers()['x-qevora-history']==='none-v1'?[]:data},delivery:{state:'COMPLETED',intentId:input.intentId,canRetry:false},meta:{providerMessageId:accepted?.providerMessageId}};
    }
    else if(path==='/api/conversations/c/messages/media'&&request.method()==='POST'){
      mediaPosts++;
      const raw=request.postDataBuffer().toString('utf8');
      const field=name=>raw.match(new RegExp('name="'+name+'"\\r\\n\\r\\n([^\\r\\n]*)'))?.[1];
      const intentId=field('intentId'),reconcile=field('reconcileOnly')==='true';assert(intentId,'multipart intention required');
      assert.equal(request.headers()['x-qevora-mutation'], 'compact-v1');
      mediaRequests.push({intentId, reconcile, name:raw.match(/filename="([^"]+)"/)?.[1], caption:field('caption'), recordedAudio:field('recordedAudio')});
      if(reconcile)mediaReconciles++;
      let accepted=mediaIntentions.get(intentId);
      if(!accepted&&!reconcile){mediaAcceptances++;accepted={...syntheticMessage(data.length),id:'manual-media:'+intentId,type:'document',direction:'outbound',createdAt:new Date().toISOString(),body:'Synthetic caption',fileName:'synthetic.pdf',providerMessageId:'synthetic-media-'+intentId};mediaIntentions.set(intentId,accepted);}
      if(mediaDelay)await new Promise(r=>setTimeout(r,mediaDelay));
      if(mediaPending==='UNKNOWN'&&!reconcile){status=503;body={error:'Resultado UNKNOWN sintético.',code:'MEDIA_OUTCOME_UNKNOWN',delivery:{intentId,state:'UNKNOWN',canRetry:false,canRetryUpload:false}};}
      else if(mediaPending&&!reconcile){status=503;body={error:'Midia aceita. Aguardando confirmacao no historico; verifique sem reenviar.',code:'MEDIA_ACCEPTED_PENDING',delivery:{intentId,state:'ACCEPTED',canRetry:false,canRetryUpload:false}};}
      else {if(accepted&&!data.some(m=>m.id===accepted.id))data.push(accepted);body={conversation:conversation('c',data),delivery:{intentId,state:'COMPLETED',canRetry:false,canRetryUpload:false}};}
    }
    else if(path==='/api/conversations/c'&&request.method()==='GET')body={conversation:params.get('history')==='none'?metadata:c};
    else if(path==='/api/conversations/other')body={conversation:conversation('other',[])};
    else if(path==='/api/conversations/other/messages/history')body={version:'message-history.v1',conversationId:'other',mode:'history',messages:[],page:{limit:50,hasMore:false,syncCursor:'empty',nextBeforeCursor:null,nextAfterCursor:null}};
    else if(path==='/api/conversations/c/messages/history'){
      if(params.has('before')&&olderDelay)await new Promise(resolve=>setTimeout(resolve,olderDelay));
      const ids=params.getAll('ids'),raw=params.get('before')??params.get('after'),cursor=raw?tokens.get(raw):null;
      if(denied){status=403;body={error:'HISTORY_FORBIDDEN'};}
      else if(raw&&(!cursor||cursor.version!==version)){status=409;body={error:'HISTORY_CHANGED'};}
      else if(ids.length)body={version:'message-history.v1',conversationId:'c',mode:'refresh',messages:data.filter(m=>ids.includes(m.id)),page:{limit:ids.length,hasMore:false,nextBeforeCursor:null,nextAfterCursor:null,syncCursor:null}};
      else {
        const forward=params.has('after'),head=cursor?.mode==='after'||params.has('before')?cursor.head:data.length;
        const start=forward?cursor.offset:Math.max(0,(cursor?.offset??head)-50),end=forward?Math.min(head,start+50):cursor?.offset??head;
        body={version:'message-history.v1',conversationId:'c',mode:forward?'after':'history',messages:data.slice(start,end),page:{limit:50,hasMore:forward?end<head:start>0,
          nextBeforeCursor:!forward&&start>0?token(start,head,'before'):null,nextAfterCursor:forward&&end<head?token(end,head,'after'):null,
          syncCursor:!forward||end===head?token(head,head,'sync'):null}};
      }
    }
    else if(path.includes('/opportunity-summary'))body={summary:null};
    else if(path.includes('/notes'))body={notes:[]};
    else {status=503;body={error:'SYNTHETIC_UNUSED_ENDPOINT'};}
    if(path.endsWith('/messages/media') && status<300 && body.conversation){
      const {conversation:row,...rest}=body,{messages,lastMessage,...base}=row;
      const meta={summary:null,aiProfile:null,aiLastSuggestion:null,assignmentStatus:row.agent?'ASSIGNED':'UNASSIGNED',...base,contact:{internalNote:null,origin:'Synthetic',stage:'Synthetic',owner:'Synthetic',lastMessage:null,...base.contact}};
      body={...rest,mutation:{version:'conversation-mutation.v1',kind:'metadata_snapshot',history:'not_included',conversation:meta}};
      const accepted=messages.find(message=>message.id==='manual-media:'+rest.delivery.intentId);
      if(accepted)body.message={id:accepted.id,conversationId:row.id};
    }
    const json=JSON.stringify(body),record={path,params:params.toString(),bytes:Buffer.byteLength(json),status,kind:path==='/api/conversations/c'||path.endsWith('/messages/history')?'timeline':'auxiliary'};
    apiCounts.push(record);if(selected)counts.push(record);
    return route.fulfill({status,contentType:'application/json',body:json});
  });
  await page.goto(origin.href,{waitUntil:'domcontentloaded',timeout:120000});
  // Real app navigation; no production/session shortcut is involved.
  const nav=page.getByRole('button',{name:'Atendimento',exact:true}).first();
  if(mobile&&!await nav.isVisible()){await page.getByRole('button',{name:/menu/i}).first().click();}
  try{await nav.click();await page.locator('[data-conversation-id="c"]').waitFor({timeout:30000});}
  catch(error){await page.screenshot({path:resolve(output,variant+'-setup-failure.png')});console.error(JSON.stringify({stage:'synthetic-ui-setup',errors,text:(await page.locator('body').innerText()).slice(0,5000)}));throw error;}
  return {context,page,counts,apiCounts,resetMetrics(){counts.length=0;apiCounts.length=0;},errors,async open(){counts.length=0;apiCounts.length=0;await page.evaluate(()=>{window.__opening=performance.now();document.querySelector('[data-conversation-id="c"]').click();});
    await page.locator('[data-message-id]').first().waitFor({timeout:45000});const openingMs=await page.evaluate(()=>performance.now()-window.__opening);
    if(n)await page.locator(`[data-message-id="m${String(n-1).padStart(6,'0')}"]`).waitFor({timeout:45000});
    else await page.getByText('Início do histórico',{exact:true}).waitFor();
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    return page.evaluate(openingMs=>({openingMs,recentMs:performance.now()-window.__opening,rendered:document.querySelectorAll('[data-message-id]').length,
      heapBytes:performance.memory?.usedJSHeapSize??null,nodes:document.getElementsByTagName('*').length}),openingMs);},
    mediaRequests,mediaStats:()=>({mediaAcceptances,mediaPosts,mediaReconciles}),mediaMode(pending,delay=0){mediaPending=pending;mediaDelay=delay;},add(count){const base=data.length,last=Date.parse(data.at(-1)?.createdAt??'2023-11-14T00:00:00Z');data.push(...Array.from({length:count},(_,i)=>({...syntheticMessage(base+i),createdAt:new Date(last+(Math.floor(i/10)+1)*1000).toISOString()})));},
    late(){const at=Math.max(0,data.length-60);data.splice(at,0,{...syntheticMessage(999999),id:'late-synthetic',createdAt:data[at].createdAt});version++;},
    olderDelay(ms){olderDelay=ms;},
    uncertain(){uncertainOnce=true;},sends:()=>sends,
    status(index,status){data[index]={...data[index],status,readAt:status==='read'?new Date(10).toISOString():null};},
    media(){const at=data.length-1;data[at]={...data[at],replyTo:{id:'m000000',providerMessageId:null,type:'text',body:'Synthetic quote outside page',fileName:null}};
      data[at-1]={...data[at-1],type:'image',mediaUrl:'data:image/svg+xml;base64,'+Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="60"><rect width="100" height="60" fill="blue"/></svg>').toString('base64')};
      data[at-2]={...data[at-2],type:'document',fileName:'synthetic-document.txt',mediaUrl:'data:text/plain;base64,U1lOVEhFVElD'};},
    offline(value){offline=value;},deny(){denied=true;},
    async signal(){await page.evaluate(()=>{for(const source of window.__syntheticEvents.instances)source.onopen?.(new Event('open'));});},
    async hidden(value){await page.evaluate(hidden=>{Object.defineProperty(document,'hidden',{configurable:true,get:()=>hidden});document.dispatchEvent(new Event('visibilitychange'));},value);},
    async advance(ms){for(let rest=ms;rest>0;rest-=1000){await page.clock.runFor(Math.min(1000,rest));await new Promise(resolve=>setTimeout(resolve,40));}},
    async close(){await context.close();}};
}


const imageTransfer = (element, { type, name, event, size }) => {
  const data = new DataTransfer();
  const canvas = document.createElement('canvas');
  canvas.width = 180;
  canvas.height = 120;
  const draw = canvas.getContext('2d');
  draw.fillStyle = '#2563eb';
  draw.fillRect(0, 0, 180, 120);
  draw.fillStyle = '#fff';
  draw.font = '17px sans-serif';
  draw.fillText('QEVORA TESTE', 18, 64);
  const bytes = size ? new Uint8Array(size) : Uint8Array.from(
    atob(canvas.toDataURL(type).split(',')[1]), ch => ch.charCodeAt(0)
  );
  data.items.add(new File([bytes], name, { type }));
  const init = { bubbles: true, cancelable: true };
  if (event === 'paste') {
    return !element.dispatchEvent(new ClipboardEvent('paste', { ...init, clipboardData: data }));
  }
  return !element.dispatchEvent(new DragEvent(event, { ...init, dataTransfer: data }));
};

async function verifyClipboard(mobile) {
  const app = await prepare(12, { mobile });
  const { page } = app;
  const attachment = name => page.getByText(name, { exact: true });
  try {
    await app.open();
    const input = page.getByRole('textbox', { name: 'Mensagem' }).filter({ visible: true });
    const form = input.locator('xpath=ancestor::form');
    const png = { type: 'image/png', name: 'print-sintetico.png', event: 'paste' };
    const jpeg = { type: 'image/jpeg', name: 'imagem-sintetica.jpg', event: 'paste' };
    const send = form.getByRole('button', { name: 'Enviar', exact: true });
    const remove = form.getByRole('button', { name: 'Remover', exact: true });

    await input.focus();
    await page.evaluate(() => navigator.clipboard.writeText('Legenda sintética'));
    await input.press(process.platform === 'darwin' ? 'Meta+v' : 'Control+v');
    await input.evaluate(element => {
      if (element.value !== 'Legenda sintética') throw Error('Colagem nativa de texto falhou');
    });
    assert.equal(await input.evaluate(element => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/uri-list', 'https://fixture.invalid/copied-image.png');
      return element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }), true);

    if (!mobile) {
      await page.evaluate(async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 20;
        canvas.height = 20;
        canvas.getContext('2d').fillRect(0, 0, 20, 20);
        const pngBlob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
      });
      await input.press(process.platform === 'darwin' ? 'Meta+v' : 'Control+v');
      await form.locator('[style*="blob:"]').waitFor();
      await remove.click();
      assert.equal(app.mediaStats().mediaPosts, 0);
      assert.equal(await input.inputValue(), 'Legenda sintética');
    }
    assert.equal(await input.evaluate(imageTransfer, png), true);
    await attachment(png.name).waitFor();
    const previewUrl = () => form.locator('[style*="blob:"]').evaluate(element => element.style.backgroundImage.slice(5, -2));
    const originalUrl = await previewUrl();
    assert.equal(await input.inputValue(), 'Legenda sintética');
    assert.equal(app.mediaStats().mediaPosts, 0);
    assert.equal(await page.evaluate(() => [...Object.values(localStorage), ...Object.values(sessionStorage)]
      .some(value => /blob:|data:image|print-sintetico\.png/.test(value))), false);
    await page.screenshot({ path: resolve(output, mobile ? 'depois-mobile.png' : 'depois-desktop.png') });

    page.once('dialog', dialog => dialog.dismiss());
    await input.evaluate(imageTransfer, png);
    assert.equal(await previewUrl(), originalUrl);
    await input.evaluate(imageTransfer, { ...jpeg, type: 'image/gif' });
    await form.getByRole('alert').getByText(/Formato de imagem incompatível/).waitFor();
    await input.evaluate(imageTransfer, { ...png, size: 16 * 1024 * 1024 + 1 });
    await form.getByRole('alert').getByText(/acima do limite/).waitFor();
    assert.equal(await previewUrl(), originalUrl);
    await remove.click();
    await attachment(png.name).waitFor({ state: 'detached' });
    assert(await page.evaluate(url => window.__revokedPreviewUrls.includes(url), originalUrl));

    await input.evaluate(imageTransfer, jpeg);
    await attachment(jpeg.name).waitFor();
    page.once('dialog', dialog => dialog.accept());
    assert.equal(await form.evaluate(imageTransfer, { ...png, event: 'dragover' }), true);
    await form.getByText('Solte a imagem para anexar', { exact: true }).waitFor();
    assert.equal(await form.evaluate(imageTransfer, { ...png, event: 'drop' }), true);
    await attachment(png.name).waitFor();
    assert.equal(await form.getByText('Solte a imagem para anexar', { exact: true }).count(), 0);
    assert.equal(app.mediaStats().mediaPosts, 0);

    await page.evaluate(() => document.querySelector('[data-conversation-id="other"]').click());
    await attachment(png.name).waitFor({ state: 'detached' });
    assert.equal(await input.inputValue(), '');
    await app.open();
    await attachment(png.name).waitFor();
    assert.equal(await input.inputValue(), 'Legenda sintética');

    app.mediaMode('UNKNOWN', 150);
    await send.evaluate(button => { button.click(); button.click(); });
    const reconcile = page.getByRole('button', { name: 'Verificar mídia sem reenviar', exact: true });
    await reconcile.waitFor();
    await page.getByText('Resultado UNKNOWN sintético.', { exact: true }).waitFor();
    assert.deepEqual(app.mediaStats(), { mediaAcceptances: 1, mediaPosts: 1, mediaReconciles: 0 });
    assert.equal(app.mediaRequests[0].caption, 'Legenda sintética');
    assert.equal(app.mediaRequests[0].name, png.name);

    page.once('dialog', dialog => dialog.accept());
    await input.evaluate(imageTransfer, jpeg);
    await attachment(jpeg.name).waitFor();
    await send.click();
    await page.getByText(/Existe uma mídia pendente diferente/).waitFor();
    assert.equal(app.mediaStats().mediaPosts, 1);
    await reconcile.click();
    await page.getByText('Mídia enviada e confirmada no histórico.', { exact: true }).waitFor();
    assert.deepEqual(app.mediaStats(), { mediaAcceptances: 1, mediaPosts: 2, mediaReconciles: 1 });
    assert.equal(app.mediaRequests[1].intentId, app.mediaRequests[0].intentId);
    assert.equal(app.mediaRequests[1].name, undefined);
    await attachment(jpeg.name).waitFor();
    assert.equal(await input.inputValue(), 'Legenda sintética');

    if (!mobile) {
      await remove.click();
      app.mediaMode(false);
      await form.getByRole('button', { name: 'Gravar audio', exact: true }).click();
      await form.getByText(/Gravando audio/).waitFor();
      await page.waitForTimeout(650);
      await form.getByRole('button', { name: 'Parar', exact: true }).click();
      const audio = form.locator('audio[src^="blob:"]');
      await audio.waitFor();
      await audio.evaluate(async player => { await player.play(); player.pause(); });
      await form.getByRole('button', { name: 'Enviar audio', exact: true }).click();
      await audio.waitFor({ state: 'detached' });
      assert.equal(app.mediaRequests.at(-1).recordedAudio, 'true');

      await input.evaluate(imageTransfer, jpeg);
      await attachment(jpeg.name).waitFor();
      const lastUrl = await previewUrl();
      await page.getByRole('button', { name: 'Sair', exact: true }).click();
      await page.getByRole('button', { name: 'Entrar', exact: true }).waitFor();
      assert(await page.evaluate(url => window.__revokedPreviewUrls.includes(url), lastUrl));
      await page.getByLabel('E-mail').fill('synthetic@invalid.test');
      await page.getByLabel('Senha').fill('synthetic-only');
      await page.getByRole('button', { name: 'Entrar', exact: true }).click();
      await page.getByRole('button', { name: 'Atendimento', exact: true }).first().click();
      await app.open();
      assert.equal(await attachment(jpeg.name).count(), 0);
      assert.equal(await input.inputValue(), '');
    }
    assert.equal(app.errors.length, 0, app.errors.join(';'));
    return { viewport: mobile ? '390x844' : '1440x900', clipboardAndDropPosts: 0,
      explicitImagePosts: 1, reconcilePosts: 1, audioPosts: mobile ? 0 : 1, result: 'PASS' };
  } catch (error) {
    await page.screenshot({ path: resolve(output, mobile ? 'clipboard-failure-mobile.png' : 'clipboard-failure-desktop.png') });
    throw error;
  } finally { await app.close(); }
}

const results=[];
try{
if(process.env.QEVORA_CLIPBOARD_TEST==='1'){
  for(const mobile of [false,true])results.push(await verifyClipboard(mobile));
}
if(process.env.QEVORA_CLIPBOARD_ONLY!=='1'){
for(const mobile of [false,true]){
 const app=await prepare(150,{mobile,viewport:mobile?{width:390,height:844}:{width:1440,height:900}});
 try{
 await app.open();
 const input=app.page.getByPlaceholder('Digite uma mensagem...').filter({visible:true});await input.fill('Synthetic caption');
 await app.page.locator('input[type=file]').first().setInputFiles({name:'synthetic.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 synthetic')});
 const send=app.page.getByRole('button',{name:'Enviar',exact:true}).filter({visible:true});await send.click();
 await app.page.getByRole('button',{name:'Verificar mídia sem reenviar',exact:true}).waitFor();
 assert.equal(app.mediaStats().mediaAcceptances,1);assert(await app.page.getByText('synthetic.pdf',{exact:true}).first().isVisible());
 assert.equal(await input.inputValue(),'Synthetic caption');
 await app.page.screenshot({path:resolve(output,mobile?'media-mobile-pending.png':'media-desktop-pending.png')});
 await app.page.getByRole('button',{name:'Verificar mídia sem reenviar',exact:true}).click();
 await app.page.waitForFunction(()=>!document.querySelector('input[type=file]')?.files?.length); await app.page.waitForTimeout(200);
 assert.equal(app.mediaStats().mediaAcceptances,1);assert.equal(app.mediaStats().mediaReconciles,1);
 await app.signal();await app.page.locator('[data-message-id^="manual-media:"]').waitFor({timeout:30000});
 assert.equal(await app.page.locator('[data-message-id^="manual-media:"]').count(),1);
 assert.equal(await input.inputValue(),'Synthetic caption');
 // A new explicit selection after a confirmed intention legitimately sends the same bytes.
 app.mediaMode(false);
 await app.page.locator('input[type=file]').first().setInputFiles({name:'synthetic.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 synthetic')});
 await send.click();await app.page.waitForTimeout(300);
 await app.page.waitForTimeout(300);assert.equal(app.mediaStats().mediaAcceptances,2);
 // Old request is fenced when the operator switches conversation.
 app.mediaMode(true,1500);
 await app.page.locator('input[type=file]').first().setInputFiles({name:'late.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 late')});
 await send.click();await app.page.evaluate(()=>document.querySelector('[data-conversation-id="other"]').click());
 await app.page.waitForTimeout(1700);
 assert.equal(await app.page.getByRole('button',{name:'Verificar mídia sem reenviar',exact:true}).count(),0);
 assert.equal(await app.page.getByText('late.pdf',{exact:true}).count(),0);
 assert.equal(await app.page.locator('[data-message-id^="manual-media:"]').count(),0);
 assert.equal(app.errors.length,0,app.errors.join(';'));
 results.push({viewport:mobile?'390x844':'1440x900',pendingRetainsFile:true,reconcileWithoutResend:true,paginatedHistorySingleMessage:true,captionPreserved:true,newIntentSameBytes:true,lateResponseFenced:true,...app.mediaStats(),result:'PASS'});
 }catch(error){await app.page.screenshot({path:resolve(output,mobile?'failure-mobile.png':'failure-desktop.png')});console.error((await app.page.locator('body').innerText()).slice(-6500));throw error;}finally{await app.close();}
}
const app=await prepare(10);
try{
 await app.open();
 const input=app.page.getByPlaceholder('Digite uma mensagem...').filter({visible:true});await input.fill('Synthetic retained draft');
 const picker=app.page.locator('input[type=file]').first();
 const send=app.page.getByRole('button',{name:'Enviar',exact:true}).filter({visible:true});
 await picker.setInputFiles({name:'first.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 first synthetic')});await send.click();
 await app.page.getByRole('button',{name:'Verificar mídia sem reenviar',exact:true}).waitFor();
 await picker.setInputFiles({name:'different.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.7 different synthetic')});await send.click();
 await app.page.getByText(/Existe uma mídia pendente diferente/).waitFor();
 assert.equal(app.mediaStats().mediaPosts,1);assert.equal(app.mediaStats().mediaAcceptances,1);
 app.page.once('dialog',dialog=>dialog.accept());await app.page.getByRole('button',{name:'Criar outra intenção de mídia',exact:true}).click();
 assert.equal(await input.inputValue(),'Synthetic retained draft');assert.equal(app.mediaStats().mediaPosts,1);
 app.mediaMode(false);await send.click();
 await app.page.waitForFunction(()=>!document.querySelector('input[type=file]')?.files?.length);
 assert.equal(app.mediaStats().mediaAcceptances,2);assert.equal(app.mediaStats().mediaPosts,2);assert.equal(app.errors.length,0);
 results.push({differentFileBlockedBeforePost:true,deliberateNewIntent:true,previousIntentNotReplayed:true,draftPreserved:true,...app.mediaStats(),result:'PASS'});
}finally{await app.close();}
}
console.log(JSON.stringify(results,null,2));await writeFile(resolve(output,'media-browser-results.json'),JSON.stringify(results,null,2));
}finally{await browser.close();}
