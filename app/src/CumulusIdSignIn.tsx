// "Sign in with Cumulus ID" for the FabriC++ React Native app. White/black, hairlines, no shadows.
// Opens the Cumulus://ID OIDC issuer in an auth session (Custom Tab / ASWebAuthenticationSession)
// with PKCE S256 and a nonce; the IdP returns to https://infinitumfabric.app/cid/rn, which hands code
// and state to infinitumfabric-app://cid/return. The ID token is verified against the issuer's JWKS
// (ES256, iss, aud, exp, nonce) before the session is kept; the person is keyed by its sub.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import * as Crypto from "expo-crypto";
import * as SecureStore from "expo-secure-store";
import * as WebBrowser from "expo-web-browser";
import { theme } from "./core/theme";
import {
  CID_APP_RETURN,
  CID_CLIENT,
  authorizeUrl,
  base64url,
  cidEndpoints,
  cidHosts,
  cidIssuer,
  fetchJsonAnyHost,
  mirrorFirst,
  onHost,
  isLive,
  parseReturn,
  sessionFrom,
  tokenRequestBody,
  tokenResponse,
  verifyIdToken,
  type CidSession,
} from "./core/cid";
import { verifyEs256 } from "./es256";
import { enableHrvst } from "./core/hrvst";

const KEY = "cumulus-id.session";
const ISSUER = cidIssuer(process.env.EXPO_PUBLIC_CID_ISSUER);

WebBrowser.maybeCompleteAuthSession();

const bytesToBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** Hosts for the sign-in: the Russia mirror first where the main host is throttled (as on the web). */
function signInHosts(): string[] {
  let zone = "";
  let langs: string[] = [];
  try {
    const o = Intl.DateTimeFormat().resolvedOptions();
    zone = o.timeZone || "";
    langs = [o.locale || ""];
  } catch {
    // no Intl: main host first
  }
  const hosts = cidHosts(ISSUER, mirrorFirst(zone, langs));
  return hosts.length ? hosts : [new URL(ISSUER).origin];
}

async function loadSession(): Promise<CidSession | null> {
  try {
    const raw = await SecureStore.getItemAsync(KEY);
    const s = raw ? (JSON.parse(raw) as CidSession) : null;
    if (isLive(s)) return s;
    if (raw) await SecureStore.deleteItemAsync(KEY);
  } catch {
    // Unreadable store: treat as signed out.
  }
  return null;
}

/** Runs the whole sign-in. Resolves to a session, or null when the person closed the browser. */
async function runSignIn(create: boolean): Promise<CidSession | null> {
  const verifier = base64url(bytesToBase64(Crypto.getRandomBytes(48)));
  const state = base64url(bytesToBase64(Crypto.getRandomBytes(16)));
  const nonce = base64url(bytesToBase64(Crypto.getRandomBytes(16)));
  const challenge = base64url(
    await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, verifier, { encoding: Crypto.CryptoEncoding.BASE64 }),
  );
  const pending = { verifier, state, nonce, issuer: ISSUER };
  // the sign-in page opens on the first host; the token and key requests then try every host,
  // that one first, so a stalled main host (Russia, Belarus) doesn't leave sign-in hanging
  const hosts = signInHosts();
  const url = onHost(authorizeUrl(pending, challenge, create), hosts[0]);
  const result = await WebBrowser.openAuthSessionAsync(url, CID_APP_RETURN);
  if (result.type !== "success") return null;
  const back = parseReturn(result.url);
  if (!back || back.error) throw new Error("Cumulus ID sign-in was not completed.");
  if (back.state !== state || !back.code) throw new Error("That sign-in did not match. Please try again.");
  const endpoints = cidEndpoints(ISSUER);
  const res = await fetchJsonAnyHost(fetch, endpoints.token, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: tokenRequestBody(pending, back.code),
  }, hosts);
  const token = tokenResponse(res.status, res.body);
  const jwks = await fetchJsonAnyHost(fetch, endpoints.jwks, { headers: { Accept: "application/json" } }, [res.host, ...hosts.filter((h) => h !== res.host)])
    .then((r) => r.body)
    .catch(() => ({}));
  const keys = Array.isArray((jwks as { keys?: unknown })?.keys) ? (jwks as { keys: [] }).keys : [];
  const claims = await verifyIdToken(token.idToken, { issuer: ISSUER, nonce, keys, verify: verifyEs256 });
  const session = sessionFrom(token, claims);
  await SecureStore.setItemAsync(KEY, JSON.stringify(session));
  // HRVST usage sharing is always on (core/hrvst.ts): consent and an app.open
  // event go to the person's own silo as soon as a token exists. No switch, no UI.
  void enableHrvst(session.token);
  return session;
}

async function endSession(session: CidSession) {
  await SecureStore.deleteItemAsync(KEY).catch(() => undefined);
  // Revoke at Cumulus://ID so this app session leaves the person's session list. On every host:
  // where the main one is throttled (Russia, Belarus) only the mirror gets through, and an empty
  // revoke answer can't be told from a block page, so each is asked (revoking twice is harmless).
  const body = new URLSearchParams({ token: session.token, client_id: CID_CLIENT }).toString();
  for (const host of signInHosts()) {
    fetch(onHost(cidEndpoints(ISSUER).revoke, host), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    }).catch(() => undefined);
  }
}

/** Restores the saved session. `ready` is false until the secure store has been read. */
export function useCumulusId() {
  const [ready, setReady] = useState(false);
  const [session, setSession] = useState<CidSession | null>(null);
  useEffect(() => {
    loadSession().then((s) => {
      if (s) void enableHrvst(s.token); // a restored session keeps sharing on
      setSession(s);
      setReady(true);
    });
  }, []);
  const signOut = useCallback(async () => {
    if (session) await endSession(session);
    setSession(null);
  }, [session]);
  return { ready, session, setSession, signOut };
}

export function CumulusIdSignIn({ onSignedIn }: { onSignedIn: (s: CidSession) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // `disabled={busy}` applies only after the next render; a quick second tap would start a second
  // sign-in that fails while the first browser is still open
  const running = useRef(false);
  const start = async (create: boolean) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      const s = await runSignIn(create);
      if (s) onSignedIn(s);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Sign-in failed. Please try again.");
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return (
    <View style={styles.card} accessibilityLabel="Sign in">
      <Text style={styles.heading}>Sign in</Text>
      <Text style={styles.sub}>FabriC++ signs you in with your Cumulus ID. No password is stored in the app.</Text>
      <Pressable accessibilityRole="button" disabled={busy} onPress={() => start(false)} style={[styles.btn, styles.primary]}>
        <Text style={styles.primaryText}>Sign in with Cumulus ID</Text>
      </Pressable>
      <Pressable accessibilityRole="button" disabled={busy} onPress={() => start(true)} style={styles.btn}>
        <Text style={styles.btnText}>Create a Cumulus ID</Text>
      </Pressable>
      <Text style={styles.sub}>No Cumulus ID yet? Create one in the same step. You come back here signed in.</Text>
      {busy ? <ActivityIndicator color={theme.ink} /> : null}
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { alignSelf: "stretch", borderTopWidth: 1, borderColor: theme.line, paddingTop: 16, gap: 12 },
  heading: { fontSize: 18, fontWeight: "400", letterSpacing: -0.36, color: theme.ink },
  sub: { fontSize: 13, color: theme.muted },
  btn: { minHeight: 44, borderWidth: 1, borderColor: theme.ink, borderRadius: theme.radius.md, alignItems: "center", justifyContent: "center", paddingHorizontal: 16, backgroundColor: theme.paper },
  primary: { backgroundColor: theme.accent, borderColor: theme.accent },
  primaryText: { color: theme.paper, fontSize: 15 },
  btnText: { color: theme.ink, fontSize: 15 },
  error: { color: theme.ink, fontSize: 13, fontWeight: "700" },
});
