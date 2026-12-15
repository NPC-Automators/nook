// Admin affiliate studio controls.
(function(){"use strict";function token(){try{return localStorage.getItem("nook-token")||""}catch(e){return""}}
function api(p,o){o=o||{};return fetch(p,{method:o.method||"GET",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token()},body:o.body?JSON.stringify(o.body):undefined}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||"failed");return j.data})})}
function esc(v){return String(v==null?"":v).replace(/[&<>"']/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]})}
function paint(){if(document.getElementById("admin-aff-studio")||!location.hash.includes("affiliate"))return;
 var main=document.querySelector("main")||document.body;var box=document.createElement("section");box.id="admin-aff-studio";
 box.innerHTML="<h3>Affiliate Studio Admin</h3><p>Loading...</p>";main.appendChild(box);
 api("/api/v1/admin/affiliate-studio").then(function(d){
 box.innerHTML="<h3>Affiliate Studio Admin</h3>"+
 "<p>Program "+(d.controls.enabled?"on":"off")+" · Approval "+esc(d.controls.approval_mode)+" · Max withdrawal "+esc(d.controls.max_withdrawal_taka||"not set")+"</p>"+
 '<form id="aas-controls"><label><input type="checkbox" name="enabled" '+(d.controls.enabled?"checked":"")+'> Program on</label> '+
 '<select name="approval_mode"><option'+(d.controls.approval_mode==="manual"?" selected":"")+'>manual</option><option'+(d.controls.approval_mode==="auto"?" selected":"")+'>auto</option></select>'+
 '<input name="max_withdrawal_taka" type="number" placeholder="Max withdrawal" value="'+esc(d.controls.max_withdrawal_taka||"")+'"><input name="terms_text" placeholder="Terms" value="'+esc(d.controls.terms_text||"")+'"><button>Controls save</button></form>'+
 '<form id="aas-elig"><input name="scope_id" placeholder="Product/category ID" required><select name="scope"><option>product</option><option>category</option></select>'+
 '<label><input type="checkbox" name="eligible" checked> Eligible</label><button>Eligibility save</button></form>'+
 '<form id="aas-note"><input name="affiliate_id" placeholder="Affiliate ID" required><input name="note" placeholder="Admin note" required><input name="tag" placeholder="Tag"><button>Note/tag</button></form>'+
 '<form id="aas-adj"><input name="commission_id" placeholder="Commission ID" required><select name="kind"><option>adjust</option><option>freeze</option><option>unfreeze</option></select>'+
 '<input name="amount_taka" type="number" value="0"><input name="reason" placeholder="Reason" required><button>Adjust/freeze</button></form>'+
 '<form id="aas-kyc"><input name="affiliate_id" placeholder="Affiliate ID" required><input name="document_kind" placeholder="Extra document"><button>KYC document chaun</button></form>'+
 '<form id="aas-mat"><input name="title" placeholder="Material title" required><input name="url" placeholder="Material URL" required><button>Material upload/link</button></form>'+
 '<form id="aas-fraud"><input name="affiliate_id" placeholder="Affiliate ID"><input name="signal" placeholder="Fraud signal" required><input name="assignee" placeholder="Assignee"><button>Fraud case</button></form>'+
 "<h4>Affiliate timeline</h4>"+d.affiliate_timeline.map(function(a){return "<p>"+esc(a.name)+" "+esc(a.code)+" "+esc(a.status)+" KYC "+esc(a.kyc_status||"none")+" link "+a.links+" order "+a.orders+" ticket "+a.tickets+"</p>"}).join("")+
 "<h4>Campaign budget/eligibility/pause</h4>"+d.campaigns.map(function(c){return "<p>"+esc(c.name)+" budget "+esc(c.budget_taka||"none")+" "+esc(c.eligibility)+(c.paused?" paused":"")+'</p>'}).join("")+
 "<h4>Fraud cases</h4>"+d.fraud_cases.map(function(c){return "<p>"+esc(c.signal)+" "+esc(c.status)+" "+esc(c.assignee||"")+"</p>"}).join("")+
 "<h4>Disputes</h4>"+d.disputes.map(function(x){return "<p>"+esc(x.reason)+" "+esc(x.status)+"</p>"}).join("");
 var bind=function(id,fn){box.querySelector(id).onsubmit=function(e){e.preventDefault();fn(e.target).then(function(){location.reload()}).catch(function(err){alert("Save hoilo na: "+err.message)})}};
 bind("#aas-controls",function(f){return api("/api/v1/admin/affiliate-program-controls",{method:"PUT",body:{enabled:f.enabled.checked,approval_mode:f.approval_mode.value,max_withdrawal_taka:+f.max_withdrawal_taka.value||null,terms_text:f.terms_text.value}})});
 bind("#aas-elig",function(f){return api("/api/v1/admin/affiliate-eligibility",{method:"PUT",body:{scope:f.scope.value,scope_id:f.scope_id.value,eligible:f.eligible.checked}})});
 bind("#aas-note",function(f){return api("/api/v1/admin/affiliate-notes",{method:"POST",body:{affiliate_id:f.affiliate_id.value,note:f.note.value,tag:f.tag.value}})});
 bind("#aas-adj",function(f){return api("/api/v1/admin/affiliate-commission-adjustments",{method:"POST",body:{commission_id:f.commission_id.value,kind:f.kind.value,amount_taka:+f.amount_taka.value,reason:f.reason.value}})});
 bind("#aas-kyc",function(f){return api("/api/v1/admin/affiliate-kyc-requests",{method:"POST",body:{affiliate_id:f.affiliate_id.value,document_kind:f.document_kind.value}})});
 bind("#aas-mat",function(f){return api("/api/v1/admin/affiliate-marketing-materials",{method:"POST",body:{title:f.title.value,url:f.url.value}})});
 bind("#aas-fraud",function(f){return api("/api/v1/admin/affiliate-fraud-cases",{method:"POST",body:{affiliate_id:f.affiliate_id.value||null,signal:f.signal.value,assignee:f.assignee.value}})});
 }).catch(function(){box.remove()})}
new MutationObserver(paint).observe(document.body,{childList:true,subtree:true});paint();})();
