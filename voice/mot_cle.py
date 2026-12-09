"""Écoute des mots-clés de STELLA, entièrement sur la machine (Vosk, petit modèle français).

Seuls quelques mots sont reconnus ; rien d'autre n'est transcrit ni conservé :
  « stop », « arrête »        -> arrêt d'urgence, environ 100 ms après la fin du mot
  « autoriser », « refuser »  -> réponse à la carte d'accord affichée (résultat final, confiance élevée)

Une commande se dit seule : un énoncé court suivi d'un bref silence. Un « stop » au milieu d'une
phrase ne déclenche rien.

Sortie : une ligne JSON par événement sur la sortie standard.
  {"type": "pret"} | {"type": "debut", "t": ms} | {"type": "mot", "commande": "stop", "t": ms, "audio_ms": n}

Usage :
  python mot_cle.py --modele DOSSIER [--micro | --fichier essai.wav]
Le mode fichier rejoue un enregistrement au rythme réel (tests de latence).
"""
import argparse
import json
import math
import struct
import sys
import time
import wave

from vosk import KaldiRecognizer, Model, SetLogLevel

RATE = 16000
CHUNK = 320  # 20 ms
CHUNK_MS = CHUNK * 1000 // RATE
# Arrêt : grammaire consultée à chaque paquet (rapide). Les mots courants servent de leurres :
# une phrase ordinaire se rabat sur eux plutôt que sur « stop ».
MOTS_ARRET = ["stop", "arrête"]
FREQUENTS = """le la les un une des de du et à au aux en dans sur sous pour par avec sans chez mais ou donc or ni car que qui quoi
dont où je tu il elle on nous vous ils elles me te se moi toi lui leur ce cet cette ces mon ma mes ton ta tes son sa ses notre votre
est sont suis es sommes êtes était été être avoir ai as a avons avez ont avait fait faire fais faites va vais vas allons allez vont
aller peux peut pouvons pouvez veux veut voulez dois doit faut dire dit vois voir sais savoir viens venir prends prendre mets mettre
oui non pas plus moins très bien mal bon bonne beau grand petit tout tous toute toutes rien quelque chose temps jour heure minute
aujourd'hui demain hier maintenant après avant encore déjà toujours jamais ici là alors aussi comme comment pourquoi quand combien
merci bonjour bonsoir salut ok d'accord voilà ça cela celui celle chaque autre même premier deuxième fois an année mois semaine
travail fichier dossier document page écran fenêtre message mail courriel appel téléphone ordinateur projet client équipe réunion
argent prix compte banque paiement total ligne colonne tableau rapport liste nom numéro date adresse ville pays maison bureau
ouvre ouvrir ferme fermer envoie envoyer cherche chercher montre montrer lis lire écris écrire continue continuer commence commencer
attends attendre regarde regarder passe passer reste rester laisse laisser parle parler écoute écouter joue jouer musique vidéo""".split()
# Cartes d'accord : résultat final seulement, un seul mot, confiance élevée.
MOTS_CARTE = {"autoriser": "autoriser", "refuser": "refuser"}
CONFIANCE_MIN = 0.85
SILENCE_FIN_MS = 100  # silence qui clôt une commande
SILENCE_ENONCE_MS = 300  # silence qui sépare deux énoncés
ENONCE_MAX_MS = 1200  # une commande est brève
ANTI_REBOND_S = 1.5


def dire(**event):
    sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def niveau(data):
    n = len(data) // 2
    if not n:
        return 0.0
    echantillons = struct.unpack(f"<{n}h", data[: n * 2])
    return math.sqrt(sum(x * x for x in echantillons) / n)


class Ecoute:
    def __init__(self, modele):
        SetLogLevel(-1)
        model = Model(modele)
        self.arret = KaldiRecognizer(model, RATE, json.dumps(MOTS_ARRET + FREQUENTS + ["[unk]"], ensure_ascii=False))
        self.carte = KaldiRecognizer(model, RATE, json.dumps(list(MOTS_CARTE) + ["[unk]"], ensure_ascii=False))
        self.carte.SetWords(True)
        self.dernier = {}
        self.audio_ms = 0
        # Niveau du bruit de fond (s'adapte au micro et à la pièce).
        self.fond = 150.0
        self.silence_ms = 10_000
        self.enonce_ms = 0
        self.candidat = False

    def emettre(self, nom):
        maintenant = time.monotonic()
        if maintenant - self.dernier.get(nom, 0) < ANTI_REBOND_S:
            return
        self.dernier[nom] = maintenant
        dire(type="mot", commande=nom, t=int(time.time() * 1000), audio_ms=self.audio_ms)

    def nourrir(self, data):
        self.audio_ms += len(data) // 2 * 1000 // RATE
        rms = niveau(data)
        parle = rms > max(300.0, self.fond * 3)
        if parle:
            if self.silence_ms >= SILENCE_ENONCE_MS:
                # Nouvel énoncé : on repart d'une page blanche.
                self.enonce_ms = 0
                self.candidat = False
                self.arret.Reset()
            self.silence_ms = 0
            self.enonce_ms += CHUNK_MS
        else:
            self.silence_ms += CHUNK_MS
            self.fond = 0.95 * self.fond + 0.05 * rms

        # Arrêt d'urgence : « stop » reconnu, énoncé bref, puis un court silence.
        if self.arret.AcceptWaveform(data):
            mots = json.loads(self.arret.Result()).get("text", "").split()
            if len(mots) == 1 and mots[0] in MOTS_ARRET and self.enonce_ms <= ENONCE_MAX_MS:
                self.emettre("stop")
            self.candidat = False
        else:
            partiel = json.loads(self.arret.PartialResult()).get("partial", "").split()
            self.candidat = len(partiel) == 1 and partiel[0] in MOTS_ARRET
        if self.candidat and self.silence_ms >= SILENCE_FIN_MS and 0 < self.enonce_ms <= ENONCE_MAX_MS:
            self.emettre("stop")
            self.candidat = False
            self.arret.Reset()

        # Cartes d'accord : prudence plutôt que vitesse.
        if self.carte.AcceptWaveform(data):
            mots = json.loads(self.carte.Result()).get("result", [])
            if len(mots) == 1 and mots[0].get("word") in MOTS_CARTE and mots[0].get("conf", 0) >= CONFIANCE_MIN:
                self.emettre(MOTS_CARTE[mots[0]["word"]])


def micro(ecoute):
    import sounddevice as sd

    with sd.RawInputStream(samplerate=RATE, blocksize=CHUNK, dtype="int16", channels=1) as flux:
        dire(type="pret")
        while True:
            data, _ = flux.read(CHUNK)
            ecoute.nourrir(bytes(data))


def fichier(ecoute, chemin):
    with wave.open(chemin, "rb") as w:
        if w.getframerate() != RATE or w.getnchannels() != 1 or w.getsampwidth() != 2:
            raise SystemExit("fichier attendu : WAV 16 kHz, mono, 16 bits")
        dire(type="pret")
        debut = time.monotonic()
        dire(type="debut", t=int(time.time() * 1000))
        envoye = 0
        while True:
            data = w.readframes(CHUNK)
            if not data:
                break
            # Rythme réel : on n'avance pas plus vite qu'un micro.
            envoye += len(data) // 2
            attente = debut + envoye / RATE - time.monotonic()
            if attente > 0:
                time.sleep(attente)
            ecoute.nourrir(data)
        # Une seconde et demie de silence pour clore la phrase.
        for _ in range(1500 // CHUNK_MS):
            ecoute.nourrir(b"\0\0" * CHUNK)
        dire(type="fin")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--modele", required=True)
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument("--micro", action="store_true")
    g.add_argument("--fichier")
    args = p.parse_args()
    ecoute = Ecoute(args.modele)
    try:
        micro(ecoute) if args.micro else fichier(ecoute, args.fichier)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
