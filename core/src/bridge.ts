/**
 * Contract between the screens and the native Matrix module (spec section 3).
 * Keys, access tokens and passwords stay native; JavaScript only sees ids and error codes.
 * The native module is built in Stage 3. Until then only `unavailableBridge` exists,
 * and nothing in this package sends, stores or encrypts messages.
 */
export type Session = { userId: string; deviceId: string };

export type BridgeErrorCode = "store_locked" | "login_failed" | "bridge_unavailable";

export interface MatrixBridge {
  /** True only for a native module that has passed the Stage 3 spike checklist. */
  readonly encryptedMessaging: boolean;
  restore(homeserver: string, session: Session): Promise<void>;
  login(homeserver: string, username: string, password: string): Promise<Session>;
  logout(session: Session): Promise<void>;
  sendMessage(session: Session, roomId: string, content: string): Promise<void>;
  encryptMessage(session: Session, roomId: string, content: string): Promise<string>;
}

export const unavailableBridge: MatrixBridge = {
  encryptedMessaging: false,
  restore: async () => { throw new Error("Bridge unavailable"); },
  login: async () => { throw new Error("Bridge unavailable"); },
  logout: async () => { throw new Error("Bridge unavailable"); },
  sendMessage: async () => { throw new Error("Bridge unavailable"); },
  encryptMessage: async () => { throw new Error("Bridge unavailable"); },
};

export function getBridge(): MatrixBridge {
  // TODO: Implement actual bridge detection
  return unavailableBridge;
}
