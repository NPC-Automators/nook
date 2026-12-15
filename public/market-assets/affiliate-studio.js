// Affiliate studio: storefront, sub-id, bulk, health, saved/compare,
// opportunity, creative builder (affiliate selects product, design
// auto), dispute, prefs, goal, statement, academy, safety, API.
(function(){"use strict";
var token=function(){try{return localStorage.getItem("nook-token")||""}catch(e){return""}};
var esc=function(v){return String(v==null?"":v).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})};
function api(p,o){o=o||{};return fetch(p,{method:o.method||"GET",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token()},body:o.body?JSON.stringify(o.body):undefined}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||"failed");return j.data})})}
var D=null,selected={};
function productOptions(sel){return (D.products||[]).map(function(p){return '<option value="'+esc(p.id)+'"'+(p.id===sel?" selected":"")+'>'+esc(p.name)+" — ৳"+p.price+" · commission "+(p.commission_taka==null?"Demo":("৳"+p.commission_taka))+"</option>"}).join("")}
function prod(id){return (D.products||[]).find(function(p){return p.id===id})||{}}
function html(){var s=D.storefront||{},g=D.goal||{},f=D.forecast||{},pr=D.preferences||{};
 var health=(D.link_health_alerts||[]).map(function(a){return "<li>"+esc(a.product_name||a.code)+": "+esc(a.issues.join(", "))+" (price ৳"+esc(a.price)+", stock "+esc(a.stock)+")</li>"}).join("")||"<li>Sob link thik ache</li>";
 var sub=(D.sub_id_report||[]).map(function(r){return "<li><b>"+esc(r.sub_id)+"</b>: click "+r.clicks+", order "+r.orders+", sale ৳"+r.sales+"</li>"}).join("");
 var top=(D.opportunity_top10||[]).map(function(p){return "<li>"+esc(p.name)+' <span class="af-commission-big">৳'+p.commission_taka+"</span> score "+p.opportunity_score+"</li>"}).join("");
 var links=(D.links||[]).map(function(l){return "<li>"+esc(l.code)+" "+esc(l.sub_id||"")+" "+esc(l.folder||"")+" "+esc(l.tag||"")+(l.archived?" (archived)":"")+
  ' <button class="af-btn af-btn-quiet af-btn-sm" data-meta="'+l.id+'">Folder/tag/archive</button> <button class="af-btn af-btn-quiet af-btn-sm" data-clone="'+l.id+'">Clone</button></li>'}).join("");
 return '<div class="af-card af-studio" id="af-studio"><h3>Affiliate Studio</h3>'+
 '<p class="muted">Profile complete '+D.profile_complete_percent+'% · '+(D.tips||[]).map(esc).join(" ")+'</p>'+
 '<div class="af-studio-grid">'+
 '<section><h4>Personal Storefront</h4><p>Bio link: <b>'+location.origin+esc(s.path)+'</b></p>'+
 '<form id="st-shop"><input name="slug" value="'+esc(s.slug)+'" aria-label="Slug"><input name="title" value="'+esc(s.title)+'" placeholder="Title">'+
 '<textarea name="bio" placeholder="Bio">'+esc(s.bio)+'</textarea><input name="cover_url" value="'+esc(s.cover_url||"")+'" placeholder="Cover image URL">'+
 '<label><input type="checkbox" name="published" style="width:auto" '+(s.published?"checked":"")+'> Published</label><button class="af-btn">Storefront save</button></form>'+
 '<form id="st-col"><input name="name" placeholder="Collection name, jemon Eid / 500 takar niche" required><button class="af-btn af-btn-quiet">Collection banan</button></form>'+
 '<div id="st-cols">'+(D.collections||[]).map(function(c){return "<p><b>"+esc(c.name)+"</b> "+esc(c.product_ids||"")+'</p>'}).join("")+'</div></section>'+
 '<section><h4>Product, saved, compare, opportunity</h4><input id="st-q" list="st-sug" placeholder="Product khujun"><datalist id="st-sug"></datalist>'+
 '<div class="row"><input id="st-min" type="number" placeholder="Min price"><input id="st-max" type="number" placeholder="Max price">'+
 '<select id="st-sort"><option value="">Opportunity</option><option value="commission">Commission taka</option><option value="price_low">Price low</option><option value="price_high">Price high</option></select>'+
 '<label><input id="st-stock" type="checkbox" style="width:auto"> In stock</label><button class="af-btn af-btn-quiet" id="st-search">Search</button></div>'+
 '<select id="st-product" size="6">'+productOptions()+'</select><div class="row">'+
 '<button class="af-btn" id="st-one">Amar link banan</button><button class="af-btn af-btn-quiet" id="st-save">Save</button>'+
 '<button class="af-btn af-btn-quiet" id="st-compare">Compare</button></div><div id="st-result"></div>'+
 '<h5>Ajker sera 10</h5><ol>'+top+'</ol><p>Saved: '+esc((D.saved_product_ids||[]).join(", "))+'<br>Recent: '+esc((D.recent_product_ids||[]).join(", "))+'</p></section>'+
 '<section><h4>Bulk link + Sub-ID</h4><p class="muted">Product select kore sub-id din, jemon fb-post-1, yt-video-3.</p>'+
 '<select id="st-bulk" multiple size="6">'+productOptions()+'</select><input id="st-sub" placeholder="Sub-ID"><input id="st-folder" placeholder="Folder"><input id="st-tag" placeholder="Tag">'+
 '<button class="af-btn" id="st-bulk-go">Bulk link banan</button><div id="st-bulk-out"></div>'+
 '<h5>Sub-ID report</h5><ul>'+sub+'</ul><h5>Link health</h5><ul>'+health+'</ul><h5>Link folder/tag</h5><ul>'+links+'</ul></section>'+
 '<section><h4>Creative Builder</h4><p class="muted">Affiliate nije product select kore, design auto bane. Seller select kore na.</p>'+
 '<select id="st-creative-product">'+productOptions()+'</select><select id="st-size"><option value="1080x1080">Facebook post</option><option value="1080x1920">Story</option><option value="1240x1754">Poster</option></select>'+
 '<input id="st-caption" placeholder="Caption (khali rakhle auto)"><button class="af-btn" id="st-creative-go">Design banan</button>'+
 '<canvas id="st-canvas" width="540" height="540"></canvas><div class="row"><button class="af-btn af-btn-quiet" id="st-download">Image download</button>'+
 '<button class="af-btn af-btn-quiet" id="st-copy-caption">Caption copy</button></div><p id="st-caption-out"></p></section>'+
 '<section><h4>Goal, forecast, simulator</h4><p>Goal ৳'+esc(g.monthly_goal_taka||0)+' · Earned ৳'+g.earned_this_month+' · '+Math.round(g.progress_percent||0)+'%</p>'+
 '<progress value="'+(g.progress_percent||0)+'" max="100" style="width:100%"></progress>'+
 '<p>30 din click '+f.clicks_30d+', order '+f.orders_30d+', conversion '+Number(f.conversion_percent||0).toFixed(1)+'%</p>'+
 '<form id="st-sim"><input name="daily_clicks" type="number" value="100"><input name="conversion_percent" type="number" step="0.1" value="2">'+
 '<input name="avg_commission_taka" type="number" value="50"><button class="af-btn af-btn-quiet">Simulator</button></form><div id="st-sim-out"></div>'+
 '<h5>Statement</h5><button class="af-btn af-btn-quiet" id="st-statement">Statement / PDF print</button> '+
 '<button class="af-btn af-btn-quiet" id="st-statement-csv">CSV</button><div id="af-statement"></div></section>'+
 '<section><h4>Dispute, notification, academy</h4><form id="st-dispute"><input name="order_id" placeholder="Order ID"><input name="reason" placeholder="Commission somossa" required><button class="af-btn af-btn-quiet">Dispute pathan</button></form>'+
 '<form id="st-prefs">'+["notify_order","notify_approved","notify_campaign","notify_price","notify_stock","dark_mode"].map(function(k){
   return '<label><input type="checkbox" name="'+k+'" style="width:auto" '+(pr[k]?"checked":"")+'> '+k.replaceAll("_"," ")+'</label><br>'}).join("")+
 '<input name="monthly_goal_taka" type="number" value="'+esc(pr.monthly_goal_taka||"")+'" placeholder="Monthly goal taka"><button class="af-btn">Preference save</button></form>'+
 '<h5>Checklist</h5><p>First link: '+(D.checklist_auto.first_link?"done":"baki")+' · KYC: '+(D.checklist_auto.kyc_approved?"done":"baki")+' · Bio: '+(D.checklist_auto.storefront_bio?"done":"baki")+'</p>'+
 (D.academy||[]).map(function(a){return "<p><b>"+esc(a.title)+"</b><br>"+esc(a.body)+"</p>"}).join("")+
 (D.faq||[]).map(function(a){return "<p><b>"+esc(a.q)+"</b><br>"+esc(a.a)+"</p>"}).join("")+'</section>'+
 '<section><h4>Safety, API, webhook</h4><p>'+esc(D.api_guide)+'</p>'+
 '<form id="st-webhook"><input name="url" placeholder="https:// webhook URL" required><button class="af-btn af-btn-quiet">Webhook jog</button></form><div id="st-webhook-out"></div>'+
 '<div class="row"><button class="af-btn af-btn-quiet" id="st-export">Data export</button><button class="af-btn af-btn-quiet" id="st-delete">Account delete request</button></div>'+
 '<h5>Login history</h5>'+(D.login_history||[]).map(function(h){return "<p>"+esc(h.device_label)+" "+esc(h.seen_at)+(h.revoked_at?" revoked":' <button class="af-btn af-btn-quiet af-btn-sm" data-revoke="'+h.id+'">Revoke</button>')+"</p>"}).join("")+
 '<h5>Marketing materials</h5>'+((D.materials||[]).map(function(m){return '<p><a href="'+esc(m.url)+'">'+esc(m.title)+"</a></p>"}).join("")||"<p>Ekhnono material nai</p>")+
 '</section></div></div>'}
function download(name,text){var a=document.createElement("a");a.href=URL.createObjectURL(new Blob([text],{type:"text/plain"}));a.download=name;a.click()}
function bind(el){var q=function(s){return el.querySelector(s)},qa=function(s){return el.querySelectorAll(s)};
 q("#st-shop").onsubmit=function(e){e.preventDefault();var f=e.target;api("/api/v1/affiliate/storefront",{method:"PUT",body:{slug:f.slug.value,title:f.title.value,bio:f.bio.value,cover_url:f.cover_url.value||null,published:f.published.checked}}).then(function(){location.reload()})};
 q("#st-col").onsubmit=function(e){e.preventDefault();api("/api/v1/affiliate/collections",{method:"POST",body:{name:e.target.name.value}}).then(function(c){
   var pid=q("#st-product").value;return api("/api/v1/affiliate/collections/"+c.id+"/items",{method:"PUT",body:{product_ids:pid?[pid]:[],pinned_product_id:pid||null}})}).then(function(){location.reload()})};
 q("#st-search").onclick=function(){var p=new URLSearchParams({q:q("#st-q").value,min_price:q("#st-min").value,max_price:q("#st-max").value,sort:q("#st-sort").value,in_stock:q("#st-stock").checked?"1":""});
  api("/api/v1/affiliate/studio-products?"+p).then(function(d){D.products=d.products;q("#st-product").innerHTML=productOptions();q("#st-bulk").innerHTML=productOptions();q("#st-creative-product").innerHTML=productOptions();
   q("#st-sug").innerHTML=d.suggestions.map(function(x){return '<option value="'+esc(x)+'">'}).join("");
   q("#st-result").innerHTML=d.products.length?d.products.slice(0,5).map(function(x){return "<p>"+esc(x.name)+" ৳"+x.price+" commission "+(x.commission_taka==null?"Demo":("৳"+x.commission_taka))+"</p>"}).join(""):'<div class="af-empty">Product nai. Prothom link banate onno product khujun.</div>'})};
 q("#st-one").onclick=function(){var pid=q("#st-product").value;api("/api/v1/affiliate/recent-products",{method:"POST",body:{product_id:pid}});
  api("/api/v1/affiliate/bulk-links",{method:"POST",body:{product_ids:[pid],sub_id:q("#st-sub").value||null}}).then(function(d){
   var url=location.origin+d.links[0].path;navigator.clipboard&&navigator.clipboard.writeText(url);
   q("#st-result").innerHTML='<p>Link copy hoise: <b>'+esc(url)+'</b></p>'})};
 q("#st-save").onclick=function(){api("/api/v1/affiliate/saved-products",{method:"POST",body:{product_id:q("#st-product").value}}).then(function(){location.reload()})};
 q("#st-compare").onclick=function(){var ids=Array.from(q("#st-bulk").selectedOptions).map(function(o){return o.value});
  if(ids.length<2)ids=[q("#st-product").value].concat((D.products||[]).slice(0,2).map(function(p){return p.id}));
  q("#st-result").innerHTML="<table>"+ids.map(function(id){var p=prod(id);return "<tr><td>"+esc(p.name)+"</td><td>৳"+p.price+"</td><td>commission ৳"+p.commission_taka+"</td><td>rating "+p.rating+"</td><td>sold "+p.sold+"</td></tr>"}).join("")+"</table>"};
 q("#st-bulk-go").onclick=function(){var ids=Array.from(q("#st-bulk").selectedOptions).map(function(o){return o.value});
  api("/api/v1/affiliate/bulk-links",{method:"POST",body:{product_ids:ids,sub_id:q("#st-sub").value||null,folder:q("#st-folder").value||null,tag:q("#st-tag").value||null}}).then(function(d){
   q("#st-bulk-out").innerHTML=d.links.map(function(l){return "<p>"+location.origin+esc(l.path)+"</p>"}).join("");
   download("affiliate-links.csv",d.csv)})};
 qa("[data-meta]").forEach(function(b){b.onclick=function(){var folder=prompt("Folder");var tag=prompt("Tag");
  api("/api/v1/affiliate/links/"+b.dataset.meta+"/meta",{method:"PATCH",body:{folder:folder,tag:tag,archived:confirm("Archive korben?")}}).then(function(){location.reload()})}});
 qa("[data-clone]").forEach(function(b){b.onclick=function(){api("/api/v1/affiliate/links/"+b.dataset.clone+"/clone",{method:"POST",body:{sub_id:prompt("Notun sub-ID")||null}}).then(function(){location.reload()})}});
 q("#st-creative-go").onclick=function(){drawCreative(el)};
 q("#st-download").onclick=function(){var a=document.createElement("a");a.download="nook-creative.png";a.href=q("#st-canvas").toDataURL("image/png");a.click()};
 q("#st-copy-caption").onclick=function(){navigator.clipboard&&navigator.clipboard.writeText(q("#st-caption-out").textContent)};
 q("#st-sim").onsubmit=function(e){e.preventDefault();var f=e.target;api("/api/v1/affiliate/simulator",{method:"POST",body:{daily_clicks:+f.daily_clicks.value,conversion_percent:+f.conversion_percent.value,avg_commission_taka:+f.avg_commission_taka.value}}).then(function(d){q("#st-sim-out").textContent="Mashe order "+d.monthly_orders+", estimate ৳"+d.monthly_estimate_taka+". "+d.note})};
 q("#st-statement-csv").onclick=function(){fetch("/api/v1/affiliate/statement.csv",{headers:{Authorization:"Bearer "+token()}}).then(function(r){if(!r.ok)throw new Error("csv");return r.blob()}).then(function(b){var a=document.createElement("a");a.href=URL.createObjectURL(b);a.download="affiliate-statement.csv";a.click();setTimeout(function(){URL.revokeObjectURL(a.href)},2000)}).catch(function(){alert("CSV download hoilo na, abar try korun")})};
 q("#st-statement").onclick=function(){api("/api/v1/affiliate/statement").then(function(d){
  q("#af-statement").innerHTML="<h4>Affiliate statement</h4><p>Total ৳"+d.total_taka+"</p>"+d.rows.map(function(r){return "<p>"+esc(r.product_name||r.order_ref||"")+" ৳"+r.amount_taka+" "+esc(r.status)+"</p>"}).join("");window.print()})};
 q("#st-dispute").onsubmit=function(e){e.preventDefault();api("/api/v1/affiliate/disputes",{method:"POST",body:{order_id:e.target.order_id.value||null,reason:e.target.reason.value}}).then(function(){alert("Dispute pathano hoise")})};
 q("#st-prefs").onsubmit=function(e){e.preventDefault();var f=e.target,b={monthly_goal_taka:+f.monthly_goal_taka.value||null,checklist:{}};
  ["notify_order","notify_approved","notify_campaign","notify_price","notify_stock","dark_mode"].forEach(function(k){b[k]=f[k].checked});
  document.body.classList.toggle("af-dark",b.dark_mode);api("/api/v1/affiliate/preferences",{method:"PUT",body:b})};
 q("#st-webhook").onsubmit=function(e){e.preventDefault();api("/api/v1/affiliate/webhooks",{method:"POST",body:{url:e.target.url.value}}).then(function(d){q("#st-webhook-out").textContent="Secret: "+d.secret+" "+d.note})};
 q("#st-export").onclick=function(){api("/api/v1/affiliate/export").then(function(d){download("affiliate-export.json",JSON.stringify(d,null,2))})};
 q("#st-delete").onclick=function(){if(confirm("Delete request pathaben?"))api("/api/v1/affiliate/account-requests",{method:"POST",body:{kind:"delete"}})};
 qa("[data-revoke]").forEach(function(b){b.onclick=function(){api("/api/v1/affiliate/login-history/"+b.dataset.revoke+"/revoke",{method:"POST",body:{}}).then(function(){location.reload()})}});
}
function drawCreative(el){var p=prod(el.querySelector("#st-creative-product").value);
 var size=el.querySelector("#st-size").value.split("x").map(Number),c=el.querySelector("#st-canvas");
 c.width=size[0]/2;c.height=size[1]/2;var x=c.getContext("2d");
 x.fillStyle="#fff7f2";x.fillRect(0,0,c.width,c.height);x.fillStyle="#f45116";x.fillRect(0,0,c.width,70);
 x.fillStyle="#fff";x.font="bold 34px sans-serif";x.fillText("nook.",28,46);
 x.fillStyle="#17202a";x.font="bold 34px sans-serif";
 wrap(x,p.name||"Product",28,130,c.width-56,40);
 x.font="bold 44px sans-serif";x.fillStyle="#f45116";x.fillText("৳"+(p.price||0),28,c.height-150);
 if(p.discount){x.font="bold 28px sans-serif";x.fillText(p.discount+"% chhar",28,c.height-105)}
 var link=location.origin+"/shop/"+((D.storefront||{}).slug||"");
 if(typeof qrcode==="undefined"&&!window.__stQrLoading){window.__stQrLoading=1;var sc=document.createElement("script");var vm=document.querySelector('script[src*="/market-assets/"]');var vv=vm&&vm.src.match(/\/market-assets\/(nook-v\d+)\//);sc.src="/market-assets/"+(vv?vv[1]+"/":"")+"affiliate-qr-lib.js";sc.onload=function(){drawCreative(el)};document.head.appendChild(sc)}
 try{var qr=(window.NookQrCode||qrcode)(0,"M");qr.addData(link,"Byte");qr.make();var n=qr.getModuleCount(),cell=4;
  for(var r=0;r<n;r++)for(var col=0;col<n;col++)if(qr.isDark(r,col)){x.fillStyle="#111";x.fillRect(c.width-150+col*cell,c.height-150+r*cell,cell,cell)}}catch(e){}
 var cap=el.querySelector("#st-caption").value||((p.name||"Product")+" matro ৳"+(p.price||0)+"! Order korun: "+link+" #Nook #Bangladesh");
 el.querySelector("#st-caption-out").textContent=cap;
 if(p.image_path){var img=new Image();img.crossOrigin="anonymous";img.onload=function(){x.drawImage(img,28,210,c.width-56,Math.min(320,c.height-420));};img.src=p.image_path}}
function wrap(x,text,px,py,max,lh){var words=String(text).split(" "),line="";words.forEach(function(w){
 if(x.measureText(line+w).width>max){x.fillText(line,px,py);py+=lh;line=""}line+=w+" "});x.fillText(line,px,py)}
function design(){var nav=document.querySelector(".af-nav");if(nav&&!nav.dataset.grouped){nav.dataset.grouped="1";
 var groups={dashboard:"Earn",products:"Promote",links:"Promote",earnings:"Earn",payments:"Earn",orders:"Earn",analytics:"Grow",leaderboard:"Grow",growth:"Grow",guide:"Grow",account:"Account"};
 var last="";Array.from(nav.children).forEach(function(a){var g=groups[a.dataset.nav]||"";
  if(g&&g!==last){var h=document.createElement("div");h.className="af-nav-group";h.textContent=g;nav.insertBefore(h,a);last=g}
  var icons={orders:"◧",analytics:"▥",leaderboard:"♛",growth:"↗",guide:"?"};if(icons[a.dataset.nav]&&a.querySelector("svg"))a.querySelector("svg").outerHTML='<span aria-hidden="true">'+icons[a.dataset.nav]+"</span>"})}
 var top=document.querySelector(".af-top-right");if(top&&!document.getElementById("af-global-search")){
  var input=document.createElement("input");input.id="af-global-search";input.className="af-global-search";
  input.placeholder="Product, link, order khujun";input.onkeydown=function(e){if(e.key==="Enter")location.href="/affiliate.html?section=products&q="+encodeURIComponent(input.value)};
  top.insertBefore(input,top.firstChild)}
 document.querySelectorAll("table").forEach(function(t){t.classList.add("af-links-table")});
 if(D&&D.preferences&&D.preferences.dark_mode)document.body.classList.add("af-dark");}
function paint(){design();var content=document.getElementById("af-content")||document.getElementById("af-section");
 if(!content||document.getElementById("af-studio")||document.getElementById("af-studio-holder")||!token())return;
 var section=new URLSearchParams(location.search).get("section")||"dashboard";if(section!=="dashboard")return;
 var holder=document.createElement("div");holder.id="af-studio-holder";holder.innerHTML='<div class="af-skeleton" aria-label="Loading"></div>';
 content.insertBefore(holder,content.firstChild);
 api("/api/v1/affiliate/studio").then(function(d){D=d;holder.innerHTML=html();bind(holder);design()}).catch(function(){holder.remove()})}
new MutationObserver(paint).observe(document.body,{childList:true,subtree:true});paint();
})();
