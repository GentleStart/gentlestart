/* Offline support. Bump VERSION whenever app files change so installed copies update. */
var VERSION='gs-v285';
var SHELL=['./','index.html','styles.css','app.js','sync.js','manifest.webmanifest','icons/icon-192.png','icons/icon-512.png','icons/apple-touch-icon.png','art/library-light.png','art/library-dark.png','art/stroke-long-ink.png','art/stroke-long-gold.png','art/stroke-short-ink.png','art/stroke-short-gold.png','art/stroke-wave-ink.png','art/stroke-wave-gold.png','art/quill-ink.png','art/quill-gold.png','art/birch-trunk.png','art/birch-bark.png','art/birch-leaf.png','art/birch-line.png','art/vine.png','art/vine-line.png','art/vine-mid.png','art/vine-light.png','art/vine-acc.png','art/gold.png','art/fox-autumn.png','art/deer.png','art/hedgehog.png','art/fox-w-body.png','art/fox-w-scarf.png','art/fox-w-shade.png','art/fox-w-hl.png','art/bow-line.png','art/bow-fill.png','art/mv2-leaf.png','art/mv2-cream.png','art/mv2-purp.png','art/mv2-blue.png','art/mv2-pink.png','art/mv2-yel.png','art/mv2-tl.png','art/mv2-td.png','art/mv2-ink.png','art/mv-ink.png','art/mv-leaf.png','art/mv-small.png','art/mv-big.png','art/mv-tl.png','art/mv-td.png','art/wood-spring.png','art/wood-summer.png','art/wood-autumn.png','art/wood-winter.png','art/meadow-emb.png','art/seaglass.png','art/sprig-wreath.png','art/libseal.png','art/libseal-hl.png','art/flower-line.png','art/flower-fill.png','art/seal-body.png','art/seal-lines.png','art/seal-shine.png','art/bark.jpg','art/bark-dark.jpg','art/stone.jpg','art/stone-mid.jpg','art/stone-dark.jpg','art/enso.png','art/enso-thin.png','art/blot.png'];
self.addEventListener('install',function(e){
  e.waitUntil(caches.open(VERSION).then(function(c){return c.addAll(SHELL)}).then(function(){return self.skipWaiting()}));
});
self.addEventListener('activate',function(e){
  e.waitUntil(caches.keys().then(function(ks){return Promise.all(ks.filter(function(k){return k!==VERSION&&k!=='gs-fonts'}).map(function(k){return caches.delete(k)}))}).then(function(){return self.clients.claim()}));
});
self.addEventListener('fetch',function(e){
  var r=e.request;if(r.method!=='GET')return;
  var u=new URL(r.url);
  if(u.hostname==='fonts.googleapis.com'||u.hostname==='fonts.gstatic.com'){
    // fonts: serve cached copy, refresh in the background
    e.respondWith(caches.open('gs-fonts').then(function(c){return c.match(r).then(function(hit){
      var net=fetch(r).then(function(res){if(res&&(res.ok||res.type==='opaque'))c.put(r,res.clone());return res}).catch(function(){return hit});
      return hit||net;
    })}));
    return;
  }
  if(u.origin!==location.origin)return;
  // app files: network first so updates arrive, cache as the offline fallback
  e.respondWith(fetch(r,{cache:'no-cache'}).then(function(res){
    if(res&&res.ok&&!u.search){var cp=res.clone();caches.open(VERSION).then(function(c){c.put(r,cp)})}
    return res;
  }).catch(function(){return caches.match(r).then(function(hit){return hit||caches.match('index.html')})}));
});

/* reminders: show what the reminder server sends, and open the app when tapped */
self.addEventListener('push',function(e){
  var d={};try{d=e.data?e.data.json():{}}catch(x){d={body:e.data?e.data.text():''}}
  e.waitUntil(self.registration.showNotification(d.title||'Withy',{body:d.body||'',tag:d.tag||undefined,icon:'icons/icon-192.png',badge:'icons/icon-192.png',data:{url:'./'}}));
});
self.addEventListener('notificationclick',function(e){
  e.notification.close();
  e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(function(cs){
    for(var i=0;i<cs.length;i++){if('focus' in cs[i])return cs[i].focus()}
    return self.clients.openWindow('./');
  }));
});
