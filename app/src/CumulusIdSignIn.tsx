import React, { useState, useEffect } from 'react';
import { CumulusID } from '../core/src/cumulus/cumulus-id.js';
import { getSupabaseClient } from '../core/src/db/supabase.js';
import { CumulusGuardContext } from '../core/src/guard.js';
import { ThemeConfig } from '../core/src/theme.js';

/**
 * Cumulus://ID Sign-In Component
 * Handles Cumulus://ID authentication flow with device binding
 */

export interface CumulusIdSignInProps {
  onSuccess?: (context: CumulusGuardContext) => void;
  onError?: (error: Error) => void;
  theme?: ThemeConfig;
}

export const CumulusIdSignIn: React.FC<CumulusIdSignInProps> = ({
  onSuccess,
  onError,
  theme = {
    cumulusId: '',
    deviceId: '',
    themeName: 'system',
    accentColor: '#6366f1',
    fontFamily: 'system-ui',
    fontSize: 'medium',
    reducedMotion: false,
    updatedAt: new Date(),
  },
}) => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState<'init' | 'verifying' | 'binding' | 'complete'>('init');
  const [cumulusId, setCumulusId] = useState('');
  const [deviceId, setDeviceId] = useState('');
  const [sessionToken, setSessionToken] = useState('');
  const [userId, setUserId] = useState('');
  const [metadata, setMetadata] = useState<Record<string, any>>({});

  useEffect(() => {
    // Initialize CumulusID client
    const cumulus = new CumulusID({
      apiKey: process.env.CUMULUS_API_KEY || '',
      apiSecret: process.env.CUMULUS_API_SECRET || '',
    });

    // Generate device ID
    const generatedDeviceId = cumulus.generateDeviceId();
    setDeviceId(generatedDeviceId);

    // Check for existing session
    const existingSession = cumulus.getSession();
    if (existingSession) {
      setStep('verifying');
      verifyExistingSession(existingSession);
    }
  }, []);

  const verifyExistingSession = async (session: any) => {
    try {
      const supabase = getSupabaseClient();
      const { data, error } = await supabase
        .from('cumulus_sessions')
        .select('*')
        .eq('session_id', session.sessionId)
        .single();

      if (error || !data) {
        throw new Error('Session not found or expired');
      }

      // Verify session signature
      const isValid = await cumulus.verifySession(data.session_token, data.signature);
      if (!isValid) {
        throw new Error('Invalid session signature');
      }

      // Update context
      setCumulusId(data.cumulus_id);
      setSessionToken(data.session_token);
      setUserId(data.user_id);
      setMetadata(data.metadata || {});
      setStep('complete');
      onSuccess?.({
        cumulusId: data.cumulus_id,
        deviceId: data.device_id,
        sessionToken: data.session_token,
        userId: data.user_id,
        metadata: data.metadata || {},
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Session verification failed');
      setStep('init');
    }
  };

  const handleSignIn = async () => {
    setLoading(true);
    setError(null);
    setStep('verifying');

    try {
      const supabase = getSupabaseClient();
      const cumulus = new CumulusID({
        apiKey: process.env.CUMULUS_API_KEY || '',
        apiSecret: process.env.CUMULUS_API_SECRET || '',
      });

      // Generate new Cumulus://ID
      const newCumulusId = cumulus.generateCumulusId();
      setCumulusId(newCumulusId);

      // Create session
      const sessionData = await cumulus.createSession({
        cumulusId: newCumulusId,
        deviceId: deviceId,
        metadata: {
          userAgent: navigator.userAgent,
          platform: navigator.platform,
          language: navigator.language,
          screenResolution: `${window.screen.width}x${window.screen.height}`,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
      });

      setSessionToken(sessionData.sessionToken);
      setUserId(sessionData.userId);
      setMetadata(sessionData.metadata);

      // Store in database
      const { error: dbError } = await supabase
        .from('cumulus_sessions')
        .insert({
          cumulus_id: newCumulusId,
          device_id: deviceId,
          session_token: sessionData.sessionToken,
          user_id: sessionData.userId,
          signature: sessionData.signature,
          metadata: sessionData.metadata,
          created_at: new Date().toISOString(),
        });

      if (dbError) {
        throw new Error('Failed to store session in database');
      }

      // Save to local storage
      cumulus.saveSession(sessionData);

      setStep('binding');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed');
      setStep('init');
    } finally {
      setLoading(false);
    }
  };

  const handleDeviceBinding = async () => {
    setLoading(true);
    setError(null);

    try {
      const supabase = getSupabaseClient();
      const cumulus = new CumulusID({
        apiKey: process.env.CUMULUS_API_KEY || '',
        apiSecret: process.env.CUMULUS_API_SECRET || '',
      });

      // Bind device to Cumulus://ID
      const bindingData = await cumulus.bindDevice({
        cumulusId: cumulusId,
        deviceId: deviceId,
        sessionToken: sessionToken,
      });

      // Update theme
      const themeData: ThemeConfig = {
        cumulusId: cumulusId,
        deviceId: deviceId,
        themeName: 'system',
        accentColor: bindingData.accentColor || '#6366f1',
        fontFamily: 'system-ui',
        fontSize: 'medium',
        reducedMotion: false,
        updatedAt: new Date(),
      };

      const { error: themeError } = await supabase
        .from('cumulus_themes')
        .upsert(themeData);

      if (themeError) {
        console.warn('Failed to save theme:', themeError);
      }

      setStep('complete');
      onSuccess?.({
        cumulusId: cumulusId,
        deviceId: deviceId,
        sessionToken: sessionToken,
        userId: userId,
        metadata: metadata,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Device binding failed');
    } finally {
      setLoading(false);
    }
  };

  const handleLogout = async () => {
    setLoading(true);
    setError(null);

    try {
      const supabase = getSupabaseClient();
      const cumulus = new CumulusID({
        apiKey: process.env.CUMULUS_API_KEY || '',
        apiSecret: process.env.CUMULUS_API_SECRET || '',
      });

      // Revoke session
      await cumulus.revokeSession(sessionToken);

      // Delete from database
      const { error: dbError } = await supabase
        .from('cumulus_sessions')
        .delete()
        .eq('session_token', sessionToken);

      if (dbError) {
        console.warn('Failed to delete session from database:', dbError);
      }

      // Clear local storage
      cumulus.clearSession();

      // Reset state
      setStep('init');
      setCumulusId('');
      setSessionToken('');
      setUserId('');
      setMetadata({});
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Logout failed');
    } finally {
      setLoading(false);
    }
  };

  const renderStep = () => {
    switch (step) {
      case 'init':
        return (
          <div className="cumulus-signin-init">
            <h2>Sign in with Cumulus://ID</h2>
            <p>Secure, decentralized authentication powered by Cumulus://ID</p>
            <button
              onClick={handleSignIn}
              disabled={loading}
              className="cumulus-signin-button"
            >
              {loading ? 'Initializing...' : 'Sign in with Cumulus://ID'}
            </button>
            {error && <div className="cumulus-signin-error">{error}</div>}
          </div>
        );

      case 'verifying':
        return (
          <div className="cumulus-signin-verifying">
            <h2>Verifying Session</h2>
            <p>Please wait while we verify your session...</p>
            <div className="cumulus-signin-spinner"></div>
          </div>
        );

      case 'binding':
        return (
          <div className="cumulus-signin-binding">
            <h2>Bind Your Device</h2>
            <p>
              Your Cumulus://ID: <strong>{cumulusId}</strong>
            </p>
            <p>
              Device ID: <strong>{deviceId}</strong>
            </p>
            <button
              onClick={handleDeviceBinding}
              disabled={loading}
              className="cumulus-signin-button"
            >
              {loading ? 'Binding...' : 'Bind Device'}
            </button>
            {error && <div className="cumulus-signin-error">{error}</div>}
          </div>
        );

      case 'complete':
        return (
          <div className="cumulus-signin-complete">
            <h2>Sign In Successful!</h2>
            <p>Welcome to the Cumulus ecosystem</p>
            <button
              onClick={handleLogout}
              className="cumulus-signin-button cumulus-signin-button-secondary"
            >
              Sign Out
            </button>
          </div>
        );

      default:
        return null;
    }
  };

  return (
    <div className="cumulus-signin-container" style={theme}>
      {renderStep()}
    </div>
  );
};

export default CumulusIdSignIn;
