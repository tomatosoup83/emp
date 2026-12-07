use axum::{
    body::Body,
    extract::{Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
    Router,
};
use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener as StdTcpListener},
    sync::Arc,
    time::Duration,
};
use tauri::{window::Color, AppHandle, WebviewUrl, WebviewWindowBuilder};
use tokio::net::TcpListener;
use url::{form_urlencoded, Url};

/// Deterministic loopback port so WKWebView localStorage (saved session, EQ,
/// ReplayGain, theme, volume) persists across desktop app launches.
const PREFERRED_PORT: u16 = 17420;

#[derive(Clone)]
struct ServerState {
    app: AppHandle,
    http: reqwest::Client,
    proxy_token: String,
}

fn content_type_for_path(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("").to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "application/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "wasm" => "application/wasm",
        "ttf" => "font/ttf",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

fn sanitize_asset_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim_start_matches('/');
    let rel = if trimmed.is_empty() {
        "index.html"
    } else {
        trimmed
    };

    if rel.contains("..") || rel.contains('\\') || rel.contains('\0') {
        return None;
    }

    let allowed = rel == "index.html"
        || rel.starts_with("css/")
        || rel.starts_with("js/")
        || rel.starts_with("fonts/");
    if !allowed {
        return None;
    }

    Some(rel.to_string())
}

fn read_asset(state: &ServerState, rel_path: &str) -> Option<Vec<u8>> {
    #[cfg(debug_assertions)]
    {
        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .map(|p| p.to_path_buf())?;
        let candidate = root.join(rel_path);
        if candidate.is_file() {
            return std::fs::read(candidate).ok();
        }
        // Fallback to asset_resolver if needed
        state
            .app
            .asset_resolver()
            .get(rel_path.to_string())
            .map(|a| a.bytes)
    }

    #[cfg(not(debug_assertions))]
    {
        state
            .app
            .asset_resolver()
            .get(rel_path.to_string())
            .map(|a| a.bytes)
    }
}

async fn serve_index(State(state): State<Arc<ServerState>>) -> Response {
    serve_static_inner(&state, "index.html")
}

async fn serve_static(
    State(state): State<Arc<ServerState>>,
    Path(path): Path<String>,
) -> Response {
    serve_static_inner(&state, &path)
}

fn serve_static_inner(state: &ServerState, raw_path: &str) -> Response {
    let Some(rel_path) = sanitize_asset_path(raw_path) else {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    };

    let Some(bytes) = read_asset(state, &rel_path) else {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    };

    let mime = content_type_for_path(&rel_path);
    let cache_control = if rel_path.starts_with("js/vendor/") || rel_path.starts_with("fonts/") {
        "public, max-age=86400"
    } else {
        "no-store"
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, cache_control)
        .body(Body::from(bytes))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn build_upstream_request(
    state: &ServerState,
    endpoint: &str,
    uri: &Uri,
    req_headers: &HeaderMap,
) -> Result<reqwest::RequestBuilder, Response> {
    if endpoint.is_empty()
        || endpoint.contains("..")
        || endpoint.contains('\\')
        || endpoint.contains('@')
        || endpoint.starts_with('/')
    {
        return Err((StatusCode::BAD_REQUEST, "Invalid OpenSubsonic endpoint").into_response());
    }

    let query = uri.query().unwrap_or("");
    let mut token: Option<String> = None;
    let mut base_url: Option<String> = None;
    let mut forwarded = form_urlencoded::Serializer::new(String::new());

    for (k, v) in form_urlencoded::parse(query.as_bytes()) {
        match k.as_ref() {
            "_emp_tok" => token = Some(v.into_owned()),
            "_emp_base" => base_url = Some(v.into_owned()),
            _ => {
                forwarded.append_pair(&k, &v);
            }
        }
    }

    if token.as_deref() != Some(state.proxy_token.as_str()) {
        return Err((StatusCode::FORBIDDEN, "Invalid desktop proxy token").into_response());
    }

    let Some(raw_base) = base_url else {
        return Err((StatusCode::BAD_REQUEST, "Missing server URL").into_response());
    };

    let Ok(mut target) = Url::parse(raw_base.trim()) else {
        return Err((StatusCode::BAD_REQUEST, "Invalid server URL").into_response());
    };

    if !matches!(target.scheme(), "http" | "https") || target.host_str().is_none() {
        return Err(
            (StatusCode::BAD_REQUEST, "Server URL must use http:// or https://").into_response(),
        );
    }

    let base_path = target.path().trim_end_matches('/');
    target.set_path(&format!("{base_path}/rest/{endpoint}"));
    let qs = forwarded.finish();
    target.set_query(if qs.is_empty() { None } else { Some(&qs) });

    let mut upstream_req = state.http.get(target);
    for hdr_name in [
        header::RANGE,
        header::IF_NONE_MATCH,
        header::IF_MODIFIED_SINCE,
        header::ACCEPT,
    ] {
        if let Some(val) = req_headers.get(&hdr_name) {
            if let Ok(s) = val.to_str() {
                upstream_req = upstream_req.header(hdr_name.as_str(), s);
            }
        }
    }

    Ok(upstream_req)
}

fn format_reqwest_error(err: &reqwest::Error) -> String {
    let mut parts = vec![err.to_string()];
    let mut current: Option<&dyn std::error::Error> = std::error::Error::source(err);
    while let Some(src) = current {
        parts.push(src.to_string());
        current = src.source();
    }
    let full = parts.join(": ");
    if full.contains("os error 65") || full.contains("os error 1") || full.contains("No route to host") {
        format!(
            "Could not reach Navidrome server ({full}). On macOS, allow Local Network access for emp in System Settings → Privacy & Security → Local Network."
        )
    } else {
        format!("Could not reach Navidrome server: {full}")
    }
}

async fn proxy_subsonic(
    State(state): State<Arc<ServerState>>,
    Path(endpoint): Path<String>,
    uri: Uri,
    req_headers: HeaderMap,
) -> Response {
    let upstream_req = match build_upstream_request(&state, &endpoint, &uri, &req_headers) {
        Ok(req) => req,
        Err(resp) => return resp,
    };

    let upstream = match upstream_req.send().await {
        Ok(resp) => resp,
        Err(err) => {
            return (StatusCode::BAD_GATEWAY, format_reqwest_error(&err)).into_response();
        }
    };

    let status = StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut builder = Response::builder().status(status);

    let pass_headers = [
        "content-type",
        "content-length",
        "accept-ranges",
        "content-range",
        "etag",
        "last-modified",
        "cache-control",
    ];
    let mut saw_cache_control = false;
    for name in pass_headers {
        if let Some(val) = upstream.headers().get(name) {
            if let Ok(hv) = HeaderValue::from_bytes(val.as_bytes()) {
                if name == "cache-control" {
                    saw_cache_control = true;
                }
                builder = builder.header(name, hv);
            }
        }
    }
    if !saw_cache_control && endpoint != "getCoverArt" {
        builder = builder.header(header::CACHE_CONTROL, "no-store");
    }

    builder
        .body(Body::from_stream(upstream.bytes_stream()))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn bind_loopback_listener() -> std::io::Result<StdTcpListener> {
    let preferred = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), PREFERRED_PORT);
    match StdTcpListener::bind(preferred) {
        Ok(listener) => Ok(listener),
        Err(_) => {
            let fallback = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), 0);
            StdTcpListener::bind(fallback)
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let std_listener = bind_loopback_listener()?;
            std_listener.set_nonblocking(true)?;
            let addr = std_listener.local_addr()?;

            let proxy_token = uuid::Uuid::new_v4().to_string();
            let http = reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(12))
                .pool_idle_timeout(Duration::from_secs(60))
                .user_agent(concat!("emp-desktop/", env!("CARGO_PKG_VERSION")))
                .build()?;

            let state = Arc::new(ServerState {
                app: app.handle().clone(),
                http,
                proxy_token: proxy_token.clone(),
            });

            let router = Router::new()
                .route("/", get(serve_index))
                .route("/__emp_proxy/rest/{*endpoint}", get(proxy_subsonic))
                .route("/{*path}", get(serve_static))
                .with_state(state);

            tauri::async_runtime::spawn(async move {
                match TcpListener::from_std(std_listener) {
                    Ok(listener) => {
                        if let Err(err) = axum::serve(listener, router).await {
                            eprintln!("emp local server error: {err}");
                        }
                    }
                    Err(err) => {
                        eprintln!("emp listener conversion error: {err}");
                    }
                }
            });

            let app_url: Url = format!("http://127.0.0.1:{}/", addr.port()).parse()?;
            let init_script = format!(
                "window.__EMP_DESKTOP__ = Object.freeze({{ platform: 'macos', proxyBase: '/__emp_proxy', token: {} }});",
                serde_json::to_string(&proxy_token)?
            );

            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(app_url))
                .title("emp")
                .inner_size(1120.0, 760.0)
                .min_inner_size(680.0, 520.0)
                .background_color(Color(0x10, 0x0c, 0x19, 0xff))
                .initialization_script(&init_script)
                .build()?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running emp desktop");
}
