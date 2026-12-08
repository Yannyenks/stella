import type { BannerMethods } from '~/methods/banner';
import type { DomainMigration } from './migrator';
import type { SqlExecutor } from '../pool';
import type { IBanner, IUser } from '~/types';
import { scopedTenant } from './common';
import logger from '~/config/winston';

export const bannerMigrations: DomainMigration[] = [
  {
    domain: 'banner',
    version: 1,
    sql: `CREATE TABLE banners (
      id text PRIMARY KEY CHECK (id ~ '^[0-9a-f]{24}$'),
      banner_id text NOT NULL,
      message text NOT NULL,
      display_from timestamptz NOT NULL DEFAULT now(),
      display_to timestamptz,
      type text NOT NULL DEFAULT 'banner' CHECK (type IN ('banner', 'popup')),
      is_public boolean NOT NULL DEFAULT false,
      persistable boolean NOT NULL DEFAULT false,
      tenant_id text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX banners_active ON banners (type, display_from, display_to);
    CREATE INDEX banners_tenant ON banners (tenant_id);`,
  },
];

interface BannerRow {
  id: string;
  banner_id: string;
  message: string;
  display_from: Date;
  display_to: Date | null;
  type: 'banner' | 'popup';
  is_public: boolean;
  persistable: boolean;
  tenant_id: string | null;
  created_at: Date;
  updated_at: Date;
}

/** The lean shape the Mongo method returns; callers serialize it, never call document methods. */
function toBanner(row: BannerRow): IBanner {
  const banner: Record<string, unknown> = {
    _id: row.id,
    bannerId: row.banner_id,
    message: row.message,
    displayFrom: row.display_from,
    displayTo: row.display_to,
    type: row.type,
    isPublic: row.is_public,
    persistable: row.persistable,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.tenant_id != null) {
    banner.tenantId = row.tenant_id;
  }
  return banner as unknown as IBanner;
}

export function createPostgresBannerMethods(db: SqlExecutor): BannerMethods {
  async function getBanner(user?: IUser | null): Promise<IBanner | null> {
    try {
      const result = await db.query<BannerRow>(
        `SELECT * FROM banners
         WHERE display_from <= now() AND (display_to IS NULL OR display_to >= now())
           AND type = 'banner' AND ($1::text IS NULL OR tenant_id = $1)
         ORDER BY id LIMIT 1`,
        [scopedTenant('Banner.getBanner')],
      );
      const row = result.rows[0];
      if (!row) {
        return null;
      }
      return row.is_public || user != null ? toBanner(row) : null;
    } catch (error) {
      logger.error('[getBanners] Error getting banners', error);
      throw new Error('Error getting banners');
    }
  }

  return { getBanner };
}
