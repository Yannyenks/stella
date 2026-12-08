//! Ordonnanceur multi-agents de Stella Constellation.
//!
//! Le PC n'accueille qu'un nombre limité d'agents actifs à la fois (« places »), calculé d'après
//! sa mémoire : 3 sur 8 Go, 7 sur 16 Go, 8 au plus. Un agent sans place attend dans une file,
//! dans l'ordre d'arrivée : il attend plutôt que de saturer la machine. Une place inutilisée
//! pendant `idle_release` est rendue automatiquement (agent planté ou terminé).
//! Un quota d'appels aux modèles par agent et par minute limite la facture.

use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

use serde::Serialize;

/// Places selon la mémoire totale (Go) : 2 Go pour le système et STELLA, 2 Go par agent.
pub fn slots_for_memory(total_gb: f64) -> usize {
    (((total_gb - 2.0) / 2.0).floor() as isize).clamp(1, 8) as usize
}

/// Mémoire totale de la machine, en Go.
pub fn total_memory_gb() -> f64 {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    sys.total_memory() as f64 / 1024.0 / 1024.0 / 1024.0
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum SlotState {
    /// L'agent a une place et peut agir.
    Granted,
    /// L'agent attend ; `position` commence à 1.
    Queued { position: usize },
}

#[derive(Debug, Clone, Serialize)]
pub struct SchedulerStatus {
    pub slots: usize,
    pub active: Vec<String>,
    pub queue: Vec<String>,
}

pub struct Scheduler {
    slots: usize,
    idle_release: Duration,
    active: HashMap<String, Instant>,
    queue: VecDeque<String>,
    model_calls_per_minute: usize,
    model_calls: HashMap<String, VecDeque<Instant>>,
}

impl Scheduler {
    pub fn new(slots: usize, idle_release: Duration, model_calls_per_minute: usize) -> Self {
        Self {
            slots: slots.max(1),
            idle_release,
            active: HashMap::new(),
            queue: VecDeque::new(),
            model_calls_per_minute: model_calls_per_minute.max(1),
            model_calls: HashMap::new(),
        }
    }

    /// Ordonnanceur dimensionné d'après la mémoire de cette machine.
    pub fn for_this_machine() -> Self {
        Self::new(slots_for_memory(total_memory_gb()), Duration::from_secs(30), 30)
    }

    fn expire(&mut self, now: Instant) {
        let idle = self.idle_release;
        self.active.retain(|_, last| now.saturating_duration_since(*last) < idle);
    }

    fn promote(&mut self, now: Instant) {
        while self.active.len() < self.slots {
            let Some(next) = self.queue.pop_front() else { break };
            self.active.insert(next, now);
        }
    }

    /// Demande (ou renouvelle) une place pour `agent`. Toute action d'un agent passe par ici.
    pub fn acquire(&mut self, agent: &str, now: Instant) -> SlotState {
        self.expire(now);
        if let Some(last) = self.active.get_mut(agent) {
            *last = now;
            return SlotState::Granted;
        }
        self.promote(now);
        if let Some(last) = self.active.get_mut(agent) {
            *last = now;
            return SlotState::Granted;
        }
        if self.active.len() < self.slots && self.queue.is_empty() {
            self.active.insert(agent.to_string(), now);
            return SlotState::Granted;
        }
        if !self.queue.iter().any(|a| a == agent) {
            self.queue.push_back(agent.to_string());
        }
        let position = self.queue.iter().position(|a| a == agent).map(|p| p + 1).unwrap_or(1);
        SlotState::Queued { position }
    }

    /// Rend la place (tâche terminée) ou quitte la file.
    pub fn release(&mut self, agent: &str, now: Instant) {
        self.active.remove(agent);
        self.queue.retain(|a| a != agent);
        self.expire(now);
        self.promote(now);
    }

    /// Enregistre un appel au modèle ; faux si le quota par minute de l'agent est atteint.
    pub fn allow_model_call(&mut self, agent: &str, now: Instant) -> bool {
        let calls = self.model_calls.entry(agent.to_string()).or_default();
        while calls.front().is_some_and(|t| now.saturating_duration_since(*t) >= Duration::from_secs(60)) {
            calls.pop_front();
        }
        if calls.len() >= self.model_calls_per_minute {
            return false;
        }
        calls.push_back(now);
        true
    }

    pub fn status(&mut self, now: Instant) -> SchedulerStatus {
        self.expire(now);
        self.promote(now);
        let mut active: Vec<String> = self.active.keys().cloned().collect();
        active.sort();
        SchedulerStatus { slots: self.slots, active, queue: self.queue.iter().cloned().collect() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn places_selon_la_memoire() {
        assert_eq!(slots_for_memory(8.0), 3);
        assert_eq!(slots_for_memory(7.8), 2);
        assert_eq!(slots_for_memory(16.0), 7);
        assert_eq!(slots_for_memory(64.0), 8);
        assert_eq!(slots_for_memory(4.0), 1);
    }

    #[test]
    fn huit_go_trois_agents_le_quatrieme_attend() {
        let now = Instant::now();
        let mut s = Scheduler::new(slots_for_memory(8.0), Duration::from_secs(30), 30);
        for a in ["nova", "orion", "lyra"] {
            assert_eq!(s.acquire(a, now), SlotState::Granted);
        }
        assert_eq!(s.acquire("vega", now), SlotState::Queued { position: 1 });
        assert_eq!(s.acquire("altair", now), SlotState::Queued { position: 2 });
        // Une place se libère : le premier de la file passe, dans l'ordre d'arrivée.
        s.release("orion", now);
        assert_eq!(s.acquire("altair", now), SlotState::Queued { position: 1 });
        assert_eq!(s.acquire("vega", now), SlotState::Granted);
        assert_eq!(s.status(now).active.len(), 3);
    }

    #[test]
    fn place_rendue_apres_inactivite() {
        let now = Instant::now();
        let mut s = Scheduler::new(1, Duration::from_secs(30), 30);
        assert_eq!(s.acquire("nova", now), SlotState::Granted);
        assert!(matches!(s.acquire("orion", now), SlotState::Queued { .. }));
        let later = now + Duration::from_secs(31);
        assert_eq!(s.acquire("orion", later), SlotState::Granted);
        assert!(matches!(s.acquire("nova", later), SlotState::Queued { .. }));
    }

    #[test]
    fn quota_d_appels_aux_modeles() {
        let now = Instant::now();
        let mut s = Scheduler::new(3, Duration::from_secs(30), 2);
        assert!(s.allow_model_call("nova", now));
        assert!(s.allow_model_call("nova", now));
        assert!(!s.allow_model_call("nova", now));
        assert!(s.allow_model_call("orion", now));
        assert!(s.allow_model_call("nova", now + Duration::from_secs(61)));
    }
}
