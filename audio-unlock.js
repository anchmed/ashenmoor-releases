"use strict";

// iOS WebKit (Safari, and Edge on iPadOS) only lets an AudioContext start
// inside a real user-gesture handler (pointerup / touchend / click / keydown).
// touchstart / pointerdown are not enough, and preventDefault on those can
// suppress the later click.
//
// A context also enters the WebKit-only "interrupted" state when another app
// holds the audio session, or when the session category is not "playback"
// (the ring/silent switch then silences us). resume() fails while
// interrupted; we must set navigator.audioSession.type = "playback", wait
// for statechange (interrupted -> suspended), resume there, and, after a
// user gesture, recreate the context if it is still interrupted.

(function (w) {
    var NativeAC = w.AudioContext || w.webkitAudioContext;
    if (!NativeAC) {
        return;
    }

    var contexts = [];
    var log = [];
    var decodeErrors = [];
    var lastUnlock = { reason: "", at: 0, states: [], error: "" };
    var lastRecreateAt = 0;

    function note(msg) {
        var line = Math.round(performance.now()) + "ms  " + msg;
        log.push(line);
        if (log.length > 80) {
            log.shift();
        }
        if (w.__ashenAudioDebug) {
            try { console.log("[ashen-audio] " + msg); } catch (e) {}
        }
        if (typeof w.__ashenAudioDebugRender === "function") {
            w.__ashenAudioDebugRender();
        }
    }

    function sessionInfo() {
        try {
            var s = navigator.audioSession;
            if (!s) return { present: false, type: "", state: "" };
            return { present: true, type: s.type || "", state: s.state || "" };
        } catch (e) {
            return { present: false, type: "", state: "error:" + e };
        }
    }

    function claimSession(reason) {
        var changed = false;
        try {
            var sess = navigator.audioSession;
            if (!sess) {
                return false;
            }
            var prevType = sess.type;
            var prevState = sess.state;
            if (sess.type !== "playback") {
                sess.type = "playback";
                changed = prevType !== sess.type;
            }
            note("audioSession " + (reason || "") + " type " + prevType + "->" + sess.type + " state=" + sess.state + (prevState !== sess.state ? " (was " + prevState + ")" : ""));
        } catch (e) {
            note("audioSession failed " + (reason || "") + ": " + e);
        }
        return changed;
    }

    // Claim the playback session before any AudioContext exists so iOS does
    // not start us in an ambient/interrupted category (silent switch, etc.).
    claimSession("boot");

    function hookState(ctx) {
        if (!ctx || ctx.__ashenStateHooked) {
            return;
        }
        ctx.__ashenStateHooked = true;
        var prev = ctx.state;
        ctx.addEventListener("statechange", function () {
            var now = ctx.state;
            note("ctx statechange " + prev + "->" + now + " rate=" + ctx.sampleRate);
            var from = prev;
            prev = now;
            if (from === "interrupted" && (now === "suspended" || now === "running")) {
                // Interruption ended. resume() now can succeed; it failed
                // while the session was still interrupted.
                if (now === "suspended") {
                    resumeWithLog(ctx, "statechange-interrupted-to-suspended").then(function () {
                        maybeRestartPlaybacks("statechange-after-interrupt", true);
                    });
                } else {
                    maybeRestartPlaybacks("statechange-interrupted-to-running", true);
                }
            } else if (now === "running") {
                maybeRestartPlaybacks("statechange-running", true);
            }
            if (typeof w.__ashenAudioHintUpdate === "function") {
                w.__ashenAudioHintUpdate();
            }
        });
    }

    function track(ctx) {
        if (!ctx || contexts.indexOf(ctx) !== -1) {
            hookState(ctx);
            return ctx;
        }
        contexts.push(ctx);
        hookState(ctx);
        if (!w.__ashenAudioCtx || (w.__ashenAudioCtx.state === "closed")) {
            w.__ashenAudioCtx = ctx;
        }
        note("created context #" + contexts.length + " state=" + ctx.state + " rate=" + ctx.sampleRate);
        return ctx;
    }

    function wrap(Native) {
        function Wrapped(opts) {
            claimSession("ctor");
            var ctx = opts !== undefined ? new Native(opts) : new Native();
            return track(ctx);
        }
        Wrapped.prototype = Native.prototype;
        try {
            Object.setPrototypeOf(Wrapped, Native);
        } catch (e) {}
        return Wrapped;
    }

    if (w.AudioContext) {
        w.AudioContext = wrap(w.AudioContext);
    }
    if (w.webkitAudioContext) {
        w.webkitAudioContext = wrap(w.webkitAudioContext);
    }

    function allContexts() {
        var list = [];
        function add(ctx) {
            if (ctx && list.indexOf(ctx) === -1 && ctx.state !== "closed") {
                list.push(ctx);
            }
        }
        contexts.forEach(add);
        add(w.__ashenAudioCtx);
        try {
            if (typeof audio_context !== "undefined") {
                add(audio_context);
            }
        } catch (e) {}
        return list;
    }

    function playSilent(ctx) {
        var n = Math.max(1, Math.floor(ctx.sampleRate / 22050) || 1);
        var buffer = ctx.createBuffer(1, n, ctx.sampleRate);
        var source = ctx.createBufferSource();
        source.buffer = buffer;
        var gain = ctx.createGain();
        // a hair above zero: some WebKit builds ignore a fully silent buffer
        gain.gain.value = 0.0001;
        source.connect(gain);
        gain.connect(ctx.destination);
        if (source.start) {
            source.start(0);
        } else if (source.noteOn) {
            source.noteOn(0);
        }
    }

    function resumeWithLog(ctx, reason) {
        claimSession(reason);
        var before = ctx.state;
        var p;
        try {
            p = ctx.resume();
        } catch (e) {
            note("resume() threw " + reason + " from " + before + ": " + e);
            return Promise.reject(e);
        }
        if (!p || typeof p.then !== "function") {
            note("resume() sync " + reason + " " + before + "->" + ctx.state);
            return Promise.resolve();
        }
        return p.then(function () {
            note("resume() ok " + reason + " " + before + "->" + ctx.state);
        }).catch(function (e) {
            note("resume() rejected " + reason + " " + before + "->" + ctx.state + ": " + e);
        });
    }

    function maybeRestartPlaybacks(reason, forceLoops) {
        if (typeof w.__ashenRestartPlaybacks !== "function") {
            return;
        }
        try {
            w.__ashenRestartPlaybacks(reason, !!forceLoops);
        } catch (e) {
            note("restart playbacks failed: " + e);
        }
        if (typeof w.__ashenAudioHintUpdate === "function") {
            w.__ashenAudioHintUpdate();
        }
    }

    function isGesture(reason) {
        return /^(pointerup|pointerdown|touchend|touchstart|click|keydown|test-beep|hint|hint-click|start|recreate)/.test(String(reason || ""));
    }

    function canCreate(reason) {
        return isGesture(reason) || reason === "audio_init" || reason === "autostart";
    }

    function recreateContext(reason) {
        var now = Date.now();
        if (now - lastRecreateAt < 1500) {
            note("recreate skipped (throttled) after " + reason);
            return null;
        }
        lastRecreateAt = now;
        claimSession("recreate-" + reason);
        var Ctx = w.AudioContext || w.webkitAudioContext;
        var old = w.__ashenAudioCtx;
        var neu;
        try {
            neu = new Ctx();
        } catch (e) {
            note("recreate failed: " + e);
            return null;
        }
        w.__ashenAudioCtx = neu;
        if (typeof w.__ashenRebindAudioContext === "function") {
            try {
                w.__ashenRebindAudioContext(neu);
            } catch (e) {
                note("rebind failed: " + e);
            }
        }
        resumeWithLog(neu, "recreate-" + reason);
        try { playSilent(neu); } catch (e) { note("recreate silent failed: " + e); }
        if (old && old !== neu) {
            try { old.close(); } catch (e) {}
            note("closed old context; new state=" + neu.state + " rate=" + neu.sampleRate);
        }
        return neu;
    }

    function unlock(reason) {
        var claimedPlayback = claimSession(reason);
        var Ctx = w.AudioContext || w.webkitAudioContext;
        var err = "";
        var create = canCreate(reason);
        try {
            if (!w.__ashenAudioCtx && Ctx && create) {
                w.__ashenAudioCtx = new Ctx();
            }
        } catch (e) {
            err = String(e);
        }
        var list = allContexts();
        var states = [];
        var neededResume = 0;
        var stillInterrupted = 0;
        for (var i = 0; i < list.length; i++) {
            var ctx = list[i];
            hookState(ctx);
            var before = ctx.state;
            if (ctx.state === "suspended" || ctx.state === "interrupted") {
                neededResume += 1;
                resumeWithLog(ctx, reason);
            }
            try {
                playSilent(ctx);
            } catch (e) {
                err = err || String(e);
            }
            if (ctx.state === "interrupted") {
                stillInterrupted += 1;
            }
            states.push(before + "->" + ctx.state + "@" + ctx.sampleRate);
        }
        // After a real tap, if resume() could not clear "interrupted",
        // drop the dead context and make a new one in this same gesture.
        if (isGesture(reason) && (stillInterrupted > 0 || (list.length && list.every(function (c) { return c.state === "interrupted"; })))) {
            var neu = recreateContext(reason);
            if (neu) {
                states.push("recreated->" + neu.state + "@" + neu.sampleRate);
            }
        }
        lastUnlock = { reason: String(reason || "unknown"), at: Date.now(), states: states, error: err };
        note("unlock " + lastUnlock.reason + " -> [" + states.join(", ") + "]" + (err ? " err=" + err : ""));
        // If we just switched the session to "playback" (silent-switch
        // / ambient category), already-started sources may still be silent.
        maybeRestartPlaybacks(reason, neededResume > 0 || stillInterrupted > 0 || claimedPlayback);
        if (typeof w.__ashenAudioHintUpdate === "function") {
            w.__ashenAudioHintUpdate();
        }
        return list.length;
    }

    // A short oscillator beep, independent of the game's decoded buffers.
    // Must be called from a user-gesture handler.
    function testBeep() {
        unlock("test-beep");
        var err = "";
        try {
            var ctx = w.__ashenAudioCtx || allContexts()[0];
            if (!ctx) {
                throw new Error("no AudioContext");
            }
            if (ctx.state === "suspended" || ctx.state === "interrupted") {
                resumeWithLog(ctx, "test-beep");
            }
            if (ctx.state === "interrupted") {
                ctx = recreateContext("test-beep") || ctx;
            }
            var osc = ctx.createOscillator();
            var gain = ctx.createGain();
            osc.type = "sine";
            osc.frequency.value = 880;
            var t0 = ctx.currentTime;
            gain.gain.setValueAtTime(0.0001, t0);
            gain.gain.exponentialRampToValueAtTime(0.18, t0 + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.35);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(0);
            osc.stop(t0 + 0.4);
            note("test beep on ctx state=" + ctx.state + " rate=" + ctx.sampleRate);
        } catch (e) {
            err = String(e);
            note("test beep failed: " + err);
        }
        if (typeof w.__ashenAudioHintUpdate === "function") {
            w.__ashenAudioHintUpdate();
        }
        return err;
    }

    function reportDecodeError(msg) {
        decodeErrors.push(String(msg));
        if (decodeErrors.length > 20) {
            decodeErrors.shift();
        }
        note("decode error: " + msg);
    }

    w.__ashenUnlockAudio = unlock;
    w.__ashenAudioNote = note;
    w.__ashenAudioReportDecode = reportDecodeError;
    w.__ashenTestBeep = testBeep;
    w.__ashenAudioSnapshot = function () {
        var game = typeof w.__ashenAudioGameStats === "function" ? w.__ashenAudioGameStats() : null;
        var sess = sessionInfo();
        return {
            secure: !!w.isSecureContext,
            protocol: w.location && w.location.protocol,
            ua: (navigator && navigator.userAgent) || "",
            audioSession: sess,
            contexts: allContexts().map(function (ctx, i) {
                return { i: i, state: ctx.state, sampleRate: ctx.sampleRate, baseLatency: ctx.baseLatency };
            }),
            lastUnlock: lastUnlock,
            decodeErrors: decodeErrors.slice(),
            game: game,
            log: log.slice(),
        };
    };

    // Every gesture, not just the first: resume() during an interruption
    // fails, so later taps have to try again once the session is free.
    var gestureEvents = ["pointerup", "touchend", "click", "keydown"];
    for (var i = 0; i < gestureEvents.length; i++) {
        document.addEventListener(gestureEvents[i], function (ev) {
            unlock(ev.type);
        }, { capture: true, passive: true });
    }

    document.addEventListener("visibilitychange", function () {
        if (!document.hidden) {
            unlock("visibilitychange");
        }
    });
    w.addEventListener("pageshow", function (ev) {
        // Do not create a context here: a pageshow resume is not a user
        // gesture, and the pre-created context was what went "interrupted"
        // on Chris's iPad before he tapped Start.
        unlock(ev && ev.persisted ? "pageshow-bfcache" : "pageshow");
    });
    w.addEventListener("focus", function () {
        unlock("focus");
    });

    try {
        if (navigator.audioSession && typeof navigator.audioSession.addEventListener === "function") {
            navigator.audioSession.addEventListener("statechange", function () {
                var s = sessionInfo();
                note("audioSession statechange type=" + s.type + " state=" + s.state);
                if (s.state !== "interrupted") {
                    unlock("audioSession-" + (s.state || "statechange"));
                }
                if (typeof w.__ashenAudioHintUpdate === "function") {
                    w.__ashenAudioHintUpdate();
                }
            });
        }
    } catch (e) {
        note("audioSession listener failed: " + e);
    }
})(window);
