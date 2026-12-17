//! stella-core : service natif de Stella Constellation.
//!
//! Usage :
//!   stella-core [--data DOSSIER] [--branches DOSSIER] [--pipe \\.\pipe\stella-core | --socket CHEMIN | --tcp 127.0.0.1:PORT]
//!
//! Journaux structurés (JSON) sur la sortie standard. Arrêt propre sur Ctrl+C.

use std::path::PathBuf;
use std::sync::{Arc, OnceLock};

use stella_drivers::fake::FakeDrivers;
use stella_journal::Journal;
use tracing::{error, info};

enum Listen {
    #[cfg_attr(not(windows), allow(dead_code))]
    Pipe(String),
    #[cfg_attr(windows, allow(dead_code))]
    Socket(PathBuf),
    Tcp(std::net::SocketAddr),
}

struct Args {
    data: PathBuf,
    listen: Listen,
    /// Pilotes factices (tests) au lieu des pilotes du système.
    fake: bool,
    /// Dossier des bureaux parallèles (par défaut : dans le dossier de données).
    branches: Option<PathBuf>,
}

fn default_data_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA")
        .or_else(|| std::env::var_os("XDG_DATA_HOME"))
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".local").join("share")))
        .unwrap_or_else(std::env::temp_dir);
    base.join("STELLA").join("core")
}

fn parse_args() -> Result<Args, String> {
    let mut data = default_data_dir();
    #[cfg(windows)]
    let mut listen = Listen::Pipe(stella_core::transport::DEFAULT_PIPE.to_string());
    #[cfg(not(windows))]
    let mut listen = Listen::Socket(default_data_dir().join("stella-core.sock"));
    let mut fake = false;
    let mut branches = None;
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut value = || it.next().ok_or_else(|| format!("valeur manquante après {arg}"));
        match arg.as_str() {
            "--data" => data = PathBuf::from(value()?),
            "--pipe" => listen = Listen::Pipe(value()?),
            "--socket" => listen = Listen::Socket(PathBuf::from(value()?)),
            "--tcp" => {
                let addr: std::net::SocketAddr = value()?.parse().map_err(|e| format!("adresse invalide : {e}"))?;
                if !addr.ip().is_loopback() {
                    return Err("stella-core n'écoute qu'en local (127.0.0.1)".into());
                }
                listen = Listen::Tcp(addr);
            }
            "--fake-drivers" => fake = true,
            "--branches" => branches = Some(PathBuf::from(value()?)),
            "--version" => {
                println!("stella-core {}", env!("CARGO_PKG_VERSION"));
                std::process::exit(0);
            }
            other => return Err(format!("option inconnue : {other}")),
        }
    }
    Ok(Args { data, listen, fake, branches })
}

#[cfg(windows)]
fn journal_key(data: &std::path::Path) -> Result<[u8; 32], String> {
    stella_drivers_windows::secure::journal_key(&data.join("journal.cle")).map_err(|e| e.to_string())
}

/// macOS et Linux : clé dans un fichier lisible par l'utilisateur seul (trousseau en phase 7).
#[cfg(not(windows))]
fn journal_key(data: &std::path::Path) -> Result<[u8; 32], String> {
    let path = data.join("journal.cle");
    if let Ok(bytes) = std::fs::read(&path) {
        return bytes.try_into().map_err(|_| "clé du journal invalide".to_string());
    }
    let key: [u8; 32] = std::array::from_fn(|i| (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0) >> (i % 16)) as u8);
    std::fs::write(&path, key).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(key)
}

#[cfg(windows)]
fn platform_drivers(core: Arc<OnceLock<Arc<stella_core::Core>>>) -> Result<stella_drivers::Drivers, String> {
    let on_emergency: Arc<dyn Fn(&'static str) + Send + Sync> = Arc::new(move |source| {
        // Appelé depuis le fil des crochets : on rend la main tout de suite.
        if let Some(core) = core.get().cloned() {
            std::thread::spawn(move || match source {
                // Touches de validation : transmises à STELLA, qui répond à la validation affichée.
                "approve" | "refuse" => core.hotkey(source),
                "direct" => core.toggle_direct(),
                // Souris secouée : arrêt seulement si un agent agit sur le PC (sinon, un geste
                // ordinaire de l'utilisateur figeait tous les agents sans raison).
                "mouse_shake" if !core.agents_active_within(std::time::Duration::from_secs(15)) => {
                    tracing::info!("souris secouée ignorée : aucun agent n'agit sur le PC");
                }
                _ => {
                    core.emergency_stop(source);
                }
            });
        }
    });
    stella_drivers_windows::windows_drivers(on_emergency).map_err(|e| format!("pilotes Windows : {e}"))
}

#[cfg(not(windows))]
fn platform_drivers(_core: Arc<OnceLock<Arc<stella_core::Core>>>) -> Result<stella_drivers::Drivers, String> {
    info!("pilotes macOS et Linux : phase 7 ; pilotes factices en attendant");
    Ok(FakeDrivers::default().into_drivers())
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
    info!("arrêt demandé");
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .json()
        .with_current_span(false)
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()))
        .init();

    if let Err(message) = run().await {
        error!(%message, "stella-core s'arrête");
        std::process::exit(1);
    }
}

async fn run() -> Result<(), String> {
    let args = parse_args()?;
    std::fs::create_dir_all(&args.data).map_err(|e| format!("dossier de données {} : {e}", args.data.display()))?;
    // Journal chiffré (AES-256) ; clé protégée par la session Windows (DPAPI).
    let key = journal_key(&args.data)?;
    let journal = Journal::open_encrypted(&args.data.join("journal-chiffre.db"), &key).map_err(|e| e.to_string())?;
    // Les crochets d'entrée déclenchent l'arrêt d'urgence : ils ont besoin du Core, créé après eux.
    let core_slot: Arc<OnceLock<Arc<stella_core::Core>>> = Arc::new(OnceLock::new());
    let drivers = if args.fake { FakeDrivers::default().into_drivers() } else { platform_drivers(core_slot.clone())? };
    let branches = args.branches.clone().unwrap_or_else(|| args.data.join("branches"));
    let core = stella_core::Core::with_dirs(journal, drivers, args.data.join("sauvegardes"), key, branches);
    let _ = core_slot.set(core.clone());
    let router = stella_core::router(core);
    info!(version = env!("CARGO_PKG_VERSION"), data = %args.data.display(), "stella-core démarre");

    match args.listen {
        Listen::Tcp(addr) => {
            info!(%addr, "écoute TCP locale");
            router.serve_with_shutdown(addr, shutdown_signal()).await.map_err(|e| e.to_string())
        }
        #[cfg(windows)]
        Listen::Pipe(name) => {
            let incoming = stella_core::transport::pipe_incoming(name.clone()).map_err(|e| format!("tube nommé {name} : {e}"))?;
            info!(pipe = %name, "écoute sur le tube nommé");
            router.serve_with_incoming_shutdown(incoming, shutdown_signal()).await.map_err(|e| e.to_string())
        }
        #[cfg(not(windows))]
        Listen::Pipe(_) => Err("les tubes nommés n'existent que sous Windows : utilisez --socket".into()),
        #[cfg(unix)]
        Listen::Socket(path) => {
            let _ = std::fs::remove_file(&path);
            let listener = tokio::net::UnixListener::bind(&path).map_err(|e| format!("socket {} : {e}", path.display()))?;
            info!(socket = %path.display(), "écoute sur le socket Unix");
            let incoming = tokio_stream::wrappers::UnixListenerStream::new(listener);
            router.serve_with_incoming_shutdown(incoming, shutdown_signal()).await.map_err(|e| e.to_string())
        }
        #[cfg(not(unix))]
        Listen::Socket(_) => Err("les sockets Unix ne sont pas disponibles ici : utilisez --pipe".into()),
    }
}
