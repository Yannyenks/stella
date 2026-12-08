// Index des documents dans PostgreSQL : recherche plein texte en français (sans accents), noms
// approchés (trigrammes), et suivi des scans pour ne relire que les fichiers modifiés.
import pg from 'pg';

const DDL = `
CREATE EXTENSION IF NOT EXISTS unaccent;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgname = 'stella_fr') THEN
    CREATE TEXT SEARCH CONFIGURATION stella_fr (COPY = french);
    ALTER TEXT SEARCH CONFIGURATION stella_fr ALTER MAPPING FOR hword, hword_part, word WITH unaccent, french_stem;
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS doc_files (
  id bigserial PRIMARY KEY,
  path text NOT NULL UNIQUE,
  name text NOT NULL,
  folder text NOT NULL,
  ext text NOT NULL,
  kind text NOT NULL,
  size bigint NOT NULL,
  modified_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('texte', 'nom', 'illisible')),
  content text NOT NULL DEFAULT '',
  scan_id bigint NOT NULL,
  indexed_at timestamptz NOT NULL DEFAULT now(),
  tsv tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('stella_fr', regexp_replace(name, '[_.-]+', ' ', 'g')), 'A') ||
    setweight(to_tsvector('stella_fr', left(content, 400000)), 'B')
  ) STORED
);
CREATE INDEX IF NOT EXISTS doc_files_tsv ON doc_files USING gin (tsv);
CREATE INDEX IF NOT EXISTS doc_files_name_trgm ON doc_files USING gin (lower(name) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS doc_files_modified ON doc_files (modified_at DESC);
CREATE TABLE IF NOT EXISTS doc_scans (
  id bigserial PRIMARY KEY,
  roots text[] NOT NULL,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'en_cours',
  seen integer NOT NULL DEFAULT 0,
  indexed integer NOT NULL DEFAULT 0,
  unchanged integer NOT NULL DEFAULT 0,
  failed integer NOT NULL DEFAULT 0,
  excluded integer NOT NULL DEFAULT 0,
  removed integer NOT NULL DEFAULT 0
);
`;

export function createIndexStore(connectionString) {
  const pool = new pg.Pool({ connectionString, max: 4, application_name: 'stella-documents' });
  pool.on('error', () => undefined);

  return {
    pool,
    close: () => pool.end(),

    async migrate() {
      const client = await pool.connect();
      try {
        await client.query('SELECT pg_advisory_lock(73917201)');
        await client.query(DDL);
      } finally {
        await client.query('SELECT pg_advisory_unlock(73917201)').catch(() => undefined);
        client.release();
      }
    },

    async startScan(roots) {
      await pool.query(
        "UPDATE doc_scans SET status = 'interrompu', finished_at = now() WHERE status = 'en_cours' AND started_at < now() - interval '3 hours'",
      );
      const { rows } = await pool.query('INSERT INTO doc_scans (roots) VALUES ($1) RETURNING id', [roots]);
      return Number(rows[0].id);
    },

    async finishScan(scanId, counts, status = 'termine') {
      await pool.query(
        `UPDATE doc_scans SET finished_at = now(), status = $2, seen = $3, indexed = $4, unchanged = $5,
           failed = $6, excluded = $7, removed = $8 WHERE id = $1`,
        [scanId, status, counts.seen, counts.indexed, counts.unchanged, counts.failed, counts.excluded, counts.removed],
      );
    },

    /** Fichiers déjà connus sous une racine : chemin → { size, modified } pour l'incrémental. */
    async known(root) {
      const { rows } = await pool.query(
        "SELECT path, size, modified_at FROM doc_files WHERE path LIKE $1 ESCAPE '\\'",
        [`${root.replace(/[\\%_]/g, (c) => `\\${c}`)}%`],
      );
      return new Map(rows.map((r) => [r.path, { size: Number(r.size), modified: r.modified_at.getTime() }]));
    },

    async touch(paths, scanId) {
      if (paths.length) await pool.query('UPDATE doc_files SET scan_id = $2 WHERE path = ANY($1)', [paths, scanId]);
    },

    async upsert(doc, scanId) {
      await pool.query(
        `INSERT INTO doc_files (path, name, folder, ext, kind, size, modified_at, status, content, scan_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (path) DO UPDATE SET name = EXCLUDED.name, folder = EXCLUDED.folder, ext = EXCLUDED.ext,
           kind = EXCLUDED.kind, size = EXCLUDED.size, modified_at = EXCLUDED.modified_at, status = EXCLUDED.status,
           content = EXCLUDED.content, scan_id = EXCLUDED.scan_id, indexed_at = now()`,
        [doc.path, doc.name, doc.folder, doc.ext, doc.kind, doc.size, new Date(doc.modified), doc.status, doc.content, scanId],
      );
    },

    /** Retire de l'index les fichiers d'une racine qui n'existent plus (non vus pendant ce scan). */
    async prune(root, scanId) {
      const { rowCount } = await pool.query(
        "DELETE FROM doc_files WHERE path LIKE $1 ESCAPE '\\' AND scan_id <> $2",
        [`${root.replace(/[\\%_]/g, (c) => `\\${c}`)}%`, scanId],
      );
      return rowCount;
    },

    async remove(path) {
      await pool.query('DELETE FROM doc_files WHERE path = $1', [path]);
    },

    /**
     * Recherche : plein texte (contenu et nom), puis noms approchés si rien ne correspond.
     * Filtres : type (kind), extension, dossier (préfixe), période de modification.
     */
    async search({ query = '', kind, ext, folder, modifiedAfter, modifiedBefore, limit = 15 }) {
      const filters = [];
      const params = [];
      const add = (sql, value) => {
        params.push(value);
        filters.push(sql.replace('?', `$${params.length}`));
      };
      if (kind) add('kind = ?', kind);
      if (ext) add('ext = ?', String(ext).toLowerCase().replace(/^\./, ''));
      if (folder) add("lower(path) LIKE lower(?) ESCAPE '\\'", `${folder.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
      if (modifiedAfter) add('modified_at >= ?', new Date(modifiedAfter));
      if (modifiedBefore) add('modified_at <= ?', new Date(modifiedBefore));
      const where = filters.length ? `AND ${filters.join(' AND ')}` : '';
      const max = Math.min(Math.max(Number(limit) || 15, 1), 50);
      const columns = 'path, name, kind, ext, size, modified_at, status';

      if (!query.trim()) {
        const { rows } = await pool.query(
          `SELECT ${columns}, '' AS extrait FROM doc_files WHERE true ${where} ORDER BY modified_at DESC LIMIT ${max}`,
          params,
        );
        return rows;
      }
      params.push(query);
      const q = `$${params.length}`;
      const { rows } = await pool.query(
        `SELECT ${columns},
           ts_headline('stella_fr', left(content, 100000), websearch_to_tsquery('stella_fr', ${q}),
             'MaxFragments=2, MinWords=6, MaxWords=24, StartSel=«, StopSel=»') AS extrait,
           ts_rank_cd(tsv, websearch_to_tsquery('stella_fr', ${q})) AS score
         FROM doc_files WHERE tsv @@ websearch_to_tsquery('stella_fr', ${q}) ${where}
         ORDER BY score DESC, modified_at DESC LIMIT ${max}`,
        params,
      );
      if (rows.length) return rows;
      const fuzzy = await pool.query(
        `SELECT ${columns}, '' AS extrait, similarity(lower(name), lower(${q})) AS score
         FROM doc_files WHERE (lower(name) % lower(${q}) OR lower(name) LIKE '%' || lower(${q}) || '%') ${where}
         ORDER BY score DESC, modified_at DESC LIMIT ${max}`,
        params,
      );
      return fuzzy.rows;
    },

    async get(path) {
      const { rows } = await pool.query('SELECT * FROM doc_files WHERE path = $1', [path]);
      return rows[0] ?? null;
    },

    async stats() {
      const kinds = await pool.query(
        "SELECT kind, count(*)::int AS fichiers, count(*) FILTER (WHERE status = 'texte')::int AS avec_texte, sum(size)::bigint AS octets FROM doc_files GROUP BY kind ORDER BY fichiers DESC",
      );
      const scan = await pool.query('SELECT * FROM doc_scans ORDER BY id DESC LIMIT 1');
      return { types: kinds.rows.map((r) => ({ ...r, octets: Number(r.octets) })), dernierScan: scan.rows[0] ?? null };
    },
  };
}
