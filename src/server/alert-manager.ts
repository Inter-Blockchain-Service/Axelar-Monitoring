import axios from 'axios';
import { ValidatorMetrics } from './metrics';
import { EventEmitter } from 'events';
// Alert types
export enum AlertType {
  NODE_SYNC_ISSUE = 'node_sync_issue',
  NO_NEW_BLOCK = 'no_new_block',
  NODE_DISCONNECTED = 'node_disconnected',
  NODE_RECONNECTED = 'node_reconnected',
  CONSECUTIVE_BLOCKS_MISSED = 'consecutive_blocks_missed',
  SIGN_RATE_LOW = 'sign_rate_low',
  EVM_VOTE_MISSED = 'evm_vote_missed',
  EVM_VOTE_RATE_LOW = 'evm_vote_rate_low',
  EVM_VOTES_RECOVERED = 'evm_votes_recovered',
  AMPD_VOTE_MISSED = 'ampd_vote_missed',
  AMPD_VOTE_RATE_LOW = 'ampd_vote_rate_low',
  AMPD_VOTES_RECOVERED = 'ampd_votes_recovered',
  AMPD_SIGNING_MISSED = 'ampd_signing_missed',
  AMPD_SIGNING_RATE_LOW = 'ampd_signing_rate_low',
  AMPD_SIGNINGS_RECOVERED = 'ampd_signings_recovered',
}

// Interface for an alert
interface Alert {
  type: AlertType;
  message: string;
  timestamp: Date;
  metrics: Partial<ValidatorMetrics>;
  severity: 'info' | 'warning' | 'critical';
}

// Interface for alert thresholds
export interface AlertThresholds {
  consecutiveBlocksMissed: number;
  signRateThreshold: number;
  consecutiveEvmVotesMissed: number;
  consecutiveAmpdVotesMissed: number;
  consecutiveAmpdSigningsMissed: number;
  evmVoteRateThreshold: number;
  ampdVoteRateThreshold: number;
  ampdSigningRateThreshold: number;
}

export interface ChainAlertStatus {
  rate: number;
  threshold: number;
  alarmActive: boolean;
  belowThreshold: boolean;
  consecutiveMissed: number;
}

export interface AlertStatus {
  timestamp: string;
  hasActiveAlarms: boolean;
  activeLabels: string[];
  node: {
    connected: boolean;
    noNewBlock: boolean;
    consecutiveBlocksMissed: boolean;
    currentConsecutiveMissed: number;
  };
  signRate: {
    rate: number;
    threshold: number;
    alarmActive: boolean;
    belowThreshold: boolean;
  };
  evmVotes: Record<string, ChainAlertStatus>;
  ampdVotes: Record<string, ChainAlertStatus>;
  ampdSignings: Record<string, ChainAlertStatus>;
  thresholds: AlertThresholds;
}

// Interface for notification configuration
interface NotificationConfig {
  discord: {
    enabled: boolean;
    webhookUrl: string;
  };
  telegram: {
    enabled: boolean;
    botToken: string;
    chatId: string;
  };
}

export interface PersistedAlertState {
  isMissingBlocks: boolean;
  lastAlertedConsecutiveMissed: number;
  isLowSignRate: boolean;
  lastAlertedSignRate: number;
  evmVoteRateByChain: Record<string, { isLow: boolean; lastRate: number }>;
  ampdVoteRateByChain: Record<string, { isLow: boolean; lastRate: number }>;
  ampdSigningRateByChain: Record<string, { isLow: boolean; lastRate: number }>;
  evmConsecutiveMissedByChain: Record<string, number>;
  ampdVotesConsecutiveMissedByChain: Record<string, number>;
  ampdSigningsConsecutiveMissedByChain: Record<string, number>;
  isNoNewBlockAlerted: boolean;
  lastBlockHeight: number;
}

export class AlertManager extends EventEmitter {
  private metrics: ValidatorMetrics;
  private previousMetrics: Partial<ValidatorMetrics> = {};
  private lastAlertTimestamps: Record<string, Date> = {} as Record<string, Date>;
  private lastAlertSeverities: Record<string, 'info' | 'warning' | 'critical'> = {} as Record<string, 'info' | 'warning' | 'critical'>;
  private criticalAlertCount: Record<string, number> = {} as Record<string, number>;
  private thresholds: AlertThresholds;
  private notificationConfig: NotificationConfig;
  private cooldownPeriod: number = 5 * 60 * 1000; // 5 minutes in milliseconds by default
  private reconnectToNode: (() => Promise<void>) | null = null;
  
  // State to track missed blocks
  private isMissingBlocks: boolean = false;
  private lastAlertedConsecutiveMissed: number = 0;
  
  // State to track low rates
  private isLowSignRate: boolean = false;
  private lastAlertedSignRate: number = 0;
  
  // State to track low vote and signing rates
  private evmVoteRateByChain: Record<string, { isLow: boolean; lastRate: number }> = {};
  private ampdVoteRateByChain: Record<string, { isLow: boolean; lastRate: number }> = {};
  private ampdSigningRateByChain: Record<string, { isLow: boolean; lastRate: number }> = {};
  
  // Counters for consecutive missed votes and signatures
  private evmConsecutiveMissedByChain: Record<string, number> = {};
  private ampdVotesConsecutiveMissedByChain: Record<string, number> = {};
  private ampdSigningsConsecutiveMissedByChain: Record<string, number> = {};
  
  private isNoNewBlockAlerted: boolean = false;
  private lastBlockHeight: number = 0;
  private readonly ALERT_DELAY: number = 2 * 60 * 1000; // 2 minutes before alert
  private lastStatusSnapshot: string = '';
  /**
   * Rolling window for EVM/AMPD rate alerts; missing slots count as success (padding).
   * Overridable via ALERT_RATE_WINDOW (legacy: ALERT_EVM_VOTE_RATE_WINDOW).
   */
  private readonly rateWindow: number = parseInt(
    process.env.ALERT_RATE_WINDOW || process.env.ALERT_EVM_VOTE_RATE_WINDOW || '50',
    10
  );
  
  constructor(metrics: ValidatorMetrics, reconnectToNode?: () => Promise<void>) {
    super();
    this.metrics = metrics;
    this.reconnectToNode = reconnectToNode || null;
    
    // Load configuration from environment variables
    this.thresholds = {
      consecutiveBlocksMissed: parseInt(process.env.ALERT_CONSECUTIVE_BLOCKS_THRESHOLD || '3', 10),
      signRateThreshold: parseFloat(process.env.ALERT_SIGN_RATE_THRESHOLD || '98.5'),
      consecutiveEvmVotesMissed: parseInt(process.env.ALERT_CONSECUTIVE_EVM_VOTES_THRESHOLD || '3', 10),
      consecutiveAmpdVotesMissed: parseInt(process.env.ALERT_CONSECUTIVE_AMPD_VOTES_THRESHOLD || '3', 10),
      consecutiveAmpdSigningsMissed: parseInt(process.env.ALERT_CONSECUTIVE_AMPD_SIGNINGS_THRESHOLD || '3', 10),
      evmVoteRateThreshold: parseFloat(process.env.ALERT_EVM_VOTE_RATE_THRESHOLD || '98.0'),
      ampdVoteRateThreshold: parseFloat(process.env.ALERT_AMPD_VOTE_RATE_THRESHOLD || '98.0'),
      ampdSigningRateThreshold: parseFloat(process.env.ALERT_AMPD_SIGNING_RATE_THRESHOLD || '98.0')
    };
    
    this.notificationConfig = {
      discord: {
        enabled: process.env.DISCORD_ALERTS_ENABLED === 'true',
        webhookUrl: process.env.DISCORD_WEBHOOK_URL || ''
      },
      telegram: {
        enabled: process.env.TELEGRAM_ALERTS_ENABLED === 'true',
        botToken: process.env.TELEGRAM_BOT_TOKEN || '',
        chatId: process.env.TELEGRAM_CHAT_ID || ''
      }
    };
    
    // Initialize timestamps for the last alerts
    Object.values(AlertType).forEach(type => {
      this.lastAlertTimestamps[type] = new Date(0); // Date 0 = never sent
    });
    
    // Initialize missed vote counters for each chain
    if (metrics.evmVotesEnabled && metrics.evmVotes) {
      Object.keys(metrics.evmVotes).forEach(chain => {
        this.evmConsecutiveMissedByChain[chain] = 0;
      });
    }
    
    if (metrics.ampdEnabled && metrics.ampdSupportedChains) {
      metrics.ampdSupportedChains.forEach(chain => {
        this.ampdVotesConsecutiveMissedByChain[chain] = 0;
        this.ampdSigningsConsecutiveMissedByChain[chain] = 0;
      });
    }
    
    console.log('Alert Manager initialized with thresholds:', this.thresholds);
    console.log(`Rate alert window: ${this.rateWindow} (EVM + AMPD votes/signings, padding enabled)`);
  }

  public setReconnectHandler(handler: () => Promise<void>): void {
    this.reconnectToNode = handler;
  }

  /** Snapshot latched alert flags for persistence. */
  public exportState(): PersistedAlertState {
    return {
      isMissingBlocks: this.isMissingBlocks,
      lastAlertedConsecutiveMissed: this.lastAlertedConsecutiveMissed,
      isLowSignRate: this.isLowSignRate,
      lastAlertedSignRate: this.lastAlertedSignRate,
      evmVoteRateByChain: { ...this.evmVoteRateByChain },
      ampdVoteRateByChain: { ...this.ampdVoteRateByChain },
      ampdSigningRateByChain: { ...this.ampdSigningRateByChain },
      evmConsecutiveMissedByChain: { ...this.evmConsecutiveMissedByChain },
      ampdVotesConsecutiveMissedByChain: { ...this.ampdVotesConsecutiveMissedByChain },
      ampdSigningsConsecutiveMissedByChain: { ...this.ampdSigningsConsecutiveMissedByChain },
      isNoNewBlockAlerted: this.isNoNewBlockAlerted,
      lastBlockHeight: this.lastBlockHeight,
    };
  }

  /** Restore latched alert flags after process restart. */
  public restoreState(state: PersistedAlertState): void {
    this.isMissingBlocks = state.isMissingBlocks;
    this.lastAlertedConsecutiveMissed = state.lastAlertedConsecutiveMissed;
    this.isLowSignRate = state.isLowSignRate;
    this.lastAlertedSignRate = state.lastAlertedSignRate;
    this.evmVoteRateByChain = { ...state.evmVoteRateByChain };
    this.ampdVoteRateByChain = { ...state.ampdVoteRateByChain };
    this.ampdSigningRateByChain = { ...state.ampdSigningRateByChain };
    this.evmConsecutiveMissedByChain = { ...state.evmConsecutiveMissedByChain };
    this.ampdVotesConsecutiveMissedByChain = { ...state.ampdVotesConsecutiveMissedByChain };
    this.ampdSigningsConsecutiveMissedByChain = { ...state.ampdSigningsConsecutiveMissedByChain };
    this.isNoNewBlockAlerted = state.isNoNewBlockAlerted;
    this.lastBlockHeight = state.lastBlockHeight;
    this.lastStatusSnapshot = '';
    console.log('Alert Manager state restored from persistence');
  }
  
  /**
   * Check current metrics to detect alerts
   */
  public checkMetrics(): void {
    // Save previous state of metrics for comparison
    const prevMetrics = { ...this.previousMetrics };
    this.previousMetrics = { ...this.metrics };
    
    // Check if node is disconnected
    if (prevMetrics.connected === true && this.metrics.connected === false) {
      console.log('Node disconnected detected in checkMetrics');
      this.createAlert(
        AlertType.NODE_DISCONNECTED,
        `🔴 CRITICAL ALERT: Node disconnected! Last error: ${this.metrics.lastError}`,
        'critical'
      );
    }
    
    // Check if node is reconnected
    if (prevMetrics.connected === false && this.metrics.connected === true) {
      console.log('Node reconnected detected in checkMetrics');
      this.createAlert(
        AlertType.NODE_RECONNECTED,
        `🟢 INFO: Node reconnected successfully!`,
        'info'
      );
    }
    
    // Check for no new blocks
    if (this.metrics.lastBlock === this.lastBlockHeight) {
      const timeSinceLastBlock = Date.now() - this.metrics.lastBlockTime.getTime();
      
      // If still no new block after 2 minutes
      if (timeSinceLastBlock > this.ALERT_DELAY) {
        if (!this.isNoNewBlockAlerted) {
          this.isNoNewBlockAlerted = true;
          this.createAlert(
            AlertType.NO_NEW_BLOCK,
            `⚠️ ALERT: No new block detected for ${Math.floor(timeSinceLastBlock / 1000 / 60)} minutes`,
            'warning'
          );
        }
      }
    } else {
      this.lastBlockHeight = this.metrics.lastBlock;
      if (this.isNoNewBlockAlerted) {
        this.isNoNewBlockAlerted = false;
        this.createAlert(
          AlertType.NO_NEW_BLOCK,
          `✅ Recovery: New blocks are being received again`,
          'info'
        );
      }
    }
    
    // Check consecutive missed blocks (current streak from most recent block)
    const consecutiveMissed = this.metrics.currentConsecutiveMissed ?? 0;
    if (this.metrics.signStatus && this.metrics.signStatus.length > 0) {
      if (consecutiveMissed >= this.thresholds.consecutiveBlocksMissed) {
        if (!this.isMissingBlocks) {
          // First threshold exceedance
          this.isMissingBlocks = true;
          this.lastAlertedConsecutiveMissed = consecutiveMissed;
          this.createAlert(
            AlertType.CONSECUTIVE_BLOCKS_MISSED,
            `⚠️ ALERT: ${consecutiveMissed} blocks missed`,
            'warning'
          );
        } else if (consecutiveMissed > this.lastAlertedConsecutiveMissed) {
          // The number of missed blocks has increased
          this.lastAlertedConsecutiveMissed = consecutiveMissed;
          this.createAlert(
            AlertType.CONSECUTIVE_BLOCKS_MISSED,
            `🚨 ALERT: ${consecutiveMissed} blocks missed in increase`,
            'critical'
          );
        }
      } else if (this.isMissingBlocks) {
        // We are back below the threshold
        this.isMissingBlocks = false;
        this.createAlert(
          AlertType.CONSECUTIVE_BLOCKS_MISSED,
          `✅ Recovery: No more blocks missed`,
          'info'
        );
      }
    }
    
    // Calculate current rates
    const signRate = this.calculateSignRate();
    
    // Check signature rate
    if (signRate < this.thresholds.signRateThreshold) {
      if (!this.isLowSignRate) {
        // First threshold exceedance
        this.isLowSignRate = true;
        this.lastAlertedSignRate = signRate;
        this.createAlert(
          AlertType.SIGN_RATE_LOW,
          `⚠️ ALERT: Low signature rate (${signRate.toFixed(1)}%)`,
          'warning'
        );
      } else if (signRate < this.lastAlertedSignRate - 0.5) {
        // The rate has decreased by at least 0.5%
        this.lastAlertedSignRate = signRate;
        this.createAlert(
          AlertType.SIGN_RATE_LOW,
          `🚨 ALERT: Signature rate in decrease (${signRate.toFixed(1)}%)`,
          'critical'
        );
      }
    } else if (this.isLowSignRate) {
      // We are back above the threshold
      this.isLowSignRate = false;
      this.createAlert(
        AlertType.SIGN_RATE_LOW,
        `✅ Recovery: Normal signature rate (${signRate.toFixed(1)}%)`,
        'info'
      );
    }
    
    // Analyze EVM votes
    if (this.metrics.evmVotesEnabled) {
      this.checkEvmVotes();
    }
    
    // Analyze AMPD votes
    if (this.metrics.ampdEnabled) {
      this.checkAmpdVotes();
      this.checkAmpdSignings();
    }
    
    // Check rate-based alerts
    this.checkRateAlerts();
    this.emitStatusIfChanged();
  }

  /**
   * Snapshot of all alarm state and current rates (REST API / Socket.io).
   */
  public getAlertStatus(): AlertStatus {
    const signRate = this.calculateSignRate();
    const signThreshold = this.thresholds.signRateThreshold;

    const evmVotes: Record<string, ChainAlertStatus> = {};
    if (this.metrics.evmVotesEnabled && this.metrics.evmVotes) {
      for (const chain of Object.keys(this.metrics.evmVotes)) {
        const rate = this.calculateEvmVoteRate(chain);
        const threshold = this.thresholds.evmVoteRateThreshold;
        const state = this.evmVoteRateByChain[chain];
        evmVotes[chain] = {
          rate,
          threshold,
          alarmActive: state?.isLow ?? false,
          belowThreshold: rate < threshold,
          consecutiveMissed: this.evmConsecutiveMissedByChain[chain] ?? 0,
        };
      }
    }

    const ampdVotes: Record<string, ChainAlertStatus> = {};
    const ampdSignings: Record<string, ChainAlertStatus> = {};
    if (this.metrics.ampdEnabled && this.metrics.ampdSupportedChains) {
      for (const chain of this.metrics.ampdSupportedChains) {
        const voteRate = this.calculateAmpdVoteRate(chain);
        const voteThreshold = this.thresholds.ampdVoteRateThreshold;
        const voteState = this.ampdVoteRateByChain[chain];
        ampdVotes[chain] = {
          rate: voteRate,
          threshold: voteThreshold,
          alarmActive: voteState?.isLow ?? false,
          belowThreshold: voteRate < voteThreshold,
          consecutiveMissed: this.ampdVotesConsecutiveMissedByChain[chain] ?? 0,
        };

        const signingRate = this.calculateAmpdSigningRate(chain);
        const signingThreshold = this.thresholds.ampdSigningRateThreshold;
        const signingState = this.ampdSigningRateByChain[chain];
        ampdSignings[chain] = {
          rate: signingRate,
          threshold: signingThreshold,
          alarmActive: signingState?.isLow ?? false,
          belowThreshold: signingRate < signingThreshold,
          consecutiveMissed: this.ampdSigningsConsecutiveMissedByChain[chain] ?? 0,
        };
      }
    }

    const activeLabels = this.getActiveAlarmLabels();

    return {
      timestamp: new Date().toISOString(),
      hasActiveAlarms: activeLabels.length > 0,
      activeLabels,
      node: {
        connected: this.metrics.connected ?? false,
        noNewBlock: this.isNoNewBlockAlerted,
        consecutiveBlocksMissed: this.isMissingBlocks,
        currentConsecutiveMissed: this.metrics.currentConsecutiveMissed ?? 0,
      },
      signRate: {
        rate: signRate,
        threshold: signThreshold,
        alarmActive: this.isLowSignRate,
        belowThreshold: signRate < signThreshold,
      },
      evmVotes,
      ampdVotes,
      ampdSignings,
      thresholds: { ...this.thresholds },
    };
  }

  private emitStatusIfChanged(): void {
    const status = this.getAlertStatus();
    const snapshot = JSON.stringify(status);
    if (snapshot !== this.lastStatusSnapshot) {
      this.lastStatusSnapshot = snapshot;
      this.emit('status-update', status);
    }
  }
  
  /**
   * Check missed EVM votes
   */
  private checkEvmVotes(): void {
    if (!this.metrics.evmVotes) return;
    
    // Loop through all EVM chains
    Object.entries(this.metrics.evmVotes).forEach(([chain, chainData]) => {
      if (!chainData || !chainData.pollIds || chainData.pollIds.length === 0) return;
      
      let consecutiveMissed = 0;
      let recoveredByValidVote = false;
      const fiveMinutesAgo = Date.now() - (5 * 60 * 1000);
      
      // Newest → oldest. Immature unsubmitted are skipped (not a recovery).
      for (let i = 0; i < chainData.pollIds.length; i++) {
        const vote = chainData.pollIds[i];
        if (vote.result === 'invalid') {
          consecutiveMissed++;
          continue;
        }
        if (vote.result === 'unsubmitted' && vote.timestamp) {
          const voteTime = new Date(vote.timestamp).getTime();
          if (voteTime < fiveMinutesAgo) {
            consecutiveMissed++;
          }
          // Immature: ignore and keep scanning older settled votes
          continue;
        }
        if (vote.result === 'validated') {
          recoveredByValidVote = consecutiveMissed === 0;
          break;
        }
      }
      
      if (consecutiveMissed >= this.thresholds.consecutiveEvmVotesMissed) {
        if (!this.evmConsecutiveMissedByChain[chain]) {
          this.evmConsecutiveMissedByChain[chain] = consecutiveMissed;
          console.log(`Chain ${chain}: Threshold (${this.thresholds.consecutiveEvmVotesMissed}) exceeded, sending warning alert`);
          this.createAlert(
            AlertType.EVM_VOTE_MISSED,
            `⚠️ ALERT: ${consecutiveMissed} consecutive missed EVM votes on chain ${chain}`,
            'warning',
            chain
          );
        } else if (consecutiveMissed > this.evmConsecutiveMissedByChain[chain]) {
          this.evmConsecutiveMissedByChain[chain] = consecutiveMissed;
          console.log(`Chain ${chain}: Increased to ${consecutiveMissed} missed votes, sending critical alert`);
          this.createAlert(
            AlertType.EVM_VOTE_MISSED,
            `🚨 ALERT: ${consecutiveMissed} consecutive missed EVM votes in increase on chain ${chain}`,
            'critical',
            chain
          );
        } else {
          this.evmConsecutiveMissedByChain[chain] = consecutiveMissed;
        }
      } else if (this.evmConsecutiveMissedByChain[chain]) {
        if (recoveredByValidVote) {
          this.evmConsecutiveMissedByChain[chain] = 0;
          console.log(`Chain ${chain}: Recovered from missed votes after receiving a valid vote`);
          this.createAlert(
            AlertType.EVM_VOTES_RECOVERED,
            `✅ Recovery: No more consecutive missed EVM votes on chain ${chain} after receiving a valid vote`,
            'info',
            chain
          );
        } else {
          console.log(`Chain ${chain}: Still in alert state, waiting for a validated vote (unsubmitted does not recover)`);
        }
      }
    });
  }
  
  /**
   * Check missed AMPD votes
   */
  private checkAmpdVotes(): void {
    if (!this.metrics.ampdVotes) return;
    
    // Loop through all AMPD chains
    Object.entries(this.metrics.ampdVotes).forEach(([chain, chainData]) => {
      if (!chainData || !chainData.pollIds || chainData.pollIds.length === 0) return;
      
      let consecutiveMissed = 0;
      let recoveredByValidVote = false;
      const twoMinutesAgo = Date.now() - (2 * 60 * 1000);
      
      // Newest → oldest. Immature unsubmit are skipped (not a recovery).
      for (let i = 0; i < chainData.pollIds.length; i++) {
        const vote = chainData.pollIds[i];
        if (vote.result === 'not_found') {
          consecutiveMissed++;
          continue;
        }
        if (vote.result === 'unsubmit' && vote.timestamp) {
          const voteTime = new Date(vote.timestamp).getTime();
          if (voteTime < twoMinutesAgo) {
            consecutiveMissed++;
          }
          continue;
        }
        if (vote.result === 'succeeded_on_chain') {
          recoveredByValidVote = consecutiveMissed === 0;
          break;
        }
      }
      
      if (consecutiveMissed >= this.thresholds.consecutiveAmpdVotesMissed) {
        if (!this.ampdVotesConsecutiveMissedByChain[chain]) {
          this.ampdVotesConsecutiveMissedByChain[chain] = consecutiveMissed;
          console.log(`Chain ${chain}: Threshold (${this.thresholds.consecutiveAmpdVotesMissed}) exceeded, sending warning alert`);
          this.createAlert(
            AlertType.AMPD_VOTE_MISSED,
            `⚠️ ALERT: ${consecutiveMissed} consecutive missed AMPD votes on chain ${chain}`,
            'warning',
            chain
          );
        } else if (consecutiveMissed > this.ampdVotesConsecutiveMissedByChain[chain]) {
          this.ampdVotesConsecutiveMissedByChain[chain] = consecutiveMissed;
          console.log(`Chain ${chain}: Increased to ${consecutiveMissed} missed votes, sending critical alert`);
          this.createAlert(
            AlertType.AMPD_VOTE_MISSED,
            `🚨 ALERT: ${consecutiveMissed} consecutive missed AMPD votes in increase on chain ${chain}`,
            'critical',
            chain
          );
        } else {
          this.ampdVotesConsecutiveMissedByChain[chain] = consecutiveMissed;
        }
      } else if (this.ampdVotesConsecutiveMissedByChain[chain]) {
        if (recoveredByValidVote) {
          this.ampdVotesConsecutiveMissedByChain[chain] = 0;
          console.log(`Chain ${chain}: Recovered from missed votes after receiving a valid vote`);
          this.createAlert(
            AlertType.AMPD_VOTES_RECOVERED,
            `✅ Recovery: No more consecutive missed AMPD votes on chain ${chain} after receiving a valid vote`,
            'info',
            chain
          );
        } else {
          console.log(`Chain ${chain}: Still in alert state, waiting for a succeeded_on_chain vote (unsubmit does not recover)`);
        }
      }
    });
  }
  
  /**
   * Check missed AMPD signings
   */
  private checkAmpdSignings(): void {
    if (!this.metrics.ampdSignings) return;
    
    // Loop through all AMPD chains
    Object.entries(this.metrics.ampdSignings).forEach(([chain, chainData]) => {
      if (!chainData || !chainData.signingIds || chainData.signingIds.length === 0) return;
      
      let consecutiveMissed = 0;
      let recoveredByValidSigning = false;
      const twoMinutesAgo = Date.now() - (2 * 60 * 1000);
      
      // Newest → oldest. Immature unsubmit are skipped (not a recovery).
      for (let i = 0; i < chainData.signingIds.length; i++) {
        const signing = chainData.signingIds[i];
        if (signing.result === 'unsubmit' && signing.timestamp) {
          const signingTime = new Date(signing.timestamp).getTime();
          if (signingTime < twoMinutesAgo) {
            consecutiveMissed++;
          }
          continue;
        }
        if (signing.result === 'signed') {
          recoveredByValidSigning = consecutiveMissed === 0;
          break;
        }
      }
      
      if (consecutiveMissed >= this.thresholds.consecutiveAmpdSigningsMissed) {
        if (!this.ampdSigningsConsecutiveMissedByChain[chain]) {
          this.ampdSigningsConsecutiveMissedByChain[chain] = consecutiveMissed;
          console.log(`Chain ${chain}: Threshold (${this.thresholds.consecutiveAmpdSigningsMissed}) exceeded, sending warning alert`);
          this.createAlert(
            AlertType.AMPD_SIGNING_MISSED,
            `⚠️ ALERT: ${consecutiveMissed} consecutive missed AMPD signings on chain ${chain}`,
            'warning',
            chain
          );
        } else if (consecutiveMissed > this.ampdSigningsConsecutiveMissedByChain[chain]) {
          this.ampdSigningsConsecutiveMissedByChain[chain] = consecutiveMissed;
          console.log(`Chain ${chain}: Increased to ${consecutiveMissed} missed signings, sending critical alert`);
          this.createAlert(
            AlertType.AMPD_SIGNING_MISSED,
            `🚨 ALERT: ${consecutiveMissed} consecutive missed AMPD signings in increase on chain ${chain}`,
            'critical',
            chain
          );
        } else {
          this.ampdSigningsConsecutiveMissedByChain[chain] = consecutiveMissed;
        }
      } else if (this.ampdSigningsConsecutiveMissedByChain[chain]) {
        if (recoveredByValidSigning) {
          this.ampdSigningsConsecutiveMissedByChain[chain] = 0;
          console.log(`Chain ${chain}: Recovered from missed signings after receiving a valid signing`);
          this.createAlert(
            AlertType.AMPD_SIGNINGS_RECOVERED,
            `✅ Recovery: No more consecutive missed AMPD signings on chain ${chain} after receiving a valid signing`,
            'info',
            chain
          );
        } else {
          console.log(`Chain ${chain}: Still in alert state, waiting for a signed result (unsubmit does not recover)`);
        }
      }
    });
  }
  
  /**
   * Calculate the signing rate (rounded to 1 decimal)
   */
  private calculateSignRate(): number {
    const totalSigned = this.metrics.totalSigned || 0;
    const totalMissed = this.metrics.totalMissed || 0;
    const totalBlocks = totalSigned + totalMissed;
    if (totalBlocks === 0) return 100;
    return Math.round((totalSigned / totalBlocks) * 1000) / 10; // Round to 1 decimal
  }
  
  /**
   * Calculate EVM vote rate for a specific chain (rounded to 1 decimal).
   * Uses the newest N countable votes (default 50). If fewer than N exist,
   * missing slots are padded as successes so short histories don't false-alarm.
   */
  private calculateEvmVoteRate(chain: string): number {
    if (!this.metrics.evmVotes || !this.metrics.evmVotes[chain]) return 100;

    const windowSize = Math.max(1, this.rateWindow);
    const chainData = this.metrics.evmVotes[chain];
    const fiveMinutesAgo = Date.now() - (5 * 60 * 1000);

    let validVotes = 0;
    let countedVotes = 0;

    // pollIds are newest-first; stop once the window is full
    for (const vote of chainData.pollIds) {
      if (countedVotes >= windowSize) break;
      if (!vote.pollId || vote.pollId === 'unknown' || vote.result === 'unknown') continue;

      if (vote.result === 'validated' || vote.result === 'invalid') {
        countedVotes++;
        if (vote.result === 'validated') validVotes++;
        continue;
      }

      // Unsubmitted: only count as missed after the 5-minute grace period
      if (vote.result === 'unsubmitted' && vote.timestamp) {
        const pollTime = new Date(vote.timestamp).getTime();
        if (pollTime < fiveMinutesAgo) {
          countedVotes++;
          // mature unsubmitted = miss (not added to validVotes)
        }
      }
    }

    // Padding: empty slots in the window count as success
    const paddedValid = validVotes + (windowSize - countedVotes);
    return Math.round((paddedValid / windowSize) * 1000) / 10;
  }
  
  /**
   * Calculate AMPD vote rate for a specific chain (rounded to 1 decimal).
   * Same rolling window + padding as EVM (default 50).
   */
  private calculateAmpdVoteRate(chain: string): number {
    if (!this.metrics.ampdVotes || !this.metrics.ampdVotes[chain]) return 100;

    const windowSize = Math.max(1, this.rateWindow);
    const chainData = this.metrics.ampdVotes[chain];
    const twoMinutesAgo = Date.now() - (2 * 60 * 1000);

    let validVotes = 0;
    let countedVotes = 0;

    for (const vote of chainData.pollIds) {
      if (countedVotes >= windowSize) break;
      if (!vote.timestamp || vote.result === 'unknown') continue;

      const voteTime = new Date(vote.timestamp).getTime();
      // Only mature votes (more than 2 minutes)
      if (voteTime >= twoMinutesAgo) continue;

      countedVotes++;
      if (vote.result === 'succeeded_on_chain') {
        validVotes++;
      }
    }

    const paddedValid = validVotes + (windowSize - countedVotes);
    return Math.round((paddedValid / windowSize) * 1000) / 10;
  }
  
  /**
   * Calculate AMPD signing rate for a specific chain (rounded to 1 decimal).
   * Same rolling window + padding as EVM (default 50).
   */
  private calculateAmpdSigningRate(chain: string): number {
    if (!this.metrics.ampdSignings || !this.metrics.ampdSignings[chain]) return 100;

    const windowSize = Math.max(1, this.rateWindow);
    const chainData = this.metrics.ampdSignings[chain];
    const twoMinutesAgo = Date.now() - (2 * 60 * 1000);

    let validSignings = 0;
    let countedSignings = 0;

    for (const signing of chainData.signingIds) {
      if (countedSignings >= windowSize) break;
      if (!signing.timestamp || signing.result === 'unknown') continue;

      const signingTime = new Date(signing.timestamp).getTime();
      // Only mature signatures (more than 2 minutes)
      if (signingTime >= twoMinutesAgo) continue;

      countedSignings++;
      if (signing.result === 'signed') {
        validSignings++;
      }
    }

    const paddedValid = validSignings + (windowSize - countedSignings);
    return Math.round((paddedValid / windowSize) * 1000) / 10;
  }
  
  /**
   * Check metrics for rate-based alerts
   */
  private checkRateAlerts(): void {
    // Check EVM vote rates
    if (this.metrics.evmVotesEnabled && this.metrics.evmVotes) {
      Object.keys(this.metrics.evmVotes).forEach(chain => {
        const rate = this.calculateEvmVoteRate(chain);
        
        // Initialize state if necessary
        if (!this.evmVoteRateByChain[chain]) {
          this.evmVoteRateByChain[chain] = { isLow: false, lastRate: rate };
        }
        
        if (rate < this.thresholds.evmVoteRateThreshold) {
          if (!this.evmVoteRateByChain[chain].isLow) {
            this.evmVoteRateByChain[chain].isLow = true;
            this.evmVoteRateByChain[chain].lastRate = rate;
            this.createAlert(
              AlertType.EVM_VOTE_RATE_LOW,
              `⚠️ ALERT: Low EVM vote rate (${rate.toFixed(1)}%) on chain ${chain}`,
              'warning',
              chain
            );
          } else if (rate < this.evmVoteRateByChain[chain].lastRate - 0.5) {
            this.evmVoteRateByChain[chain].lastRate = rate;
            this.createAlert(
              AlertType.EVM_VOTE_RATE_LOW,
              `🚨 ALERT: EVM vote rate in decrease (${rate.toFixed(1)}%) on chain ${chain}`,
              'critical',
              chain
            );
          }
        } else if (this.evmVoteRateByChain[chain].isLow) {
          this.evmVoteRateByChain[chain].isLow = false;
          this.createAlert(
            AlertType.EVM_VOTE_RATE_LOW,
            `✅ Recovery: Normal EVM vote rate (${rate.toFixed(1)}%) on chain ${chain}`,
            'info',
            chain
          );
        }
      });
    }

    // Check AMPD vote rates
    if (this.metrics.ampdEnabled && this.metrics.ampdVotes) {
      Object.keys(this.metrics.ampdVotes).forEach(chain => {
        const rate = this.calculateAmpdVoteRate(chain);
        
        // Initialize state if necessary
        if (!this.ampdVoteRateByChain[chain]) {
          this.ampdVoteRateByChain[chain] = { isLow: false, lastRate: rate };
        }
        
        if (rate < this.thresholds.ampdVoteRateThreshold) {
          if (!this.ampdVoteRateByChain[chain].isLow) {
            // First threshold exceedance
            this.ampdVoteRateByChain[chain].isLow = true;
            this.ampdVoteRateByChain[chain].lastRate = rate;
            this.createAlert(
              AlertType.AMPD_VOTE_RATE_LOW,
              `⚠️ ALERT: Low AMPD vote rate (${rate.toFixed(1)}%) on chain ${chain}`,
              'warning',
              chain
            );
          } else if (rate < this.ampdVoteRateByChain[chain].lastRate - 0.5) {
            // The rate has decreased by at least 0.5%
            this.ampdVoteRateByChain[chain].lastRate = rate;
            this.createAlert(
              AlertType.AMPD_VOTE_RATE_LOW,
              `🚨 ALERT: AMPD vote rate in decrease (${rate.toFixed(1)}%) on chain ${chain}`,
              'critical',
              chain
            );
          }
        } else if (this.ampdVoteRateByChain[chain].isLow) {
          // We are back above the threshold
          this.ampdVoteRateByChain[chain].isLow = false;
          this.createAlert(
            AlertType.AMPD_VOTE_RATE_LOW,
            `✅ Recovery: Normal AMPD vote rate (${rate.toFixed(1)}%) on chain ${chain}`,
            'info',
            chain
          );
        }
      });
    }

    // Check AMPD signing rates
    if (this.metrics.ampdEnabled && this.metrics.ampdSignings) {
      Object.keys(this.metrics.ampdSignings).forEach(chain => {
        const rate = this.calculateAmpdSigningRate(chain);
        
        // Initialize state if necessary
        if (!this.ampdSigningRateByChain[chain]) {
          this.ampdSigningRateByChain[chain] = { isLow: false, lastRate: rate };
        }
        
        if (rate < this.thresholds.ampdSigningRateThreshold) {
          if (!this.ampdSigningRateByChain[chain].isLow) {
            // First threshold exceedance
            this.ampdSigningRateByChain[chain].isLow = true;
            this.ampdSigningRateByChain[chain].lastRate = rate;
            this.createAlert(
              AlertType.AMPD_SIGNING_RATE_LOW,
              `⚠️ ALERT: Low AMPD signing rate (${rate.toFixed(1)}%) on chain ${chain}`,
              'warning',
              chain
            );
          } else if (rate < this.ampdSigningRateByChain[chain].lastRate - 0.5) {
            // The rate has decreased by at least 0.5%
            this.ampdSigningRateByChain[chain].lastRate = rate;
            this.createAlert(
              AlertType.AMPD_SIGNING_RATE_LOW,
              `🚨 ALERT: AMPD signing rate in decrease (${rate.toFixed(1)}%) on chain ${chain}`,
              'critical',
              chain
            );
          }
        } else if (this.ampdSigningRateByChain[chain].isLow) {
          // We are back above the threshold
          this.ampdSigningRateByChain[chain].isLow = false;
          this.createAlert(
            AlertType.AMPD_SIGNING_RATE_LOW,
            `✅ Recovery: Normal AMPD signing rate (${rate.toFixed(1)}%) on chain ${chain}`,
            'info',
            chain
          );
        }
      });
    }
  }
  
  /**
   * Check if we can send an alert (cooldown period elapsed)
   */
  private canSendAlert(type: AlertType, severity: 'info' | 'warning' | 'critical', chain?: string): boolean {
    const now = new Date();
    const alertKey = chain ? `${type}_${chain}` : type;
    const lastAlert = this.lastAlertTimestamps[alertKey];
    const lastSeverity = this.lastAlertSeverities[alertKey];

    // No cooldown for info alerts (return to normal)
    if (severity === 'info') {
      this.criticalAlertCount[alertKey] = 0; // Reset counter when alert is resolved
      return true;
    }

    // If it's the first alert of this type or if severity has changed
    if (!lastAlert || lastSeverity !== severity) {
      this.criticalAlertCount[alertKey] = 1;
      return true;
    }

    // Calculate progressive cooldown for critical alerts
    let cooldown = this.cooldownPeriod;
    if (severity === 'critical') {
      const alertCount = this.criticalAlertCount[alertKey] || 1;
      // Increase cooldown by 5 minutes for each consecutive critical alert, up to 1 hour
      cooldown = Math.min(this.cooldownPeriod * alertCount, 60 * 60 * 1000);
      this.criticalAlertCount[alertKey] = alertCount + 1;
    } else {
      cooldown = this.cooldownPeriod * 2; // Warning alerts keep 2x cooldown
    }

    return (now.getTime() - lastAlert.getTime()) > cooldown;
  }
  
  /**
   * Create and send an alert
   */
  private createAlert(type: AlertType, message: string, severity: 'info' | 'warning' | 'critical', chain?: string): void {
    // Check if we can send this alert type (cooldown)
    if (!this.canSendAlert(type, severity, chain)) {
      return;
    }
    
    // Update last alert timestamp and severity
    const alertKey = chain ? `${type}_${chain}` : type;
    this.lastAlertTimestamps[alertKey] = new Date();
    this.lastAlertSeverities[alertKey] = severity;
    
    // Create alert object
    const alert: Alert = {
      type,
      message,
      timestamp: new Date(),
      metrics: {
        ...this.metrics,
      },
      severity
    };
    
    // Send notifications (async)
    this.sendNotifications(alert).catch(err => {
      console.error('Failed to send alert notifications:', err);
    });
    
    // Emit event for clients
    this.emit('alert', alert);
    
    // console.log(`Alert created: ${message}`);
  }
  
  /**
   * Send notifications through configured channels
   */
  private async sendNotifications(alert: Alert): Promise<void> {
    const formattedMessage = this.formatAlertMessage(alert);
    
    try {
      const promises: Promise<void>[] = [];
      
      // Send to Discord if enabled
      if (this.notificationConfig.discord.enabled && this.notificationConfig.discord.webhookUrl) {
        promises.push(this.sendDiscordNotification(formattedMessage, alert));
      }
      
      // Send to Telegram if enabled
      if (this.notificationConfig.telegram.enabled && 
          this.notificationConfig.telegram.botToken && 
          this.notificationConfig.telegram.chatId) {
        promises.push(this.sendTelegramNotification(formattedMessage, alert));
      }
      
      await Promise.all(promises);
    } catch (error) {
      console.error('Failed to send notifications:', error);
    }
  }
  
  /** Human-readable list of alarm conditions still open (in-memory state). */
  private getActiveAlarmLabels(): string[] {
    const active: string[] = [];

    if (!this.metrics.connected) {
      active.push('Node disconnected');
    }
    if (this.isNoNewBlockAlerted) {
      active.push('No new block');
    }
    if (this.isMissingBlocks) {
      active.push('Consecutive blocks missed');
    }
    if (this.isLowSignRate) {
      active.push(`Low sign rate (${this.calculateSignRate().toFixed(1)}%)`);
    }

    for (const [chain, state] of Object.entries(this.evmVoteRateByChain)) {
      if (state.isLow) {
        active.push(`EVM vote rate low on ${chain} (${state.lastRate.toFixed(1)}%)`);
      }
    }
    for (const [chain, state] of Object.entries(this.ampdVoteRateByChain)) {
      if (state.isLow) {
        active.push(`AMPD vote rate low on ${chain} (${state.lastRate.toFixed(1)}%)`);
      }
    }
    for (const [chain, state] of Object.entries(this.ampdSigningRateByChain)) {
      if (state.isLow) {
        active.push(`AMPD signing rate low on ${chain} (${state.lastRate.toFixed(1)}%)`);
      }
    }

    for (const [chain, count] of Object.entries(this.evmConsecutiveMissedByChain)) {
      if (count > 0) {
        active.push(`EVM consecutive missed votes on ${chain} (${count})`);
      }
    }
    for (const [chain, count] of Object.entries(this.ampdVotesConsecutiveMissedByChain)) {
      if (count > 0) {
        active.push(`AMPD consecutive missed votes on ${chain} (${count})`);
      }
    }
    for (const [chain, count] of Object.entries(this.ampdSigningsConsecutiveMissedByChain)) {
      if (count > 0) {
        active.push(`AMPD consecutive missed signings on ${chain} (${count})`);
      }
    }

    return active;
  }

  private formatActiveAlarmsSection(): string {
    const active = this.getActiveAlarmLabels();
    if (active.length === 0) {
      return '\n\nActive alarms: none — all clear';
    }
    return `\n\nStill active (${active.length}):\n${active.map(label => `- ${label}`).join('\n')}`;
  }

  /**
   * Format alert message for notifications
   */
  private formatAlertMessage(alert: Alert): string {
    const timestamp = alert.timestamp.toISOString();
    const metrics = alert.metrics;
    
    // Base message
    let message = `${alert.message}\n\nTimestamp: ${timestamp}\n`;
    
    // Add validator info if available
    if (metrics.moniker) {
      message += `Validator: ${metrics.moniker}\n`;
    }
    
    // Add detailed metrics based on alert type
    switch (alert.type) {
      case AlertType.CONSECUTIVE_BLOCKS_MISSED:
      case AlertType.SIGN_RATE_LOW:
        message += `\nBlock Metrics:\n`;
        message += `- Height: ${metrics.lastBlock || 0}\n`;
        const totalSigned = metrics.totalSigned || 0;
        const totalMissed = metrics.totalMissed || 0;
        message += `- Signed: ${totalSigned}/${totalSigned + totalMissed} (${this.calculateSignRate().toFixed(2)}%)\n`;
        message += `- Consecutive missed (current): ${metrics.currentConsecutiveMissed ?? metrics.consecutiveMissed ?? 0}\n`;
        message += `- Max consecutive missed (window): ${metrics.maxConsecutiveMissed ?? 0}\n`;
        break;
        
      case AlertType.NODE_DISCONNECTED:
        message += `\nConnection Error:\n${metrics.lastError || 'Unknown error'}\n`;
        message += `Last seen: ${metrics.lastBlockTime ? new Date(metrics.lastBlockTime).toISOString() : 'unknown'}\n`;
        break;
        
      case AlertType.NODE_RECONNECTED:
        message += `\nNode reconnected after being offline\n`;
        message += `- Current block height: ${metrics.lastBlock || 0}\n`;
        message += `- Last block time: ${metrics.lastBlockTime ? new Date(metrics.lastBlockTime).toISOString() : 'unknown'}\n`;
        break;
        
      case AlertType.EVM_VOTE_MISSED:
        // Extract chain from message
        const evmChainMatch = alert.message.match(/on chain ([^\s]+)/);
        const evmChain = evmChainMatch ? evmChainMatch[1] : null;
        
        if (evmChain && metrics.evmVotes && metrics.evmVotes[evmChain]) {
          message += `\nEVM Vote Details (${evmChain}):\n`;
          
          const polls = metrics.evmVotes[evmChain].pollIds;
          
          // Show recent polls for context
          message += `\nRecent Polls (5):\n`;
          polls.slice(0, 5).forEach((poll) => {
            message += `- ${poll.pollId || 'Unknown'}: ${poll.result || 'Unknown'}\n`;
          });
          
          // Show status summary
          let validCount = 0;
          let invalidCount = 0;
          let unsubmittedCount = 0;
          
          polls.forEach(poll => {
            switch (poll.result) {
              case 'invalid':
                invalidCount++;
                break;
              case 'validated':
                validCount++;
                break;
              case 'unsubmitted':
                unsubmittedCount++;
                break;
            }
          });
          
          const totalValidPolls = validCount + invalidCount + unsubmittedCount;
          
          message += `\nSummary:\n`;
          message += `- Total polls: ${totalValidPolls}\n`;
          message += `- Valid polls: ${validCount}\n`;
          message += `- Invalid polls: ${invalidCount}\n`;
          message += `- Unsubmitted polls: ${unsubmittedCount}\n`;
        }
        break;
        
      case AlertType.EVM_VOTES_RECOVERED:
        const evmRecoveredChainMatch = alert.message.match(/on chain ([^\s]+)/);
        const evmRecoveredChain = evmRecoveredChainMatch ? evmRecoveredChainMatch[1] : null;
        
        if (evmRecoveredChain && metrics.evmVotes && metrics.evmVotes[evmRecoveredChain]) {
          message += `\nEVM Votes have recovered on chain ${evmRecoveredChain}\n`;
          
          // Show the 5 most recent polls for context
          message += `\nRecent Polls:\n`;
          const recentPolls = metrics.evmVotes[evmRecoveredChain].pollIds.slice(0, 5);
          recentPolls.forEach((poll) => {
            message += `- Poll ${poll.pollId}: ${poll.result}\n`;
          });
        }
        break;
        
      case AlertType.AMPD_VOTE_MISSED:
        // Extract chain from message
        const ampdVoteChainMatch = alert.message.match(/on chain ([^\s]+)/);
        const ampdVoteChain = ampdVoteChainMatch ? ampdVoteChainMatch[1] : null;
        
        if (ampdVoteChain && metrics.ampdVotes && metrics.ampdVotes[ampdVoteChain]) {
          message += `\nAMPD Vote Details (${ampdVoteChain}):\n`;
          
          const votes = metrics.ampdVotes[ampdVoteChain].pollIds;
          
          // Show recent votes for context
          message += `\nRecent Votes (5):\n`;
          votes.slice(0, 5).forEach((vote) => {
            message += `- ${vote.pollId || 'Unknown'}: ${vote.result || 'Unknown'}\n`;
          });
          
          // Show status summary
          let validCount = 0;
          let invalidCount = 0;
          
          votes.forEach(vote => {
            switch (vote.result) {
              case 'not_found':
                invalidCount++;
                break;
              case 'succeeded_on_chain':
                validCount++;
                break;
            }
          });
          
          const totalValidVotes = validCount + invalidCount;
          
          message += `\nSummary:\n`;
          message += `- Total votes: ${totalValidVotes}\n`;
          message += `- Valid votes: ${validCount}\n`;
          message += `- Invalid votes: ${invalidCount}\n`;
        }
        break;
        
      case AlertType.AMPD_VOTES_RECOVERED:
        const ampdVotesRecoveredChainMatch = alert.message.match(/on chain ([^\s]+)/);
        const ampdVotesRecoveredChain = ampdVotesRecoveredChainMatch ? ampdVotesRecoveredChainMatch[1] : null;
        
        if (ampdVotesRecoveredChain && metrics.ampdVotes && metrics.ampdVotes[ampdVotesRecoveredChain]) {
          message += `\nAMPD Votes have recovered on chain ${ampdVotesRecoveredChain}\n`;
          
          // Show the 5 most recent votes for context
          message += `\nRecent Votes:\n`;
          const recentVotes = metrics.ampdVotes[ampdVotesRecoveredChain].pollIds.slice(0, 5);
          recentVotes.forEach((vote) => {
            message += `- ${vote.pollId}: ${vote.result}\n`;
          });
        }
        break;
        
      case AlertType.AMPD_SIGNING_MISSED:
        // Extract chain from message
        const ampdSigningChainMatch = alert.message.match(/on chain ([^\s]+)/);
        const ampdSigningChain = ampdSigningChainMatch ? ampdSigningChainMatch[1] : null;
        
        if (ampdSigningChain && metrics.ampdSignings && metrics.ampdSignings[ampdSigningChain]) {
          message += `\nAMPD Signing Details (${ampdSigningChain}):\n`;
          
          const signings = metrics.ampdSignings[ampdSigningChain].signingIds;
          
          // Show recent signings for context
          message += `\nRecent Signings (5):\n`;
          signings.slice(0, 5).forEach((signing) => {
            message += `- ${signing.signingId || 'Unknown'}: ${signing.result || 'Unknown'}\n`;
          });
          
          // Show status summary
          let validCount = 0;
          let unsubmitCount = 0;
          
          signings.forEach(signing => {
            switch (signing.result) {
              case 'unsubmit':
                unsubmitCount++;
                break;
              case 'signed':
                validCount++;
                break;
            }
          });
          
          const totalValidSignings = validCount + unsubmitCount;
          
          message += `\nSummary:\n`;
          message += `- Total signings: ${totalValidSignings}\n`;
          message += `- Valid signings: ${validCount}\n`;
          message += `- Unsubmit signings: ${unsubmitCount}\n`;
        }
        break;
        
      case AlertType.AMPD_SIGNINGS_RECOVERED:
        const ampdSigningsRecoveredChainMatch = alert.message.match(/on chain ([^\s]+)/);
        const ampdSigningsRecoveredChain = ampdSigningsRecoveredChainMatch ? ampdSigningsRecoveredChainMatch[1] : null;
        
        if (ampdSigningsRecoveredChain && metrics.ampdSignings && metrics.ampdSignings[ampdSigningsRecoveredChain]) {
          message += `\nAMPD Signings have recovered on chain ${ampdSigningsRecoveredChain}\n`;
          
          // Show the 5 most recent signings for context
          message += `\nRecent Signings:\n`;
          const recentSignings = metrics.ampdSignings[ampdSigningsRecoveredChain].signingIds.slice(0, 5);
          recentSignings.forEach((signing) => {
            message += `- ${signing.signingId}: ${signing.result}\n`;
          });
        }
        break;
    }

    if (alert.severity === 'info' && /recovery/i.test(alert.message)) {
      message += this.formatActiveAlarmsSection();
    }

    return message;
  }
  
  /**
   * Send notification to Discord
   */
  private async sendDiscordNotification(message: string, alert: Alert): Promise<void> {
    try {
      // Discord color based on severity
      const colorMap = {
        'info': 0x3498db,    // Blue
        'warning': 0xf39c12,  // Orange
        'critical': 0xe74c3c  // Red
      };
      
      const payload = {
        embeds: [{
          title: `Axelar Validator Alert: ${alert.type}`,
          description: message,
          color: colorMap[alert.severity],
          timestamp: new Date().toISOString()
        }]
      };
      
      await axios.post(this.notificationConfig.discord.webhookUrl, payload);
      console.log('Discord notification sent successfully');
    } catch (error) {
      console.error('Failed to send Discord notification:', error);
    }
  }
  
  /**
   * Send notification to Telegram
   */
  private async sendTelegramNotification(message: string, alert: Alert): Promise<void> {
    try {
      // Format message for Telegram with emoji based on severity
      const severityEmoji = {
        'info': 'ℹ️',
        'warning': '⚠️',
        'critical': '🚨'
      };
      
      const telegramMessage = `${severityEmoji[alert.severity]} *Axelar Validator Alert*\n\n${message}`;
      
      const url = `https://api.telegram.org/bot${this.notificationConfig.telegram.botToken}/sendMessage`;
      const payload = {
        chat_id: this.notificationConfig.telegram.chatId,
        text: telegramMessage,
        parse_mode: 'Markdown'
      };
      
      await axios.post(url, payload);
      console.log('Telegram notification sent successfully');
    } catch (error) {
      console.error('Failed to send Telegram notification:', error);
    }
  }
  
  /**
   * Start periodic checks of metrics
   */
  public startPeriodicChecks(intervalMs: number = 5000): void {
    setInterval(() => {
      this.checkMetrics();
    }, intervalMs);
    
    console.log(`Alert Manager started periodic checks with interval ${intervalMs}ms`);
  }
} 