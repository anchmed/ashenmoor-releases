"use strict";
// Miniquad plugin: save/settings bridge for the Ashenmoor web build.
// Rust calls ashen_saves_start and polls ashen_saves_status / body / error.
//
// Two back ends answer the same small API (/api/saves, /api/saves/<slot>,
// /api/settings, /api/health):
//   "server"  - fetch() to the LAN save server (web/serve.py). The player's
//               email is sent as X-Ashen-Player on every request.
//   "browser" - the same routes emulated in this browser's localStorage, keyed
//               by the player's email (or a default profile). Used for static
//               hosting such as GitHub Pages, where there is no save server.
// The mode comes from window.ASHENMOOR_SAVES (set in index.html): "server",
// "browser" or "auto" (probe GET api/health once at startup; a JSON
// {"ok": true} answer means a save server is there). ?saves=server|browser in
// the page URL overrides it, for testing.

var ashenSavesPending = new Map();
var ASHEN_OFFLINE = "Can't reach the save server. Check your connection (VPN) and try again.";
var ASHEN_EMAIL_KEY = "ashenmoor-player-email";
var ASHEN_LOCAL_PREFIX = "ashenmoor-saves/";
var ASHEN_DEFAULT_PROFILE = "default";
var ASHEN_SLOTS = ["autosave", "slot1", "slot2", "slot3"];
var ASHEN_SLOT_LABEL = { autosave: "Autosave", slot1: "Slot 1", slot2: "Slot 2", slot3: "Slot 3" };
var ASHEN_MAX_BODY = 1024 * 1024;
var ASHEN_STORAGE_FULL = "This browser's storage is full. Delete an old save or free some space, then try again.";
var ASHEN_STORAGE_BLOCKED = "This browser won't let the game store saves (private browsing?).";

function ashenLoadStoredEmail() {
    try {
        return (localStorage.getItem(ASHEN_EMAIL_KEY) || "").trim().toLowerCase();
    } catch (e) {
        return "";
    }
}

var ashenPlayerEmail = ashenLoadStoredEmail();

function ashenNormalizeEmail(raw) {
    var s = String(raw || "").trim().toLowerCase();
    if (!s || s.length > 254) return "";
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s)) return "";
    return s;
}

function ashenSetPlayerEmail(email) {
    ashenPlayerEmail = ashenNormalizeEmail(email);
    try {
        if (ashenPlayerEmail) {
            localStorage.setItem(ASHEN_EMAIL_KEY, ashenPlayerEmail);
        } else {
            localStorage.removeItem(ASHEN_EMAIL_KEY);
        }
    } catch (e) {}
    return ashenPlayerEmail;
}

window.__ashenGetPlayerEmail = function () { return ashenPlayerEmail; };
window.__ashenSetPlayerEmail = ashenSetPlayerEmail;
window.__ashenNormalizeEmail = ashenNormalizeEmail;

// ---- save mode -------------------------------------------------------------

function ashenConfiguredMode() {
    var mode = String(window.ASHENMOOR_SAVES || "server").toLowerCase();
    try {
        var q = new URLSearchParams(window.location && window.location.search || "").get("saves");
        if (q) mode = String(q).toLowerCase();
    } catch (e) {}
    if (mode !== "browser" && mode !== "auto") mode = "server";
    return mode;
}

function ashenProbeServer(timeoutMs) {
    return new Promise(function (resolve) {
        var done = false;
        function finish(mode) {
            if (done) return;
            done = true;
            resolve(mode);
        }
        window.setTimeout(function () { finish("browser"); }, timeoutMs);
        try {
            fetch("api/health", { method: "GET", cache: "no-store" }).then(function (r) {
                if (!r.ok) return finish("browser");
                return r.json().then(function (j) {
                    finish(j && j.ok === true && !j.storage ? "server" : "browser");
                });
            }).catch(function () { finish("browser"); });
        } catch (e) {
            finish("browser");
        }
    });
}

var ashenSaveMode = ashenConfiguredMode();
var ashenSaveModeReady = ashenSaveMode === "auto"
    ? ashenProbeServer(2500).then(function (m) { ashenSaveMode = m; return m; })
    : Promise.resolve(ashenSaveMode);

window.__ashenSaveModeReady = ashenSaveModeReady;
window.__ashenSaveMode = function () { return ashenSaveMode; };

ashenSaveModeReady.then(function (m) {
    // Best effort: ask the browser not to evict our storage (Safari may still).
    if (m === "browser" && typeof navigator !== "undefined" && navigator.storage && navigator.storage.persist) {
        try { navigator.storage.persist().catch(function () {}); } catch (e) {}
    }
});

// ---- browser storage back end ---------------------------------------------

function ashenLocalProfile(email) {
    return ashenNormalizeEmail(email) || ASHEN_DEFAULT_PROFILE;
}

function ashenLocalKey(profile, name) {
    return ASHEN_LOCAL_PREFIX + profile + "/" + name;
}

function ashenLocalMeta(store, profile, stem) {
    var raw = store.getItem(ashenLocalKey(profile, stem + ".meta"));
    if (raw === null || raw === undefined) return null;
    try {
        var m = JSON.parse(raw);
        return {
            build: typeof m.build === "string" ? m.build : "?",
            saved: Number(m.saved) || 0,
            summary: typeof m.summary === "string" ? m.summary : "A saved game"
        };
    } catch (e) {
        return { build: "?", saved: 0, summary: "A saved game" };
    }
}

function ashenLocalSlotInfo(store, profile, stem) {
    var ron = store.getItem(ashenLocalKey(profile, stem + ".ron"));
    if (ron === null || ron === undefined || ron === "") return { slot: stem, empty: true };
    var meta = ashenLocalMeta(store, profile, stem) || { build: "?", saved: 0, summary: "A saved game" };
    return { slot: stem, empty: false, build: meta.build, saved: meta.saved, summary: meta.summary, legacy: false };
}

function ashenIsQuotaError(e) {
    if (!e) return false;
    var n = String(e.name || "");
    return n === "QuotaExceededError" || n === "NS_ERROR_DOM_QUOTA_REACHED" || e.code === 22 || e.code === 1014;
}

// Write several keys; on failure put the old values back so a slot is never half written.
function ashenLocalWriteAll(store, pairs) {
    var old = pairs.map(function (p) { return [p[0], store.getItem(p[0])]; });
    try {
        pairs.forEach(function (p) { store.setItem(p[0], p[1]); });
        return null;
    } catch (e) {
        old.forEach(function (o) {
            try {
                if (o[1] === null || o[1] === undefined) store.removeItem(o[0]);
                else store.setItem(o[0], o[1]);
            } catch (e2) {}
        });
        return ashenIsQuotaError(e) ? ASHEN_STORAGE_FULL : ASHEN_STORAGE_BLOCKED;
    }
}

function ashenUtf8Len(s) {
    return new TextEncoder().encode(s).length;
}

// The serve.py API, answered from store (a localStorage-like object).
// Returns { code: <HTTP status>, body: <JSON object> }.
function ashenLocalApi(store, email, method, path, bodyText) {
    method = String(method || "GET").toUpperCase();
    var clean = String(path || "/").split("?")[0].split("#")[0];
    var parts = clean.split("/").filter(function (p) { return p; });
    var profile = ashenLocalProfile(email);
    if (!store) return { code: 500, body: { ok: false, error: ASHEN_STORAGE_BLOCKED } };
    if (parts[0] !== "api") return { code: 404, body: { ok: false, error: "Not found." } };

    if (method === "GET" || method === "HEAD") {
        if (parts.length === 2 && parts[1] === "health") {
            return { code: 200, body: { ok: true, storage: "browser" } };
        }
        if (parts.length === 2 && parts[1] === "saves") {
            return {
                code: 200,
                body: { ok: true, storage: "browser", slots: ASHEN_SLOTS.map(function (s) { return ashenLocalSlotInfo(store, profile, s); }) }
            };
        }
        if (parts.length === 2 && parts[1] === "settings") {
            var ron = store.getItem(ashenLocalKey(profile, "settings.ron"));
            if (ron === null || ron === undefined) return { code: 200, body: { ok: true, empty: true, ron: "" } };
            return { code: 200, body: { ok: true, empty: false, ron: ron } };
        }
        if (parts.length === 3 && parts[1] === "saves") {
            var stem = parts[2];
            if (ASHEN_SLOTS.indexOf(stem) < 0) return { code: 400, body: { ok: false, error: "Invalid slot name." } };
            var info = ashenLocalSlotInfo(store, profile, stem);
            if (info.empty) return { code: 404, body: { ok: false, error: ASHEN_SLOT_LABEL[stem] + " is empty." } };
            info.ok = true;
            info.ron = store.getItem(ashenLocalKey(profile, stem + ".ron"));
            return { code: 200, body: info };
        }
        return { code: 404, body: { ok: false, error: "Not found." } };
    }

    if (method === "PUT") {
        var isSettings = parts.length === 2 && parts[1] === "settings";
        var isSlot = parts.length === 3 && parts[1] === "saves";
        if (!isSettings && !isSlot) return { code: 404, body: { ok: false, error: "Not found." } };
        var obj;
        try {
            obj = JSON.parse(bodyText || "");
        } catch (e) {
            return { code: 400, body: { ok: false, error: "The request body must be JSON." } };
        }
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
            return { code: 400, body: { ok: false, error: "The request body must be a JSON object." } };
        }
        if (isSettings) {
            var sron = obj.ron === undefined ? "" : obj.ron;
            if (typeof sron !== "string") return { code: 400, body: { ok: false, error: "settings.ron must be a string." } };
            if (ashenUtf8Len(sron) > ASHEN_MAX_BODY) return { code: 413, body: { ok: false, error: "Save is too large (limit 1 MiB)." } };
            var serr = ashenLocalWriteAll(store, [[ashenLocalKey(profile, "settings.ron"), sron]]);
            if (serr) return { code: 507, body: { ok: false, error: serr } };
            return { code: 200, body: { ok: true } };
        }
        var pstem = parts[2];
        if (ASHEN_SLOTS.indexOf(pstem) < 0) return { code: 400, body: { ok: false, error: "Invalid slot name." } };
        var pron = obj.ron;
        if (typeof pron !== "string" || !pron) return { code: 400, body: { ok: false, error: "A save body is required." } };
        if (ashenUtf8Len(pron) > ASHEN_MAX_BODY) return { code: 413, body: { ok: false, error: "Save is too large (limit 1 MiB)." } };
        var meta = {
            build: typeof obj.build === "string" ? obj.build : "unknown",
            saved: Math.floor(Number(obj.saved) || 0),
            summary: (typeof obj.summary === "string" ? obj.summary : "A saved game").replace(/\n/g, " ")
        };
        var pairs = [];
        // Keep the previous copy of this slot as <stem>.bak (one level, like serve.py's *.bak).
        var prev = store.getItem(ashenLocalKey(profile, pstem + ".ron"));
        var prevMeta = store.getItem(ashenLocalKey(profile, pstem + ".meta"));
        if (prev !== null && prev !== undefined && prev !== "") {
            pairs.push([ashenLocalKey(profile, pstem + ".bak.ron"), prev]);
            if (prevMeta !== null && prevMeta !== undefined) pairs.push([ashenLocalKey(profile, pstem + ".bak.meta"), prevMeta]);
        }
        pairs.push([ashenLocalKey(profile, pstem + ".ron"), pron]);
        pairs.push([ashenLocalKey(profile, pstem + ".meta"), JSON.stringify(meta)]);
        var perr = ashenLocalWriteAll(store, pairs);
        if (perr && pairs.length > 2) {
            // Not enough room for the backup too: try the save alone.
            perr = ashenLocalWriteAll(store, pairs.slice(pairs.length - 2));
        }
        if (perr) return { code: 507, body: { ok: false, error: perr } };
        return { code: 200, body: { ok: true, slot: pstem } };
    }

    if (method === "DELETE") {
        if (parts.length === 3 && parts[1] === "saves") {
            var dstem = parts[2];
            if (ASHEN_SLOTS.indexOf(dstem) < 0) return { code: 400, body: { ok: false, error: "Invalid slot name." } };
            var rk = ashenLocalKey(profile, dstem + ".ron");
            var mk = ashenLocalKey(profile, dstem + ".meta");
            if (store.getItem(rk) === null && store.getItem(mk) === null) {
                return { code: 404, body: { ok: false, error: ASHEN_SLOT_LABEL[dstem] + " is empty." } };
            }
            store.removeItem(rk);
            store.removeItem(mk);
            return { code: 200, body: { ok: true, slot: dstem } };
        }
        return { code: 404, body: { ok: false, error: "Not found." } };
    }
    return { code: 405, body: { ok: false, error: "Method not allowed." } };
}

window.__ashenLocalApi = ashenLocalApi;

function ashenLocalStore() {
    try {
        return window.localStorage || null;
    } catch (e) {
        return null;
    }
}

// ---- wasm bridge -----------------------------------------------------------

function ashenSavesRead(ptr, len) {
    if (!len) return "";
    return new TextDecoder("utf-8").decode(new Uint8Array(wasm_memory.buffer, ptr, len));
}

function ashenSavesWrite(ptr, cap, text) {
    var bytes = new TextEncoder().encode(text || "");
    var n = Math.min(bytes.length, cap);
    if (n > 0) {
        new Uint8Array(wasm_memory.buffer, ptr, n).set(bytes.subarray(0, n));
    }
    return n;
}

function ashenSavesHeaders(hasBody) {
    var headers = {};
    if (hasBody) headers["Content-Type"] = "application/json";
    if (ashenPlayerEmail) headers["X-Ashen-Player"] = ashenPlayerEmail;
    return headers;
}

function ashenSavesFinish(id, ok, text, err) {
    if (!ashenSavesPending.has(id)) return; // freed meanwhile
    ashenSavesPending.set(id, { status: ok ? 1 : -1, body: text || "", error: ok ? "" : String(err || "") });
}

function ashenSavesServer(id, method, path, body) {
    var opts = { method: method, headers: ashenSavesHeaders(body !== null) };
    if (body !== null) opts.body = body;
    fetch(path, opts).then(function (r) {
        return r.text().then(function (text) {
            if (!r.ok) {
                var err = text;
                try {
                    var j = JSON.parse(text);
                    if (j && j.error) err = j.error;
                } catch (e) {}
                if (!err) err = r.status + " " + r.statusText;
                ashenSavesFinish(id, false, text, err);
                return;
            }
            ashenSavesFinish(id, true, text, "");
        });
    }).catch(function () {
        ashenSavesFinish(id, false, "", ASHEN_OFFLINE);
    });
}

function ashenSavesBrowser(id, method, path, body) {
    var res;
    try {
        res = ashenLocalApi(ashenLocalStore(), ashenPlayerEmail, method, path, body);
    } catch (e) {
        res = { code: 500, body: { ok: false, error: ASHEN_STORAGE_BLOCKED } };
    }
    var text = JSON.stringify(res.body);
    var ok = res.code >= 200 && res.code < 300;
    ashenSavesFinish(id, ok, text, ok ? "" : (res.body && res.body.error) || String(res.code));
}

function ashen_saves_start(id, methodPtr, methodLen, pathPtr, pathLen, bodyPtr, bodyLen) {
    // Copy everything out of wasm memory now; the buffers are not ours later.
    var method = ashenSavesRead(methodPtr, methodLen) || "GET";
    var path = ashenSavesRead(pathPtr, pathLen) || "/";
    var body = bodyLen ? ashenSavesRead(bodyPtr, bodyLen) : null;
    ashenSavesPending.set(id, { status: 0, body: "", error: "" });
    ashenSaveModeReady.then(function (mode) {
        if (mode === "browser") ashenSavesBrowser(id, method, path, body);
        else ashenSavesServer(id, method, path, body);
    });
}

function ashen_saves_status(id) {
    var p = ashenSavesPending.get(id);
    return p ? p.status : -1;
}

function ashen_saves_body_len(id) {
    var p = ashenSavesPending.get(id);
    return p ? new TextEncoder().encode(p.body || "").length : 0;
}

function ashen_saves_body_copy(id, ptr, cap) {
    var p = ashenSavesPending.get(id);
    return ashenSavesWrite(ptr, cap, p ? p.body : "");
}

function ashen_saves_error_len(id) {
    var p = ashenSavesPending.get(id);
    return p ? new TextEncoder().encode(p.error || "").length : 0;
}

function ashen_saves_error_copy(id, ptr, cap) {
    var p = ashenSavesPending.get(id);
    return ashenSavesWrite(ptr, cap, p ? p.error : "");
}

function ashen_saves_free(id) {
    ashenSavesPending.delete(id);
}

function ashen_saves_open_email() {
    if (typeof window.__ashenOpenEmail === "function") {
        window.__ashenOpenEmail();
    }
}

function register_plugin(importObject) {
    importObject.env.ashen_saves_start = ashen_saves_start;
    importObject.env.ashen_saves_status = ashen_saves_status;
    importObject.env.ashen_saves_body_len = ashen_saves_body_len;
    importObject.env.ashen_saves_body_copy = ashen_saves_body_copy;
    importObject.env.ashen_saves_error_len = ashen_saves_error_len;
    importObject.env.ashen_saves_error_copy = ashen_saves_error_copy;
    importObject.env.ashen_saves_free = ashen_saves_free;
    importObject.env.ashen_saves_open_email = ashen_saves_open_email;
}

miniquad_add_plugin({ register_plugin: register_plugin, version: 1, name: "ashen_saves" });
