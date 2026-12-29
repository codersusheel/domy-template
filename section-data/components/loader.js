
/* =========================================
   HAPROVEN UNIVERSAL SECTION LOADER
   File: loader.js
   Version: 2.0
   Fast • Reliable • Lightweight
========================================= */

(function () {

    "use strict";

    /* =====================================
       01. CONFIGURATION
    ===================================== */

    const CONFIG = {
        DATA_BASE: "/section-data/",
        EXTENSION: ".html",

        OBSERVE: true,
        DEBUG: false,

        TIMEOUT: 15000,
        CACHE: "default",

        RETRY: 1,
        OBSERVER_DELAY: 40
    };


    /* =====================================
       02. INTERNAL STATE
    ===================================== */

    const htmlCache = new Map();
    const cssCache = new Map();
    const jsCache = new Map();

    const sectionStates = new WeakMap();

    let observer = null;
    let observerTimer = null;
    let destroyed = false;


    /* =====================================
       03. LOGGER
    ===================================== */

    function log(...args) {
        if (CONFIG.DEBUG) {
            console.log("[SectionLoader]", ...args);
        }
    }

    function warn(...args) {
        console.warn("[SectionLoader]", ...args);
    }


    /* =====================================
       04. HELPERS
    ===================================== */

    function resolveURL(url, base = document.baseURI) {
        return new URL(url, base).href;
    }

    function getSectionName(element) {
        return (
            element.getAttribute("section-data") || ""
        ).trim();
    }

    function getSectionURL(name) {

        if (
            !name ||
            name.startsWith("/") ||
            name.includes("\\") ||
            name.split("/").some(part =>
                !part || part === "." || part === ".."
            )
        ) {
            throw new Error("Invalid section name: " + name);
        }

        return resolveURL(
            CONFIG.DATA_BASE +
            name +
            CONFIG.EXTENSION
        );
    }

    function isExecutable(script) {

        const type = (
            script.getAttribute("type") || ""
        ).trim().toLowerCase();

        return (
            !type ||
            type === "text/javascript" ||
            type === "application/javascript" ||
            type === "module"
        );
    }

    function isModule(script) {
        return (
            script.getAttribute("type") || ""
        ).trim().toLowerCase() === "module";
    }

    function copyAttributes(source, target, excluded = []) {

        for (const attribute of source.attributes) {

            if (!excluded.includes(attribute.name)) {
                target.setAttribute(
                    attribute.name,
                    attribute.value
                );
            }

        }
    }


    /* =====================================
       05. TIMEOUT HELPER
    ===================================== */

    function withTimeout(promise, timeout, message) {

        let timer;

        const timeoutPromise = new Promise((_, reject) => {

            timer = setTimeout(() => {
                reject(new Error(message || "Resource timeout"));
            }, timeout);

        });

        return Promise.race([
            promise,
            timeoutPromise
        ]).finally(() => clearTimeout(timer));

    }


    /* =====================================
       06. HTML FETCH
       Shared Request + Retry
    ===================================== */

    async function fetchHTML(url, attempt = 0) {

        if (htmlCache.has(url)) {
            return htmlCache.get(url);
        }

        const promise = (async () => {

            const controller = new AbortController();

            const timer = setTimeout(
                () => controller.abort(),
                CONFIG.TIMEOUT
            );

            try {

                const response = await fetch(url, {
                    signal: controller.signal,
                    cache: CONFIG.CACHE,
                    credentials: "same-origin"
                });

                if (!response.ok) {
                    throw new Error(
                        "HTTP " + response.status
                    );
                }

                return await response.text();

            } finally {
                clearTimeout(timer);
            }

        })();

        htmlCache.set(url, promise);

        try {

            return await promise;

        } catch (error) {

            if (htmlCache.get(url) === promise) {
                htmlCache.delete(url);
            }

            if (
                attempt < CONFIG.RETRY &&
                !destroyed
            ) {
                log("Retrying HTML:", url);

                return fetchHTML(url, attempt + 1);
            }

            throw error;
        }

    }


    /* =====================================
       07. CSS LOADER
       Shared Promise + Timeout
    ===================================== */

    function loadCSSFile(link, sectionURL) {

        const href = link.getAttribute("href");

        if (!href) {
            return Promise.resolve(false);
        }

        let url;

        try {
            url = resolveURL(href, sectionURL);
        } catch (error) {
            warn("Invalid CSS URL:", href);
            return Promise.resolve(false);
        }

        if (cssCache.has(url)) {
            return cssCache.get(url);
        }

        const promise = new Promise(resolve => {

            const tag = document.createElement("link");

            tag.rel = "stylesheet";
            tag.href = url;

            copyAttributes(
                link,
                tag,
                ["href", "rel", "disabled"]
            );

            let completed = false;

            const finish = success => {

                if (completed) return;

                completed = true;

                clearTimeout(timer);

                if (!success) {
                    tag.remove();
                    cssCache.delete(url);
                    warn("CSS failed:", url);
                } else {
                    log("CSS loaded:", url);
                }

                resolve(success);

            };

            const timer = setTimeout(
                () => finish(false),
                CONFIG.TIMEOUT
            );

            tag.onload = () => finish(true);
            tag.onerror = () => finish(false);

            document.head.appendChild(tag);

        });

        cssCache.set(url, promise);

        return promise;
    }


    /* =====================================
       08. JAVASCRIPT LOADER
       Ordered + Timeout + Retry
    ===================================== */

    function loadJS(script, sectionURL, attempt = 0) {

        const src = script.getAttribute("src");

        if (!src) {
            return Promise.resolve(false);
        }

        let url;

        try {
            url = resolveURL(src, sectionURL);
        } catch (error) {
            warn("Invalid JS URL:", src);
            return Promise.resolve(false);
        }

        if (jsCache.has(url)) {
            return jsCache.get(url);
        }

        const promise = new Promise(resolve => {

            const tag = document.createElement("script");

            copyAttributes(
                script,
                tag,
                ["src", "async", "defer"]
            );

            tag.src = url;

            // Ordered execution for dynamically loaded scripts.
            tag.async = false;

            let completed = false;

            const finish = success => {

                if (completed) return;

                completed = true;

                clearTimeout(timer);

                if (!success) {
                    tag.remove();
                    jsCache.delete(url);
                    warn("JS failed:", url);
                } else {
                    log("JS loaded:", url);
                }

                resolve(success);

            };

            const timer = setTimeout(
                () => finish(false),
                CONFIG.TIMEOUT
            );

            tag.onload = () => finish(true);
            tag.onerror = () => finish(false);

            document.head.appendChild(tag);

        });

        jsCache.set(url, promise);

        return promise.then(async success => {

            if (
                !success &&
                attempt < CONFIG.RETRY &&
                !destroyed
            ) {
                return loadJS(
                    script,
                    sectionURL,
                    attempt + 1
                );
            }

            return success;

        });

    }


    /* =====================================
       09. INLINE CSS
    ===================================== */

    function loadInlineCSS(style, name) {

        const tag = document.createElement("style");

        copyAttributes(style, tag);

        tag.dataset.sectionStyle = name;
        tag.textContent = style.textContent;

        document.head.appendChild(tag);

    }


    /* =====================================
       10. INLINE JAVASCRIPT
    ===================================== */

    function runInlineJS(script, name) {

        return new Promise(resolve => {

            const tag = document.createElement("script");

            copyAttributes(
                script,
                tag,
                ["src", "async", "defer"]
            );

            tag.textContent = script.textContent;

            if (isModule(script)) {

                let completed = false;

                const finish = success => {

                    if (completed) return;

                    completed = true;
                    clearTimeout(timer);

                    if (!success) {
                        warn("Inline module failed:", name);
                    }

                    resolve(success);

                };

                const timer = setTimeout(
                    () => finish(false),
                    CONFIG.TIMEOUT
                );

                tag.onload = () => finish(true);
                tag.onerror = () => finish(false);

                document.head.appendChild(tag);

            } else {

                document.head.appendChild(tag);
                tag.remove();

                resolve(true);

            }

        });

    }


    /* =====================================
       11. RESOURCE MANAGER
       CSS Parallel + JS Ordered
    ===================================== */

    async function loadResources(doc, name, sectionURL) {

        const styles = [
            ...doc.querySelectorAll("style")
        ];

        const links = [
            ...doc.querySelectorAll(
                'link[rel="stylesheet"][href]'
            )
        ];

        const scripts = [
            ...doc.querySelectorAll("script")
        ].filter(isExecutable);

        // Remove executable resources from section markup.
        styles.forEach(item => item.remove());
        links.forEach(item => item.remove());
        scripts.forEach(item => item.remove());

        /* INLINE CSS */

        styles.forEach(style => {

            try {
                loadInlineCSS(style, name);
            } catch (error) {
                warn("Inline CSS failed:", error);
            }

        });

        /* EXTERNAL CSS */

        const cssTask = Promise.allSettled(
            links.map(link =>
                loadCSSFile(link, sectionURL)
            )
        );

        /* JAVASCRIPT */

        const jsTask = (async () => {

            const asyncTasks = [];

            for (const script of scripts) {

                if (destroyed) break;

                try {

                    if (
                        script.hasAttribute("async") &&
                        script.hasAttribute("src")
                    ) {

                        // Async scripts load independently.
                        asyncTasks.push(
                            loadJS(script, sectionURL)
                        );

                    } else if (script.hasAttribute("src")) {

                        // Normal external scripts remain ordered.
                        await loadJS(script, sectionURL);

                    } else {

                        await runInlineJS(script, name);

                    }

                } catch (error) {

                    warn(
                        "Script skipped:",
                        script.getAttribute("src") || "Inline JS",
                        error
                    );

                }

            }

            await Promise.allSettled(asyncTasks);

        })();

        await Promise.allSettled([
            cssTask,
            jsTask
        ]);

    }


    /* =====================================
       12. LOAD COMPONENT
       Duplicate + Stale Request Protection
    ===================================== */

    async function loadComponent(element) {

        if (
            destroyed ||
            !element ||
            !element.isConnected
        ) {
            return;
        }

        const name = getSectionName(element);

        if (!name) return;

        const existing = sectionStates.get(element);

        if (existing) {

            if (existing.name === name) {

                if (existing.promise) {
                    return existing.promise;
                }

                if (existing.loaded) {
                    return;
                }

            } else if (existing.promise) {

                // Wait for old request before loading new name.
                await existing.promise;

                return loadComponent(element);

            }

        }

        const state = {
            name,
            loaded: false,
            promise: null
        };

        const task = (async () => {

            try {

                const sectionURL = getSectionURL(name);

                log("Loading:", name);

                const html = await fetchHTML(sectionURL);

                if (
                    destroyed ||
                    !element.isConnected ||
                    getSectionName(element) !== name
                ) {
                    return;
                }

                const doc = new DOMParser().parseFromString(
                    html,
                    "text/html"
                );

                // Insert HTML.
                element.innerHTML = doc.body.innerHTML;

                // Load resources.
                await loadResources(
                    doc,
                    name,
                    sectionURL
                );

                if (
                    destroyed ||
                    !element.isConnected ||
                    getSectionName(element) !== name
                ) {
                    return;
                }

                state.loaded = true;

                log("Loaded:", name);

                // Scan descendants only.
                await scanSections(element, false);

            } catch (error) {

                warn("Section failed:", name, error);

            }

        })();

        state.promise = task;

        sectionStates.set(element, state);

        try {

            await task;

        } finally {

            if (sectionStates.get(element) === state) {
                state.promise = null;
            }

        }

    }


    /* =====================================
       13. SECTION SCANNER
       Root + Nested Support
    ===================================== */

    async function scanSections(root = document, includeRoot = true) {

        if (destroyed || !root) return;

        const elements = [];

        if (
            includeRoot &&
            root.nodeType === 1 &&
            root.matches("[section-data]")
        ) {
            elements.push(root);
        }

        if (root.querySelectorAll) {

            elements.push(
                ...root.querySelectorAll("[section-data]")
            );

        }

        if (!elements.length) return;

        await Promise.allSettled(
            elements.map(element =>
                loadComponent(element)
            )
        );

    }


    /* =====================================
       14. MUTATION OBSERVER
       Dynamic Component Detection
    ===================================== */

    function startObserver() {

        if (
            !CONFIG.OBSERVE ||
            observer ||
            destroyed
        ) {
            return;
        }

        observer = new MutationObserver(records => {

            const targets = new Set();

            for (const record of records) {

                if (record.type === "attributes") {

                    targets.add(record.target);

                    continue;
                }

                record.addedNodes.forEach(node => {

                    if (node.nodeType === 1) {
                        targets.add(node);
                    }

                });

            }

            if (!targets.size) return;

            clearTimeout(observerTimer);

            observerTimer = setTimeout(() => {

                if (destroyed) return;

                targets.forEach(target => {
                    scanSections(target);
                });

            }, CONFIG.OBSERVER_DELAY);

        });

        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["section-data"]
        });

    }


    /* =====================================
       15. RELOAD COMPONENT
    ===================================== */

    async function reload(element) {

        if (!element) return;

        const name = getSectionName(element);

        if (!name) return;

        const existing = sectionStates.get(element);

        if (existing && existing.promise) {
            await existing.promise;
        }

        let url;

        try {
            url = getSectionURL(name);
        } catch (error) {
            warn(error);
            return;
        }

        // Invalidate HTML cache only.
        htmlCache.delete(url);

        sectionStates.delete(element);

        await loadComponent(element);

    }


    /* =====================================
       16. DESTROY LOADER
    ===================================== */

    function destroy() {

        destroyed = true;

        clearTimeout(observerTimer);

        if (observer) {
            observer.disconnect();
            observer = null;
        }

        log("Loader destroyed.");

    }


    /* =====================================
       17. PUBLIC API
    ===================================== */

    window.SectionLoader = {

        load: loadComponent,

        scan: scanSections,

        reload,

        destroy,

        config: CONFIG

    };


    /* =====================================
       18. INITIALIZE
    ===================================== */

    async function init() {

        if (destroyed) return;

        startObserver();

        await scanSections();

        log("Loader initialized.");

    }

    if (document.readyState === "loading") {

        document.addEventListener(
            "DOMContentLoaded",
            init,
            { once: true }
        );

    } else {

        init();

    }

})();
