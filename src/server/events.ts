import { TendermintClient, StatusUpdate, StatusType } from './tendermint';
import { ValidatorMetrics, recalculateStats } from './metrics';
import { Broadcasters } from './websockets-client';
import { PollStatus as EvmPollStatus } from './evm-vote-manager';
import { updateConnectionStatus, updateAndBroadcastMetrics, updateStatusArray } from './utils';
import { scheduleSave } from './persistence';

// Interface for EVM event updates
interface EvmVoteUpdate {
  chain: string;
  pollIds?: EvmPollStatus[];
  lastGlobalPollId?: number;
}

// Interface for AMPD event updates
interface AmpdVoteUpdate {
  chain: string;
  pollId: string;
  status: string;
}

interface AmpdSigningUpdate {
  chain: string;
  signingId: string;
  status: string;
}

/**
 * Sets up event handlers for the Tendermint client
 */
export const setupEventHandlers = (
  tendermintClient: TendermintClient,
  metrics: ValidatorMetrics,
  onPermanentDisconnect?: () => Promise<void>,
  broadcasters?: Broadcasters
): void => {
  // Block status update handler
  tendermintClient.on('status-update', (update: StatusUpdate) => {
    metrics.connected = true;
    
    if (update.final) {
      metrics.lastBlock = update.height;
      metrics.lastBlockTime = new Date();
      
      // Update signature status using the helper function
      metrics.signStatus = updateStatusArray(metrics.signStatus, update.status);
      
      // Recalculate all statistics based on complete history
      const updatedMetrics = recalculateStats(metrics);
      Object.assign(metrics, updatedMetrics);
      
      // Broadcast and log
      updateAndBroadcastMetrics(
        metrics,
        broadcasters,
        `Block ${update.height}: ${StatusType[update.status]}`
      );
      scheduleSave();
    }
  });
  
  // EVM vote update handler
  tendermintClient.on('vote-update', (update: EvmVoteUpdate) => {
    if (metrics.evmVotesEnabled && update.chain && update.pollIds) {
      // Update EVM vote data
      metrics.evmVotes = tendermintClient.getAllEvmVotes() || {};
      metrics.evmLastGlobalPollId = update.lastGlobalPollId || metrics.evmLastGlobalPollId;
      
      // Broadcast updates
      if (broadcasters) {
        broadcasters.broadcastMetricsUpdate(metrics);
        broadcasters.broadcastEvmVotesUpdate(metrics.evmVotes);
      }
      scheduleSave();
    }
  });
  
  // AMPD vote update handler
  tendermintClient.on('ampd-vote-update', (update: AmpdVoteUpdate) => {
    if (metrics.ampdEnabled && update.chain) {
      // Update complete data
      metrics.ampdVotes = tendermintClient.getAllAmpdVotes() || {};
      
      // Broadcast updates
      if (broadcasters) {
        broadcasters.broadcastAmpdVotesUpdate(
          update.chain, 
          tendermintClient.getAmpdChainVotes(update.chain)
        );
      }
      scheduleSave();
    }
  });
  
  // AMPD signature update handler
  tendermintClient.on('ampd-signing-update', (update: AmpdSigningUpdate) => {
    if (metrics.ampdEnabled && update.chain) {
      // Update complete data
      metrics.ampdSignings = tendermintClient.getAllAmpdSignings() || {};
      
      // Broadcast updates
      if (broadcasters) {
        broadcasters.broadcastAmpdSigningsUpdate(
          update.chain, 
          tendermintClient.getAmpdChainSignings(update.chain)
        );
      }
      scheduleSave();
    }
  });
  
  // WebSocket disconnect handler
  tendermintClient.on('disconnect', () => {
    // Update connection status
    updateConnectionStatus(
      metrics, 
      false, 
      "WebSocket connection lost. Waiting for reconnection...",
      broadcasters
    );
    
    // Let node-manager.ts handle the reconnection
    if (onPermanentDisconnect) {
      onPermanentDisconnect();
    }
  });
}; 