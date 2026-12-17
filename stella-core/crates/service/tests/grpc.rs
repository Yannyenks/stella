//! Tests d'intégration : un vrai serveur gRPC sur un port local, interrogé par un vrai client.

use std::time::Instant;

use stella_core::pb;
use stella_core::pb::arbiter_client::ArbiterClient;
use stella_core::pb::control_client::ControlClient;
use stella_core::pb::health_client::HealthClient;
use stella_core::pb::journal_client::JournalClient;
use stella_drivers::fake::{Call, FakeDrivers};
use stella_journal::Journal;
use tokio_stream::StreamExt;
use tonic::transport::Channel;

async fn start() -> (Channel, FakeDrivers) {
    let fake = FakeDrivers::default();
    let core = stella_core::Core::new(Journal::open_in_memory().unwrap(), fake.clone().into_drivers());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let incoming = tokio_stream::wrappers::TcpListenerStream::new(listener);
    tokio::spawn(stella_core::router(core).serve_with_incoming(incoming));
    let channel = Channel::from_shared(format!("http://{addr}")).unwrap().connect().await.unwrap();
    (channel, fake)
}

fn action(op: &str, screen: &str, app: &str) -> String {
    serde_json::json!({
        "agent": "orion",
        "screen": screen,
        "level": "accessibility",
        "target": { "app": app, "window": 42, "role": "edit", "name": "Cellule B2" },
        "op": op,
        "args": { "value": "18 450 000" },
        "intent": "Remplir la colonne B",
        "reversible": true,
        "inverse": { "op": "set_value", "target": { "app": app, "window": 42 }, "args": { "value": "" } }
    })
    .to_string()
}

async fn submit(arbiter: &mut ArbiterClient<Channel>, json: String) -> pb::SubmitReply {
    arbiter.submit(pb::SubmitRequest { action_json: json }).await.unwrap().into_inner()
}

#[tokio::test]
async fn sante() {
    let (channel, _) = start().await;
    let reply = HealthClient::new(channel).check(pb::Empty {}).await.unwrap().into_inner();
    assert_eq!(reply.status, "ok");
    assert!(!reply.emergency_stop);
}

#[tokio::test]
async fn action_autorisee_executee_et_journalisee_avec_son_inverse() {
    let (channel, fake) = start().await;
    let mut arbiter = ArbiterClient::new(channel.clone());
    let reply = submit(&mut arbiter, action("set_value", "virt-1", "EXCEL.EXE")).await;
    assert_eq!(reply.decision, "allow");
    assert_eq!(reply.method, "semantic");
    assert_eq!(reply.status, "executed");
    assert_eq!(reply.observed, "18 450 000");
    assert_eq!(fake.calls().len(), 1);

    let list = JournalClient::new(channel).list(pb::ListRequest { agent: String::new(), limit: 10 }).await.unwrap().into_inner();
    let entry: serde_json::Value = serde_json::from_str(&list.entry_json[0]).unwrap();
    assert_eq!(entry["status"], "executed");
    assert_eq!(entry["inverse"]["op"], "set_value");
}

#[tokio::test]
async fn arret_d_urgence_en_moins_de_200_ms_puis_reprise() {
    let (channel, fake) = start().await;
    let mut control = ControlClient::new(channel.clone());
    let mut arbiter = ArbiterClient::new(channel);

    let started = Instant::now();
    let state = control.emergency_stop(pb::StopRequest { source: "keyboard".into() }).await.unwrap().into_inner();
    let round_trip = started.elapsed().as_millis();
    assert!(state.emergency_stop);
    assert!(state.latency_ms < 200.0, "coupure interne {} ms", state.latency_ms);
    assert!(round_trip < 200, "aller-retour {round_trip} ms");
    assert!(fake.halted());

    let refused = submit(&mut arbiter, action("set_value", "virt-1", "EXCEL.EXE")).await;
    assert_eq!(refused.decision, "deny");
    assert!(fake.calls().is_empty());

    assert!(!control.resume(pb::Empty {}).await.unwrap().into_inner().emergency_stop);
    assert_eq!(submit(&mut arbiter, action("set_value", "virt-1", "EXCEL.EXE")).await.status, "executed");
}

#[tokio::test]
async fn politique_interdit_et_validation_requise() {
    let (channel, fake) = start().await;
    let mut arbiter = ArbiterClient::new(channel);
    let policy = serde_json::json!({ "id": "excel", "scope": { "kind": "app", "value": "excel.exe" }, "level": "deny" });
    let list = arbiter.set_policy(pb::PolicyRequest { policy_json: policy.to_string() }).await.unwrap().into_inner();
    assert_eq!(list.policy_json.len(), 1);
    assert_eq!(submit(&mut arbiter, action("set_value", "virt-1", "EXCEL.EXE")).await.decision, "deny");

    arbiter.remove_policy(pb::PolicyId { id: "excel".into() }).await.unwrap();
    let mut send: serde_json::Value = serde_json::from_str(&action("send_mail", "virt-1", "OUTLOOK.EXE")).unwrap();
    send["external_effect"] = true.into();
    let reply = submit(&mut arbiter, send.to_string()).await;
    assert_eq!(reply.decision, "ask");
    assert!(fake.calls().is_empty());
}

#[tokio::test]
async fn humain_prioritaire_dans_sa_fenetre() {
    let (channel, fake) = start().await;
    let mut arbiter = ArbiterClient::new(channel);
    arbiter.report_human(pb::HumanReport { idle_ms: 100, focused_window: 42, focused_app: "EXCEL.EXE".into() }).await.unwrap();
    let reply = submit(&mut arbiter, action("click", "real", "EXCEL.EXE")).await;
    assert_eq!(reply.decision, "deny");
    assert!(reply.reason.contains("L'utilisateur"));
    arbiter.report_human(pb::HumanReport { idle_ms: 5000, focused_window: 42, focused_app: "EXCEL.EXE".into() }).await.unwrap();
    let reply = submit(&mut arbiter, action("click", "real", "EXCEL.EXE")).await;
    assert_eq!(reply.method, "focus_lease");
    assert_eq!(fake.calls(), vec![Call::Inject { op: "click".into(), method: stella_types::InjectionMethod::FocusLease }]);
}

#[tokio::test]
async fn evenements_diffuses_et_rembobinage() {
    let (channel, fake) = start().await;
    let mut arbiter = ArbiterClient::new(channel.clone());
    let mut events = arbiter.events(pb::Empty {}).await.unwrap().into_inner();
    submit(&mut arbiter, action("set_value", "virt-1", "EXCEL.EXE")).await;
    submit(&mut arbiter, action("set_value", "virt-1", "EXCEL.EXE")).await;
    let first = events.next().await.unwrap().unwrap();
    assert_eq!(first.kind, "action");
    assert!(first.json.contains("Remplir la colonne B"));

    let reply = JournalClient::new(channel).rewind(pb::RewindRequest { agent: "orion".into(), since_ms: 0 }).await.unwrap().into_inner();
    assert_eq!(reply.rewound, 2);
    assert!(reply.failures.is_empty());
    assert_eq!(fake.calls().iter().filter(|c| matches!(c, Call::Revert { .. })).count(), 2);
}

#[tokio::test]
async fn l_inverse_vient_de_l_etat_reel_pas_de_l_agent() {
    let (channel, _) = start().await;
    let mut arbiter = ArbiterClient::new(channel.clone());
    let mut act: serde_json::Value = serde_json::from_str(&action("set_value", "virt-1", "NOTEPAD.EXE")).unwrap();
    act["args"]["before"] = "texte de l'utilisateur".into();
    submit(&mut arbiter, act.to_string()).await;
    let list = JournalClient::new(channel).list(pb::ListRequest { agent: String::new(), limit: 1 }).await.unwrap().into_inner();
    let entry: serde_json::Value = serde_json::from_str(&list.entry_json[0]).unwrap();
    assert_eq!(entry["inverse"]["args"]["value"], "texte de l'utilisateur");
}

#[tokio::test]
async fn action_mal_formee_refusee_proprement() {
    let (channel, _) = start().await;
    let err = ArbiterClient::new(channel).submit(pb::SubmitRequest { action_json: "{ pas du json".into() }).await.unwrap_err();
    assert_eq!(err.code(), tonic::Code::InvalidArgument);
}

#[test]
fn souris_secouee_n_arrete_que_des_agents_au_travail() {
    let fake = FakeDrivers::default();
    let core = stella_core::Core::new(Journal::open_in_memory().unwrap(), fake.clone().into_drivers());
    let window = std::time::Duration::from_secs(15);
    // Aucun agent n'a encore agi : un geste de souris ne doit rien arrêter.
    assert!(!core.agents_active_within(window));
    let action: stella_types::Action = serde_json::from_str(&action("set_value", "virt-1", "EXCEL.EXE")).unwrap();
    core.submit(action).unwrap();
    // Un agent vient d'agir : la souris secouée l'arrête.
    assert!(core.agents_active_within(window));
}
