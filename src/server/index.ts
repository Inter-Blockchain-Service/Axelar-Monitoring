import http from 'http';
import dotenv from 'dotenv';
import { TendermintClient } from './tendermint';
import { createInitialMetrics, recalculateStats } from './metrics';
import { setupWebSockets, createBroadcasters } from './websockets-client';
import { setupEventHandlers } from './events';
import { connectToNode, createReconnectionHandler } from './node-manager';
import { AlertManager } from './alert-manager';
import { setupHttpApi } from './http-api';
import { BLOCKS_HISTORY_SIZE } from '../constants';
import {
  initPersistence,
  loadPersistedState,
  registerSnapshotCollector,
  closePersistence,
  metricsMetaFrom,
  scheduleSave,
} from './persistence';

dotenv.config();

const requiredEnvVars = [
  'VALIDATOR_ADDRESS',
  'BROADCASTER_ADDRESS',
  'AMPD_ADDRESS',
  'VALIDATOR_MONIKER',
  'CHAIN_ID',
  'RPC_ENDPOINT',
  'AXELAR_API_ENDPOINT'
];

const missingEnvVars = requiredEnvVars.filter(varName => !process.env[varName]);

if (missingEnvVars.length > 0) {
  console.error('ERROR: Missing required environment variables in .env file:');
  missingEnvVars.forEach(varName => console.error(`- ${varName}`));
  process.exit(1);
}

async function main(): Promise<void> {
  const server = http.createServer();

  await initPersistence();
  const persisted = await loadPersistedState();

  const metrics = createInitialMetrics(
    process.env.CHAIN_ID!,
    process.env.VALIDATOR_MONIKER!
  );

  if (persisted.signStatus) {
    metrics.signStatus = persisted.signStatus;
  }
  if (persisted.metricsMeta) {
    metrics.lastBlock = persisted.metricsMeta.lastBlock;
    metrics.lastBlockTime = new Date(persisted.metricsMeta.lastBlockTime);
    metrics.evmLastGlobalPollId = persisted.metricsMeta.evmLastGlobalPollId;
  }
  Object.assign(metrics, recalculateStats(metrics));

  const rpcEndpoint = process.env.RPC_ENDPOINT!;
  const validatorAddress = process.env.VALIDATOR_ADDRESS!;
  const broadcasterAddress = process.env.BROADCASTER_ADDRESS!;
  const axelarApiEndpoint = process.env.AXELAR_API_ENDPOINT!;
  const ampdAddress = process.env.AMPD_ADDRESS!;

  const ampdSupportedChainsEnv = process.env.AMPD_SUPPORTED_CHAINS || '';
  const ampdSupportedChains = ampdSupportedChainsEnv.split(',').filter(chain => chain.trim() !== '');

  const evmSupportedChainsEnv = process.env.EVM_SUPPORTED_CHAINS || '';
  const evmSupportedChains = evmSupportedChainsEnv.split(',').filter(chain => chain.trim() !== '');

  const tendermintClient = new TendermintClient(
    rpcEndpoint,
    axelarApiEndpoint,
    validatorAddress,
    broadcasterAddress,
    ampdAddress,
    evmSupportedChains,
    ampdSupportedChains
  );

  metrics.evmVotesEnabled = tendermintClient.hasEvmVoteManager();
  if (metrics.evmVotesEnabled) {
    console.log(`EVM monitoring enabled for chains: ${evmSupportedChains.join(', ')}`);
    if (persisted.evmVotes) {
      tendermintClient.loadEvmVotes(persisted.evmVotes, persisted.metricsMeta?.evmLastGlobalPollId);
    }
    metrics.evmVotes = tendermintClient.getAllEvmVotes() || {};
  }

  metrics.ampdEnabled = tendermintClient.hasAmpdManager();
  if (metrics.ampdEnabled) {
    console.log(`AMPD monitoring enabled for chains: ${ampdSupportedChains.join(', ')}`);
    if (persisted.ampdVotes) {
      tendermintClient.loadAmpdVotes(persisted.ampdVotes);
    }
    if (persisted.ampdSignings) {
      tendermintClient.loadAmpdSignings(persisted.ampdSignings);
    }
    metrics.ampdVotes = tendermintClient.getAllAmpdVotes() || {};
    metrics.ampdSignings = tendermintClient.getAllAmpdSignings() || {};
    metrics.ampdSupportedChains = tendermintClient.getAmpdSupportedChains() || [];
  }

  const alertManager = new AlertManager(metrics);
  if (persisted.alertState) {
    alertManager.restoreState(persisted.alertState);
  }

  const io = setupWebSockets(
    server,
    metrics,
    tendermintClient,
    rpcEndpoint,
    validatorAddress,
    broadcasterAddress,
    () => alertManager.getAlertStatus()
  );

  const broadcasters = createBroadcasters(io);
  const reconnectToNode = createReconnectionHandler(tendermintClient, metrics, rpcEndpoint, broadcasters);
  alertManager.setReconnectHandler(reconnectToNode);

  setupHttpApi(server, alertManager);

  alertManager.on('status-update', (status) => {
    broadcasters.broadcastAlertsStatus(status);
    scheduleSave();
  });

  registerSnapshotCollector(() => ({
    signStatus: metrics.signStatus,
    metricsMeta: metricsMetaFrom(metrics),
    evmVotes: metrics.evmVotes,
    ampdVotes: metrics.ampdVotes,
    ampdSignings: metrics.ampdSignings,
    alertState: alertManager.exportState(),
  }));

  setupEventHandlers(tendermintClient, metrics, reconnectToNode, broadcasters);

  const PORT = process.env.PORT || 3001;
  server.listen(Number(PORT), '0.0.0.0', async () => {
    console.log(`Server listening on address 0.0.0.0:${PORT}`);
    console.log(`Monitoring validator ${metrics.moniker} (${validatorAddress}) on ${rpcEndpoint}`);
    console.log(`Signature period set to ${BLOCKS_HISTORY_SIZE} blocks`);

    if (metrics.evmVotesEnabled) {
      console.log(`EVM votes monitoring enabled with API endpoint: ${axelarApiEndpoint}`);
      console.log(`EVM monitoring enabled for chains: ${evmSupportedChains.join(', ')}`);
    }

    if (metrics.ampdEnabled) {
      console.log(`AMPD monitoring enabled for chains: ${metrics.ampdSupportedChains.join(', ')}`);
      console.log(`AMPD address used: ${tendermintClient.getAmpdAddress()}`);
    }

    alertManager.startPeriodicChecks(10000);
    console.log('Alert system started with periodic checks every 5 seconds');

    await connectToNode(tendermintClient, metrics, rpcEndpoint);
  });

  const shutdown = async (signal: string) => {
    console.log(`Received ${signal}, flushing persistence...`);
    await closePersistence();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((error) => {
  console.error('Fatal startup error:', error);
  process.exit(1);
});
