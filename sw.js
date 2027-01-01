const addResourcesToCache = async (resources) => {
  const cache = await caches.open("v20");
  await cache.addAll(resources);
};

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    addResourcesToCache([
      "./",
      "./index.html",
      "./src/pages/documentation.html",
      "./src/pages/documentation.js",
      "./src/styles/style.css",
      "./src/styles/documentation.css",
      "./src/styles/editor-intelligence.css",
      "./src/styles/project-workflow.css",
      "./src/pages/memory.html",
      "./src/styles/memory-window.css",
      "./src/ide/sketch.js",
      "./src/engine/bitmap_font.js",
      "./src/engine/sample-core.js",
      "./src/engine/collision.js",
      "./src/engine/emulator.js",
      "./src/engine/bresenham.js",
      "./src/ide/debugger.js",
      "./src/compiler/index.js",
      "./src/compiler/parser.js",
      "./src/compiler/tokenizer.js",
      "./src/compiler/codegen.js",
      "./src/ide/editor-intelligence.js",
      "./src/ide/editor-intelligence-core.js",
      "./src/ide/project-workflow-core.js",
      "./src/ide/project-workflow.js",
      "./assets/FIXEDSYS.ttf",
      "./assets/favicon.ico",
    ]),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== "v20").map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

const putInCache = async (request, response) => {
  const cache = await caches.open("v20");
  await cache.put(request, response);
};

// Network-first keeps local development and deployed updates fresh, while the
// runtime cache still serves the app offline once a request has been seen.
const networkFirst = async (request) => {
  try {
    const responseFromNetwork = await fetch(request);
    if (responseFromNetwork && (responseFromNetwork.ok || responseFromNetwork.type === "opaque")) {
      try {
        await putInCache(request, responseFromNetwork.clone());
      } catch (error) {
        // Cache quota or unsupported scheme: still return the network response.
      }
    }
    return responseFromNetwork;
  } catch (error) {
    const responseFromCache = await caches.match(request);
    if (responseFromCache) {
      return responseFromCache;
    }
    throw error;
  }
};

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") {
    return;
  }
  event.respondWith(networkFirst(request));
});
