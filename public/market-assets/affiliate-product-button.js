// One-click affiliate link on product page (SiteStripe-like).
(function(){"use strict";function paint(){var q=new URLSearchParams(location.search);
 if(q.get("view")!=="product"||!q.get("id")||document.getElementById("af-one-click"))return;
 var token="";try{token=localStorage.getItem("nook-token")||""}catch(e){}
 if(!token)return;var b=document.createElement("button");b.id="af-one-click";b.textContent="Amar affiliate link banan";
 b.style.cssText="position:fixed;right:16px;bottom:86px;z-index:9999;background:#f45116;color:#fff;border:0;border-radius:999px;padding:14px 18px;font-weight:800;min-height:48px;box-shadow:0 8px 24px rgba(0,0,0,.25)";
 b.onclick=function(){fetch("/api/v1/affiliate/bulk-links",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
 body:JSON.stringify({product_ids:[q.get("id")],sub_id:"product-page"})}).then(function(r){return r.json()}).then(function(j){
 var url=location.origin+j.data.links[0].path;if(navigator.clipboard)navigator.clipboard.writeText(url);
 b.textContent="Link copy hoise: "+url;if(navigator.share)navigator.share({url:url,title:document.title})})};
 document.body.appendChild(b)}
 new MutationObserver(paint).observe(document.body,{childList:true,subtree:true});paint();})();
