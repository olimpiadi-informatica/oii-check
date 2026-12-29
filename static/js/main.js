import {
    canvasToBlob,
    createRequestQueue,
    getClientId,
    setupAudioKeepalive,
    startWebSocketKeepalive,
    unixTimestampSeconds,
} from "./client.js";
import {
    ENABLE_INTERNET_CHECK,
    ENABLE_SCREEN_RECORDING,
    getContentSrc,
    INTERNET_CHECK_INTERVAL_MS,
    INTERNET_CHECK_MIN_DURATION_MS,
    INTERNET_CHECK_TIMEOUT_MS,
    JPEG_QUALITY,
    SCREEN_CAPTURE_MAX_HEIGHT,
    SCREEN_CAPTURE_MAX_WIDTH,
    SCREEN_CHECK_INTERVAL_MS,
    TESTS,
} from "./config.js";
import {
    content,
    modalOverlay,
    retryButton,
    setInternetLoadingState,
    setInternetResultState,
    setScreenPlayingState,
    setScreenStoppedState,
    setupModalHandlers,
    setupShareTriggers,
    setupUI,
    setupVideoSizing,
    video,
    videoMini,
} from "./ui.js";

content.src = getContentSrc();

const fingerprint = getClientId();
const { postRequest } = createRequestQueue();

async function internetTest() {
    async function blocked([url, value]) {
        try {
            const resp = await fetch(url, {
                signal: AbortSignal.timeout(INTERNET_CHECK_TIMEOUT_MS),
                cache: "no-store",
            });
            if (!resp.ok) return true;
            const text = await resp.text();
            return !text.includes(value);
        } catch {
            return true;
        }
    }

    return await Promise.all(TESTS.map(blocked));
}

async function checkInternet_ui() {
    if (!ENABLE_INTERNET_CHECK) {
        return;
    }
    setInternetLoadingState();
    const [results] = await Promise.all([
        internetTest(),
        new Promise(resolve => setTimeout(resolve, INTERNET_CHECK_MIN_DURATION_MS)),
    ]);
    setInternetResultState(results);
}

async function checkInternet_interval() {
    if (!ENABLE_INTERNET_CHECK) {
        return;
    }
    const timestamp = unixTimestampSeconds();

    const results = await internetTest();
    setInternetResultState(results);

    postRequest(
        "./internet",
        timestamp,
        fingerprint,
        JSON.stringify({ ic: results }),
        "application/json",
    );
}

function checkStream(stream) {
    const track = stream.getVideoTracks()[0];
    let isFullSurface = track.getSettings().displaySurface === "monitor";

    if (track.getSettings().displaySurface === undefined) {
        isFullSurface = window.screen.width <= track.getSettings().width &&
            window.screen.height <= track.getSettings().height;
    }

    if (!isFullSurface) {
        setTimeout(() => {
            alert("Assicurati di condividere l'intero schermo.");
        }, 100);
    }
}

function toggleScreenSharing() {
    if (!ENABLE_SCREEN_RECORDING) {
        return;
    }
    if (video.srcObject && video.srcObject.active) {
        video.srcObject.getTracks().forEach((track) => track.stop());
        setScreenStoppedState();
        return;
    }

    navigator.mediaDevices.getDisplayMedia({
        video: {
            displaySurface: "monitor",
        },
        audio: false
    })
        .then((stream) => {
            checkStream(stream);
            video.srcObject = stream;
            videoMini.srcObject = stream;
            stream.getVideoTracks()[0].onended = () => {
                setScreenStoppedState();
            };
        })
        .catch((err) => {
            console.error("Error: " + err);
            setScreenStoppedState();
        });
}

const captureCanvas = document.createElement("canvas");

async function encodeImage(canvas) {
    const list = await Promise.all([
        canvasToBlob(canvas, "image/png"),
        canvasToBlob(canvas, "image/jpeg", JPEG_QUALITY),
    ]);
    return list.filter(x => x !== null).reduce((a, b) => { return b.size < a.size ? b : a; });
}

function drawScaled(source, sourceWidth, sourceHeight) {
    const scale = Math.min(
        1,
        SCREEN_CAPTURE_MAX_WIDTH / sourceWidth,
        SCREEN_CAPTURE_MAX_HEIGHT / sourceHeight,
    );
    captureCanvas.width = Math.round(sourceWidth * scale);
    captureCanvas.height = Math.round(sourceHeight * scale);
    const context = captureCanvas.getContext("2d");
    context.drawImage(source, 0, 0, captureCanvas.width, captureCanvas.height);
}

async function checkScreen() {
    if (!ENABLE_SCREEN_RECORDING) {
        return;
    }
    if (!video.srcObject || !video.srcObject.active) {
        postRequest("./no-screen", unixTimestampSeconds(), fingerprint);
        return;
    }

    const videoTrack = video.srcObject.getVideoTracks()[0];
    if (!videoTrack || videoTrack.readyState !== "live" || videoTrack.muted) {
        postRequest("./no-screen", unixTimestampSeconds(), fingerprint);
        return;
    }

    // Prefer ImageCapture.grabFrame() so captures keep updating even when the
    // browser window is occluded by an IDE or in a background tab.
    let frame = null;
    if (typeof window.ImageCapture === "function") {
        try {
            frame = await new window.ImageCapture(videoTrack).grabFrame();
        } catch {
            frame = null;
        }
    }

    if (frame) {
        try {
            drawScaled(frame, frame.width, frame.height);
        } finally {
            frame.close();
        }
    } else {
        const activeVideo = window.getComputedStyle(modalOverlay).display !== "none"
            ? video
            : videoMini;
        if (activeVideo.paused) {
            activeVideo.play().catch(() => {});
        }
        const settings = videoTrack.getSettings();
        const sourceWidth = activeVideo.videoWidth || settings.width || 0;
        const sourceHeight = activeVideo.videoHeight || settings.height || 0;
        if (activeVideo.readyState < 2 || !sourceWidth || !sourceHeight) {
            return;
        }
        drawScaled(activeVideo, sourceWidth, sourceHeight);
    }

    const timestamp = unixTimestampSeconds();
    const blob = await encodeImage(captureCanvas);
    postRequest("./screen", timestamp, fingerprint, blob, blob.type);
}

window.addEventListener("beforeunload", (event) => {
    if (!ENABLE_INTERNET_CHECK && !ENABLE_SCREEN_RECORDING) {
        return;
    }
    event.preventDefault();
    event.returnValue = "Attenzione: stai per uscire dalla pagina di controllo! Se procedi e la gara è ancora in corso, verrai squalificato!";
    return event.returnValue;
});

setupUI();
setupModalHandlers();
startWebSocketKeepalive();
setupAudioKeepalive();

if (ENABLE_INTERNET_CHECK) {
    retryButton.addEventListener("click", () => {
        checkInternet_ui();
    });
    setInterval(checkInternet_interval, INTERNET_CHECK_INTERVAL_MS);
    checkInternet_interval();
}

if (ENABLE_SCREEN_RECORDING) {
    video.addEventListener("playing", () => {
        setScreenPlayingState();
    });
    setInterval(checkScreen, SCREEN_CHECK_INTERVAL_MS);
    setupVideoSizing();
    setupShareTriggers(toggleScreenSharing);
    toggleScreenSharing();
}
