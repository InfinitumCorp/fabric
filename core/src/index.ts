import { CumulusID } from './cumulus/cumulus-id.js';
import { getSupabaseClient } from './db/supabase.js';
import type { ThemeConfig } from './theme.js';
import type { UsageEvent } from './usage.js';
import type { CumulusGuardContext } from './guard.js';
import type { RedactionConfig } from './redact.js';
import type { RevenueConfig } from './revenue.js';
import type { RulesConfig } from './rules.js';

/**
 * Cumulus://ID Core Module
 * Main entry point for all Cumulus functionality
 */

export {
  CumulusID,
  getSupabaseClient,
  ThemeConfig,
  UsageEvent,
  CumulusGuardContext,
  RedactionConfig,
  RevenueConfig,
  RulesConfig,
};

export { default as CumulusGuard } from './guard.js';
export { default as CumulusRedact } from './redact.js';
export { default as CumulusRevenue } from './revenue.js';
export { default as CumulusRules } from './rules.js';
export { default as CumulusTheme } from './theme.js';
export { default as CumulusUsage } from './usage.js';

/**
 * Initialize Cumulus with default configuration
 */
export function initializeCumulus(config?: {
  supabaseUrl?: string;
  supabaseKey?: string;
  theme?: ThemeConfig;
}): void {
  if (config?.supabaseUrl && config?.supabaseKey) {
    getSupabaseClient(config.supabaseUrl, config.supabaseKey);
  }
  // Additional initialization logic would go here
}

/**
 * Get the current theme configuration
 */
export function getCurrentTheme(): ThemeConfig {
  // This would typically fetch from state or storage
  return {
    id: 'default',
    name: 'Default',
    primaryColor: '#3b82f6',
    secondaryColor: '#8b5cf6',
    backgroundColor: '#ffffff',
    textColor: '#1f2937',
    fontFamily: 'Inter, system-ui, sans-serif',
    borderRadius: '0.5rem',
    spacing: {
      xs: '0.25rem',
      sm: '0.5rem',
      md: '1rem',
      lg: '1.5rem',
      xl: '2rem',
    },
    shadows: {
      sm: '0 1px 2px 0 rgb(0 0 0 / 0.05)',
      md: '0 4px 6px -1px rgb(0 0 0 / 0.1), 0 2px 4px -2px rgb(0 0 0 / 0.1)',
      lg: '0 10px 15px -3px rgb(0 0 0 / 0.1), 0 4px 6px -4px rgb(0 0 0 / 0.1)',
      xl: '0 20px 25px -5px rgb(0 0 0 / 0.1), 0 8px 10px -6px rgb(0 0 0 / 0.1)',
    },
    gradients: {
      primary: 'linear-gradient(135deg, #3b82f6 0%, #8b5cf6 100%)',
      secondary: 'linear-gradient(135deg, #10b981 0%, #3b82f6 100%)',
    },
    transitions: {
      fast: '150ms ease-in-out',
      normal: '250ms ease-in-out',
      slow: '350ms ease-in-out',
    },
  };
}

/**
 * Track a usage event
 */
export function trackUsage(event: UsageEvent): void {
  // This would typically send to a tracking service
  console.log('Usage event:', event);
}

/**
 * Create a Cumulus guard context
 */
export function createGuardContext(): CumulusGuardContext {
  return {
    userId: null,
    sessionId: null,
    permissions: [],
    metadata: {},
  };
}

/**
 * Create a redaction configuration
 */
export function createRedactionConfig(): RedactionConfig {
  return {
    enabled: true,
    patterns: [],
    customRules: [],
    autoRedact: true,
  };
}

/**
 * Create a revenue configuration
 */
export function createRevenueConfig(): RevenueConfig {
  return {
    enabled: true,
    currency: 'USD',
    taxRate: 0.1,
    discounts: [],
    analytics: true,
  };
}

/**
 * Create a rules configuration
 */
export function createRulesConfig(): RulesConfig {
  return {
    enabled: true,
    rules: [],
    validation: true,
    enforcement: 'strict',
  };
}

/**
 * Create a theme configuration
 */
export function createThemeConfig(): ThemeConfig {
  return getCurrentTheme();
}

/**
 * Create a usage event
 */
export function createUsageEvent(
  type: string,
  metadata?: Record<string, unknown>
): UsageEvent {
  return {
    id: CumulusID.generate(),
    type,
    timestamp: new Date().toISOString(),
    userId: null,
    sessionId: null,
    metadata: metadata || {},
  };
}

/**
 * Export all Cumulus modules
 */
export * from './cumulus/cumulus-id.js';
export * from './db/supabase.js';
export * from './theme.js';
export * from './usage.js';
export * from './guard.js';
export * from './redact.js';
export * from './revenue.js';
export * from './rules.js';
