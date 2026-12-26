import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { PGlite } from '@electric-sql/pglite';
import { Pool, type PoolClient, types } from 'pg';
import { settings } from '../config.js';
import { UserError } from '../errors.js';
import { bankruptcyBanDays, bankruptcyBanUntil, bankruptcyCooldown, bankruptcyNextDate } from './bankruptcy.js';
import { jstDate, loginDay, loginReward, nextLoginTime } from './login.js';
import { transferFee } from './money.js';
import { type RankingEntry, type RankingUserRecord, rankingLimit } from './rankings.js';
import { TextTemplates, textTemplateSchema } from './text-templates.js';
import { dailyWealthTax, wealthTaxThreshold } from './wealth-tax.js';
import { dailyWelfare } from './welfare.js';

export { jstDate } from './login.js';

type RecordRow = Record<string, unknown>;
types.setTypeParser(1082, (value) => value);
interface Connection {
  query<T extends RecordRow = RecordRow>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Account {
  id: string;
  points: bigint;
  lastLogin: string | null;
  consecutive: number;
  gambleDate: string | null;
  gambleCount: number;
  newAccount: boolean;
}
const schema = `
CREATE TABLE IF NOT EXISTS games_bot_economy (user_id numeric(20,0) PRIMARY KEY, points numeric NOT NULL DEFAULT 0, last_login date, consecutive_days smallint NOT NULL DEFAULT 0, gamble_date date, gamble_count smallint NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS games_bot_economy_points_idx ON games_bot_economy(points DESC);
CREATE TABLE IF NOT EXISTS games_bot_allowed_channels(channel_id bigint PRIMARY KEY);
CREATE TABLE IF NOT EXISTS games_bot_weather_cities(city_name text PRIMARY KEY, city_id text NOT NULL);
CREATE TABLE IF NOT EXISTS games_bot_events(event_id text PRIMARY KEY, created_at text NOT NULL);
CREATE TABLE IF NOT EXISTS games_bot_sessions(session_id text PRIMARY KEY, payload text NOT NULL);
CREATE TABLE IF NOT EXISTS games_bot_user_profiles(user_id numeric(20,0) PRIMARY KEY, display_name text NOT NULL, username text NOT NULL, fetched_at text NOT NULL);
CREATE TABLE IF NOT EXISTS games_bot_tax_exemptions(user_id numeric(20,0) NOT NULL, tax_date date NOT NULL, PRIMARY KEY(user_id,tax_date));
CREATE TABLE IF NOT EXISTS games_bot_bankruptcy(user_id numeric(20,0) PRIMARY KEY, times integer NOT NULL, last_date date NOT NULL, ban_days smallint NOT NULL DEFAULT 5, cooldown_days smallint NOT NULL DEFAULT 30);
${textTemplateSchema}
`;
function dateString(value: unknown): string | null {
  return value instanceof Date ? value.toISOString().slice(0, 10) : value ? String(value).slice(0, 10) : null;
}
// 本番DBはTLS必須・自己署名証明書のため、pg v8ではrequireとuselibpqcompatを併用する。
export function normalizeDatabaseUrl(url: string, production = settings.production): string {
  if (!url || !production) return url;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') return url;
  if (
    !parsed.hostname ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '::1'
  )
    return url;
  const params = parsed.searchParams;
  if (!params.has('sslmode')) params.set('sslmode', 'require');
  if (!params.has('uselibpqcompat')) params.set('uselibpqcompat', 'true');
  return parsed.toString();
}
export class Store {
  private local?: PGlite;
  private pool?: Pool;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(
    private url = settings.databaseUrl,
    private dir = settings.dataDir,
  ) {}
  async initialize() {
    if (this.url) {
      this.pool = new Pool({ connectionString: normalizeDatabaseUrl(this.url), max: 4 });
      await this.pool.query(schema);
      await this.pool.query(`DO $$ BEGIN
        PERFORM pg_advisory_xact_lock(hashtextextended('games-bot-points-schema',0));
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='games_bot_economy' AND column_name='points' AND data_type='bigint') THEN
          ALTER TABLE games_bot_economy ALTER COLUMN points TYPE numeric USING points::numeric;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='games_bot_economy'::regclass AND conname='games_bot_points_whole') THEN
          ALTER TABLE games_bot_economy ADD CONSTRAINT games_bot_points_whole CHECK(points=trunc(points) AND points NOT IN ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='games_bot_bankruptcy' AND column_name='cooldown_days') THEN
          ALTER TABLE games_bot_bankruptcy ADD COLUMN cooldown_days smallint NOT NULL DEFAULT 30;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='games_bot_bankruptcy' AND column_name='ban_days') THEN
          ALTER TABLE games_bot_bankruptcy ADD COLUMN ban_days smallint NOT NULL DEFAULT 5;
        END IF;
      END $$;`);
    } else {
      if (settings.production) throw new UserError('本番起動にはDATABASE_URLが必要です。');
      mkdirSync(this.dir, { recursive: true });
      const { PGlite } = await import('@electric-sql/pglite');
      this.local = await PGlite.create(join(this.dir, 'pglite'), {
        parsers: { 1700: (value) => value, 20: (value) => value, 1082: (value) => value },
      });
      await this.local.exec(schema);
      await this.local.exec(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='games_bot_economy'::regclass AND conname='games_bot_points_whole') THEN
          ALTER TABLE games_bot_economy ADD CONSTRAINT games_bot_points_whole CHECK(points=trunc(points) AND points NOT IN ('NaN'::numeric,'Infinity'::numeric,'-Infinity'::numeric));
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='games_bot_bankruptcy' AND column_name='cooldown_days') THEN
          ALTER TABLE games_bot_bankruptcy ADD COLUMN cooldown_days smallint NOT NULL DEFAULT 30;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='games_bot_bankruptcy' AND column_name='ban_days') THEN
          ALTER TABLE games_bot_bankruptcy ADD COLUMN ban_days smallint NOT NULL DEFAULT 5;
        END IF;
      END $$;`);
      if (existsSync(join(this.dir, 'bot.sqlite'))) {
        const { importLocalSqlite } = await import('./local-import.js');
        await importLocalSqlite(this.local, join(this.dir, 'bot.sqlite'));
      }
    }
    await this.transaction((c) =>
      c.query(`INSERT INTO games_bot_tax_exemptions(user_id,tax_date)
      SELECT user_id,last_login+1 FROM games_bot_economy WHERE last_login IS NOT NULL ON CONFLICT DO NOTHING`),
    );
    await new TextTemplates(this).migrate();
  }
  private connection(client?: PoolClient): Connection {
    return {
      query: async <T extends RecordRow>(sql: string, params: unknown[] = []) => {
        if (client) return (await client.query(sql, params)).rows as T[];
        throw new UserError('データベースを初期化してください。');
      },
    };
  }
  async transaction<T>(work: (c: Connection) => Promise<T>): Promise<T> {
    if (this.pool) {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const result = await work(this.connection(client));
        await client.query('COMMIT');
        return result;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    }
    const operation = this.tail.then(async () => {
      if (!this.local) throw new UserError('データベースを初期化してください。');
      return this.local.transaction((tx) =>
        work({
          query: async <R extends RecordRow>(sql: string, params: unknown[] = []) =>
            (await tx.query<R>(sql, params)).rows,
        }),
      );
    });
    this.tail = operation.catch(() => {});
    return operation;
  }
  async accounts<T>(
    ids: string[],
    work: (accounts: Map<string, Account>, c: Connection) => Promise<T> | T,
  ): Promise<T> {
    return this.transaction(async (c) => {
      const accounts = new Map<string, Account>();
      for (const id of [...new Set(ids)].sort()) {
        if (!/^\d{1,20}$/.test(id)) throw new UserError('ユーザーIDが無効です。');
        const inserted = await c.query(
          'INSERT INTO games_bot_economy(user_id) VALUES($1) ON CONFLICT(user_id) DO NOTHING RETURNING user_id',
          [id],
        );
        const [r] = await c.query('SELECT * FROM games_bot_economy WHERE user_id=$1 FOR UPDATE', [id]);
        accounts.set(id, {
          id,
          points: BigInt(String(r!.points)),
          lastLogin: dateString(r!.last_login),
          consecutive: Number(r!.consecutive_days),
          gambleDate: dateString(r!.gamble_date),
          gambleCount: Number(r!.gamble_count),
          newAccount: inserted.length > 0,
        });
      }
      const result = await work(accounts, c);
      for (const a of accounts.values()) {
        await c.query(
          'UPDATE games_bot_economy SET points=$2,last_login=$3,consecutive_days=$4,gamble_date=$5,gamble_count=$6 WHERE user_id=$1',
          [a.id, a.points.toString(), a.lastLogin, a.consecutive, a.gambleDate, a.gambleCount],
        );
      }
      return result;
    });
  }
  async account(id: string): Promise<Account | undefined> {
    return this.transaction(async (c) => {
      const [r] = await c.query('SELECT * FROM games_bot_economy WHERE user_id=$1', [id]);
      return r
        ? {
            id,
            points: BigInt(String(r.points)),
            lastLogin: dateString(r.last_login),
            consecutive: Number(r.consecutive_days),
            gambleDate: dateString(r.gamble_date),
            gambleCount: Number(r.gamble_count),
            newAccount: false,
          }
        : undefined;
    });
  }
  async balance(id: string) {
    return (await this.account(id))?.points ?? 0n;
  }
  async once(c: Connection, key: string) {
    return (
      (
        await c.query(
          'INSERT INTO games_bot_events(event_id,created_at) VALUES($1,$2) ON CONFLICT(event_id) DO NOTHING RETURNING event_id',
          [key, new Date().toISOString()],
        )
      ).length > 0
    );
  }
  async reward(key: string, deltas: Record<string, bigint>) {
    return this.accounts(Object.keys(deltas), async (a, c) => {
      if (!(await this.once(c, key))) return false;
      for (const [id, delta] of Object.entries(deltas)) a.get(id)!.points += delta;
      return true;
    });
  }
  async transfer(key: string, sender: string, target: string, amount: bigint) {
    if (sender === target || amount <= 0n) throw new UserError('送金先と金額を確認してください。');
    return this.accounts([sender, target], async (a, c) => {
      const fee = transferFee(amount);
      if (!(await this.once(c, key))) throw new UserError('この送金はすでに処理されています。');
      if (a.get(sender)!.points < amount + fee)
        throw new UserError(`残高不足です。手数料込みで ${amount + fee}pt 必要です。`);
      a.get(sender)!.points -= amount + fee;
      a.get(target)!.points += amount;
      return { fee, balance: a.get(sender)!.points };
    });
  }
  private pointOrder(desc: boolean) {
    const order = desc ? 'DESC' : 'ASC';
    return `points ${order},user_id`;
  }
  async ranking(botId: string, limit = 10, cohort?: string[]) {
    const cohortSql = cohort?.length ? ' AND user_id IN (SELECT jsonb_array_elements_text($3::jsonb)::numeric)' : '';
    return this.transaction((c) =>
      c.query<{ user_id: string; points: string }>(
        `SELECT user_id,points FROM games_bot_economy WHERE user_id<>$1${cohortSql} ORDER BY ${this.pointOrder(true)} LIMIT $2`,
        cohort?.length ? [botId, limit, JSON.stringify([...new Set(cohort)])] : [botId, limit],
      ),
    );
  }
  async rankingExport(botId: string) {
    return this.transaction((c) =>
      c.query<RankingEntry>(
        `SELECT user_id,points FROM games_bot_economy WHERE user_id<>$1 ORDER BY ${this.pointOrder(true)} LIMIT $2`,
        [botId, rankingLimit],
      ),
    );
  }
  async rankingUsers(ids: string[]) {
    if (!ids.length) return [];
    return this.transaction((c) =>
      c.query<RankingUserRecord>(
        'SELECT user_id,display_name,username,fetched_at FROM games_bot_user_profiles WHERE user_id IN (SELECT jsonb_array_elements_text($1::jsonb)::numeric)',
        [JSON.stringify([...new Set(ids)])],
      ),
    );
  }
  async saveRankingUsers(users: RankingUserRecord[]) {
    if (!users.length) return;
    await this.transaction((c) =>
      c.query(
        `INSERT INTO games_bot_user_profiles(user_id,display_name,username,fetched_at)
      SELECT user_id,display_name,username,fetched_at FROM jsonb_to_recordset($1::jsonb) AS profiles(user_id numeric,display_name text,username text,fetched_at text)
      ON CONFLICT(user_id) DO UPDATE SET display_name=EXCLUDED.display_name,username=EXCLUDED.username,fetched_at=EXCLUDED.fetched_at
      WHERE EXCLUDED.fetched_at>=games_bot_user_profiles.fetched_at
        AND (EXCLUDED.display_name IS DISTINCT FROM games_bot_user_profiles.display_name OR EXCLUDED.username IS DISTINCT FROM games_bot_user_profiles.username)`,
        [JSON.stringify(users)],
      ),
    );
  }
  async rank(id: string, botId: string, cohort?: string[]) {
    return this.transaction((c) => this.rankIn(c, id, botId, cohort));
  }
  private async rankIn(c: Connection, id: string, botId: string, cohort?: string[]) {
    const cohortSql = cohort?.length ? ' AND user_id IN (SELECT jsonb_array_elements_text($3::jsonb)::numeric)' : '';
    const [r] = await c.query(
      `SELECT ordinal FROM (SELECT user_id,ROW_NUMBER() OVER (ORDER BY ${this.pointOrder(true)}) AS ordinal FROM games_bot_economy WHERE user_id<>$1${cohortSql}) ranked WHERE user_id=$2`,
      cohort?.length ? [botId, id, JSON.stringify([...new Set(cohort)])] : [botId, id],
    );
    return r ? Number(r.ordinal) : -1;
  }
  async poorRanking(botId: string, cohort?: string[]) {
    const cohortSql = cohort?.length ? ' AND user_id IN (SELECT jsonb_array_elements_text($2::jsonb)::numeric)' : '';
    return this.transaction((c) =>
      c.query<{ user_id: string; points: string }>(
        `SELECT user_id,points FROM games_bot_economy WHERE user_id<>$1 AND points<0${cohortSql} ORDER BY ${this.pointOrder(false)} LIMIT 10`,
        cohort?.length ? [botId, JSON.stringify([...new Set(cohort)])] : [botId],
      ),
    );
  }
  async poorRank(id: string, botId: string, cohort?: string[]) {
    const cohortSql = cohort?.length ? ' AND user_id IN (SELECT jsonb_array_elements_text($3::jsonb)::numeric)' : '';
    return this.transaction(async (c) => {
      const [r] = await c.query(
        `SELECT ordinal FROM (SELECT user_id,ROW_NUMBER() OVER (ORDER BY ${this.pointOrder(false)}) AS ordinal FROM games_bot_economy WHERE user_id<>$1 AND points<0${cohortSql}) ranked WHERE user_id=$2`,
        cohort?.length ? [botId, id, JSON.stringify([...new Set(cohort)])] : [botId, id],
      );
      return r ? Number(r.ordinal) : -1;
    });
  }
  async wealthTax(botId: string, now = new Date()) {
    const today = jstDate(now),
      key = `tax:${today}`;
    const ids = await this.transaction(async (c) => {
      if ((await c.query('SELECT 1 FROM games_bot_events WHERE event_id=$1', [key])).length) return null;
      return (
        await c.query(`SELECT user_id FROM games_bot_economy WHERE user_id<>$1 AND points>=$2`, [
          botId,
          wealthTaxThreshold.toString(),
        ])
      ).map((r) => String(r.user_id));
    });
    if (ids === null) return 0;
    return this.accounts(ids, async (a, c) => {
      if (!(await this.once(c, key))) return 0;
      const exempt = new Set(
        (await c.query('SELECT user_id FROM games_bot_tax_exemptions WHERE tax_date=$1', [today])).map((r) =>
          String(r.user_id),
        ),
      );
      let count = 0;
      for (const user of a.values()) {
        if (exempt.has(user.id)) continue;
        const tax = dailyWealthTax(user.points);
        if (tax) {
          user.points -= tax;
          count++;
        }
      }
      await c.query('DELETE FROM games_bot_tax_exemptions WHERE tax_date<$1', [today]);
      return count;
    });
  }
  async login(id: string, botId: string, now = new Date(), cohort?: string[], rng: () => number = Math.random) {
    await this.wealthTax(botId, now);
    return this.accounts([id], async (a, c) => {
      const user = a.get(id)!;
      const today = jstDate(now);
      const taxExemptDate = jstDate(nextLoginTime(now));
      const rank = user.newAccount ? -1 : await this.rankIn(c, id, botId, cohort);
      const welfare = user.points < 0n ? dailyWelfare(-user.points, rng) : 0n;
      if (user.lastLogin === today)
        return {
          received: false,
          points: 0n,
          days: user.consecutive,
          balance: user.points,
          rank,
          taxExemptDate,
          welfare: 0n,
        };
      user.consecutive = loginDay(user.lastLogin, user.consecutive, now);
      const points = loginReward(user.consecutive, rank);
      user.lastLogin = today;
      user.points += points + welfare;
      await c.query('INSERT INTO games_bot_tax_exemptions(user_id,tax_date) VALUES($1,$2) ON CONFLICT DO NOTHING', [
        id,
        taxExemptDate,
      ]);
      return { received: true, points, days: user.consecutive, balance: user.points, rank, taxExemptDate, welfare };
    });
  }
  async allowedChannels() {
    return this.transaction(
      async (c) =>
        new Set((await c.query('SELECT channel_id FROM games_bot_allowed_channels')).map((r) => String(r.channel_id))),
    );
  }
  async bankruptcyLast(id: string) {
    const [row] = await this.transaction((c) =>
      c.query('SELECT last_date,ban_days,cooldown_days FROM games_bot_bankruptcy WHERE user_id=$1', [id]),
    );
    return row
      ? {
          lastDate: String(row.last_date).slice(0, 10),
          banDays: Number(row.ban_days),
          cooldownDays: Number(row.cooldown_days),
        }
      : undefined;
  }
  async bankrupt(id: string, now = new Date()) {
    const today = jstDate(now);
    return this.accounts([id], async (a, c) => {
      const user = a.get(id)!;
      if (user.points >= 0n) throw new UserError('借金していないので破産できません。');
      const debt = user.points;
      const banDays = bankruptcyBanDays(-debt),
        cooldownDays = bankruptcyCooldown(-debt);
      const [row] = await c.query('SELECT last_date,cooldown_days FROM games_bot_bankruptcy WHERE user_id=$1', [id]);
      const last = row
        ? { lastDate: String(row.last_date).slice(0, 10), cooldownDays: Number(row.cooldown_days) }
        : undefined;
      if (last) {
        const next = bankruptcyNextDate(last.lastDate, last.cooldownDays);
        if (today < next)
          throw new UserError(
            `前回の破産(${last.lastDate})からしばらくは再破産できません。${next}以降に実行してください。`,
          );
      }
      user.points = 0n;
      user.consecutive = 0;
      const [saved] = await c.query(
        'INSERT INTO games_bot_bankruptcy(user_id,times,last_date,ban_days,cooldown_days) VALUES($1,1,$2,$3,$4) ON CONFLICT(user_id) DO UPDATE SET times=games_bot_bankruptcy.times+1,last_date=$2,ban_days=$3,cooldown_days=$4 RETURNING times',
        [id, today, banDays, cooldownDays],
      );
      return {
        debt,
        times: Number(saved!.times),
        lastDate: today,
        banDays,
        cooldownDays,
        banUntil: bankruptcyBanUntil(today, banDays),
        nextDate: bankruptcyNextDate(today, cooldownDays),
      };
    });
  }
  async toggleChannel(id: string) {
    return this.transaction(async (c) => {
      if (this.pool) await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`allowed-channel:${id}`]);
      if (
        (await c.query('DELETE FROM games_bot_allowed_channels WHERE channel_id=$1 RETURNING channel_id', [id])).length
      )
        return false;
      await c.query('INSERT INTO games_bot_allowed_channels(channel_id) VALUES($1)', [id]);
      return true;
    });
  }
  async saveSession(id: string, payload: unknown) {
    await this.transaction((c) =>
      c.query(
        'INSERT INTO games_bot_sessions(session_id,payload) VALUES($1,$2) ON CONFLICT(session_id) DO UPDATE SET payload=$2',
        [id, JSON.stringify(payload)],
      ),
    );
  }
  async deleteSession(id: string) {
    await this.transaction((c) => c.query('DELETE FROM games_bot_sessions WHERE session_id=$1', [id]));
  }
  async sessions() {
    return this.transaction((c) =>
      c.query<{ session_id: string; payload: string }>('SELECT * FROM games_bot_sessions'),
    );
  }
  async close() {
    await this.tail;
    await this.local?.close();
    await this.pool?.end();
  }
}
