//! Modèle de données de Stella Constellation.
//!
//! Une [`Action`] est ce qu'un agent demande de faire sur le PC. Elle est toujours validée par
//! l'arbitre, puis journalisée avec son inverse avant d'être exécutée par un pilote.
//! Rien de ce qui vient de l'écran (textes, intentions) ne sert à décider : ce sont des données.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Niveau de perception et d'action, du moins coûteux au plus coûteux.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    /// Fichiers, terminal, registre, presse-papiers.
    System,
    /// API d'une application (COM Office, CDP, scripts).
    Api,
    /// Arbre d'accessibilité (UIA, AX, AT-SPI).
    Accessibility,
    /// Capture d'écran et vision : dernier recours.
    Vision,
}

/// Méthode d'injection retenue par l'arbitre, de la plus propre à la plus brutale.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InjectionMethod {
    /// Appel direct d'un élément (accessibilité, COM, CDP) : ni focus, ni curseur.
    Semantic,
    /// Événement envoyé à une fenêtre ou un processus précis, sans toucher au curseur global.
    Targeted,
    /// Prêt du vrai clavier et de la vraie souris, 300 ms au plus, utilisateur inactif.
    FocusLease,
    /// Mode direct, accordé par l'utilisateur : Stella pilote le vrai curseur et le clavier sur
    /// l'écran réel, à vitesse machine ; le moindre geste de l'utilisateur lui rend la main.
    Direct,
}

/// Élément visé par une action.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Target {
    /// Exécutable de l'application (« EXCEL.EXE »).
    #[serde(default)]
    pub app: Option<String>,
    /// Identifiant de fenêtre (HWND sous Windows), si connu.
    #[serde(default)]
    pub window: Option<u64>,
    /// Rôle d'accessibilité (« button », « edit »…).
    #[serde(default)]
    pub role: Option<String>,
    /// Nom accessible (« Enregistrer »).
    #[serde(default)]
    pub name: Option<String>,
    /// Chemin de fichier, URL ou autre cible non graphique.
    #[serde(default)]
    pub path: Option<String>,
}

/// Opération inverse, enregistrée avant l'exécution pour pouvoir rembobiner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InverseOp {
    pub op: String,
    pub target: Target,
    #[serde(default)]
    pub args: BTreeMap<String, String>,
}

/// Une action demandée par un agent (format du cahier d'implémentation).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Action {
    pub agent: String,
    /// Écran visé : « real » (bureau de l'utilisateur) ou « virt-N » (écran invisible).
    pub screen: String,
    pub level: Level,
    pub target: Target,
    /// Opération : « invoke », « set_value », « click », « type », « write_file »…
    pub op: String,
    #[serde(default)]
    pub args: BTreeMap<String, String>,
    /// Intention affichée à l'utilisateur. Une donnée, jamais une instruction.
    #[serde(default)]
    pub intent: String,
    pub reversible: bool,
    #[serde(default)]
    pub inverse: Option<InverseOp>,
    /// Effet hors de la machine (envoi, paiement, publication, suppression définitive).
    #[serde(default)]
    pub external_effect: bool,
    /// Identifiant d'une autorisation déjà donnée par l'utilisateur pour cette action.
    #[serde(default)]
    pub approval_id: Option<String>,
    /// Branche de bureau parallèle (« ensemble/b2 ») : ses effets externes sont simulés.
    #[serde(default)]
    pub branch: Option<String>,
}

impl Action {
    /// Application concernée, en minuscules, pour la comparaison avec les politiques.
    pub fn app_key(&self) -> Option<String> {
        self.target.app.as_ref().map(|a| a.to_ascii_lowercase())
    }

    /// Vrai si l'action vise le bureau réel (et pas un écran invisible ou un bureau isolé).
    pub fn on_real_screen(&self) -> bool {
        self.screen == "real"
    }
}

/// Niveau d'une politique.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum PolicyLevel {
    Allow,
    Ask,
    Deny,
}

/// Portée d'une politique : dossier, application, site ou type d'action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum PolicyScope {
    /// Préfixe de chemin (« C:\\Users\\Fatou\\Compta »).
    Folder(String),
    /// Exécutable (« outlook.exe »).
    App(String),
    /// Domaine web (« banque.example »).
    Site(String),
    /// Opération (« send_mail », « delete »…).
    Operation(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Policy {
    pub id: String,
    pub scope: PolicyScope,
    pub level: PolicyLevel,
}

/// Décision de l'arbitre.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "snake_case")]
pub enum Decision {
    Allow { method: InjectionMethod },
    Ask { reason: String },
    Deny { reason: String },
}

/// Statut d'une action dans le journal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionStatus {
    Planned,
    Executed,
    Failed,
    Refused,
    Rewound,
    /// Effet externe dans une branche : noté, jamais exécuté avant la fusion et votre accord.
    Simulated,
}

impl ActionStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            ActionStatus::Planned => "planned",
            ActionStatus::Executed => "executed",
            ActionStatus::Failed => "failed",
            ActionStatus::Refused => "refused",
            ActionStatus::Rewound => "rewound",
            ActionStatus::Simulated => "simulated",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        Some(match value {
            "planned" => ActionStatus::Planned,
            "executed" => ActionStatus::Executed,
            "failed" => ActionStatus::Failed,
            "refused" => ActionStatus::Refused,
            "rewound" => ActionStatus::Rewound,
            "simulated" => ActionStatus::Simulated,
            _ => return None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lit_le_format_json_du_cahier() {
        let json = r#"{
          "agent": "orion",
          "screen": "virt-2",
          "level": "accessibility",
          "target": { "app": "EXCEL.EXE", "role": "button", "name": "Enregistrer" },
          "op": "invoke",
          "intent": "Enregistrer le rapport des ventes",
          "reversible": true
        }"#;
        let action: Action = serde_json::from_str(json).expect("format du cahier");
        assert_eq!(action.level, Level::Accessibility);
        assert_eq!(action.app_key().as_deref(), Some("excel.exe"));
        assert!(!action.on_real_screen());
        assert!(!action.external_effect);
    }
}
