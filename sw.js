// Stable cache schema. HTML releases do not require changes to this service worker.
const SCOPE = new URL(self.registration.scope);
const CACHE = 'triad-health-runtime-v1:' + SCOPE.pathname;
const SHELL = new URL('index.html', SCOPE).href;
const ASSETS = [
  'manifest.webmanifest','icon-192.png','icon-512.png',
  'ocr/tesseract.min.js','ocr/worker.min.js','ocr/tesseract-core-lstm.js',
  'ocr/tesseract-core-lstm.wasm','ocr/eng.traineddata'
].map(path => new URL(path,SCOPE).href);

function isHTML(response) {
  return !!response && response.ok && /text\/html|application\/xhtml\+xml/i.test(response.headers.get('content-type')||'');
}
function isAppPage(url) {
  return url.origin===SCOPE.origin && (url.pathname===SCOPE.pathname || url.pathname===new URL(SHELL).pathname);
}
async function cacheResponse(cache,key,response) {
  try { await cache.put(key,response.clone()); } catch (error) { console.warn('Offline cache unavailable',error); }
}
async function appHTML(request) {
  const cache=await caches.open(CACHE);
  try {
    // Bypass the browser's HTTP cache on every launch and version check.
    const response=await fetch(request,{cache:'no-store'});
    if (isHTML(response)) {
      await cacheResponse(cache,SHELL,response);
      return response;
    }
    return (await cache.match(SHELL)) || response;
  } catch (error) {
    return (await cache.match(SHELL)) || new Response('Triad Health is offline. Open it once while connected.',{status:503,headers:{'Content-Type':'text/plain; charset=utf-8'}});
  }
}
async function appAsset(request,key) {
  const cache=await caches.open(CACHE);
  try {
    const response=await fetch(request,{cache:'no-cache'});
    if(response.ok){await cacheResponse(cache,key,response);return response;}
    return (await cache.match(key)) || response;
  } catch (error) { return (await cache.match(key)) || Response.error(); }
}
async function precacheAsset(cache,url,required=false) {
  try {
    const response=await fetch(url,{cache:'no-store'});
    if(!response.ok||(required&&!isHTML(response)))throw Error('Asset could not be downloaded: '+url);
    await cache.put(url,response);
  } catch(error) {
    // Preserve assets from the old working PWA cache if a download fails.
    const old=(await caches.match(url))||(required?await caches.match(SCOPE.href):null);
    if(old&&(!required||isHTML(old))){await cache.put(url,old);return;}
    if(required)throw error;
    console.warn('Optional offline asset unavailable',url);
  }
}
self.addEventListener('install',event=>{
  event.waitUntil((async()=>{
    const cache=await caches.open(CACHE);
    await precacheAsset(cache,SHELL,true);
    await Promise.all(ASSETS.map(url=>precacheAsset(cache,url)));
    await self.skipWaiting();
  })());
});
self.addEventListener('activate',event=>{
  event.waitUntil((async()=>{
    const keys=await caches.keys();
    for(const key of keys){
      if(!/^equilibrium-v\d+$/.test(key)||key===CACHE)continue;
      const old=await caches.open(key);
      if(await old.match(SHELL)||await old.match(SCOPE.href))await caches.delete(key);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch',event=>{
  const request=event.request;
  if(request.method!=='GET')return;
  const url=new URL(request.url);
  if(isAppPage(url)&&(request.mode==='navigate'||url.pathname===new URL(SHELL).pathname)){
    event.respondWith(appHTML(request));
  } else if(ASSETS.includes(url.origin+url.pathname)){
    event.respondWith(appAsset(request,url.origin+url.pathname));
  }
});
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  event.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(clients=>{
    const client=clients.find(c=>c.url.startsWith(self.registration.scope));
    return client?client.focus():self.clients.openWindow(self.registration.scope);
  }));
});
