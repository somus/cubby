//! Interop run for the Cubby conformance harness: drives a running Cubby server through
//! Stalwart's `jmap-client` library, over HTTP and over RFC 8887 WebSocket, and prints one JSON
//! line per named check on stdout: `{"id": "...", "status": "pass" | "fail" | "skip", "error": "..."}`.
//! Lines with only a `note` are information for the harness log.
//!
//! Configuration comes from the environment (never from arguments, which other users can see):
//!
//! - `CUBBY_INTEROP_SESSION_URL`: the Session URL, `<origin>/.well-known/jmap`.
//! - `CUBBY_INTEROP_AUTH`: `basic` or `bearer`.
//! - `CUBBY_INTEROP_USERNAME`: the User's Address (Basic user name; the expected Identity).
//! - `CUBBY_INTEROP_PASSWORD`: an app password (the Basic password or the Bearer token).
//! - `CUBBY_INTEROP_CA_FILE`: PEM file of the CA that signed the server certificate.
//!
//! Checks the library cannot express (malformed frames, a clean close, the ws ticket) use a raw
//! WebSocket that trusts only that CA; their ids start with `ws/raw-`.

use std::{
    collections::HashSet,
    error::Error as StdError,
    future::Future,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use futures_util::{SinkExt, StreamExt};
use jmap_client::{
    client::{Client, Credentials},
    client_ws::WebSocketMessage,
    core::{
        request::Request,
        response::{EmailSetResponse, MailboxSetResponse},
        set::SetObject,
    },
    email::{import::EmailImportResponse, query::Filter, Email, Property as EmailProperty},
    mailbox::{query::Filter as MailboxFilter, Role},
    DataType, PushObject,
};
use rustls_pki_types::{pem::PemObject, CertificateDer};
use serde_json::{json, Value};
use tokio::{net::TcpStream, sync::mpsc};
use tokio_tungstenite::{
    tungstenite::{
        client::IntoClientRequest,
        protocol::{frame::coding::CloseCode, CloseFrame},
        Message,
    },
    Connector, MaybeTlsStream, WebSocketStream,
};

/// Every check, in run order. A check that cannot run because an earlier one failed is reported
/// as skipped, so the harness always sees the full list.
const CHECKS: &[&str] = &[
    "session/connect",
    "http/helper-default-using",
    "http/request-error-problem",
    "http/mailbox-get",
    "http/email-import",
    "http/email-query-get",
    "http/email-set-keywords",
    "http/email-set-move",
    "http/email-changes",
    "http/email-destroy",
    "http/identity-get",
    "blob/upload-download",
    "ws/connect",
    "ws/request-response",
    "ws/push-enable-initial-state",
    "ws/push-statechange",
    "ws/push-disable",
    "ws/push-all-types",
    "ws/raw-bad-json",
    "ws/raw-not-request",
    "ws/raw-close-clean",
    "ws/raw-ticket",
];

const SESSION_PATH: &str = "/.well-known/jmap";
const CHECK_TIMEOUT: Duration = Duration::from_secs(45);
const PUSH_TIMEOUT: Duration = Duration::from_secs(15);
const INITIAL_STATE_TIMEOUT: Duration = Duration::from_secs(5);
const QUIET_PERIOD: Duration = Duration::from_secs(3);
const CLIENT_TIMEOUT: Duration = Duration::from_secs(20);
const MAIL: &str = "urn:ietf:params:jmap:mail";

type CheckResult<T> = Result<T, String>;
type Inbox = mpsc::UnboundedReceiver<CheckResult<WebSocketMessage>>;
type RawSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct Config {
    session_url: String,
    /// The Session URL without `/.well-known/jmap`: `ClientBuilder::connect` appends that path
    /// itself and accepts no other Session URL.
    base_url: String,
    bearer: bool,
    username: String,
    password: String,
    ca_pem: Vec<u8>,
    ca_file: String,
}

impl Config {
    fn from_env() -> CheckResult<Self> {
        let var = |name: &str| std::env::var(name).map_err(|_| format!("{name} is not set"));
        let session_url = var("CUBBY_INTEROP_SESSION_URL")?;
        let base_url = session_url
            .strip_suffix(SESSION_PATH)
            .ok_or_else(|| format!("the Session URL must end in {SESSION_PATH}"))?
            .to_string();
        let bearer = match var("CUBBY_INTEROP_AUTH")?.as_str() {
            "basic" => false,
            "bearer" => true,
            other => {
                return Err(format!(
                    "CUBBY_INTEROP_AUTH must be basic or bearer, not {other}"
                ))
            }
        };
        let ca_file = var("CUBBY_INTEROP_CA_FILE")?;
        let ca_pem = std::fs::read(&ca_file).map_err(|e| format!("{ca_file}: {e}"))?;
        Ok(Self {
            session_url,
            base_url,
            bearer,
            username: var("CUBBY_INTEROP_USERNAME")?,
            password: var("CUBBY_INTEROP_PASSWORD")?,
            ca_pem,
            ca_file,
        })
    }

    fn credentials(&self) -> Credentials {
        if self.bearer {
            Credentials::bearer(self.password.clone())
        } else {
            Credentials::basic(&self.username, &self.password)
        }
    }

    /// The `Authorization` value jmap-client sends, for the raw socket and the pinned client.
    fn authorization(&self) -> String {
        match self.credentials() {
            Credentials::Basic(value) => format!("Basic {value}"),
            Credentials::Bearer(value) => format!("Bearer {value}"),
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Reporting

fn emit(line: &Value) {
    println!("{line}");
}

fn note(text: &str) {
    emit(&json!({ "note": text }));
}

struct Reporter {
    reported: HashSet<&'static str>,
    first_failure: Option<&'static str>,
}

impl Reporter {
    fn new() -> Self {
        Self {
            reported: HashSet::new(),
            first_failure: None,
        }
    }

    fn report(&mut self, id: &'static str, outcome: &CheckResult<()>) {
        debug_assert!(CHECKS.contains(&id), "unknown check {id}");
        self.reported.insert(id);
        match outcome {
            Ok(()) => emit(&json!({ "id": id, "status": "pass" })),
            Err(error) => {
                self.first_failure.get_or_insert(id);
                emit(&json!({ "id": id, "status": "fail", "error": error }));
            }
        }
    }

    fn skip(&mut self, id: &'static str, reason: &str) {
        self.reported.insert(id);
        emit(&json!({ "id": id, "status": "skip", "error": reason }));
    }

    /// Runs one check under the per-check timeout and reports it; returns its value on a pass.
    async fn check<T>(
        &mut self,
        id: &'static str,
        body: impl Future<Output = CheckResult<T>>,
    ) -> Option<T> {
        let outcome = tokio::time::timeout(CHECK_TIMEOUT, body)
            .await
            .unwrap_or_else(|_| Err(format!("timed out after {} s", CHECK_TIMEOUT.as_secs())));
        match outcome {
            Ok(value) => {
                self.report(id, &Ok(()));
                Some(value)
            }
            Err(error) => {
                self.report(id, &Err(error));
                None
            }
        }
    }

    /// Reports every check not run yet as skipped behind the first failure.
    fn finish(&mut self) {
        let reason = format!(
            "not run: an earlier check it depends on failed ({})",
            self.first_failure.unwrap_or("unknown")
        );
        for id in CHECKS {
            if !self.reported.contains(id) {
                self.skip(id, &reason);
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Errors

fn describe(error: &(dyn StdError + 'static)) -> String {
    let mut text = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        text.push_str(": ");
        text.push_str(&cause.to_string());
        source = cause.source();
    }
    text
}

/// jmap-client's `Display` drops the transport error's causes (the TLS reason, for example).
fn lib_error(error: jmap_client::Error) -> String {
    match &error {
        jmap_client::Error::Transport(inner) => format!("Transport error: {}", describe(inner)),
        jmap_client::Error::WebSocket(inner) => format!("WebSocket error: {}", describe(inner)),
        _ => error.to_string(),
    }
}

fn ensure(condition: bool, message: impl FnOnce() -> String) -> CheckResult<()> {
    if condition {
        Ok(())
    } else {
        Err(message())
    }
}

fn nonce() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    format!("{}{:09}", now.as_secs(), now.subsec_nanos())
}

// ---------------------------------------------------------------------------------------------
// TLS: jmap-client has no option for an extra root certificate.

fn ca_roots(config: &Config) -> CheckResult<Vec<CertificateDer<'static>>> {
    let roots = CertificateDer::pem_slice_iter(&config.ca_pem)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("{}: {e}", config.ca_file))?;
    ensure(!roots.is_empty(), || {
        format!("{} holds no certificate", config.ca_file)
    })?;
    Ok(roots)
}

/// rustls trusting only the harness CA, for the raw WebSocket.
fn rustls_config(config: &Config) -> CheckResult<Arc<rustls::ClientConfig>> {
    let mut store = rustls::RootCertStore::empty();
    for root in ca_roots(config)? {
        store
            .add(root)
            .map_err(|e| format!("CA certificate: {e}"))?;
    }
    let tls = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|e| e.to_string())?
    .with_root_certificates(store)
    .with_no_client_auth();
    Ok(Arc::new(tls))
}

/// A reqwest client trusting only the harness CA.
fn pinned_http(config: &Config) -> CheckResult<reqwest::Client> {
    let certificate = reqwest::Certificate::from_pem(&config.ca_pem)
        .map_err(|e| format!("CA certificate: {}", describe(&e)))?;
    reqwest::Client::builder()
        .tls_certs_only([certificate])
        .timeout(CLIENT_TIMEOUT)
        .build()
        .map_err(|e| describe(&e))
}

async fn connect_client(
    config: &Config,
    accept_invalid_certs: bool,
) -> jmap_client::Result<Client> {
    Client::new()
        .credentials(config.credentials())
        .accept_invalid_certs(accept_invalid_certs)
        .timeout(CLIENT_TIMEOUT)
        .connect(&config.base_url)
        .await
}

/// Connects jmap-client. `SSL_CERT_FILE` (set in `main`) makes its WebSocket (rustls-native-certs)
/// trust the harness CA everywhere, and its HTTP client (reqwest with rustls-platform-verifier) on
/// Linux. Where the platform verifier ignores it (macOS, Windows), the server certificate is first
/// verified against the harness CA alone by a separate client, and only then is the library's own
/// `accept_invalid_certs` used, which covers HTTP and the WebSocket alike.
async fn connect(config: &Config) -> CheckResult<Client> {
    let pinned = pinned_http(config)?;
    let response = pinned
        .get(&config.session_url)
        .header("authorization", config.authorization())
        .send()
        .await
        .map_err(|e| {
            format!(
                "Session over a connection trusting only the harness CA: {}",
                describe(&e)
            )
        })?;
    ensure(response.status().is_success(), || {
        format!(
            "Session over a connection trusting only the harness CA: HTTP {}",
            response.status()
        )
    })?;
    match connect_client(config, false).await {
        Ok(client) => Ok(client),
        Err(jmap_client::Error::Transport(error)) => {
            note(&format!(
                "jmap-client could not verify the harness CA through SSL_CERT_FILE on this platform ({}); \
                 the certificate was verified by a pinned connection, so the library's accept_invalid_certs is used",
                describe(&error)
            ));
            connect_client(config, true).await.map_err(lib_error)
        }
        Err(error) => Err(lib_error(error)),
    }
}

// ---------------------------------------------------------------------------------------------
// The checks

fn mail_account(client: &Client) -> Option<String> {
    client
        .session()
        .primary_accounts()
        .find(|(capability, _)| capability.as_str() == MAIL)
        .map(|(_, id)| id.clone())
}

async fn check_session(config: &Config) -> CheckResult<Client> {
    let mut client = connect(config).await?;
    let session = client.session();
    let account = mail_account(&client).ok_or("the Session has no primary mail Account")?;
    let ws = session
        .websocket_capabilities()
        .ok_or("the Session does not advertise urn:ietf:params:jmap:websocket")?;
    ensure(ws.url().starts_with("wss://"), || {
        format!("WebSocket url {} is not wss", ws.url())
    })?;
    ensure(ws.supports_push(), || {
        "WebSocket supportsPush is false".into()
    })?;
    drop(session);
    client.set_default_account_id(account);
    Ok(client)
}

/// A request whose `using` lists only capabilities the Session advertises. jmap-client's
/// `Client::build` (and every convenience helper built on it) always sends eleven capabilities,
/// which RFC 8620 section 3.6.1 tells a server that lacks one to refuse with `unknownCapability`;
/// Cubby advertises them all now, so trimming is only a guard. The field is public, so a client
/// can trim it.
fn build(client: &Client) -> Request<'_> {
    let mut request = client.build();
    let session = client.session();
    request
        .using
        .retain(|uri| session.has_capability(uri.as_ref()));
    request
}

/// A library helper exactly as shipped, with its full `using` list.
async fn check_helper_default_using(client: &Client) -> CheckResult<()> {
    client
        .mailbox_query(None::<MailboxFilter>, None::<Vec<_>>)
        .await
        .map(|_| ())
        .map_err(|e| {
            format!(
                "Mailbox/query through Client::mailbox_query: {}",
                lib_error(e)
            )
        })
}

/// A capability the Session does not advertise must come back as an RFC 7807 problem
/// (`application/problem+json`, RFC 8620 section 3.6.1). The server advertises every capability
/// jmap-client's `URI` names, so the request is sent raw, naming a made-up capability URI.
async fn check_request_error_problem(client: &Client, config: &Config) -> CheckResult<()> {
    let response = pinned_http(config)?
        .post(client.session().api_url())
        .header("authorization", config.authorization())
        .header("content-type", "application/json")
        .body(
            json!({
                "using": ["urn:ietf:params:jmap:core", "urn:example:not-a-capability"],
                "methodCalls": [["Core/echo", {}, "0"]],
            })
            .to_string(),
        )
        .send()
        .await
        .map_err(|e| describe(&e))?;
    let status = response.status();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let text = response.text().await.map_err(|e| describe(&e))?;
    let body: Value = serde_json::from_str(&text).unwrap_or(Value::String(text));
    ensure(
        status.as_u16() == 400
            && content_type.starts_with("application/problem+json")
            && body["type"] == "urn:ietf:params:jmap:error:unknownCapability",
        || {
            format!(
                "expected a 400 application/problem+json unknownCapability problem, got HTTP {status} {content_type} {body}"
            )
        },
    )
}

/// The Inbox. Cubby keeps no All Mail Mailbox (ADR 0011,
/// docs/adr/0011-no-stored-all-mail-mailbox.md), so an Email filed in one Mailbox has that
/// Mailbox alone in `mailboxIds`.
struct Mailboxes {
    inbox: String,
}

fn sorted(ids: Vec<&str>) -> Vec<String> {
    let mut ids: Vec<String> = ids.into_iter().map(String::from).collect();
    ids.sort();
    ids
}

async fn check_mailboxes(client: &Client) -> CheckResult<Mailboxes> {
    let mut request = build(client);
    request.get_mailbox();
    let mut response = request.send_get_mailbox().await.map_err(lib_error)?;
    let list = response.take_list();
    ensure(!list.is_empty(), || {
        "Mailbox/get returned no Mailboxes".into()
    })?;
    let with_role = |role: Role| {
        list.iter()
            .find(|mailbox| mailbox.role() == role)
            .and_then(|mailbox| mailbox.id().map(String::from))
    };
    // jmap-client's `Role` has no `all`, so a Mailbox with that role would read as `Role::Other`.
    ensure(with_role(Role::Other("all".into())).is_none(), || {
        "a Mailbox has the role all; Cubby keeps no All Mail Mailbox".into()
    })?;
    Ok(Mailboxes {
        inbox: with_role(Role::Inbox).ok_or("no Mailbox has the inbox role")?,
    })
}

fn message(subject: &str, id: &str, from: &str) -> Vec<u8> {
    format!(
        "From: Interop <{from}>\r\nTo: {from}\r\nSubject: {subject}\r\nMessage-ID: <{id}@interop.test>\r\n\
         Date: Tue, 13 Oct 2026 10:00:00 +0000\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n\
         Imported through jmap-client.\r\n"
    )
    .into_bytes()
}

struct Imported {
    id: String,
    subject: String,
}

/// Uploads the message and imports it into the Inbox, as `Client::email_import` does.
async fn check_import(client: &Client, config: &Config, inbox: &str) -> CheckResult<Imported> {
    let tag = nonce();
    let subject = format!("jmap-client interop {tag}");
    let blob = client
        .upload(
            None,
            message(&subject, &tag, &config.username),
            Some("message/rfc822"),
        )
        .await
        .map_err(|e| format!("upload: {}", lib_error(e)))?
        .take_blob_id();
    let mut request = build(client);
    let create_id = request
        .import_email()
        .email(blob)
        .mailbox_ids([inbox])
        .create_id();
    let email = request
        .send_single::<EmailImportResponse>()
        .await
        .map_err(lib_error)?
        .created(&create_id)
        .map_err(lib_error)?;
    let id = email.id().ok_or("Email/import returned no id")?.to_string();
    Ok(Imported { id, subject })
}

/// Email/query in the Inbox, then Email/get; returns the Email state for Email/changes.
async fn check_query_get(
    client: &Client,
    mailboxes: &Mailboxes,
    imported: &Imported,
) -> CheckResult<String> {
    let inbox = mailboxes.inbox.as_str();
    let mut request = build(client);
    request.query_email().filter(Filter::in_mailbox(inbox));
    let query = request.send_query_email().await.map_err(lib_error)?;
    ensure(query.ids().contains(&imported.id), || {
        format!(
            "Email/query inMailbox did not return {} (got {:?})",
            imported.id,
            query.ids()
        )
    })?;
    let mut request = build(client);
    request.get_email().ids([imported.id.as_str()]).properties([
        EmailProperty::Id,
        EmailProperty::Subject,
        EmailProperty::MailboxIds,
    ]);
    let mut response = request.send_get_email().await.map_err(lib_error)?;
    let state = response.state().to_string();
    let email = response
        .take_list()
        .pop()
        .ok_or("Email/get returned no Email")?;
    ensure(email.subject() == Some(imported.subject.as_str()), || {
        format!(
            "subject {:?}, expected {:?}",
            email.subject(),
            imported.subject
        )
    })?;
    let expected = vec![inbox.to_string()];
    ensure(sorted(email.mailbox_ids()) == expected, || {
        format!(
            "mailboxIds {:?}, expected {expected:?}",
            email.mailbox_ids()
        )
    })?;
    Ok(state)
}

async fn fetch_email(client: &Client, id: &str) -> CheckResult<Option<Email>> {
    let mut request = build(client);
    request.get_email().ids([id]).properties([
        EmailProperty::Id,
        EmailProperty::Keywords,
        EmailProperty::MailboxIds,
    ]);
    let mut response = request.send_get_email().await.map_err(lib_error)?;
    Ok(response.take_list().pop())
}

async fn found_email(client: &Client, id: &str) -> CheckResult<Email> {
    fetch_email(client, id)
        .await?
        .ok_or_else(|| format!("Email/get did not find {id}"))
}

async fn update_email(request: Request<'_>, id: &str) -> CheckResult<()> {
    request
        .send_single::<EmailSetResponse>()
        .await
        .map_err(lib_error)?
        .updated(id)
        .map(|_| ())
        .map_err(lib_error)
}

async fn check_keywords(client: &Client, id: &str) -> CheckResult<()> {
    let mut request = build(client);
    request
        .set_email()
        .update(id)
        .keyword("$flagged", true)
        .keyword("$seen", true);
    update_email(request, id).await?;
    let email = found_email(client, id).await?;
    let keywords = email.keywords();
    ensure(
        keywords.contains(&"$flagged") && keywords.contains(&"$seen"),
        || format!("keywords after Email/set: {keywords:?}"),
    )
}

async fn create_mailbox(client: &Client, prefix: &str) -> CheckResult<String> {
    let mut request = build(client);
    let create_id = request
        .set_mailbox()
        .create()
        .name(format!("{prefix} {}", nonce()))
        .create_id()
        .ok_or("no creation id")?;
    let mailbox = request
        .send_single::<MailboxSetResponse>()
        .await
        .map_err(|e| format!("Mailbox/set create: {}", lib_error(e)))?
        .created(&create_id)
        .map_err(|e| format!("Mailbox/set create: {}", lib_error(e)))?;
    mailbox
        .id()
        .map(String::from)
        .ok_or_else(|| "Mailbox/set create returned no id".into())
}

async fn check_move(client: &Client, id: &str) -> CheckResult<()> {
    let target = create_mailbox(client, "Interop").await?;
    let mut request = build(client);
    request
        .set_email()
        .update(id)
        .mailbox_ids([target.as_str()]);
    update_email(request, id).await?;
    let email = found_email(client, id).await?;
    let expected = vec![target];
    ensure(sorted(email.mailbox_ids()) == expected, || {
        format!(
            "mailboxIds after the move: {:?}, expected {expected:?}",
            email.mailbox_ids()
        )
    })
}

async fn check_changes(client: &Client, id: &str, since: &str) -> CheckResult<()> {
    let mut request = build(client);
    request.changes_email(since);
    let changes = request.send_changes_email().await.map_err(lib_error)?;
    ensure(
        changes.updated().iter().any(|updated| updated == id),
        || {
            format!(
                "Email/changes since {since}: created {:?}, updated {:?}, destroyed {:?}; expected {id} updated",
                changes.created(),
                changes.updated(),
                changes.destroyed()
            )
        },
    )?;
    ensure(changes.new_state() != since, || {
        "newState equals sinceState".into()
    })
}

async fn check_destroy(client: &Client, id: &str) -> CheckResult<()> {
    let mut request = build(client);
    request.set_email().destroy([id]);
    request
        .send_single::<EmailSetResponse>()
        .await
        .map_err(lib_error)?
        .destroyed(id)
        .map_err(lib_error)?;
    let after = fetch_email(client, id).await?;
    ensure(after.is_none(), || {
        format!("Email/get still finds {id} after destroy")
    })
}

async fn check_identity(client: &Client, config: &Config) -> CheckResult<()> {
    let mut request = build(client);
    request.get_identity();
    let mut response = request.send_get_identity().await.map_err(lib_error)?;
    let list = response.take_list();
    ensure(
        list.iter()
            .any(|identity| identity.email() == Some(config.username.as_str())),
        || {
            format!(
                "no Identity for {} (got {:?})",
                config.username,
                list.iter()
                    .map(|identity| identity.email())
                    .collect::<Vec<_>>()
            )
        },
    )
}

async fn check_blob(client: &Client) -> CheckResult<()> {
    let body = format!("jmap-client blob {}\n", nonce()).into_bytes();
    let mut uploaded = client
        .upload(None, body.clone(), Some("text/plain"))
        .await
        .map_err(lib_error)?;
    ensure(uploaded.size() == body.len(), || {
        format!("upload size {}, sent {}", uploaded.size(), body.len())
    })?;
    let blob = uploaded.take_blob_id();
    let downloaded = client.download(&blob).await.map_err(lib_error)?;
    ensure(downloaded == body, || {
        format!(
            "downloaded {} bytes that differ from the {} uploaded",
            downloaded.len(),
            body.len()
        )
    })
}

// --- WebSocket through jmap-client

async fn check_ws_connect(client: &Client) -> CheckResult<Inbox> {
    let mut stream = client.connect_ws().await.map_err(lib_error)?;
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        while let Some(message) = stream.next().await {
            if tx.send(message.map_err(lib_error)).is_err() {
                break;
            }
        }
        let _ = tx.send(Err("the WebSocket closed".into()));
    });
    Ok(rx)
}

/// The next message, or `None` when nothing arrives within `within`.
async fn receive(inbox: &mut Inbox, within: Duration) -> Option<CheckResult<WebSocketMessage>> {
    match tokio::time::timeout(within, inbox.recv()).await {
        Ok(Some(message)) => Some(message),
        Ok(None) => Some(Err("the WebSocket reader stopped".into())),
        Err(_) => None,
    }
}

fn describe_message(message: &WebSocketMessage) -> String {
    match message {
        WebSocketMessage::Response(response) => {
            format!("Response {:?}", response.request_id())
        }
        WebSocketMessage::PushNotification(push) => format!("{push:?}"),
    }
}

/// Sends Mailbox/get over the socket and waits for its Response; push frames in between are
/// returned so a caller can inspect them.
async fn ws_round_trip(client: &Client, inbox: &mut Inbox) -> CheckResult<Vec<PushObject>> {
    let mut request = build(client);
    request.get_mailbox();
    let request_id = request.send_ws().await.map_err(lib_error)?;
    let mut pushes = Vec::new();
    loop {
        match receive(inbox, PUSH_TIMEOUT).await {
            None => {
                return Err(format!(
                    "no Response to request {request_id} within {} s",
                    PUSH_TIMEOUT.as_secs()
                ))
            }
            Some(Err(error)) => return Err(error),
            Some(Ok(WebSocketMessage::PushNotification(push))) => pushes.push(push),
            Some(Ok(WebSocketMessage::Response(mut response))) => {
                ensure(response.request_id() == Some(request_id.as_str()), || {
                    format!(
                        "Response requestId {:?}, expected {request_id}",
                        response.request_id()
                    )
                })?;
                let mailboxes = response
                    .pop_method_response()
                    .ok_or("the Response has no method responses")?
                    .unwrap_get_mailbox()
                    .map_err(lib_error)?;
                ensure(!mailboxes.list().is_empty(), || {
                    "Mailbox/get over the socket returned no Mailboxes".into()
                })?;
                return Ok(pushes);
            }
        }
    }
}

fn state_of(push: &PushObject, account: &str, kind: &DataType) -> Option<String> {
    match push {
        PushObject::StateChange { changed } => changed.get(account)?.get(kind).cloned(),
        PushObject::Group { entries } => entries
            .iter()
            .find_map(|entry| state_of(entry, account, kind)),
        _ => None,
    }
}

/// Enables push for Mailbox, Email and Thread; Cubby answers with the full current state.
/// Returns the Mailbox state it reported, if any.
async fn check_push_initial(
    client: &Client,
    inbox: &mut Inbox,
    account: &str,
) -> CheckResult<Option<String>> {
    client
        .enable_push_ws(
            Some([DataType::Mailbox, DataType::Email, DataType::Thread]),
            None::<String>,
        )
        .await
        .map_err(lib_error)?;
    match receive(inbox, INITIAL_STATE_TIMEOUT).await {
        None => Err(format!(
            "no StateChange within {} s of WebSocketPushEnable",
            INITIAL_STATE_TIMEOUT.as_secs()
        )),
        Some(Err(error)) => Err(error),
        Some(Ok(WebSocketMessage::PushNotification(push))) => {
            let state = state_of(&push, account, &DataType::Mailbox);
            ensure(state.is_some(), || {
                format!("the initial StateChange has no Mailbox state: {push:?}")
            })?;
            Ok(state)
        }
        Some(Ok(other)) => Err(format!(
            "expected a StateChange, got {}",
            describe_message(&other)
        )),
    }
}

async fn check_push_statechange(
    client: &Client,
    inbox: &mut Inbox,
    account: &str,
    before: Option<String>,
) -> CheckResult<()> {
    create_mailbox(client, "Push").await?;
    let deadline = tokio::time::Instant::now() + PUSH_TIMEOUT;
    loop {
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        match receive(inbox, left).await {
            None => {
                return Err(format!(
                    "no StateChange with a new Mailbox state within {} s of Mailbox/set",
                    PUSH_TIMEOUT.as_secs()
                ))
            }
            Some(Err(error)) => return Err(error),
            Some(Ok(WebSocketMessage::PushNotification(push))) => {
                if let Some(state) = state_of(&push, account, &DataType::Mailbox) {
                    if before.as_deref() != Some(state.as_str()) {
                        return Ok(());
                    }
                }
            }
            Some(Ok(other)) => return Err(format!("unexpected {}", describe_message(&other))),
        }
    }
}

async fn check_push_disable(client: &Client, inbox: &mut Inbox) -> CheckResult<()> {
    client.disable_push_ws().await.map_err(lib_error)?;
    // The Response orders the disable before the change below; pushes ahead of it may race it.
    ws_round_trip(client, inbox).await?;
    create_mailbox(client, "Push").await?;
    match receive(inbox, QUIET_PERIOD).await {
        None => Ok(()),
        Some(Err(error)) => Err(error),
        Some(Ok(message)) => Err(format!(
            "received {} after WebSocketPushDisable",
            describe_message(&message)
        )),
    }
}

/// `dataTypes: null`: Cubby pushes only the RFC-defined types, which jmap-client can parse.
async fn check_push_all_types(
    client: &Client,
    inbox: &mut Inbox,
    config: &Config,
    ws_url: &str,
) -> CheckResult<()> {
    client
        .enable_push_ws(None::<Vec<DataType>>, None::<String>)
        .await
        .map_err(lib_error)?;
    let outcome = match receive(inbox, PUSH_TIMEOUT).await {
        None => Err(format!(
            "no StateChange within {} s",
            PUSH_TIMEOUT.as_secs()
        )),
        Some(Err(error)) => {
            let unknown = unknown_push_types(config, ws_url)
                .await
                .unwrap_or_else(|e| format!("(could not list them: {e})"));
            Err(format!(
                "jmap-client could not read the StateChange: {error}; type names it does not know: {unknown}"
            ))
        }
        Some(Ok(WebSocketMessage::PushNotification(_))) => Ok(()),
        Some(Ok(other)) => Err(format!(
            "expected a StateChange, got {}",
            describe_message(&other)
        )),
    };
    let _ = client.disable_push_ws().await;
    outcome
}

// --- Raw RFC 8887 frames (jmap-client sends only well-formed Requests and has no close)

/// The StateChange type names Cubby sends for `dataTypes: null` that `DataType` cannot parse.
async fn unknown_push_types(config: &Config, ws_url: &str) -> CheckResult<String> {
    let mut socket = raw_socket(config, ws_url, true).await?;
    let enable = json!({ "@type": "WebSocketPushEnable", "dataTypes": null });
    socket
        .send(Message::text(enable.to_string()))
        .await
        .map_err(|e| describe(&e))?;
    let frame = raw_next_json(&mut socket).await?;
    let _ = socket.close(None).await;
    let mut unknown: Vec<String> = frame["changed"]
        .as_object()
        .into_iter()
        .flat_map(|accounts| accounts.values())
        .filter_map(Value::as_object)
        .flat_map(|types| types.keys())
        .filter(|name| serde_json::from_value::<DataType>(Value::String((*name).clone())).is_err())
        .cloned()
        .collect();
    unknown.sort();
    unknown.dedup();
    Ok(format!("{unknown:?}"))
}

async fn raw_socket(config: &Config, url: &str, authorize: bool) -> CheckResult<RawSocket> {
    let mut request = url.into_client_request().map_err(|e| describe(&e))?;
    let headers = request.headers_mut();
    headers.insert(
        "sec-websocket-protocol",
        "jmap".parse().map_err(|_| "header")?,
    );
    if authorize {
        headers.insert(
            "authorization",
            config
                .authorization()
                .parse()
                .map_err(|_| "authorization header")?,
        );
    }
    let connector = Connector::Rustls(rustls_config(config)?);
    let (socket, response) =
        tokio_tungstenite::connect_async_tls_with_config(request, None, false, Some(connector))
            .await
            .map_err(|e| format!("upgrade: {}", describe(&e)))?;
    let protocol = response
        .headers()
        .get("sec-websocket-protocol")
        .and_then(|value| value.to_str().ok());
    ensure(protocol == Some("jmap"), || {
        format!("Sec-WebSocket-Protocol {protocol:?}, expected jmap")
    })?;
    Ok(socket)
}

async fn raw_next_json(socket: &mut RawSocket) -> CheckResult<Value> {
    loop {
        let frame = tokio::time::timeout(PUSH_TIMEOUT, socket.next())
            .await
            .map_err(|_| format!("no frame within {} s", PUSH_TIMEOUT.as_secs()))?;
        match frame {
            None => return Err("the socket closed".into()),
            Some(Err(error)) => return Err(describe(&error)),
            Some(Ok(Message::Text(text))) => {
                return serde_json::from_str(text.as_str())
                    .map_err(|e| format!("frame is not JSON: {e}"))
            }
            Some(Ok(Message::Close(frame))) => {
                return Err(format!("the server closed the socket: {frame:?}"))
            }
            Some(Ok(_)) => {}
        }
    }
}

async fn raw_expect_error(socket: &mut RawSocket, sent: &str, expected: &str) -> CheckResult<()> {
    socket
        .send(Message::text(sent))
        .await
        .map_err(|e| describe(&e))?;
    let frame = raw_next_json(socket).await?;
    ensure(frame["@type"] == "RequestError", || {
        format!("expected a RequestError, got {frame}")
    })?;
    ensure(frame["type"] == expected, || {
        format!("expected type {expected}, got {frame}")
    })
}

async fn check_raw_close(mut socket: RawSocket) -> CheckResult<()> {
    socket
        .close(Some(CloseFrame {
            code: CloseCode::Normal,
            reason: "done".into(),
        }))
        .await
        .map_err(|e| describe(&e))?;
    let reply = tokio::time::timeout(PUSH_TIMEOUT, async {
        while let Some(frame) = socket.next().await {
            match frame {
                Ok(Message::Close(reply)) => return Ok(reply),
                Ok(_) => {}
                Err(error) => return Err(describe(&error)),
            }
        }
        Err("the connection ended without a Close frame".to_string())
    })
    .await
    .map_err(|_| format!("no Close frame within {} s", PUSH_TIMEOUT.as_secs()))??;
    let code = reply.as_ref().map(|frame| frame.code);
    ensure(code == Some(CloseCode::Normal), || {
        format!("the server closed with {code:?}, expected 1000")
    })
}

async fn raw_echo(socket: &mut RawSocket) -> CheckResult<()> {
    let request = json!({
        "@type": "Request",
        "id": "echo",
        "using": ["urn:ietf:params:jmap:core"],
        "methodCalls": [["Core/echo", { "hello": "ticket" }, "0"]],
    });
    socket
        .send(Message::text(request.to_string()))
        .await
        .map_err(|e| describe(&e))?;
    let frame = raw_next_json(socket).await?;
    ensure(
        frame["@type"] == "Response" && frame["requestId"] == "echo",
        || format!("expected the Response to request echo, got {frame}"),
    )
}

/// The browser path: `POST /jmap/ws-ticket`, then `wss://.../jmap/ws?ticket=...` with no
/// Authorization header; the ticket is single use.
async fn check_raw_ticket(config: &Config, ws_url: &str) -> CheckResult<()> {
    let response = pinned_http(config)?
        .post(format!("{}/jmap/ws-ticket", config.base_url))
        .header("authorization", config.authorization())
        .send()
        .await
        .map_err(|e| describe(&e))?;
    let status = response.status();
    let text = response.text().await.map_err(|e| describe(&e))?;
    let body: Value = serde_json::from_str(&text).unwrap_or(Value::String(text));
    ensure(status.is_success(), || {
        format!("POST /jmap/ws-ticket: HTTP {status} {body}")
    })?;
    let ticket = body["ticket"]
        .as_str()
        .ok_or_else(|| format!("no ticket in {body}"))?;
    let url = format!("{ws_url}?ticket={ticket}");
    let mut socket = raw_socket(config, &url, false).await?;
    raw_echo(&mut socket).await?;
    let _ = socket.close(None).await;
    ensure(raw_socket(config, &url, false).await.is_err(), || {
        "the ticket was accepted a second time".into()
    })
}

// ---------------------------------------------------------------------------------------------

async fn run(config: Config, reporter: &mut Reporter) {
    let Some(client) = reporter
        .check("session/connect", check_session(&config))
        .await
    else {
        return;
    };
    let account = client.default_account_id().to_string();
    let ws_url = client
        .session()
        .websocket_capabilities()
        .map(|ws| ws.url().to_string())
        .unwrap_or_default();

    reporter
        .check(
            "http/helper-default-using",
            check_helper_default_using(&client),
        )
        .await;
    reporter
        .check(
            "http/request-error-problem",
            check_request_error_problem(&client, &config),
        )
        .await;
    if let Some(mailboxes) = reporter
        .check("http/mailbox-get", check_mailboxes(&client))
        .await
    {
        if let Some(imported) = reporter
            .check(
                "http/email-import",
                check_import(&client, &config, &mailboxes.inbox),
            )
            .await
        {
            let state = reporter
                .check(
                    "http/email-query-get",
                    check_query_get(&client, &mailboxes, &imported),
                )
                .await;
            reporter
                .check(
                    "http/email-set-keywords",
                    check_keywords(&client, &imported.id),
                )
                .await;
            reporter
                .check(
                    "http/email-set-move",
                    check_move(&client, &imported.id),
                )
                .await;
            match state {
                Some(state) => {
                    reporter
                        .check(
                            "http/email-changes",
                            check_changes(&client, &imported.id, &state),
                        )
                        .await;
                }
                None => reporter.skip(
                    "http/email-changes",
                    "not run: http/email-query-get failed, so there is no saved state",
                ),
            }
            reporter
                .check("http/email-destroy", check_destroy(&client, &imported.id))
                .await;
        }
    }
    reporter
        .check("http/identity-get", check_identity(&client, &config))
        .await;
    reporter
        .check("blob/upload-download", check_blob(&client))
        .await;

    if let Some(mut inbox) = reporter
        .check("ws/connect", check_ws_connect(&client))
        .await
    {
        if reporter
            .check("ws/request-response", async {
                ws_round_trip(&client, &mut inbox).await.map(|_| ())
            })
            .await
            .is_some()
        {
            let before = reporter
                .check(
                    "ws/push-enable-initial-state",
                    check_push_initial(&client, &mut inbox, &account),
                )
                .await
                .flatten();
            reporter
                .check(
                    "ws/push-statechange",
                    check_push_statechange(&client, &mut inbox, &account, before),
                )
                .await;
            reporter
                .check("ws/push-disable", check_push_disable(&client, &mut inbox))
                .await;
            reporter
                .check(
                    "ws/push-all-types",
                    check_push_all_types(&client, &mut inbox, &config, &ws_url),
                )
                .await;
        }
    }

    if let Some(mut socket) = reporter
        .check("ws/raw-bad-json", async {
            let mut socket = raw_socket(&config, &ws_url, true).await?;
            raw_expect_error(
                &mut socket,
                "{\"@type\": \"Request\", ",
                "urn:ietf:params:jmap:error:notJSON",
            )
            .await?;
            Ok(socket)
        })
        .await
    {
        let still_open = reporter
            .check("ws/raw-not-request", async {
                raw_expect_error(
                    &mut socket,
                    "{\"@type\": \"NotARequest\"}",
                    "urn:ietf:params:jmap:error:notRequest",
                )
                .await?;
                raw_echo(&mut socket).await
            })
            .await
            .is_some();
        if still_open {
            reporter
                .check("ws/raw-close-clean", check_raw_close(socket))
                .await;
        }
    }
    if config.bearer {
        reporter
            .check("ws/raw-ticket", check_raw_ticket(&config, &ws_url))
            .await;
    } else {
        reporter.skip(
            "ws/raw-ticket",
            "the ticket exchange takes a Bearer credential only",
        );
    }
}

fn main() {
    let config = match Config::from_env() {
        Ok(config) => config,
        Err(error) => {
            eprintln!("cubby-jmap-client-interop: {error}");
            std::process::exit(2);
        }
    };
    // Read by rustls-native-certs, which jmap-client's WebSocket uses; set before any thread starts.
    std::env::set_var("SSL_CERT_FILE", &config.ca_file);
    std::env::remove_var("SSL_CERT_DIR");
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("cubby-jmap-client-interop: {error}");
            std::process::exit(2);
        }
    };
    let mut reporter = Reporter::new();
    runtime.block_on(run(config, &mut reporter));
    reporter.finish();
    runtime.shutdown_timeout(Duration::from_secs(1));
}
