# oii-check

`oii-check` is a proctoring and network restriction monitoring wrapper designed for competitive programming contests
(such as the Italian Olympiad in Informatics, Terry, and CMS).

It embeds the target contest interface inside a full-window iframe while running client-side verification tasks
(internet restriction checks and periodic screen captures) that report back to a backend server.

---

## Features

- **Internet Restriction Verification**:
  - Periodically attempts to fetch predefined external endpoints (`TESTS`) to verify that internet access is blocked or
    restricted according to contest rules.
  - Can be toggled on or off via the client configuration flag `ENABLE_INTERNET_CHECK`.
  - Reports reachability results to `POST /internet`.

- **Screen Capture & Proctoring**:
  - Prompts contestants to share their entire monitor screen using `navigator.mediaDevices.getDisplayMedia`.
  - Captures frames at configurable intervals, scales them to bounds (`SCREEN_CAPTURE_MAX_WIDTH` /
    `SCREEN_CAPTURE_MAX_HEIGHT`), dynamically selects JPEG or PNG encoding based on file size, and posts them to
    `POST /screen`.
  - Can be toggled on or off via the client configuration flag `ENABLE_SCREEN_RECORDING`.

- **Mobile Camera Proctoring (`/camera.html`)**:
  - Standalone mobile-friendly page at `/camera.html` (can also be served on a separate subdomain) for recording from a
    device camera via `navigator.mediaDevices.getUserMedia` instead of screen sharing.
  - Contestants enter their username/token (or prefill via `?user=...` / `?token=...`), which is sent in the
    `X-OII-USER` header.
  - Supports switching between front and rear cameras, uses the Screen Wake Lock API to keep the mobile screen awake,
    encodes frames as JPEG, and posts to `POST /camera` (or `POST /no-camera` when stopped).
  - Gated by the server configuration flag `enable_camera = true` in `config.toml` (disabled by default).

- **Client-Side Queueing & Fault Tolerance**:
  - Buffers telemetry payloads in memory if the connection drops.
  - Automatically flushes queued requests once connectivity is restored.
  - Prunes expired requests older than `SEND_BUFFER_MAX_MINUTES` to avoid memory bloat.

- **Device Fingerprinting**:
  - Generates and stores a unique 128-bit hex client fingerprint in `localStorage` (`CLIENT_ID_STORAGE_KEY`) to track
    submissions across page reloads.

- **Contestant Navigation Warning**:
  - Registers a `beforeunload` listener to warn contestants if they attempt to close or navigate away from the
    proctoring window during an active contest.

- **Flexible Authentication Backend**:
  - **CMS Cookie Authentication**: Validates signed Tornado 4 session cookies (HMAC-SHA256) used by CMS.
  - **HTTP Header Authentication**: Extracts the user identifier from a configured custom header (e.g. `X-OII-AUTH`).

---

## Configuration

The backend is configured via a TOML file (defaulting to `config.toml`, or passed as the first command-line argument).
An example template is provided in [`config.example.toml`](config.example.toml).

Client-side parameters are configured in [`static/js/config.js`](static/js/config.js).

### Server Options

| Parameter | Type | Description |
|-----------|------|-------------|
| `listen` | string | Socket address to bind to (e.g. `"127.0.0.1:3000"` or `"0.0.0.0:8080"`). |
| `data_dir` | string | Directory where telemetry logs and captured screenshots are stored. |
| `max_screen_size_kib` | integer | Optional maximum image upload size in KiB for `POST /screen` and `POST /camera` (defaults to `16384`, i.e. 16 MiB). |
| `enable_camera` | boolean | Optional flag to enable the `POST /camera` and `POST /no-camera` endpoints for `/camera.html` (defaults to `false`). |
| `auth.method` | string | Authentication method (`"cms_cookie"` or `"header"`). |
| `auth.cookie_name` | string | Optional cookie name when using CMS cookie authentication; if omitted, autodetects `*_login` cookies and uses the most recently issued valid one. |
| `auth.secret` | string | Shared HMAC secret used to verify CMS signed cookies (hex-encoded or raw string). |
| `auth.header_name` | string | Name of the HTTP request header when using header authentication. |

---

## Storage & Data Format

Collected data is organized per user in the configured `data_dir`:

```text
data/
└── <username_or_token>/
    ├── logs.json
    └── <fingerprint>/
        ├── 1775836491.512.jpg
        ├── 1775836501.530.png
        └── camera/
            └── 1775836510.120.jpg
```

### `logs.json` Format

Each line is a JSON object corresponding to either an internet check or a screenshot event.

#### Internet Check Record

```json
{
  "client_ts": 1775836490.123,
  "fp": "c8d0a5183f3e9c4b7260e1d0f85b34a1",
  "ic": [true, true, true, true],
  "server_ts": 1775836490.155
}
```

- `client_ts`: Unix timestamp (in seconds) recorded on the client device.
- `server_ts`: Unix timestamp (in seconds) recorded when the server received the payload.
- `fp`: 32-character hexadecimal client fingerprint.
- `ic`: Array of booleans representing test outcomes (`true` indicates access was successfully blocked/restricted).

#### Screen Capture Record

```json
{
  "client_ts": 1775836491.512,
  "fp": "c8d0a5183f3e9c4b7260e1d0f85b34a1",
  "filename": "1775836491.512.jpg",
  "server_ts": 1775836491.545
}
```

- `filename`: Image filename within `{data_dir}/{user}/{fp}/`.

#### No-Screen Record

When screen recording is enabled (`ENABLE_SCREEN_RECORDING = true`) and the user has not enabled (or has stopped) screen sharing, `POST /no-screen` logs:

```json
{
  "client_ts": 1775836491.512,
  "fp": "c8d0a5183f3e9c4b7260e1d0f85b34a1",
  "no_screen": true,
  "server_ts": 1775836491.545
}
```

#### Camera Capture Record

When `enable_camera = true`, frames uploaded from `/camera.html` via `POST /camera` are saved under `{data_dir}/{user}/{fp}/camera/` and logged with `"source": "camera"`:

```json
{
  "client_ts": 1775836510.120,
  "fp": "c8d0a5183f3e9c4b7260e1d0f85b34a1",
  "source": "camera",
  "filename": "camera/1775836510.120.jpg",
  "server_ts": 1775836510.155
}
```

#### No-Camera Record

When a `/camera.html` session has started but the camera is stopped or interrupted, `POST /no-camera` logs:

```json
{
  "client_ts": 1775836520.120,
  "fp": "c8d0a5183f3e9c4b7260e1d0f85b34a1",
  "source": "camera",
  "no_camera": true,
  "server_ts": 1775836520.150
}
```

---

## Building and Running

### Prerequisites

- [Rust](https://www.rust-lang.org/) (2024 edition, Rust 1.85+)

### Build

```bash
cargo build --release
```

### Run

1. Copy and adjust the configuration:
   ```bash
   cp config.example.toml config.toml
   ```

2. Start the service:
   ```bash
   ./target/release/oii-check config.toml
   ```

   Or run directly via Cargo:
   ```bash
   cargo run --release -- config.toml
   ```

A sample systemd user unit is provided in [`oii-check.service`](oii-check.service) (adjust `WorkingDirectory` and `ExecStart` to match your installation path).
