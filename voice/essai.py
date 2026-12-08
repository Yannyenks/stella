import time, torch, torchaudio
t=time.time()
from chatterbox.mtl_tts import ChatterboxMultilingualTTS
m = ChatterboxMultilingualTTS.from_pretrained(device="cpu")
m.prepare_conditionals("voix/stella-reference.wav", exaggeration=0.5)
print(f"chargement {time.time()-t:.0f} s", flush=True)
for i, txt in enumerate(["Bonjour, je suis Stella, votre assistante.",
    "J'ai préparé le rapport des ventes de novembre. Voulez-vous que je l'envoie à toute l'équipe ?"]):
    t=time.time(); w = m.generate(txt, language_id="fr")
    d=w.shape[1]/m.sr; torchaudio.save(f"voix/essai-{i+1}.wav", w, m.sr)
    print(f"phrase {i+1}: {d:.1f} s d'audio en {time.time()-t:.1f} s", flush=True)
