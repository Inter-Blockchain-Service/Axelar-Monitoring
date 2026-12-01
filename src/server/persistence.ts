import { Pool } from 'pg';
import { ValidatorMetrics } from './metrics';
import { EvmVoteData } from './evm-vote-manager';
import { AmpdVoteData, AmpdSigningData } from './ampd-manager';
import { PersistedAlertState } from './alert-manager';
import { BLOCKS_HISTORY_SIZE } from '../constants';

export const SNAPSHOT_KEYS = {
  signStatus: 'sign_status',
  metricsMeta: 'metrics_meta',
  evmVotes: 'evm_votes',
  ampdVotes: 'ampd_votes',
  ampdSignings: 'ampd_signings',
  alertState: 'alert_state',
} as const;

export interface MetricsMetaSnapshot {
  lastBlock: number;
  lastBlockTime: string;
  evmLastGlobalPollId: number;
}

export interface PersistedAppState {
  signStatus: number[];
  metricsMeta: MetricsMetaSnapshot;
  evmVotes: EvmVoteData;
  ampdVotes: AmpdVoteData;
  ampdSignings: AmpdSigningData;
  alertState: PersistedAlertState | null;
}

type SnapshotCollector = () => PersistedAppState;

let pool: Pool | null = null;
let enabled = false;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let periodicTimer: ReturnType<typeof setInterval> | null = null;
let collector: SnapshotCollector | null = null;
let saving = false;

const DEBOUNCE_MS = 1000;
const PERIODIC_MS = 30_000;

export function isPersistenceEnabled(): boolean {
  return enabled;
}

export async function initPersistence(): Promise<boolean> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.warn('DATABASE_URL not set — persistence disabled');
    enabled = false;
    return false;
  }

  pool = new Pool({ connectionString: databaseUrl });
  await pool.query(`
    CREATE TABLE IF NOT EXISTS app_snapshots (
      key TEXT PRIMARY KEY,
      payload JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  enabled = true;
  console.log('Persistence initialized (Postgres snapshots)');
  return true;
}

export async function loadSnapshot<T>(key: string): Promise<T | null> {
  if (!pool || !enabled) return null;
  const result = await pool.query<{ payload: T }>(
    'SELECT payload FROM app_snapshots WHERE key = $1',
    [key]
  );
  if (result.rows.length === 0) return null;
  return result.rows[0].payload;
}

export async function saveSnapshot(key: string, payload: unknown): Promise<void> {
  if (!pool || !enabled) return;
  await pool.query(
    `INSERT INTO app_snapshots (key, payload, updated_at)
     VALUES ($1, $2::jsonb, now())
     ON CONFLICT (key) DO UPDATE
       SET payload = EXCLUDED.payload,
           updated_at = now()`,
    [key, JSON.stringify(payload)]
  );
}

export async function loadPersistedState(): Promise<Partial<PersistedAppState>> {
  if (!enabled) return {};

  const [signStatus, metricsMeta, evmVotes, ampdVotes, ampdSignings, alertState] =
    await Promise.all([
      loadSnapshot<number[]>(SNAPSHOT_KEYS.signStatus),
      loadSnapshot<MetricsMetaSnapshot>(SNAPSHOT_KEYS.metricsMeta),
      loadSnapshot<EvmVoteData>(SNAPSHOT_KEYS.evmVotes),
      loadSnapshot<AmpdVoteData>(SNAPSHOT_KEYS.ampdVotes),
      loadSnapshot<AmpdSigningData>(SNAPSHOT_KEYS.ampdSignings),
      loadSnapshot<PersistedAlertState>(SNAPSHOT_KEYS.alertState),
    ]);

  const state: Partial<PersistedAppState> = {};
  if (signStatus) state.signStatus = normalizeSignStatus(signStatus);
  if (metricsMeta) state.metricsMeta = metricsMeta;
  if (evmVotes) state.evmVotes = evmVotes;
  if (ampdVotes) state.ampdVotes = ampdVotes;
  if (ampdSignings) state.ampdSignings = ampdSignings;
  if (alertState) state.alertState = alertState;
  return state;
}

function normalizeSignStatus(stored: number[]): number[] {
  if (stored.length === BLOCKS_HISTORY_SIZE) return stored;
  if (stored.length > BLOCKS_HISTORY_SIZE) {
    return stored.slice(0, BLOCKS_HISTORY_SIZE);
  }
  // Pad with unknown (-1) at the end (oldest slots) when history window grew
  return [...stored, ...Array(BLOCKS_HISTORY_SIZE - stored.length).fill(-1)];
}

export async function persistState(state: PersistedAppState): Promise<void> {
  if (!enabled || !pool) return;
  await Promise.all([
    saveSnapshot(SNAPSHOT_KEYS.signStatus, state.signStatus),
    saveSnapshot(SNAPSHOT_KEYS.metricsMeta, state.metricsMeta),
    saveSnapshot(SNAPSHOT_KEYS.evmVotes, state.evmVotes),
    saveSnapshot(SNAPSHOT_KEYS.ampdVotes, state.ampdVotes),
    saveSnapshot(SNAPSHOT_KEYS.ampdSignings, state.ampdSignings),
    saveSnapshot(SNAPSHOT_KEYS.alertState, state.alertState),
  ]);
}

async function flushSave(): Promise<void> {
  if (!enabled || !collector || saving) return;
  saving = true;
  try {
    await persistState(collector());
  } catch (error) {
    console.error('Failed to persist app state:', error);
  } finally {
    saving = false;
  }
}

export function scheduleSave(): void {
  if (!enabled || !collector) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushSave();
  }, DEBOUNCE_MS);
}

export function registerSnapshotCollector(fn: SnapshotCollector): void {
  collector = fn;
  if (!enabled) return;
  if (periodicTimer) clearInterval(periodicTimer);
  periodicTimer = setInterval(() => {
    void flushSave();
  }, PERIODIC_MS);
}

export async function closePersistence(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (periodicTimer) {
    clearInterval(periodicTimer);
    periodicTimer = null;
  }
  if (enabled && collector) {
    try {
      await persistState(collector());
    } catch (error) {
      console.error('Failed to flush persistence on shutdown:', error);
    }
  }
  if (pool) {
    await pool.end();
    pool = null;
  }
  enabled = false;
}

/** Build metrics meta payload from live metrics. */
export function metricsMetaFrom(metrics: ValidatorMetrics): MetricsMetaSnapshot {
  return {
    lastBlock: metrics.lastBlock,
    lastBlockTime:
      metrics.lastBlockTime instanceof Date
        ? metrics.lastBlockTime.toISOString()
        : new Date(metrics.lastBlockTime).toISOString(),
    evmLastGlobalPollId: metrics.evmLastGlobalPollId,
  };
}
