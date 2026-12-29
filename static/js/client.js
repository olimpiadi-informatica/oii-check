import { CLIENT_ID_STORAGE_KEY, SEND_BUFFER_MAX_MINUTES } from "./config.js";

function isValidClientId(value) {
    return /^[0-9a-f]{32}$/.test(value);
}

function generateClientId() {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function getClientId() {
    const existingId = localStorage.getItem(CLIENT_ID_STORAGE_KEY);
    if (existingId && isValidClientId(existingId)) {
        return existingId;
    }

    const clientId = generateClientId();
    localStorage.setItem(CLIENT_ID_STORAGE_KEY, clientId);
    return clientId;
}

export function unixTimestampSeconds() {
    return Date.now() / 1000;
}

export function canvasToBlob(canvas, type, quality) {
    return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

export function createRequestQueue(onStatusChange = null) {
    const pendingRequests = [];
    let isFlushingRequests = false;
    let lastOkTs = null;
    let lastErrorStatus = null;
    let networkError = false;

    function notify() {
        if (onStatusChange) {
            onStatusChange({
                pending: pendingRequests.length,
                lastOkTs,
                lastErrorStatus,
                networkError,
            });
        }
    }

    function prunePendingRequests() {
        if (!SEND_BUFFER_MAX_MINUTES || SEND_BUFFER_MAX_MINUTES <= 0) {
            return;
        }
        const cutoff = unixTimestampSeconds() - SEND_BUFFER_MAX_MINUTES * 60;
        while (pendingRequests.length > 0 && pendingRequests[0].timestamp < cutoff) {
            pendingRequests.shift();
        }
    }

    async function flushPendingRequests() {
        if (isFlushingRequests) {
            return;
        }

        isFlushingRequests = true;
        try {
            prunePendingRequests();
            while (pendingRequests.length > 0) {
                const request = pendingRequests[0];
                let response;
                try {
                    response = await fetch(request.url, request.options);
                } catch {
                    networkError = true;
                    lastErrorStatus = null;
                    notify();
                    return;
                }

                if (!response.ok) {
                    networkError = false;
                    lastErrorStatus = response.status;
                    if (response.status === 400 || response.status === 413) {
                        pendingRequests.shift();
                        prunePendingRequests();
                        notify();
                        continue;
                    }
                    notify();
                    return;
                }

                pendingRequests.shift();
                lastOkTs = request.timestamp;
                lastErrorStatus = null;
                networkError = false;
                prunePendingRequests();
                notify();
            }
        } finally {
            isFlushingRequests = false;
        }
    }

    function postRequest(
        url,
        clientTs,
        fp,
        body = null,
        contentType = null,
        extraHeaders = null,
    ) {
        const headers = {
            "X-OII-CLIENT-TS": String(clientTs),
            "X-OII-FP": fp,
            ...(extraHeaders || {}),
        };
        if (contentType) {
            headers["Content-Type"] = contentType;
        }
        const options = {
            method: "POST",
            headers,
            credentials: "include",
        };
        if (body !== null) {
            options.body = body;
        }
        pendingRequests.push({
            url,
            timestamp: clientTs,
            options,
        });
        notify();
        return flushPendingRequests();
    }

    return { postRequest, flushPendingRequests };
}

let keepaliveAudioCtx = null;

export function startAudioKeepalive() {
    if (keepaliveAudioCtx) {
        if (keepaliveAudioCtx.state === "suspended") {
            keepaliveAudioCtx.resume().catch(() => {});
        }
        return;
    }

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
        return;
    }

    try {
        const ctx = new AudioCtx();
        const oscillator = ctx.createOscillator();
        const gain = ctx.createGain();
        oscillator.frequency.value = 20;
        gain.gain.value = 0.0001;
        oscillator.connect(gain);
        gain.connect(ctx.destination);
        oscillator.start();
        keepaliveAudioCtx = ctx;
    } catch {
        // Ignore if AudioContext is blocked or unsupported.
    }
}

export function setupAudioKeepalive() {
    const onGesture = () => {
        startAudioKeepalive();
        if (keepaliveAudioCtx && keepaliveAudioCtx.state === "running") {
            document.removeEventListener("pointerdown", onGesture);
            document.removeEventListener("keydown", onGesture);
        }
    };
    document.addEventListener("pointerdown", onGesture);
    document.addEventListener("keydown", onGesture);
}

export function startWebSocketKeepalive() {
    const wsUrl = new URL("./ws", window.location.href);
    wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";

    let socket;
    try {
        socket = new WebSocket(wsUrl);
    } catch {
        setTimeout(startWebSocketKeepalive, 5000);
        return;
    }

    socket.addEventListener("close", () => {
        setTimeout(startWebSocketKeepalive, 5000);
    });
    socket.addEventListener("error", () => {
        socket.close();
    });
}
