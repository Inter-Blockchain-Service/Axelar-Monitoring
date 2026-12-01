/**
 * Smoke the compiled persistence module against a live Postgres.
 * DATABASE_URL required.
 */
process.env.DATABASE_URL = process.env.DATABASE_URL || '';

const {
  initPersistence,
  persistState,
  loadPersistedState,
  closePersistence,
  isPersistenceEnabled,
} = await import('../dist/server/persistence.js');

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL required');
  process.exit(1);
}

const ok = await initPersistence();
if (!ok || !isPersistenceEnabled()) {
  console.error('FAIL initPersistence');
  process.exit(1);
}

await persistState({
  signStatus: [3, 3, 0, 3, 3],
  metricsMeta: {
    lastBlock: 12345,
    lastBlockTime: new Date().toISOString(),
    evmLastGlobalPollId: 99,
  },
  evmVotes: {
    base: {
      pollIds: [{ pollId: '1', result: 'validated', timestamp: new Date().toISOString() }],
    },
  },
  ampdVotes: {},
  ampdSignings: {},
  alertState: {
    isMissingBlocks: false,
    lastAlertedConsecutiveMissed: 0,
    isLowSignRate: true,
    lastAlertedSignRate: 90,
    evmVoteRateByChain: { base: { isLow: true, lastRate: 87.4 } },
    ampdVoteRateByChain: {},
    ampdSigningRateByChain: {},
    evmConsecutiveMissedByChain: { base: 4 },
    ampdVotesConsecutiveMissedByChain: {},
    ampdSigningsConsecutiveMissedByChain: {},
    isNoNewBlockAlerted: false,
    lastBlockHeight: 12345,
  },
});

await closePersistence();

const ok2 = await initPersistence();
if (!ok2) {
  console.error('FAIL re-init');
  process.exit(1);
}

const loaded = await loadPersistedState();
if (
  !loaded.alertState?.isLowSignRate ||
  loaded.alertState.evmConsecutiveMissedByChain.base !== 4 ||
  loaded.metricsMeta?.lastBlock !== 12345 ||
  loaded.evmVotes?.base?.pollIds?.[0]?.pollId !== '1'
) {
  console.error('FAIL load mismatch', JSON.stringify(loaded, null, 2));
  process.exit(1);
}

await closePersistence();
console.log('Smoke OK — persistence module save/load/rehydrate works');
