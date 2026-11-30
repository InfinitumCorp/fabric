import { CumulusID } from './cumulus/cumulus-id.js';
import { getSupabaseClient } from './db/supabase.js';
import type { ThemeConfig } from './theme.js';
import type { CumulusGuardContext } from './guard.js';

/**
 * Cumulus://ID Usage Tracking
 * Monitors user interactions, device usage, and compliance metrics
 */

export interface UsageEvent {
  cumulusId: string;
  deviceId: string;
  eventType: 'login' | 'logout' | 'message_sent' | 'message_received' | 'theme_change' | 'device_bind' | 'device_unbind' | 'error';
  timestamp: Date;
  metadata?: Record<string, unknown>;
}

export interface UsageMetrics {
  cumulusId: string;
  deviceId: string;
  totalMessagesSent: number;
  totalMessagesReceived: number;
  activeDays: number;
  lastActive: Date;
  themeChanges: number;
  deviceBindings: number;
  errors: number;
  complianceScore: number;
  updatedAt: Date;
}

export interface UsageConfig {
  cumulusId: string;
  deviceId: string;
  enabled: boolean;
  anonymize: boolean;
  maxEventsPerDay: number;
  retentionDays: number;
  updatedAt: Date;
}

export class UsageTracker {
  private static instance: UsageTracker;
  private supabase = getSupabaseClient();
  private events: UsageEvent[] = [];
  private metrics: UsageMetrics | null = null;
  private config: UsageConfig | null = null;
  private readonly MAX_EVENTS_PER_BATCH = 50;
  private readonly RETENTION_DAYS = 90;

  private constructor() {}

  static getInstance(): UsageTracker {
    if (!UsageTracker.instance) {
      UsageTracker.instance = new UsageTracker();
    }
    return UsageTracker.instance;
  }

  /**
   * Initialize usage tracking with Cumulus://ID context
   */
  async initialize(cumulusId: string, deviceId: string): Promise<void> {
    this.config = {
      cumulusId,
      deviceId,
      enabled: true,
      anonymize: false,
      maxEventsPerDay: 1000,
      retentionDays: this.RETENTION_DAYS,
      updatedAt: new Date(),
    };

    await this.loadMetrics();
    await this.loadConfig();
  }

  /**
   * Record a usage event
   */
  async recordEvent(event: Omit<UsageEvent, 'timestamp'>): Promise<void> {
    if (!this.config?.enabled) return;

    const fullEvent: UsageEvent = {
      ...event,
      timestamp: new Date(),
    };

    this.events.push(fullEvent);

    // Batch save events
    if (this.events.length >= this.MAX_EVENTS_PER_BATCH) {
      await this.saveEvents();
    }

    // Update metrics
    await this.updateMetrics(event);
  }

  /**
   * Get current usage metrics
   */
  async getMetrics(): Promise<UsageMetrics | null> {
    if (!this.config) return null;

    if (!this.metrics) {
      await this.loadMetrics();
    }

    return this.metrics;
  }

  /**
   * Get usage configuration
   */
  async getConfig(): Promise<UsageConfig | null> {
    if (!this.config) {
      await this.loadConfig();
    }

    return this.config;
  }

  /**
   * Update usage configuration
   */
  async updateConfig(config: Partial<UsageConfig>): Promise<void> {
    if (!this.config) return;

    this.config = {
      ...this.config,
      ...config,
      updatedAt: new Date(),
    };

    await this.saveConfig();
  }

  /**
   * Calculate compliance score based on usage patterns
   */
  async calculateComplianceScore(context: CumulusGuardContext): Promise<number> {
    const metrics = await this.getMetrics();
    if (!metrics) return 100;

    let score = 100;

    // Penalize excessive message sending
    if (metrics.totalMessagesSent > 1000) {
      score -= 20;
    }

    // Penalize errors
    if (metrics.errors > 50) {
      score -= 30;
    }

    // Bonus for active usage
    if (metrics.activeDays > 30) {
      score += 10;
    }

    // Ensure score is within bounds
    return Math.max(0, Math.min(100, score));
  }

  /**
   * Clean up old events and metrics
   */
  async cleanup(): Promise<void> {
    if (!this.config) return;

    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - this.config.retentionDays);

    await this.supabase
      .from('usage_events')
      .delete()
      .lt('timestamp', cutoffDate.toISOString());

    await this.supabase
      .from('usage_metrics')
      .delete()
      .lt('updatedAt', cutoffDate.toISOString());
  }

  private async loadMetrics(): Promise<void> {
    if (!this.config) return;

    const { data, error } = await this.supabase
      .from('usage_metrics')
      .select('*')
      .eq('cumulus_id', this.config.cumulusId)
      .eq('device_id', this.config.deviceId)
      .single();

    if (error) {
      // Create new metrics if not found
      this.metrics = {
        cumulusId: this.config.cumulusId,
        deviceId: this.config.deviceId,
        totalMessagesSent: 0,
        totalMessagesReceived: 0,
        activeDays: 0,
        lastActive: new Date(),
        themeChanges: 0,
        deviceBindings: 0,
        errors: 0,
        complianceScore: 100,
        updatedAt: new Date(),
      };
    } else {
      this.metrics = data;
    }
  }

  private async loadConfig(): Promise<void> {
    if (!this.config) return;

    const { data, error } = await this.supabase
      .from('usage_config')
      .select('*')
      .eq('cumulus_id', this.config.cumulusId)
      .eq('device_id', this.config.deviceId)
      .single();

    if (error) {
      // Create default config if not found
      this.config = {
        cumulusId: this.config.cumulusId,
        deviceId: this.config.deviceId,
        enabled: true,
        anonymize: false,
        maxEventsPerDay: 1000,
        retentionDays: this.RETENTION_DAYS,
        updatedAt: new Date(),
      };
    } else {
      this.config = data;
    }
  }

  private async saveEvents(): Promise<void> {
    if (this.events.length === 0) return;

    const eventsToSave = this.events.map(event => ({
      cumulus_id: event.cumulusId,
      device_id: event.deviceId,
      event_type: event.eventType,
      timestamp: event.timestamp.toISOString(),
      metadata: event.metadata,
    }));

    const { error } = await this.supabase
      .from('usage_events')
      .insert(eventsToSave);

    if (error) {
      console.error('Failed to save usage events:', error);
    } else {
      this.events = [];
    }
  }

  private async updateMetrics(event: UsageEvent): Promise<void> {
    if (!this.metrics) return;

    switch (event.eventType) {
      case 'message_sent':
        this.metrics.totalMessagesSent++;
        break;
      case 'message_received':
        this.metrics.totalMessagesReceived++;
        break;
      case 'theme_change':
        this.metrics.themeChanges++;
        break;
      case 'device_bind':
        this.metrics.deviceBindings++;
        break;
      case 'error':
        this.metrics.errors++;
        break;
    }

    this.metrics.lastActive = event.timestamp;
    this.metrics.updatedAt = event.timestamp;

    await this.saveMetrics();
  }

  private async saveMetrics(): Promise<void> {
    if (!this.metrics || !this.config) return;

    const { error } = await this.supabase
      .from('usage_metrics')
      .upsert({
        cumulus_id: this.metrics.cumulusId,
        device_id: this.metrics.deviceId,
        total_messages_sent: this.metrics.totalMessagesSent,
        total_messages_received: this.metrics.totalMessagesReceived,
        active_days: this.metrics.activeDays,
        last_active: this.metrics.lastActive.toISOString(),
        theme_changes: this.metrics.themeChanges,
        device_bindings: this.metrics.deviceBindings,
        errors: this.metrics.errors,
        compliance_score: this.metrics.complianceScore,
        updated_at: this.metrics.updatedAt.toISOString(),
      });

    if (error) {
      console.error('Failed to save usage metrics:', error);
    }
  }

  private async saveConfig(): Promise<void> {
    if (!this.config) return;

    const { error } = await this.supabase
      .from('usage_config')
      .upsert({
        cumulus_id: this.config.cumulusId,
        device_id: this.config.deviceId,
        enabled: this.config.enabled,
        anonymize: this.config.anonymize,
        max_events_per_day: this.config.maxEventsPerDay,
        retention_days: this.config.retentionDays,
        updated_at: this.config.updatedAt.toISOString(),
      });

    if (error) {
      console.error('Failed to save usage config:', error);
    }
  }
}

export const usageTracker = UsageTracker.getInstance();
