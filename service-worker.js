
/*!
 * =====================================================
 * HAPROVEN TECH COMMUNITY
 * Smart Performance & Offline Cache Engine
 *
 * Version: 8.0.0
 * =====================================================
 */

"use strict";

/* =====================================================
   01. CONFIGURATION
===================================================== */

const VERSION = "v8";
const CACHE_PREFIX = "haproven";

const CACHE = {
    static: `${CACHE_PREFIX}-static-${VERSION}`,
    pages: `${CACHE_PREFIX}-pages-${VERSION}`,
    assets: `${CACHE_PREFIX}-assets-${VERSION}`,
    images: `${CACHE_PREFIX}-images-${VERSION}`,
    fonts: `${CACHE_PREFIX}-fonts-${VERSION}`
};

const OFFLINE_URL = "/offline.html";
const NOT_FOUND_URL = "/404.html";
const FORBIDDEN_URL = "/403.html";
const SERVER_ERROR_URL = "/500.html";

const STATIC_ASSETS = [
    "/",
    "/index.html",
    "/404.html",
    "/403.html",
    "/robots.txt",
    OFFLINE_URL,
    NOT_FOUND_URL,
    FORBIDDEN_URL,
    SERVER_ERROR_URL
];

const CONFIG = {
    navigationTimeout: 4500,

    maxPages: 45,
    maxAssets: 80,
    maxImages: 100,
    maxFonts: 20,

    maxImageAge: 30 * 24 * 60 * 60 * 1000,
    maxPageAge: 7 * 24 * 60 * 60 * 1000,

    maxCacheableBytes: 5 * 1024 * 1024,

    debug: false
};


/* =====================================================
   02. UTILITIES
===================================================== */

function log(...args) {
    if (CONFIG.debug) {
        console.log("[Haproven SW]", ...args);
    }
}

function warn(...args) {
    console.warn("[Haproven SW]", ...args);
}

function isSameOrigin(url) {
    return url.origin === self.location.origin;
}

function isHttpRequest(request) {
    return (
        request.url.startsWith("https://") ||
        request.url.startsWith("http://")
    );
}

function isCacheableResponse(response) {
    if (!response || !response.ok) return false;

    if (
        response.type !== "basic" &&
        response.type !== "cors"
    ) {
        return false;
    }

    if (response.bodyUsed) return false;

    const cacheControl =
        response.headers.get("cache-control") || "";

    if (/no-store|private/i.test(cacheControl)) {
        return false;
    }

    const length = Number(
        response.headers.get("content-length")
    );

    if (
        Number.isFinite(length) &&
        length > CONFIG.maxCacheableBytes
    ) {
        return false;
    }

    return true;
}

function isPrivateRequest(request) {
    const url = new URL(request.url);
    const path = url.pathname.toLowerCase();

    const privatePaths = [
        "/admin",
        "/login",
        "/logout",
        "/signup",
        "/register",
        "/account",
        "/dashboard",
        "/profile/edit",
        "/auth",
        "/api/auth",
        "/api/user",
        "/api/users",
        "/api/private",
        "/api/account"
    ];

    const isPrivatePath = privatePaths.some(item =>
        path === item || path.startsWith(item + "/")
    );

    const hasCredentials =
        request.headers.has("authorization") ||
        request.headers.has("x-api-key");

    return (
        isPrivatePath ||
        hasCredentials ||
        request.cache === "no-store"
    );
}

function isSensitiveQuery(request) {
    const url = new URL(request.url);

    const keys = [
        "token",
        "access_token",
        "refresh_token",
        "password",
        "secret",
        "api_key",
        "apikey",
        "auth",
        "session",
        "code"
    ];

    return keys.some(key =>
        url.searchParams.has(key)
    );
}

function shouldBypassCache(request) {
    const url = new URL(request.url);

    if (!isSameOrigin(url)) return true;

    if (isPrivateRequest(request)) return true;

    if (isSensitiveQuery(request)) return true;

    if (request.headers.has("range")) return true;

    if (
        request.destination === "document" &&
        request.headers.get("cache-control") === "no-store"
    ) {
        return true;
    }

    // APIs are not cached automatically.
    if (
        url.pathname.startsWith("/api/") ||
        url.pathname.startsWith("/.netlify/functions/")
    ) {
        return true;
    }

    return false;
}

function getCacheDate(response) {
    const value = response.headers.get("sw-cached-at");

    return value ? Number(value) : 0;
}

function isExpired(response, maxAge) {
    const date = getCacheDate(response);

    // Older entries without a timestamp are treated as stale.
    if (!date) return true;

    return Date.now() - date > maxAge;
}


/* =====================================================
   03. CACHE HELPERS
===================================================== */

/*
 * IMPORTANT:
 * This function receives a dedicated response clone.
 * It never clones the original network response after
 * an asynchronous operation.
 */

async function cacheResponse(
    cacheName,
    request,
    response,
    maxItems
) {
    if (!isCacheableResponse(response)) return;

    try {
        const cache = await caches.open(cacheName);

        // Add cache timestamp to a separate cache entry.
        const headers = new Headers(response.headers);

        headers.set(
            "sw-cached-at",
            String(Date.now())
        );

        const cacheEntry = new Response(
            response.body,
            {
                status: response.status,
                statusText: response.statusText,
                headers
            }
        );

        await cache.put(request, cacheEntry);

        if (maxItems) {
            await limitCache(cacheName, maxItems);
        }

        log("Cached:", request.url);

    } catch (error) {
        warn(
            "Cache write skipped:",
            request.url,
            error
        );
    }
}


/*
 * Clone immediately, BEFORE returning the original response.
 * This prevents the "Response body is already used" error.
 */

function scheduleCache(
    event,
    cacheName,
    request,
    response,
    maxItems
) {
    if (!isCacheableResponse(response)) return;

    let responseCopy;

    try {
        responseCopy = response.clone();

    } catch (error) {
        warn(
            "Response clone skipped:",
            request.url,
            error
        );
        return;
    }

    const writePromise = cacheResponse(
        cacheName,
        request,
        responseCopy,
        maxItems
    );

    // Keep the cache operation alive with the fetch event.
    try {
        event.waitUntil(writePromise);

    } catch (error) {
        // The write still runs even if waitUntil is unavailable.
        writePromise.catch(cacheError => {
            warn("Background cache failed:", cacheError);
        });

        warn("Could not extend fetch event:", error);
    }
}


async function limitCache(cacheName, maxItems) {
    const cache = await caches.open(cacheName);
    const keys = await cache.keys();

    const overflow = keys.length - maxItems;

    if (overflow <= 0) return;

    await Promise.all(
        keys.slice(0, overflow).map(key =>
            cache.delete(key)
        )
    );
}


async function matchCache(cacheName, request) {
    const cache = await caches.open(cacheName);
    return cache.match(request);
}


async function getFallback(url) {
    return (await caches.match(url)) || null;
}


/* =====================================================
   04. INSTALL
===================================================== */

self.addEventListener("install", event => {
    event.waitUntil(
        (async () => {
            const cache = await caches.open(CACHE.static);

            await Promise.allSettled(
                STATIC_ASSETS.map(async url => {
                    try {
                        const request = new Request(url, {
                            cache: "reload"
                        });

                        const response = await fetch(request);

                        if (isCacheableResponse(response)) {
                            // This response is not reused elsewhere.
                            await cache.put(request, response);
                        }

                    } catch (error) {
                        warn("Precache failed:", url, error);
                    }
                })
            );

            log("Installation completed:", VERSION);

            await self.skipWaiting();
        })()
    );
});


/* =====================================================
   05. ACTIVATE
===================================================== */

self.addEventListener("activate", event => {
    event.waitUntil(
        (async () => {
            const activeCaches = new Set(
                Object.values(CACHE)
            );

            const cacheNames = await caches.keys();

            await Promise.all(
                cacheNames
                    .filter(name =>
                        name.startsWith(CACHE_PREFIX + "-") &&
                        !activeCaches.has(name)
                    )
                    .map(name => caches.delete(name))
            );

            if (self.registration.navigationPreload) {
                try {
                    await self.registration
                        .navigationPreload.enable();

                } catch (error) {
                    warn("Navigation preload unavailable:", error);
                }
            }

            await self.clients.claim();

            log("Activated:", VERSION);
        })()
    );
});


/* =====================================================
   06. NETWORK TIMEOUT
===================================================== */

async function fetchWithTimeout(
    request,
    timeout = CONFIG.navigationTimeout
) {
    const controller = new AbortController();

    const timer = setTimeout(
        () => controller.abort(),
        timeout
    );

    try {
        return await fetch(request, {
            signal: controller.signal
        });

    } finally {
        clearTimeout(timer);
    }
}


/* =====================================================
   07. ERROR PAGE HANDLING
===================================================== */

async function handleErrorPage(response) {
    let fallback = null;

    if (response.status === 404) {
        fallback = await getFallback(NOT_FOUND_URL);
    }

    if (response.status === 403) {
        fallback = await getFallback(FORBIDDEN_URL);
    }

    if (response.status >= 500) {
        fallback = await getFallback(SERVER_ERROR_URL);
    }

    if (!fallback) return response;

    return new Response(
        await fallback.blob(),
        {
            status: response.status,
            statusText: response.statusText,
            headers: {
                "Content-Type": "text/html; charset=UTF-8"
            }
        }
    );
}


/* =====================================================
   08. OFFLINE FALLBACK
===================================================== */

async function offlineFallback(request) {
    const cachedPage =
        await matchCache(CACHE.pages, request) ||
        await matchCache(CACHE.static, request);

    if (cachedPage) return cachedPage;

    const offlinePage = await getFallback(OFFLINE_URL);

    if (offlinePage) {
        return new Response(
            await offlinePage.blob(),
            {
                status: 503,
                headers: {
                    "Content-Type": "text/html; charset=UTF-8"
                }
            }
        );
    }

    return new Response(
        `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Offline | Haproven</title>
    <style>
        body {
            margin: 0;
            min-height: 100vh;
            display: grid;
            place-items: center;
            font-family: system-ui, sans-serif;
            background: #f8fafc;
            color: #0f172a;
            text-align: center;
            padding: 20px;
            box-sizing: border-box;
        }

        .box {
            max-width: 420px;
        }

        h1 {
            font-size: 30px;
        }

        p {
            color: #64748b;
            line-height: 1.7;
        }

        button {
            padding: 12px 24px;
            border: 0;
            border-radius: 10px;
            background: #7155e8;
            color: white;
            cursor: pointer;
            font: inherit;
        }
    </style>
</head>
<body>
    <div class="box">
        <h1>You're Offline</h1>
        <p>
            Your internet connection is unavailable.
            Previously visited pages may still work.
        </p>
        <button onclick="location.reload()">
            Try Again
        </button>
    </div>
</body>
</html>`,
        {
            status: 503,
            headers: {
                "Content-Type": "text/html; charset=UTF-8"
            }
        }
    );
}


/* =====================================================
   09. HTML — NETWORK FIRST
===================================================== */

async function handleNavigation(event) {
    const request = event.request;

    try {
        const preload = await event.preloadResponse;

        const response = preload ||
            await fetchWithTimeout(request);

        if (!response.ok) {
            return handleErrorPage(response);
        }

        // Clone immediately for safe background caching.
        scheduleCache(
            event,
            CACHE.pages,
            request,
            response,
            CONFIG.maxPages
        );

        return response;

    } catch (error) {
        log("Navigation network failed:", error);

        return offlineFallback(request);
    }
}


/* =====================================================
   10. STATIC FILES — STALE WHILE REVALIDATE
===================================================== */

async function staleWhileRevalidate(
    event,
    cacheName,
    maxItems
) {
    const request = event.request;

    const cached = await matchCache(
        cacheName,
        request
    );

    const networkPromise = fetch(request)
        .then(response => {
            // Clone before returning the original response.
            scheduleCache(
                event,
                cacheName,
                request,
                response,
                maxItems
            );

            return response;
        });

    if (cached) {
        event.waitUntil(
            networkPromise.catch(error => {
                log("Background update failed:", request.url, error);
                return null;
            })
        );

        return cached;
    }

    try {
        return await networkPromise;

    } catch (error) {
        log("Network resource unavailable:", request.url);

        return new Response(
            "Resource unavailable",
            {
                status: 503,
                headers: {
                    "Content-Type": "text/plain"
                }
            }
        );
    }
}


/* =====================================================
   11. IMAGES / FONTS — CACHE FIRST
===================================================== */

async function cacheFirst(
    event,
    cacheName,
    maxItems,
    maxAge
) {
    const request = event.request;

    const cached = await matchCache(
        cacheName,
        request
    );

    if (cached && !isExpired(cached, maxAge)) {
        return cached;
    }

    try {
        const response = await fetch(request);

        scheduleCache(
            event,
            cacheName,
            request,
            response,
            maxItems
        );

        return response;

    } catch (error) {
        if (cached) return cached;

        return new Response(
            "",
            { status: 503 }
        );
    }
}


/* =====================================================
   12. FETCH ROUTER
===================================================== */

self.addEventListener("fetch", event => {
    const request = event.request;

    if (request.method !== "GET") return;

    if (!isHttpRequest(request)) return;

    if (shouldBypassCache(request)) return;

    const url = new URL(request.url);

    // HTML navigation
    if (request.mode === "navigate") {
        event.respondWith(
            handleNavigation(event)
        );
        return;
    }

    // Images
    if (
        request.destination === "image" ||
        /\.(png|jpg|jpeg|webp|avif|gif|svg|ico)$/i
            .test(url.pathname)
    ) {
        event.respondWith(
            cacheFirst(
                event,
                CACHE.images,
                CONFIG.maxImages,
                CONFIG.maxImageAge
            )
        );
        return;
    }

    // Fonts
    if (
        request.destination === "font" ||
        /\.(woff2?|ttf|otf)$/i.test(url.pathname)
    ) {
        event.respondWith(
            cacheFirst(
                event,
                CACHE.fonts,
                CONFIG.maxFonts,
                30 * 24 * 60 * 60 * 1000
            )
        );
        return;
    }

    // CSS / JavaScript
    if (
        ["style", "script"].includes(request.destination) ||
        /\.(css|js|mjs)$/i.test(url.pathname)
    ) {
        event.respondWith(
            staleWhileRevalidate(
                event,
                CACHE.assets,
                CONFIG.maxAssets
            )
        );
        return;
    }

    // Public JSON
    if (
        url.pathname.endsWith(".json") &&
        !url.pathname.includes("/private/")
    ) {
        event.respondWith(
            staleWhileRevalidate(
                event,
                CACHE.assets,
                CONFIG.maxAssets
            )
        );
    }
});


/* =====================================================
   13. MESSAGES — CACHE MANAGEMENT
===================================================== */

self.addEventListener("message", event => {
    const data = event.data || {};

    if (data.type === "SKIP_WAITING") {
        event.waitUntil(
            self.skipWaiting()
        );
    }

    if (data.type === "CLEAR_RUNTIME_CACHE") {
        event.waitUntil(
            Promise.all([
                caches.delete(CACHE.pages),
                caches.delete(CACHE.assets),
                caches.delete(CACHE.images),
                caches.delete(CACHE.fonts)
            ]).then(() => {
                event.ports[0]?.postMessage({
                    success: true,
                    version: VERSION
                });
            })
        );
    }

    if (data.type === "GET_CACHE_STATUS") {
        event.waitUntil(
            (async () => {
                const status = {};

                for (const [key, name] of Object.entries(CACHE)) {
                    const cache = await caches.open(name);
                    status[key] = (await cache.keys()).length;
                }

                event.ports[0]?.postMessage({
                    version: VERSION,
                    caches: status
                });
            })()
        );
    }
});


/* =====================================================
   END — HAPROVEN SMART CACHE ENGINE
===================================================== */

log("Haproven Service Worker started:", VERSION);
