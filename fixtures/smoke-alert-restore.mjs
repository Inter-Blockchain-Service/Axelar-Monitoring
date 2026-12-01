import { createInitialMetrics } from '../dist/server/metrics.js';
import { AlertManager } from '../dist/server/alert-manager.js';
import { isPersistenceEnabled, initPersistence } from '../dist/server/persistence.js';

const metrics = createInitialMetrics('axelar-dojo-1', 'test');
const am = new AlertManager(metrics);
const state = am.exportState();
state.isLowSignRate = true;
state.lastAlertedSignRate = 91.5;
state.evmConsecutiveMissedByChain = { base: 5 };
am.restoreState(state);
const again = am.exportState();

if (!again.isLowSignRate || again.lastAlertedSignRate !== 91.5 || again.evmConsecutiveMissedByChain.base !== 5) {
  console.error('FAIL restore', again);
  process.exit(1);
}

delete process.env.DATABASE_URL;
const enabled = await initPersistence();
if (enabled || isPersistenceEnabled()) {
  console.error('FAIL expected persistence disabled without DATABASE_URL');
  process.exit(1);
}

console.log('Smoke OK — alert restore + persistence gate');
