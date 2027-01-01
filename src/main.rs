mod auth;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use auth::{Auth, AuthConfig, is_valid_identity};
use axum::body::to_bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, FromRequestParts, Json, Request, State};
use axum::http::StatusCode;
use axum::http::request::Parts;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Router, serve};
use axum_extra::TypedHeader;
use axum_extra::headers::ContentType;
use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpListener;
use tower::Layer;
use tower_http::services::ServeDir;
use tower_http::set_header::SetResponseHeaderLayer;
use tower_http::trace::TraceLayer;

fn default_max_screen_size_kib() -> usize {
    16 * 1024
}

#[derive(Deserialize)]
struct Config {
    listen: SocketAddr,
    data_dir: PathBuf,
    #[serde(default = "default_max_screen_size_kib")]
    max_screen_size_kib: usize,
    #[serde(default)]
    enable_camera: bool,
    auth: AuthConfig,
}

#[derive(Clone)]
pub struct AppState {
    pub data_dir: PathBuf,
    pub auth: AuthConfig,
    pub enable_camera: bool,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt::init();

    let config_path = std::env::args().nth(1).unwrap_or_else(|| "config.toml".into());
    let config_str = tokio::fs::read_to_string(&config_path).await.map_err(|e| {
        format!("Failed to read config file '{config_path}': {e}\nSee config.example.toml")
    })?;
    let config: Config = toml::from_str(&config_str)?;

    let state = AppState {
        data_dir: config.data_dir,
        auth: config.auth,
        enable_camera: config.enable_camera,
    };
    tokio::fs::create_dir_all(&state.data_dir).await?;

    let max_image_bytes = config.max_screen_size_kib.saturating_mul(1024);
    let app = Router::new()
        .route("/internet", post(internet))
        .route("/no-screen", post(no_screen))
        .route("/no-camera", post(no_camera))
        .route("/ws", get(ws_handler))
        .route(
            "/screen",
            post(screen).layer(DefaultBodyLimit::max(max_image_bytes)),
        )
        .route(
            "/camera",
            post(camera).layer(DefaultBodyLimit::max(max_image_bytes)),
        )
        .fallback_service(
            SetResponseHeaderLayer::if_not_present(
                http::header::CACHE_CONTROL,
                http::HeaderValue::from_static("public, no-cache"),
            )
            .layer(ServeDir::new("static")),
        )
        .layer(TraceLayer::new_for_http())
        .with_state(state);

    let listener = TcpListener::bind(config.listen).await?;
    tracing::info!("Server listening on {}", config.listen);
    serve(listener, app).await?;
    Ok(())
}

fn unix_timestamp_seconds() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or(Duration::ZERO)
        .as_secs_f64()
}

struct ClientTs(f64);

impl<S> FromRequestParts<S> for ClientTs
where
    S: Send + Sync,
{
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let client_ts = parts
            .headers
            .get("X-OII-CLIENT-TS")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|ts| ts.is_finite())
            .ok_or(StatusCode::BAD_REQUEST)?;
        Ok(Self(client_ts))
    }
}

struct Fingerprint(String);

impl<S> FromRequestParts<S> for Fingerprint
where
    S: Send + Sync,
{
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let fp = parts
            .headers
            .get("X-OII-FP")
            .and_then(|value| value.to_str().ok())
            .ok_or(StatusCode::BAD_REQUEST)?;
        let bytes = fp.as_bytes();
        if bytes.len() != 32 || !bytes.iter().all(u8::is_ascii_hexdigit) {
            return Err(StatusCode::BAD_REQUEST);
        }
        Ok(Self(fp.to_owned()))
    }
}

struct CameraUser(String);

impl<S> FromRequestParts<S> for CameraUser
where
    S: Send + Sync,
{
    type Rejection = StatusCode;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let user = parts
            .headers
            .get("X-OII-USER")
            .and_then(|value| value.to_str().ok())
            .ok_or(StatusCode::BAD_REQUEST)?;
        if user.trim() != user || !is_valid_identity(user) {
            return Err(StatusCode::BAD_REQUEST);
        }
        Ok(Self(user.to_owned()))
    }
}

#[derive(Deserialize)]
struct InternetPayload {
    ic: Vec<bool>,
}

#[derive(Serialize)]
struct LogEntry {
    client_ts: f64,
    server_ts: f64,
    fp: String,
    #[serde(flatten)]
    event: LogEvent,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum LogEvent {
    Internet { results: Vec<bool> },
    Screen { file: Option<String> },
    Camera { file: Option<String> },
}

async fn ws_handler(ws: WebSocketUpgrade) -> impl IntoResponse {
    ws.on_upgrade(handle_ws)
}

async fn handle_ws(mut socket: WebSocket) {
    while let Some(Ok(msg)) = socket.recv().await {
        if matches!(msg, Message::Close(_)) {
            break;
        }
    }
}

async fn append_log_record(
    token_dir: &std::path::Path,
    entry: &LogEntry,
) -> Result<(), StatusCode> {
    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(token_dir.join("logs.json"))
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let mut line = serde_json::to_vec(entry).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    line.push(b'\n');
    file.write_all(&line)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(())
}

async fn internet(
    State(state): State<AppState>,
    Auth(token): Auth,
    ClientTs(client_ts): ClientTs,
    Fingerprint(fp): Fingerprint,
    Json(data): Json<InternetPayload>,
) -> Result<(), StatusCode> {
    let token_dir = state.data_dir.join(&token);
    tokio::fs::create_dir_all(&token_dir)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let entry = LogEntry {
        client_ts,
        server_ts: unix_timestamp_seconds(),
        fp,
        event: LogEvent::Internet { results: data.ic },
    };

    append_log_record(&token_dir, &entry).await
}

async fn no_screen(
    State(state): State<AppState>,
    Auth(token): Auth,
    ClientTs(client_ts): ClientTs,
    Fingerprint(fp): Fingerprint,
) -> Result<(), StatusCode> {
    let token_dir = state.data_dir.join(&token);
    tokio::fs::create_dir_all(&token_dir)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let entry = LogEntry {
        client_ts,
        server_ts: unix_timestamp_seconds(),
        fp,
        event: LogEvent::Screen { file: None },
    };

    append_log_record(&token_dir, &entry).await
}

async fn save_image_capture(
    state: &AppState,
    parts: &mut Parts,
    body: axum::body::Bytes,
    user: &str,
    subdir: &str,
) -> Result<(f64, String, String, f64), StatusCode> {
    let ClientTs(client_ts) = ClientTs::from_request_parts(parts, state).await?;
    let Fingerprint(fp) = Fingerprint::from_request_parts(parts, state).await?;
    let TypedHeader(content_type) = TypedHeader::<ContentType>::from_request_parts(parts, state)
        .await
        .map_err(|_| StatusCode::BAD_REQUEST)?;
    let server_ts = unix_timestamp_seconds();
    let extension = if content_type == ContentType::png() {
        "png"
    } else if content_type == ContentType::jpeg() {
        "jpg"
    } else {
        return Err(StatusCode::BAD_REQUEST);
    };

    let target_dir = state.data_dir.join(user).join(&fp).join(subdir);
    tokio::fs::create_dir_all(&target_dir)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    let basename = format!("{client_ts}.{extension}");
    tokio::fs::write(target_dir.join(&basename), body)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;

    let filename = format!("{subdir}/{basename}");
    Ok((client_ts, fp, filename, server_ts))
}

async fn screen(State(state): State<AppState>, req: Request) -> Result<(), StatusCode> {
    // Drain the body (bounded by DefaultBodyLimit) before validating headers
    // so early 401/400 responses don't trigger TCP RST / nginx Broken pipe -> 502.
    let (mut parts, body) = req.into_parts();
    let body = to_bytes(body, usize::MAX)
        .await
        .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;

    let Auth(token) = Auth::from_request_parts(&mut parts, &state).await?;
    let (client_ts, fp, filename, server_ts) =
        save_image_capture(&state, &mut parts, body, &token, "screen").await?;
    append_log_record(
        &state.data_dir.join(&token),
        &LogEntry {
            client_ts,
            server_ts,
            fp,
            event: LogEvent::Screen { file: Some(filename) },
        },
    )
    .await
}

async fn no_camera(
    State(state): State<AppState>,
    CameraUser(user): CameraUser,
    ClientTs(client_ts): ClientTs,
    Fingerprint(fp): Fingerprint,
) -> Result<(), StatusCode> {
    if !state.enable_camera {
        return Err(StatusCode::FORBIDDEN);
    }
    let token_dir = state.data_dir.join(&user);
    tokio::fs::create_dir_all(&token_dir)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    let entry = LogEntry {
        client_ts,
        server_ts: unix_timestamp_seconds(),
        fp,
        event: LogEvent::Camera { file: None },
    };
    append_log_record(&token_dir, &entry).await
}

async fn camera(State(state): State<AppState>, req: Request) -> Result<(), StatusCode> {
    // Drain the body (bounded by DefaultBodyLimit) before validating headers
    // so early 403/400 responses don't trigger TCP RST / nginx Broken pipe -> 502.
    let (mut parts, body) = req.into_parts();
    let body = to_bytes(body, usize::MAX)
        .await
        .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;

    if !state.enable_camera {
        return Err(StatusCode::FORBIDDEN);
    }
    let CameraUser(user) = CameraUser::from_request_parts(&mut parts, &state).await?;
    let (client_ts, fp, filename, server_ts) =
        save_image_capture(&state, &mut parts, body, &user, "camera").await?;
    append_log_record(
        &state.data_dir.join(&user),
        &LogEntry {
            client_ts,
            server_ts,
            fp,
            event: LogEvent::Camera { file: Some(filename) },
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_config_parsing() {
        let toml_str = r#"
            listen = "0.0.0.0:8000"
            data_dir = "contest_data"
            [auth]
            method = "cms_cookie"
            cookie_name = "practice_login"
            secret = "cms_secret"
        "#;
        let config: Config = toml::from_str(toml_str).unwrap();
        assert_eq!(config.listen, "0.0.0.0:8000".parse().unwrap());
        assert_eq!(config.data_dir, PathBuf::from("contest_data"));
        assert_eq!(config.max_screen_size_kib, 16 * 1024);
        assert!(!config.enable_camera);
        match config.auth {
            AuthConfig::CmsCookie { cookie_name, secret } => {
                assert_eq!(cookie_name.as_deref(), Some("practice_login"));
                assert_eq!(secret, "cms_secret");
            }
            _ => panic!("Expected CmsCookie"),
        }

        let autodetect_toml = r#"
            listen = "0.0.0.0:8000"
            data_dir = "contest_data"
            max_screen_size_kib = 8192
            enable_camera = true
            [auth]
            method = "cms"
            secret = "cms_secret"
        "#;
        let autodetect_config: Config = toml::from_str(autodetect_toml).unwrap();
        assert_eq!(autodetect_config.max_screen_size_kib, 8192);
        assert!(autodetect_config.enable_camera);
        match autodetect_config.auth {
            AuthConfig::CmsCookie { cookie_name, secret } => {
                assert_eq!(cookie_name, None);
                assert_eq!(secret, "cms_secret");
            }
            _ => panic!("Expected CmsCookie"),
        }
    }

    fn test_state(data_dir: PathBuf, enable_camera: bool) -> AppState {
        AppState {
            data_dir,
            auth: AuthConfig::Header { header_name: "X-OII-AUTH".into() },
            enable_camera,
        }
    }

    fn camera_req(user: &str, fp: &str, ts: &str, body: Vec<u8>) -> Request {
        Request::builder()
            .method("POST")
            .uri("/camera")
            .header("X-OII-USER", user)
            .header("X-OII-CLIENT-TS", ts)
            .header("X-OII-FP", fp)
            .header("Content-Type", "image/jpeg")
            .body(axum::body::Body::from(body))
            .unwrap()
    }

    #[tokio::test]
    async fn test_camera_endpoints() {
        let fp = "0123456789abcdef0123456789abcdef";
        let data_dir = std::env::temp_dir().join(format!("oii-check-cam-{}", unix_timestamp_seconds()));

        // Disabled -> 403
        let disabled = test_state(data_dir.clone(), false);
        assert_eq!(camera(State(disabled.clone()), camera_req("alice", fp, "1.5", vec![1])).await, Err(StatusCode::FORBIDDEN));
        assert_eq!(no_camera(State(disabled), CameraUser("alice".into()), ClientTs(2.0), Fingerprint(fp.into())).await, Err(StatusCode::FORBIDDEN));

        // Enabled -> writes file & tagged logs
        let enabled = test_state(data_dir.clone(), true);
        camera(State(enabled.clone()), camera_req("alice", fp, "1.5", vec![0xff, 0xd8])).await.unwrap();
        no_camera(State(enabled), CameraUser("alice".into()), ClientTs(2.5), Fingerprint(fp.into())).await.unwrap();

        assert_eq!(tokio::fs::read(data_dir.join("alice").join(fp).join("camera/1.5.jpg")).await.unwrap(), vec![0xff, 0xd8]);
        let logs: Vec<serde_json::Value> = tokio::fs::read_to_string(data_dir.join("alice/logs.json"))
            .await
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(logs.len(), 2);
        assert_eq!((&logs[0]["type"], &logs[0]["file"]), (&serde_json::json!("camera"), &serde_json::json!("camera/1.5.jpg")));
        assert_eq!((&logs[1]["type"], &logs[1]["file"]), (&serde_json::json!("camera"), &serde_json::Value::Null));
        let _ = tokio::fs::remove_dir_all(&data_dir).await;
    }

    #[tokio::test]
    async fn test_camera_user_validation() {
        let state = test_state(PathBuf::from("unused"), true);
        for bad in ["", " ", " alice", "alice ", ".", "..", "a/b", "a\\b", "a..b"] {
            let (mut parts, _) = Request::builder().header("X-OII-USER", bad).body(()).unwrap().into_parts();
            assert!(CameraUser::from_request_parts(&mut parts, &state).await.is_err(), "bad user '{bad}'");
        }
        let (mut parts, _) = Request::builder().header("X-OII-USER", "mario_rossi-01").body(()).unwrap().into_parts();
        assert_eq!(CameraUser::from_request_parts(&mut parts, &state).await.unwrap().0, "mario_rossi-01");
    }

    #[tokio::test]
    async fn test_client_ts_validation() {
        for bad in ["", "abc", "NaN", "nan", "inf", "-inf", "Infinity"] {
            let (mut parts, _) = Request::builder().header("X-OII-CLIENT-TS", bad).body(()).unwrap().into_parts();
            assert!(ClientTs::from_request_parts(&mut parts, &()).await.is_err(), "bad ts '{bad}'");
        }
        for (raw, expected) in [("0", 0.0), ("1798822001.5", 1798822001.5), ("-1.5", -1.5)] {
            let (mut parts, _) = Request::builder().header("X-OII-CLIENT-TS", raw).body(()).unwrap().into_parts();
            assert_eq!(ClientTs::from_request_parts(&mut parts, &()).await.unwrap().0, expected);
        }
    }
}
