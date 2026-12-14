import {
  ControlRefusal,
  findSecretPath,
  getControlState,
  setControlAccess,
  takeoverAllActive,
  resetControlState,
  applyControlCommand,
  guardControlledTool,
  setProtectedFolders,
} from './control';

const call = (serverName: string, toolArguments: Record<string, unknown> = {}, userId = 'u1') =>
  guardControlledTool({ userId, serverName, toolName: 'Click-Tool', toolArguments }, async () => 'ok');

beforeEach(() => {
  process.env.STELLA_CONTROL_FILE = require('path').join(require('os').tmpdir(), `ctl-${Date.now()}.json`);
  resetControlState();
});

describe('mode contrôle machine', () => {
  it('laisse passer les serveurs qui ne touchent pas la machine sans les tracer', async () => {
    await expect(call('missions')).resolves.toBe('ok');
    expect(getControlState('u1').log).toHaveLength(0);
  });

  it('trace une action sur la machine et passe en mode actif', async () => {
    await expect(call('bureau', { loc: [10, 20] })).resolves.toBe('ok');
    const state = getControlState('u1');
    expect(state.mode).toBe('active');
    expect(state.log[0]).toMatchObject({ server: 'bureau', label: 'Clique', status: 'reussie' });
  });

  it("refuse toute action quand l'utilisateur a repris la main, puis l'accepte quand il la rend", async () => {
    applyControlCommand('u1', 'takeover');
    await expect(call('bureau')).rejects.toBeInstanceOf(ControlRefusal);
    expect(getControlState('u1').log[0].status).toBe('refusee');
    applyControlCommand('u1', 'handback');
    await expect(call('bureau')).resolves.toBe('ok');
  });

  it('attend pendant la pause et reprend à la relance', async () => {
    applyControlCommand('u1', 'pause');
    let done = false;
    const pending = call('terminal').then((r) => {
      done = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(done).toBe(false);
    applyControlCommand('u1', 'resume');
    await expect(pending).resolves.toBe('ok');
  });

  it('refuse une action en pause si la main est reprise', async () => {
    applyControlCommand('u1', 'pause');
    const pending = call('terminal');
    applyControlCommand('u1', 'takeover');
    await expect(pending).rejects.toBeInstanceOf(ControlRefusal);
  });

  it("respecte l'accès retiré par l'utilisateur", async () => {
    setControlAccess('u1', { navigateur: false });
    await expect(call('navigateur')).rejects.toThrow(/navigateur/);
    await expect(call('fichiers')).resolves.toBe('ok');
  });

  it('la touche Échap reprend la main sur les sessions actives', async () => {
    await call('bureau', {}, 'u2');
    expect(takeoverAllActive()).toEqual(['u2']);
    expect(getControlState('u2').mode).toBe('stopped');
  });

  it('refuse toujours les chemins vers des secrets', async () => {
    await expect(call('fichiers', { path: 'C:/projet/.env' })).rejects.toThrow(/secrets/);
    await expect(call('terminal', { path: 'C:\\Users\\a\\.ssh\\id_rsa' })).rejects.toThrow(/secrets/);
    expect(findSecretPath({ path: 'D:/Docs/mots de passe.xlsx' })).toBe('D:/Docs/mots de passe.xlsx');
    expect(findSecretPath({ path: 'C:/Docs/rapport.docx' })).toBeUndefined();
    expect(findSecretPath({ text: 'Changez votre password demain' })).toBeUndefined();
    // Une phrase qui parle de mot de passe n'est pas un chemin vers un secret.
    expect(findSecretPath({ intention: 'Je ferme la fenêtre « Enregistrer le mot de passe ? » d’Edge' })).toBeUndefined();
    expect(findSecretPath({ target: { window: 'Enregistrer le mot de passe ?', name: 'Non merci' } })).toBeUndefined();
    expect(findSecretPath({ document: 'mots_de_passe.txt' })).toBe('mots_de_passe.txt');
    expect(findSecretPath({ path: '.env' })).toBe('.env');
  });
});

describe('bureaux parallèles', () => {
  afterEach(() => setProtectedFolders(undefined));

  const write = (path: string) =>
    guardControlledTool({ userId: 'u1', serverName: 'fichiers', toolName: 'write_file', toolArguments: { path, content: 'x' } }, async () => 'ok');

  it("garde l'original intact pendant l'exploration, laisse écrire dans les branches", async () => {
    setProtectedFolders(() => [String.raw`C:\Users\A\STELLA\Projet`]);
    await expect(write('C:/Users/A/STELLA/Projet/rapport.txt')).rejects.toBeInstanceOf(ControlRefusal);
    if (process.platform === 'win32') {
      await expect(write(String.raw`c:\users\a\stella\projet`)).rejects.toBeInstanceOf(ControlRefusal);
    }
    await expect(write(String.raw`C:\Users\A\STELLA\.stella-branches\br-1\b1\Projet\rapport.txt`)).resolves.toBe('ok');
    await expect(write(String.raw`C:\Users\A\STELLA\Projet2\rapport.txt`)).resolves.toBe('ok');
    setProtectedFolders(() => []);
    await expect(write('C:/Users/A/STELLA/Projet/rapport.txt')).resolves.toBe('ok');
  });
});
