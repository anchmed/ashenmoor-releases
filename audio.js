"use strict";

const AudioContext = window.AudioContext || window.webkitAudioContext;
let audio_context;
let sounds = new Map();
// Keep a copy of each WAV so we can re-decode if the AudioContext is recreated
// after an iOS "interrupted" session (buffers belong to one context).
let raw_bytes = new Map();
let playbacks = [];
let sound_key_next = 1;
let playback_key_next = 1;

// Debug / recovery counters. WebKit often drops BufferSource.start() when the
// context is still suspended or interrupted; the Rust mixer then never retries
// looping title / ambient music.
let audio_added = 0;
let audio_decoded = 0;
let audio_decode_failed = 0;
let audio_play_log = [];

function recordPlay(entry) {
    audio_play_log.push(entry);
    if (audio_play_log.length > 30) {
        audio_play_log.shift();
    }
    if (typeof window.__ashenAudioNote === "function") {
        window.__ashenAudioNote(
            "play id=" + entry.id + " sound=" + entry.sound + " vol=" + entry.volume +
            " loop=" + entry.repeat + " state=" + entry.ctxState + " " + entry.result
        );
    }
}

window.__ashenAudioGameStats = function () {
    let live = 0;
    playbacks.forEach(function (pb) { if (pb.sound_key) live++; });
    return {
        added: audio_added,
        decoded: audio_decoded,
        failed: audio_decode_failed,
        pending: audio_added - audio_decoded - audio_decode_failed,
        livePlaybacks: live,
        plays: audio_play_log.slice(),
        ctxState: audio_context ? audio_context.state : "none",
        ctxRate: audio_context ? audio_context.sampleRate : 0,
    };
};

function audio_init() {
    if (audio_context == null) {
        // Reuse the context unlocked in the tap-to-start gesture. Do not create
        // a second one: a silent "unlock" beep on a leftover context does
        // nothing for the context the game actually plays through, and this
        // function usually runs after the wasm finishes loading — outside the
        // user-gesture stack, so resume() here would be ignored on iOS WebKit.
        audio_context = window.__ashenAudioCtx || new AudioContext();
        window.__ashenAudioCtx = audio_context;
        if (typeof window.__ashenUnlockAudio === "function") {
            window.__ashenUnlockAudio("audio_init");
        } else if (audio_context.state === "suspended" || audio_context.state === "interrupted") {
            audio_context.resume();
        }
    }
}

function decodeInto(ctx, sound_key, content_array, done) {
    // decodeAudioData may detach the ArrayBuffer; always decode a copy and
    // keep raw_bytes intact for a later rebind.
    var copy = content_array.slice(0);
    ctx.decodeAudioData(copy, function(buffer) {
        sounds.set(sound_key, buffer);
        audio_decoded += 1;
        if (typeof window.__ashenAudioDebugRender === "function") {
            window.__ashenAudioDebugRender();
        }
        if (done) done(true);
    }, function(e) {
        audio_decode_failed += 1;
        console.error("Failed to decode audio buffer", e);
        if (typeof window.__ashenAudioReportDecode === "function") {
            window.__ashenAudioReportDecode(e && (e.message || e.name) ? (e.message || e.name) : String(e));
        }
        if (done) done(false);
    });
}

function audio_add_buffer(content, content_len) {
    let content_array = wasm_memory.buffer.slice(content, content + content_len);

    let sound_key = sound_key_next;
    sound_key_next += 1;
    audio_added += 1;
    raw_bytes.set(sound_key, content_array);

    // Callback form: Safari has historically ignored the promise from
    // decodeAudioData. The sounds are 16-bit mono PCM WAV at 22050 Hz, which
    // WebKit can decode (this is not an .ogg path).
    decodeInto(audio_context, sound_key, content_array);
    return sound_key;
}

function audio_source_is_loaded(sound_key) {
    return sounds.has(sound_key) && sounds.get(sound_key) != undefined;
}

function recycle_playback() {
    let playback = playbacks.find(playback => playback.sound_key === 0);

    if (playback != null) {
        playback.source = audio_context.createBufferSource();
        playback.gain_node = audio_context.createGain();
    } else {
        playback = {
            sound_key: 0,
            playback_key: 0,
            source: audio_context.createBufferSource(),
            gain_node: audio_context.createGain(),
            ended: null,
            repeat: false,
            volume: 1,
            needs_restart: false,
        };

        playbacks.push(playback);
    }

    return playback;
}

function stop(playback) {
    try {
        playback.source.removeEventListener('ended', playback.ended);
        try { playback.source.stop(); } catch (e) {}
        playback.source.disconnect();
        playback.gain_node.disconnect();

        playback.sound_key = 0;
        playback.playback_key = 0;
        playback.needs_restart = false;
    } catch (e) {
        console.error("Error stopping sound", e);
    }
}

function startSource(pb) {
    let buf = sounds.get(pb.sound_key);
    let state = audio_context ? audio_context.state : "none";
    if (!buf) {
        pb.needs_restart = true;
        recordPlay({
            id: pb.playback_key, sound: pb.sound_key, volume: pb.volume,
            repeat: !!pb.repeat, ctxState: state, result: "no-buffer", at: Date.now(),
        });
        return false;
    }
    try {
        if (state === "suspended" || state === "interrupted") {
            try { audio_context.resume(); } catch (e) {}
            state = audio_context.state;
        }
        pb.source.buffer = buf;
        pb.source.loop = !!pb.repeat;
        pb.source.start(0);
        // WebKit often accepts start() while suspended/interrupted, then
        // never audibly starts that source after a later resume(). Mark it
        // so unlock can rebuild the source once the context is running.
        pb.needs_restart = state !== "running";
        recordPlay({
            id: pb.playback_key, sound: pb.sound_key, volume: pb.volume,
            repeat: !!pb.repeat, ctxState: state,
            result: pb.needs_restart ? "started-while-" + state : "ok",
            at: Date.now(),
        });
        return true;
    } catch (e) {
        pb.needs_restart = true;
        recordPlay({
            id: pb.playback_key, sound: pb.sound_key, volume: pb.volume,
            repeat: !!pb.repeat, ctxState: state, result: String(e), at: Date.now(),
        });
        console.error("Error starting sound", e);
        return false;
    }
}

function audio_play_buffer(sound_key, volume, repeat) {
    let playback_key = playback_key_next++;

    let pb = recycle_playback();

    pb.sound_key = sound_key;
    pb.playback_key = playback_key;
    pb.repeat = !!repeat;
    pb.volume = volume;
    pb.needs_restart = false;

    pb.source.connect(pb.gain_node);
    pb.gain_node.connect(audio_context.destination);

    pb.gain_node.gain.value = volume;
    pb.source.loop = !!repeat;

    pb.ended = function() {
        stop(pb);
    };
    pb.source.addEventListener('ended', pb.ended);

    startSource(pb);

    return playback_key;
}

// Rebuild live BufferSources after the context becomes running. iOS WebKit
// drops start() calls made while interrupted, and the game only starts title
// / ambient loops once, then fades volume.
window.__ashenRestartPlaybacks = function (reason, forceLoops) {
    if (!audio_context) {
        return 0;
    }
    let n = 0;
    playbacks.forEach(function (pb) {
        if (!pb.sound_key) {
            return;
        }
        // Do not restart healthy looping music on every tap — only when the
        // source was started while interrupted/suspended, or when the
        // context just became running / the session type just changed.
        if (!pb.needs_restart && !(forceLoops && pb.repeat)) {
            return;
        }
        try {
            if (pb.source) {
                try { pb.source.removeEventListener('ended', pb.ended); } catch (e) {}
                try { pb.source.stop(); } catch (e) {}
                try { pb.source.disconnect(); } catch (e) {}
            }
            try { pb.gain_node.disconnect(); } catch (e) {}
        } catch (e) {}
        pb.source = audio_context.createBufferSource();
        pb.gain_node = audio_context.createGain();
        pb.gain_node.gain.value = pb.volume;
        pb.source.connect(pb.gain_node);
        pb.gain_node.connect(audio_context.destination);
        pb.ended = function () { stop(pb); };
        pb.source.addEventListener('ended', pb.ended);
        pb.needs_restart = false;
        if (startSource(pb)) {
            n += 1;
        }
    });
    if (typeof window.__ashenAudioNote === "function") {
        window.__ashenAudioNote("restarted " + n + " playback(s) after " + reason);
    }
    return n;
};

// Called when unlock.js replaces an interrupted AudioContext. Existing
// AudioBuffers are tied to the old context and must be decoded again.
window.__ashenRebindAudioContext = function (ctx) {
    audio_context = ctx;
    window.__ashenAudioCtx = ctx;
    sounds.clear();
    audio_decoded = 0;
    audio_decode_failed = 0;
    var pending = raw_bytes.size;
    if (typeof window.__ashenAudioNote === "function") {
        window.__ashenAudioNote("rebind context, re-decoding " + pending + " sound(s)");
    }
    if (pending === 0) {
        return;
    }
    raw_bytes.forEach(function (buf, key) {
        decodeInto(ctx, key, buf, function () {
            pending -= 1;
            if (pending === 0) {
                playbacks.forEach(function (pb) {
                    if (pb.sound_key) pb.needs_restart = true;
                });
                window.__ashenRestartPlaybacks("rebind", true);
            }
        });
    });
};

function audio_source_set_volume(sound_key, volume) {
    playbacks.forEach(playback => {
        if (playback.sound_key === sound_key) {
            playback.gain_node.gain.value = volume;
            playback.volume = volume;
        }
    });
}

function audio_source_stop(sound_key) {
    playbacks.forEach(playback => {
        playback.sound_key === sound_key && stop(playback);
    });
}

function audio_source_delete(sound_key) {
    audio_source_stop(sound_key);

    sounds.delete(sound_key);
    raw_bytes.delete(sound_key);
}

function audio_playback_stop(playback_key) {
    let playback = playbacks.find(playback => playback.playback_key === playback_key);

    playback != null && stop(playback);
}

function audio_playback_set_volume(playback_key, volume) {
    let playback = playbacks.find(playback => playback.playback_key === playback_key);

    if (playback != null) {
        playback.gain_node.gain.value = volume;
        playback.volume = volume;
    }
}

function register_plugin(importObject) {
    importObject.env.audio_init = audio_init;
    importObject.env.audio_add_buffer = audio_add_buffer;
    importObject.env.audio_play_buffer = audio_play_buffer;
    importObject.env.audio_source_is_loaded = audio_source_is_loaded;
    importObject.env.audio_source_set_volume = audio_source_set_volume;
    importObject.env.audio_source_stop = audio_source_stop;
    importObject.env.audio_source_delete = audio_source_delete;
    importObject.env.audio_playback_stop = audio_playback_stop;
    importObject.env.audio_playback_set_volume = audio_playback_set_volume;
}

miniquad_add_plugin({ register_plugin, version: 1, name: "macroquad_audio" });
