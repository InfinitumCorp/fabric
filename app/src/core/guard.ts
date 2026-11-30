import { CumulusID } from '../core/cumulus/cumulus-id.js';
import { getSupabaseClient } from '../core/db/supabase.js';
import type { ThemeConfig } from '../core/theme.js';
import type { UsageEvent } from '../core/usage.js';

/**
 * Cumulus://ID Guard and Context
 * Manages authentication state, device binding, and security context
 */

export interface CumulusGuardContext {
  cumulusId: string;
  deviceId: string;
  isAuthenticated: boolean;
  theme: ThemeConfig;
  lastActive: Date;
  deviceBinding: {
    isBound: boolean;
    bindDate: Date | null;
    lastVerified: Date | null;
  };
  permissions: {
    canSendMessage: boolean;
    canCreateGroups: boolean;
    canUploadFiles: boolean;
    // ... other permissions
  };
  // ... other properties
