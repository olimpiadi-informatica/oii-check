import {
    canvasToBlob,
    createRequestQueue,
    getClientId,
    setupAudioKeepalive,
    startAudioKeepalive,
    startWebSocketKeepalive,
    unixTimestampSeconds,
} from "./client.js";
import {
    CAMERA_CAPTURE_MAX_HEIGHT,
    CAMERA_CAPTURE_MAX_WIDTH,
    CAMERA_CHECK_INTERVAL_MS,
    CAMERA_USER_STORAGE_KEY,
    JPEG_QUALITY,
} from "./config.js";

const $ = (id) => document.getElementById(id);
const usernameInput = $("username-input");
const userError = $("user-error");
const video = $("camera-preview");
const toggleBtn = $("toggle-camera");
const switchBtn = $("switch-camera");
const statusDot = $("status-dot");
const statusLabel = $("status-label");
const statusMeta = $("status-meta");
const errorBanner = $("error-banner");

const fingerprint = getClientId();
const captureCanvas = document.createElement("canvas");

let currentStream = null;
let facingMode = "user";
let activeUser = null;
let hasStarted = false;
let intervalId = null;
let wakeLock = null;
let isBusy = false;
let queueStatus = { pending: 0, lastOkTs: null, lastErrorStatus: null, networkError: false };

const { postRequest, flushPendingRequests } = createRequestQueue((s) => {
    queueStatus = s;
    renderStatus();
});

const isValidIdentity = (v) =>
    Boolean(v) && v.length <= 128 && v !== "." &&
    !/[/\\]|\.\./.test(v) && /^[\x20-\x7e]+$/.test(v);

const getTrack = () => currentStream?.getVideoTracks?.()[0] || null;
const isLive = () => Boolean(currentStream?.active && getTrack()?.readyState === "live");
const isMuted = () => Boolean(getTrack()?.muted);
const fmtTime = (ts) => new Date(ts * 1000).toLocaleTimeString("it-IT");

function setText(el, msg) {
    el.textContent = msg || "";
    el.hidden = !msg;
}

function renderStatus() {
    const live = isLive();
    const { pending, lastOkTs, lastErrorStatus, networkError } = queueStatus;
    let dot = "stopped";
    let label = "Fotocamera non attiva";
    let meta = "Inserisci il tuo username o token e avvia la fotocamera.";

    if (lastErrorStatus === 403) {
        label = "Modalità fotocamera disabilitata";
        meta = "La registrazione da fotocamera non è abilitata al momento. Contatta gli organizzatori.";
    } else if (lastErrorStatus !== null) {
        dot = "warning";
        label = live ? "Registrazione attiva (errore invio)" : label;
        meta = `Errore server HTTP ${lastErrorStatus}. In coda: ${pending}.`;
    } else if (networkError && pending > 0) {
        dot = "warning";
        label = live ? "Registrazione attiva (offline)" : "Fotocamera non attiva (offline)";
        meta = `Connessione assente: ${pending} invii in coda.`;
    } else if (live && isMuted()) {
        dot = "warning";
        label = "Fotocamera interrotta dal sistema";
        meta = "La fotocamera è in pausa (es. chiamata o cambio app).";
    } else if (live) {
        dot = "recording";
        label = `Registrazione attiva (${activeUser})`;
        meta = lastOkTs !== null
            ? `Ultimo invio: ${fmtTime(lastOkTs)}${pending > 0 ? ` • In coda: ${pending}` : ""}`
            : "Invio della prima immagine in corso...";
    } else if (hasStarted && lastOkTs !== null) {
        meta = `Fotocamera interrotta. Ultimo invio: ${fmtTime(lastOkTs)}.`;
    }

    statusDot.className = `dot ${dot}`;
    statusLabel.textContent = label;
    statusMeta.textContent = meta;
}

function updateUI() {
    const live = isLive();
    usernameInput.disabled = live || isBusy;
    toggleBtn.disabled = isBusy;
    switchBtn.disabled = !live || isBusy;
    toggleBtn.textContent = live ? "Ferma fotocamera" : "Avvia fotocamera";
    toggleBtn.className = `btn ${live ? "danger" : "primary"}`;
    $("preview-placeholder").hidden = live;
    $("camera-badge").hidden = !live;
    $("camera-badge").textContent = facingMode === "environment" ? "Posteriore" : "Anteriore";
    video.classList.toggle("mirrored", live && facingMode === "user");
    renderStatus();
}

async function setWakeLock(enable) {
    if (!enable) {
        await wakeLock?.release().catch(() => {});
        wakeLock = null;
        return;
    }
    if (!("wakeLock" in navigator) || wakeLock) return;
    try {
        wakeLock = await navigator.wakeLock.request("screen");
        wakeLock.addEventListener("release", () => { wakeLock = null; });
        $("wakelock-hint").textContent = "Blocco schermo disattivato finché la pagina rimane aperta.";
    } catch {}
}

function stopStream() {
    currentStream?.getTracks().forEach((t) => {
        t.onended = t.onmute = t.onunmute = null;
        t.stop();
    });
    currentStream = null;
    video.srcObject = null;
    setWakeLock(false);
    updateUI();
}

async function captureAndSend() {
    if (!activeUser) return;
    const headers = { "X-OII-USER": activeUser };
    if (!isLive() || isMuted()) {
        postRequest("./no-camera", unixTimestampSeconds(), fingerprint, null, null, headers);
        return;
    }

    const settings = getTrack()?.getSettings?.() || {};
    const w = video.videoWidth || settings.width || 0;
    const h = video.videoHeight || settings.height || 0;
    if (video.readyState < 2 || !w || !h) return;

    const scale = Math.min(1, CAMERA_CAPTURE_MAX_WIDTH / w, CAMERA_CAPTURE_MAX_HEIGHT / h);
    captureCanvas.width = Math.max(1, Math.round(w * scale));
    captureCanvas.height = Math.max(1, Math.round(h * scale));
    captureCanvas.getContext("2d").drawImage(video, 0, 0, captureCanvas.width, captureCanvas.height);

    const ts = unixTimestampSeconds();
    const blob = await canvasToBlob(captureCanvas, "image/jpeg", JPEG_QUALITY);
    if (blob) postRequest("./camera", ts, fingerprint, blob, blob.type, headers);
}

async function startCamera(nextFacing = facingMode) {
    const user = usernameInput.value.trim();
    usernameInput.value = user;
    if (!isValidIdentity(user)) {
        setText(userError, user ? "Usa solo caratteri ASCII, senza /, \\ o .." : "Inserisci il tuo username o token.");
        usernameInput.focus();
        return;
    }
    setText(userError, "");
    setText(errorBanner, "");
    isBusy = true;
    updateUI();
    startAudioKeepalive();

    try {
        if (!navigator.mediaDevices?.getUserMedia) {
            throw new Error("Accesso fotocamera non disponibile (serve HTTPS).");
        }
        stopStream();
        const stream = await navigator.mediaDevices.getUserMedia({
            video: {
                facingMode: { ideal: nextFacing },
                width: { ideal: CAMERA_CAPTURE_MAX_WIDTH },
                height: { ideal: CAMERA_CAPTURE_MAX_HEIGHT },
                frameRate: { ideal: 10 },
            },
            audio: false,
        });
        currentStream = stream;
        activeUser = user;
        hasStarted = true;
        localStorage.setItem(CAMERA_USER_STORAGE_KEY, user);

        const track = stream.getVideoTracks()[0];
        const actual = track?.getSettings?.().facingMode;
        facingMode = (actual === "user" || actual === "environment") ? actual : nextFacing;
        if (track) {
            track.onended = () => { if (currentStream === stream) stopStream(); };
            track.onmute = track.onunmute = () => { if (currentStream === stream) renderStatus(); };
        }

        video.srcObject = stream;
        await video.play().catch(() => {});
        await setWakeLock(true);
        if (intervalId === null) intervalId = setInterval(captureAndSend, CAMERA_CHECK_INTERVAL_MS);

        if (video.readyState >= 2) captureAndSend();
        else video.addEventListener("loadeddata", () => { if (currentStream === stream) captureAndSend(); }, { once: true });
    } catch (err) {
        console.error("Camera error:", err);
        const msg = err?.name === "NotAllowedError" ? "Permesso fotocamera negato."
            : err?.name === "NotFoundError" ? "Nessuna fotocamera trovata."
            : err?.name === "NotReadableError" ? "Fotocamera già in uso da un'altra app."
            : err?.message || String(err);
        setText(errorBanner, msg);
        stopStream();
    } finally {
        isBusy = false;
        updateUI();
    }
}

const params = new URLSearchParams(window.location.search);
const initialUser = (params.get("user") || params.get("token") || localStorage.getItem(CAMERA_USER_STORAGE_KEY) || "").trim();
if (isValidIdentity(initialUser)) {
    usernameInput.value = initialUser;
    localStorage.setItem(CAMERA_USER_STORAGE_KEY, initialUser);
}

$("user-form").addEventListener("submit", (e) => { e.preventDefault(); if (!isLive() && !isBusy) startCamera(); });
usernameInput.addEventListener("input", () => setText(userError, ""));
toggleBtn.addEventListener("click", () => { if (!isBusy) isLive() ? stopStream() : startCamera(); });
switchBtn.addEventListener("click", () => { if (isLive() && !isBusy) startCamera(facingMode === "environment" ? "user" : "environment"); });
window.addEventListener("online", flushPendingRequests);
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && isLive()) {
        setWakeLock(true);
        video.play().catch(() => {});
        flushPendingRequests();
    }
});
window.addEventListener("beforeunload", (e) => {
    if (!hasStarted) return;
    e.preventDefault();
    e.returnValue = "Attenzione: stai per uscire dalla pagina di controllo fotocamera!";
    return e.returnValue;
});

startWebSocketKeepalive();
setupAudioKeepalive();
updateUI();
