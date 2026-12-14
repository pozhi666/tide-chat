import { api } from './api.js';
import { el, dayKey, dayLabel, timeOf, avatarEl, copyText, toast } from './util.js';
import { isPicture, bytesLabel, viewImages } from './media.js';
import { highlight } from './search.js';

const categories = {all:'全部',image:'图片',file:'文件',link:'链接',voice:'语音'};
const button = (text, onclick, cls='') => el('button',{type:'button',class:cls,text,onclick});
const option = (value,text) => el('option',{value,text});
function urls(text) {
  const found = new Set();
  for (let url of text.match(/https?:\/\/[^\s<>"'）】]+/gi) || []) {
    url = url.replace(/[.,!?;:，。！？、；：)\]]+$/g,'');
    try {
      const parsed = new URL(url);
      if (['https:','http:'].includes(parsed.protocol) && !parsed.username && !parsed.password) found.add(parsed.href);
    } catch { /* incomplete URL */ }
  }
  return [...found];
}

export function showHistory({room,members,me,name,openModal,jump,bookmark,subscribe,initial={}}) {
  let kind = initial.kind || 'all', cursor = null, saved = false;
  let controller, timer, expiry, generation = 0, rows = [], busy = false;
  const tabs = el('div',{class:'record-tabs',role:'group','aria-label':'记录类型'});
  const input = el('input',{type:'search',placeholder:'搜索消息、文件名或网址',maxlength:100,'aria-label':'搜索聊天记录'});
  const sender = el('select',{'aria-label':'发送人'},[option('','全部发送人'),option(me.id,'我发送的')]);
  for (const m of members.filter(m=>m.id!==me.id)) sender.append(option(m.id,name(m)+' · @'+m.username));
  if (initial.sender) sender.value = String(initial.sender);
  const range = el('select',{'aria-label':'日期范围'},[option('','全部时间'),option('1','今天'),option('7','近 7 天'),option('30','近 30 天'),option('custom','自定义日期')]);
  const start = el('input',{type:'date','aria-label':'起始日期'});
  const end = el('input',{type:'date','aria-label':'结束日期'});
  const dates = el('div',{class:'record-dates',hidden:true},[start,'至',end]);
  const star = button('☆ 收藏',()=>{saved=!saved;reset();},'record-star');
  const clear = button('重置',()=>{
    input.value=sender.value=range.value=start.value=end.value='';
    saved=false; kind='all'; reset();
  },'record-clear');
  const results = el('div',{class:'record-results',tabindex:0,'aria-label':'聊天记录列表'});
  const status = el('span',{role:'status'});
  const more = button('加载更早记录',()=>load(true),'btn record-more');
  const refresh = button('刷新',()=>reset(),'record-refresh');
  const view = openModal({title:'聊天记录',modalClass:'records',wide:true,focusClose:true,
    body:[tabs,el('div',{class:'record-search'},[input,star]),
      el('div',{class:'record-filters'},[sender,range,clear]),dates,results],
    footer:[status,refresh,more],onClose:()=>{
      previewClose?.(); controller?.abort(); clearTimeout(timer); clearTimeout(expiry); subscribe(null);
      for (const audio of results.querySelectorAll('audio')) audio.pause();
    }});
  const info = el('p',{class:'record-title',text:room.isDm ? name(room.peer) : room.name});
  view.modal.querySelector('.modal-head h3').after(info);
  for (const [key,label] of Object.entries(categories)) {
    const tab = button(label,()=>{kind=key;reset();});
    tab.dataset.kind=key; tabs.append(tab);
  }
  function reset(wait=0) {
    clearTimeout(timer); clearTimeout(expiry); controller?.abort(); generation++;
    cursor=null; rows=[]; busy=false;
    for (const tab of tabs.children) tab.setAttribute('aria-pressed',String(tab.dataset.kind===kind));
    star.setAttribute('aria-pressed',String(saved)); star.textContent=saved?'★ 已收藏':'☆ 收藏';
    dates.hidden=range.value!=='custom';
    results.replaceChildren(); results.scrollTop=0; more.hidden=true;
    status.textContent='正在查找…'; refresh.textContent='刷新';
    timer=setTimeout(()=>load(false),wait);
  }
  function params() {
    const p=new URLSearchParams({kind,limit:'30'});
    if (input.value.trim()) p.set('q',input.value.trim());
    if (sender.value) p.set('sender',sender.value);
    if (saved) p.set('saved','1');
    if (cursor) p.set('before',cursor);
    if (range.value==='custom') {
      if (start.value) p.set('from',new Date(start.value+'T00:00:00').getTime());
      if (end.value) p.set('to',new Date(end.value+'T23:59:59.999').getTime());
    } else if (range.value) {
      const from=new Date(); from.setHours(0,0,0,0); from.setDate(from.getDate()+1-Number(range.value));
      p.set('from',from.getTime());
    }
    return p;
  }
  async function load(append) {
    if (busy || !view.modal.isConnected) return;
    busy=true; more.disabled=true; status.textContent='正在加载…';
    const id=++generation;
    controller=new AbortController();
    try {
      const data=await api.get('/api/rooms/'+room.id+'/history?'+params(),{signal:controller.signal});
      if (id!==generation || !view.modal.isConnected) return;
      rows=append ? rows.concat(data.messages) : data.messages;
      cursor=data.next;
      draw();
    } catch(e) {
      if (id!==generation || e.name==='AbortError') return;
      status.textContent=e.message; refresh.textContent='重试';
      if (e.status===403) {rows=[];results.replaceChildren();more.hidden=true;}
    } finally { if (id===generation) {busy=false;more.disabled=false;} }
  }
  function locate(m) { view.close();jump(m.id); }
  function preview(image,photos) {
    const pos=results.scrollTop;
    // Keep the current result list under the viewer so closing it restores the exact page.
    const body=view.bodyEl, foot=view.modal.querySelector('.modal-foot');
    const header=view.modal.querySelector('h3');
    let detach;
    function restore() {
      if (!detach) return;
      detach(); detach=null;
      body.hidden=foot.hidden=info.hidden=false;
      view.modal.classList.remove('lightbox-modal');view.modal.parentElement?.classList.remove('lightbox-modal');
      header.textContent='聊天记录';
      results.scrollTop=pos;
      previewClose=null;
      view.modal.querySelector('.modal-close').focus();
    }
    viewImages(photos,photos.indexOf(image),opts=>{
      body.hidden=foot.hidden=info.hidden=true;
      const stage=el('div',{class:'modal-body record-viewer'},opts.body);
      const tools=el('div',{class:'modal-foot record-viewer-tools'},opts.footer);
      view.modal.classList.add('lightbox-modal');view.modal.parentElement.classList.add('lightbox-modal');
      view.modal.append(stage,tools);
      const close=view.modal.querySelector('.modal-close');
      const back=e=>{ e.preventDefault();e.stopPropagation();restore(); };
      const key=e=>{if(e.key==='Escape')back(e);};
      close.addEventListener('click',back,true);document.addEventListener('keydown',key,true);
      detach=()=>{opts.onClose();stage.remove();tools.remove();close.removeEventListener('click',back,true);document.removeEventListener('keydown',key,true);};
      previewClose=restore; close.focus();
      return {modal:view.modal};
    });
  }
  let previewClose=null;
  function draw() {
    clearTimeout(expiry);
    const now=Date.now();
    rows=rows.filter(m=>!m.expireAt||m.expireAt>now);
    const nextExpiry=Math.min(...rows.filter(m=>m.expireAt).map(m=>m.expireAt));
    if (Number.isFinite(nextExpiry)) expiry=setTimeout(()=>{previewClose?.();draw();},Math.min(2147483647,nextExpiry-now+1));
    const pos=results.scrollTop, photos=[];
    results.replaceChildren();
    let lastDay='', section;
    for (const m of rows) {
      const day=dayKey(m.createdAt);
      if (lastDay!==day) {
        lastDay=day;
        section=el('div',{class:kind==='image'?'record-grid':'record-list'});
        results.append(el('h4',{text:dayLabel(m.createdAt)}),section);
      }
      const author=name(m.user)||'系统', time=timeOf(m.createdAt);
      const attachments=m.attachments||[];
      const pictures=attachments.filter(a=>isPicture(a.mime)).map(a=>({...a,owner:m}));
      photos.push(...pictures);
      function tile(pic) {
        const tile=button('',()=>preview(pic,photos),'record-tile');
        tile.append(el('img',{src:pic.thumbUrl||pic.url,alt:pic.filename,loading:'lazy'}));
        tile.title=author+' · '+pic.filename;
        return tile;
      }
      if (kind==='image') {
        for (const pic of pictures) {
          const go=button(time,()=>locate(m),'record-time');
          go.setAttribute('aria-label','定位原消息 '+author+' '+time);
          section.append(el('div',{class:'record-photo'},[tile(pic),go]));
        }
        continue;
      }
      const body=el('div',{class:'record-content'});
      const save=button(m.bookmarked?'★':'☆',async()=>{
        save.disabled=true;
        try {await bookmark(m);} finally {save.disabled=false;}
      },'record-save');
      save.setAttribute('aria-label',m.bookmarked?'取消收藏':'收藏消息');
      save.setAttribute('aria-pressed',String(m.bookmarked));
      body.append(el('div',{class:'record-meta'},[el('strong',{text:author}),el('time',{text:time}),save,button('定位',()=>locate(m),'record-go')]));
      const links=urls(m.body);
      const caption=links.length ? m.body.replace(/https?:\/\/[^\s<>"'）】]+/gi,'').trim() : m.body;
      if (caption) body.append(el('p',{html:highlight(caption,input.value.trim())}));
      if (pictures.length) body.append(el('div',{class:'record-thumbs'},pictures.map(tile)));
      for (const a of attachments.filter(a=>!isPicture(a.mime))) {
        if (m.kind==='voice') body.append(el('audio',{controls:true,preload:'none',src:a.url}));
        body.append(el('a',{class:'record-file',href:a.url,download:a.filename},[
          el('span',{text:a.filename}),el('small',{text:bytesLabel(a.size)+' · 下载'})]));
      }
      for (const url of links) body.append(el('div',{class:'record-link'},[
        el('a',{href:url,target:'_blank',rel:'noopener noreferrer',title:url,text:url}),
        button('复制',async()=>{try {await copyText(url);toast('链接已复制');} catch {toast('复制失败','error');}})]));
      if (!m.body&&!attachments.length) body.append(el('p',{text:'打开原消息查看内容'}));
      section.append(el('article',{class:'record-item',dataset:{messageId:m.id}},[avatarEl(m.user,'sm'),body]));
    }
    if (!rows.length) results.append(el('div',{class:'record-empty'},[
      el('strong',{text:'没有符合条件的记录'}),el('p',{text:'可以换个关键词，或重置筛选条件。'})]));
    more.hidden=!cursor;
    status.textContent=(kind==='image'?photos.length+' 张图片':rows.length+' 条消息')+(cursor?' · 还有更早记录':'');
    results.scrollTop=pos;
  }
  subscribe(event=>{
    if (event.type==='bookmark') {
      if (!saved && !rows.some(m=>m.id===event.id && m.bookmarked!==event.value)) return;
      const m=rows.find(m=>m.id===event.id);
      if (m) {m.bookmarked=event.value;if (saved&&!event.value) rows=rows.filter(r=>r!==m);draw();}
      else if(saved) refresh.textContent='有更新';
    } else if (event.type==='edit') {
      if (rows.some(m=>m.id===event.id)) { previewClose?.();reset(); }
      else refresh.textContent='有更新';
    } else if (event.type==='delete') {
      previewClose?.();rows=rows.filter(m=>m.id!==event.id);draw();
    } else if (event.type==='close') view.close();
    else refresh.textContent='有更新';
  });
  input.oninput=()=>reset(230);
  input.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)reset();};
  for(const field of [sender,range,start,end]) field.onchange=()=>reset();
  reset();
}
