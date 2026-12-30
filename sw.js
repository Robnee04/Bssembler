const addResourcesToCache = async (resources) => {
  const cache = await caches.open("v7");
  await cache.addAll(resources);
};

self.addEventListener("install", (event) => {
  event.waitUntil(
    addResourcesToCache([
      "./",
      "./index.html",
      "./documentation.html",
      "./documentation.js",
      "./style.css",
      "./documentation.css",
      "./memory.html",
      "./memory-window.css",
      "./sketch.js",
      "./bitmap_font.js",
      "./emulator.js",
      "./index.js",
      "./parser.js",
      "./tokenizer.js",
      "./codegen.js",
      "./FIXEDSYS.ttf",
      "./favicon.ico",
    ]),
  );
});

const putInCache = async (request, response) => {
  const cache = await caches.open("v7");
  await cache.put(request, response);
};

const cacheFirst = async (request) => {
  const responseFromCache = await caches.match(request);
  if (responseFromCache) {
    return responseFromCache;
  }
  const responseFromNetwork = await fetch(request);
  putInCache(request, responseFromNetwork.clone());
  return responseFromNetwork;
};

self.addEventListener("fetch", (event) => {
  event.respondWith(cacheFirst(event.request));
});