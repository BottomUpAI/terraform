// The interview page's sign-in form: a handle field that suggests accounts as you type, each with its picture and name, and shows
// the one you picked. The form works without any of this (no script, no answer, no picture): it is then a plain field and a button.
// The pictures are Bluesky's own thumbnails, loaded by the browser from cdn.bsky.app (no referrer: the page's policy is same-origin).
// The account last used is remembered in this browser only (localStorage), so the field is filled in next time; only its picture is asked for again.
// One inline script and one inline style, pinned by hash in the page's policy. Names are strangers' text: set with textContent only.
export const AVATAR_HOST = "https://cdn.bsky.app";

export const SUGGEST_CSS =
  ".who{position:relative}.who img,.who .ph,li img,li .ph{border-radius:50%;background:#1d3250;object-fit:cover;flex:none}" +
  ".who input{margin-bottom:0}.who.on input{padding-left:60px}.who>span{position:absolute;left:11px;top:9px;width:36px;height:36px}.who>span img,.who>span .ph{display:block;width:36px;height:36px}" +
  "#pick{min-height:1.45em;margin:6px 2px 12px;color:#cdbf9b;font-size:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}" +
  "#sg{list-style:none;margin:6px 0 0;padding:0;overflow-y:auto;overscroll-behavior:contain;border:2px solid #b98d3c;border-radius:6px;background:#0a1424}" +
  "#sg li{display:flex;align-items:center;gap:12px;min-height:56px;padding:7px 11px;cursor:pointer;border-left:4px solid transparent}#sg li+li{border-top:1px solid #2b3f5c}#sg li img,#sg li .ph{width:40px;height:40px}" +
  "#sg li:hover{background:#14263f}#sg li[aria-selected=true]{background:#2a2136;border-left-color:#e9c46a}#sg div{min-width:0}#sg b,#sg i{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-style:normal;font-weight:400}" +
  "#sg b{unicode-bidi:isolate}#sg i{color:#b9ab88;font-size:15px}[hidden]{display:none!important}.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}";

export const SUGGEST_FORM = `<form method=get action="/_platform/v1/auth/login"><label for=h>Your Bluesky handle</label>` +
  `<div class=who id=who><span id=face aria-hidden=true hidden></span><input id=h name=handle autocomplete=username autocapitalize=none autocorrect=off spellcheck=false required></div>` +
  `<ul id=sg role=listbox aria-label="Matching accounts" hidden></ul><p id=pick></p><p id=say class=sr role=status></p><button>Sign in with Bluesky</button></form>`;

export const SUGGEST_JS = String.raw`(function(){
var d=document,h=d.getElementById("h"),sg=d.getElementById("sg"),who=d.getElementById("who"),face=d.getElementById("face"),pickEl=d.getElementById("pick"),sayEl=d.getElementById("say"),KEY="iv-account";
var PIC=/^https:\/\/cdn\.bsky\.app\/img\/avatar_thumbnail\/plain\/did:[a-z0-9:%._-]{5,120}\/[a-z0-9]{20,100}(@[a-z]{3,5})?$/i,OK=/^[a-z0-9][a-z0-9.-]{0,98}[a-z0-9]$/;
var items=[],active=-1,timer=0,ticket=0,ctl=null,cache={},fails=0,rest=0;
function norm(v){return String(v||"").trim().replace(/^@/,"").toLowerCase()}
function fit(s){if(!s||typeof s.handle!=="string"||!OK.test(s.handle))return null;return{handle:s.handle,displayName:typeof s.displayName==="string"?s.displayName.slice(0,64):"",avatar:typeof s.avatar==="string"&&PIC.test(s.avatar)?s.avatar:""}}
function pic(s){var p=d.createElement("span");p.className="ph";if(!s.avatar)return p;var i=d.createElement("img");i.alt="";i.width=i.height=40;i.onerror=function(){i.replaceWith(p)};i.src=s.avatar;return i}
function show(s){face.replaceChildren();face.hidden=!s;who.className=s?"who on":"who";pickEl.textContent=s?s.displayName:"";if(s)face.append(pic(s))}
function mark(i){active=i;[].forEach.call(sg.children,function(li,n){li.setAttribute("aria-selected",String(n===i))});if(i<0)h.removeAttribute("aria-activedescendant");else{h.setAttribute("aria-activedescendant","o"+i);sg.children[i].scrollIntoView({block:"nearest"})}}
function close(){clearTimeout(timer);ticket++;if(ctl)ctl.abort();ctl=null;sg.hidden=true;sg.replaceChildren();items=[];active=-1;h.setAttribute("aria-expanded","false");h.removeAttribute("aria-activedescendant")}
var chosen=null;
function pick(i){var s=items[i];if(!s)return;chosen=s;h.value=s.handle;close();show(s);sayEl.textContent="Picked "+s.handle;h.focus()}
function draw(list){items=list;active=-1;sg.replaceChildren();h.removeAttribute("aria-activedescendant");if(!list.length){sg.hidden=true;h.setAttribute("aria-expanded","false");sayEl.textContent="";return}
list.forEach(function(s,n){var li=d.createElement("li"),t=d.createElement("div"),b=d.createElement("b"),i=d.createElement("i");li.id="o"+n;li.setAttribute("role","option");li.setAttribute("aria-selected","false");b.dir="auto";b.textContent=s.displayName||s.handle;i.textContent="@"+s.handle;t.append(b,i);li.append(pic(s),t);sg.append(li)});
var v=(window.visualViewport&&visualViewport.height)||innerHeight;sg.style.maxHeight=(v<430?2:v<640?3:6)*57+"px";sg.hidden=false;h.setAttribute("aria-expanded","true");sayEl.textContent=list.length+(list.length===1?" account":" accounts")}
function known(q,list){var s=list.filter(function(x){return x.handle===q})[0];if(s){chosen=s;show(s)}}
function ask(q){var my=++ticket;if(cache[q]){draw(cache[q]);known(q,cache[q]);return}if(Date.now()<rest){draw([]);return}if(ctl)ctl.abort();var c=ctl=new AbortController(),t=setTimeout(function(){c.abort()},4000);
fetch("/_platform/v1/auth/suggest?q="+encodeURIComponent(q),{credentials:"same-origin",headers:{"X-Platform":"1"},signal:c.signal}).then(function(r){if(r.status!==200)throw 0;return r.json()}).then(function(j){clearTimeout(t);fails=0;var l=(Array.isArray(j.suggestions)?j.suggestions:[]).map(fit).filter(Boolean).slice(0,6);if(l.length)cache[q]=l;if(my===ticket&&norm(h.value)===q){draw(l);known(q,l)}}).catch(function(){clearTimeout(t);if(my!==ticket)return;if(++fails>2){fails=0;rest=Date.now()+30000}draw([])})}
h.setAttribute("role","combobox");h.setAttribute("aria-autocomplete","list");h.setAttribute("aria-controls","sg");h.setAttribute("aria-expanded","false");h.autocomplete="off";
h.addEventListener("input",function(){clearTimeout(timer);ticket++;if(active>=0)mark(-1);var q=norm(h.value);if(!chosen||chosen.handle!==q){chosen=null;show(null)}if(!/^[a-z0-9][a-z0-9.-]{1,63}$/.test(q)){close();return}timer=setTimeout(function(){ask(q)},180)});
h.addEventListener("keydown",function(e){if(e.isComposing)return;var n=items.length;if(e.key==="ArrowDown"&&n){e.preventDefault();mark((active+1)%n)}else if(e.key==="ArrowUp"&&n){e.preventDefault();mark(active<1?n-1:active-1)}else if(e.key==="Enter"&&(e.repeat||active>=0)){e.preventDefault();if(!e.repeat)pick(active)}else if(e.key==="Escape"&&n){e.preventDefault();close()}});
h.addEventListener("blur",close);sg.addEventListener("mousedown",function(e){e.preventDefault()});h.form.querySelector("button").addEventListener("mousedown",function(e){if(!sg.hidden)e.preventDefault()});
sg.addEventListener("click",function(e){var li=e.target.closest("li");if(li)pick([].indexOf.call(sg.children,li))});
h.form.addEventListener("submit",function(){close();var q=norm(h.value);h.value=q;try{localStorage.setItem(KEY,JSON.stringify(chosen&&chosen.handle===q?chosen:{handle:q}))}catch(e){}});
try{var last=fit(JSON.parse(localStorage.getItem(KEY)));if(last&&!h.value){h.value=last.handle;if(last.displayName||last.avatar){chosen=last;show(last)}}}catch(e){}
})()`;
