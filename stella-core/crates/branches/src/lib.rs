//! Bureaux parallèles de Stella Constellation (phase 5).
//!
//! Pour une tâche incertaine, Stella crée 2 à 4 branches de l'espace de travail, essaie une approche
//! par branche en parallèle, fait noter les résultats par un juge, puis fusionne la meilleure :
//!
//! 1. **Bifurcation** : le dossier est cloné (blocs ReFS, sinon copie des fichiers) une fois par branche ;
//!    les fichiers sensibles (mots de passe, clés, `.env`) ne sont jamais copiés.
//! 2. **Exploration** : chaque agent travaille dans sa copie ; ses effets externes sont simulés.
//! 3. **Évaluation** : chaque branche reçoit une note et une justification.
//! 4. **Fusion** : la branche gagnante remplace l'original ; l'ancien état est conservé pour le rembobinage.
//! 5. **Nettoyage** : les autres branches sont supprimées.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use stella_drivers::SnapshotDriver;
use stella_types::Action;

#[derive(Debug, thiserror::Error)]
pub enum BranchError {
    #[error("{0}")]
    Invalid(String),
    #[error("espace de travail trop volumineux pour des branches : {0}")]
    TooLarge(String),
    #[error("espace disque insuffisant : {needed} Mo nécessaires, {free} Mo libres")]
    NoSpace { needed: u64, free: u64 },
    #[error("fichiers ouverts ou verrouillés ({0}) : fermez les applications qui utilisent le dossier, puis réessayez")]
    Locked(String),
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

pub type Result<T> = std::result::Result<T, BranchError>;

/// Limites d'une bifurcation (configuration grand public : 8 Go de RAM, disque modeste).
#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub max_bytes: u64,
    pub max_files: usize,
    /// Espace libre à garder après la création des branches.
    pub disk_margin: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Self { max_bytes: 2 << 30, max_files: 20_000, disk_margin: 1 << 30 }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SetStatus {
    Exploring,
    Merged,
    Discarded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BranchStatus {
    Exploring,
    Done,
    Failed,
    Kept,
    Dropped,
}

/// Une branche : une copie de l'espace de travail et une consigne.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Branch {
    /// « b1 », « b2 »…
    pub id: String,
    pub instruction: String,
    /// Dossier de la branche (même nom que l'original, pour que les applications s'y retrouvent).
    pub path: String,
    pub status: BranchStatus,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub score: Option<f32>,
    #[serde(default)]
    pub judge_note: String,
    #[serde(default)]
    pub judge: String,
    /// Effets externes simulés (envoi, paiement…), rejoués seulement après la fusion et votre accord.
    #[serde(default)]
    pub simulated: Vec<Action>,
}

/// Un ensemble de branches issues du même dossier.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BranchSet {
    pub id: String,
    pub agent: String,
    /// Dossier original.
    pub folder: String,
    /// Dossier qui contient les branches et l'ancien état après fusion.
    pub root: String,
    pub criteria: String,
    pub created_ms: i64,
    pub status: SetStatus,
    pub branches: Vec<Branch>,
    #[serde(default)]
    pub winner: Option<String>,
    /// Ancien état de l'original après la fusion (pour le rembobinage).
    #[serde(default)]
    pub kept: Option<String>,
    /// Statistiques de la bifurcation.
    pub files: usize,
    pub bytes: u64,
    pub block_cloned: bool,
    pub fork_ms: u64,
    #[serde(default)]
    pub skipped_secrets: usize,
}

impl BranchSet {
    pub fn branch(&self, id: &str) -> Option<&Branch> {
        self.branches.iter().find(|b| b.id == id)
    }

    pub fn branch_mut(&mut self, id: &str) -> Option<&mut Branch> {
        self.branches.iter_mut().find(|b| b.id == id)
    }
}

/// Noms de fichiers et dossiers sensibles, jamais copiés dans une branche (même règle que la plateforme).
pub fn is_secret_name(name: &str) -> bool {
    let n = name.to_lowercase();
    let exact = [".env", ".ssh", ".gnupg", ".aws", ".azure", ".kube", "wallet.dat", "login data", "cookies"];
    let ext = [".pem", ".key", ".pfx", ".p12", ".kdbx", ".keychain", ".ovpn"];
    let words = ["password", "passwd", "credential", "secret", "mot de passe", "mots de passe", "mot_de_passe", "mots_de_passe", "mot-de-passe", "motdepasse"];
    exact.contains(&n.as_str())
        || n.starts_with(".env.")
        || n.starts_with("id_rsa")
        || n.starts_with("id_ed25519")
        || n.starts_with("id_ecdsa")
        || ext.iter().any(|e| n.ends_with(e))
        || words.iter().any(|w| n.contains(w))
}

/// Vrai si `path` est `folder` ou se trouve dedans (sans tenir compte de la casse sous Windows).
pub fn is_within(path: &str, folder: &str) -> bool {
    let norm = |s: &str| {
        let s = s.replace('/', "\\").trim_end_matches('\\').to_string();
        if cfg!(windows) { s.to_lowercase() } else { s }
    };
    let (p, f) = (norm(path), norm(folder));
    !f.is_empty() && (p == f || p.starts_with(&format!("{f}\\")))
}

/// Remplace le préfixe `from` par `to` dans un chemin (rejeu d'un effet simulé sur l'original).
pub fn rebase(path: &str, from: &str, to: &str) -> String {
    if !is_within(path, from) {
        return path.to_string();
    }
    let rest = &path.replace('/', "\\")[from.trim_end_matches(['\\', '/']).len()..];
    format!("{}{}", to.trim_end_matches(['\\', '/']), rest)
}

#[derive(Debug, Default, Clone, Copy)]
pub struct Inventory {
    pub files: usize,
    pub bytes: u64,
    pub secrets: usize,
}

/// Parcourt le dossier : taille et nombre de fichiers à copier, secrets écartés. Les liens
/// symboliques ne sont pas suivis.
pub fn inventory(folder: &Path, limits: &Limits) -> Result<Inventory> {
    let mut inv = Inventory::default();
    let mut stack = vec![folder.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if is_secret_name(&name) {
                inv.secrets += 1;
                continue;
            }
            let kind = entry.file_type()?;
            if kind.is_symlink() {
                continue;
            } else if kind.is_dir() {
                stack.push(entry.path());
            } else if kind.is_file() {
                inv.files += 1;
                inv.bytes += entry.metadata()?.len();
                if inv.files > limits.max_files {
                    return Err(BranchError::TooLarge(format!("plus de {} fichiers", limits.max_files)));
                }
                if inv.bytes > limits.max_bytes {
                    return Err(BranchError::TooLarge(format!("plus de {} Mo", limits.max_bytes >> 20)));
                }
            }
        }
    }
    Ok(inv)
}

/// Copie (ou clone par blocs) le dossier dans `dest`, sans les fichiers sensibles. Renvoie vrai
/// si tous les fichiers ont été clonés par blocs.
pub fn clone_tree(src: &Path, dest: &Path, driver: &dyn SnapshotDriver) -> Result<bool> {
    std::fs::create_dir_all(dest)?;
    let mut all_cloned = true;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        if is_secret_name(&name.to_string_lossy()) {
            continue;
        }
        let kind = entry.file_type()?;
        let target = dest.join(&name);
        if kind.is_symlink() {
            continue;
        } else if kind.is_dir() {
            all_cloned &= clone_tree(&entry.path(), &target, driver)?;
        } else if kind.is_file() {
            let cloned = driver.clone_file(&entry.path(), &target).unwrap_or(false);
            if !cloned {
                std::fs::copy(entry.path(), &target)?;
                all_cloned = false;
            }
        }
    }
    Ok(all_cloned)
}

fn rename(from: &Path, to: &Path) -> Result<()> {
    std::fs::rename(from, to).map_err(|e| match e.kind() {
        std::io::ErrorKind::PermissionDenied => BranchError::Locked(from.display().to_string()),
        _ => BranchError::Io(e),
    })
}

/// Fusion : l'original part dans `kept`, la branche prend sa place. Si la seconde étape échoue,
/// la première est annulée : l'original n'est jamais perdu.
pub fn swap_in(original: &Path, branch: &Path, kept: &Path) -> Result<()> {
    if let Some(parent) = kept.parent() {
        std::fs::create_dir_all(parent)?;
    }
    rename(original, kept)?;
    if let Err(e) = rename(branch, original) {
        let _ = std::fs::rename(kept, original);
        return Err(e);
    }
    Ok(())
}

/// Annulation d'une fusion : l'état fusionné est mis de côté dans `set_aside`, l'ancien revient.
pub fn swap_back(original: &Path, kept: &Path, set_aside: &Path) -> Result<()> {
    if !kept.is_dir() {
        return Err(BranchError::Invalid("l'ancien état n'existe plus".into()));
    }
    swap_in(original, kept, set_aside)
}

/// Supprime un dossier de branche (sans erreur s'il n'existe plus).
pub fn remove(path: &Path) -> Result<()> {
    match std::fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// Racine des branches : le dossier de données si l'original est sur le même volume (renommage
/// atomique et clonage par blocs possibles), sinon un dossier caché à la racine de son volume.
pub fn branches_root(folder: &Path, data_root: &Path) -> PathBuf {
    let volume = |p: &Path| p.components().next().map(|c| c.as_os_str().to_string_lossy().to_lowercase());
    if volume(folder) == volume(data_root) {
        data_root.to_path_buf()
    } else {
        folder.ancestors().last().unwrap_or(folder).join(".stella-branches")
    }
}

/// Ensemble des branches en mémoire, indexé par identifiant.
pub type Sets = BTreeMap<String, BranchSet>;

#[cfg(test)]
mod tests {
    use super::*;
    use stella_drivers::fake::FakeDrivers;

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("stella-branches-{name}-{}", rand_suffix()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn rand_suffix() -> u128 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    }

    #[test]
    fn secrets_reconnus() {
        for n in [".env", ".env.local", "id_rsa", "cle.pem", "Mots de passe.xlsx", "credentials.json", "coffre.kdbx"] {
            assert!(is_secret_name(n), "{n}");
        }
        for n in ["rapport.xlsx", "budget.csv", "presentation.pptx", "environnement.txt"] {
            assert!(!is_secret_name(n), "{n}");
        }
    }

    #[test]
    fn chemins_dans_un_dossier() {
        assert!(is_within(r"C:\Users\A\Projet\a.txt", r"C:\Users\A\Projet"));
        assert!(is_within(r"c:\users\a\projet", r"C:\Users\A\Projet\"));
        assert!(!is_within(r"C:\Users\A\Projet2\a.txt", r"C:\Users\A\Projet"));
        assert_eq!(rebase(r"C:\b\b1\Projet\a.txt", r"C:\b\b1\Projet", r"C:\Users\A\Projet"), r"C:\Users\A\Projet\a.txt");
    }

    #[test]
    fn clone_sans_secrets_puis_fusion_et_retour() {
        let src = tmp("src").join("Projet");
        std::fs::create_dir_all(src.join("sous")).unwrap();
        std::fs::write(src.join("a.txt"), "original").unwrap();
        std::fs::write(src.join("sous").join("b.txt"), "b").unwrap();
        std::fs::write(src.join(".env"), "CLE=1").unwrap();
        let inv = inventory(&src, &Limits::default()).unwrap();
        assert_eq!((inv.files, inv.secrets), (2, 1));

        let root = tmp("root");
        let branch = root.join("b1").join("Projet");
        let cloned = clone_tree(&src, &branch, &FakeDrivers::default()).unwrap();
        assert!(!cloned, "pilote factice : copie");
        assert!(!branch.join(".env").exists(), "secret jamais copié");
        std::fs::write(branch.join("a.txt"), "version branche").unwrap();
        assert_eq!(std::fs::read_to_string(src.join("a.txt")).unwrap(), "original");

        let kept = root.join("ancien").join("Projet");
        swap_in(&src, &branch, &kept).unwrap();
        assert_eq!(std::fs::read_to_string(src.join("a.txt")).unwrap(), "version branche");
        assert!(kept.join(".env").exists(), "l'ancien état garde ses secrets");

        swap_back(&src, &kept, &root.join("annulee").join("Projet")).unwrap();
        assert_eq!(std::fs::read_to_string(src.join("a.txt")).unwrap(), "original");
        assert!(src.join(".env").exists());
    }

    #[test]
    fn limites_respectees() {
        let src = tmp("big");
        for i in 0..5 {
            std::fs::write(src.join(format!("f{i}.bin")), vec![0u8; 1000]).unwrap();
        }
        let tight = Limits { max_bytes: 2500, max_files: 100, disk_margin: 0 };
        assert!(matches!(inventory(&src, &tight), Err(BranchError::TooLarge(_))));
    }
}
