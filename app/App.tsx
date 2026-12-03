import React, { useEffect } from "react";
import { ActivityIndicator, Alert, Pressable, View, Text, StyleSheet } from "react-native";
import * as WebBrowser from "expo-web-browser";
import { theme } from "./src/core/theme";
import { displayName } from "./src/core/cid";
import { DELETE_ACCOUNT_URL, PRIVACY_POLICY_URL } from "./src/core/store";
import { FirmSuite } from "./src/FirmSuite";
import { CumulusIdSignIn, useCumulusId } from "./src/CumulusIdSignIn";
import { Billing, BILLING_HIDDEN } from "./src/Billing";
import { enableHrvst } from "./src/core/hrvst";
import { AdBanner } from "./src/AdBanner";

export default function App() {
  const cid = useCumulusId();
  useEffect(() => {
    const token = cid.session?.token;
    if (token) enableHrvst(token).catch(() => {});
  }, [cid.session?.token]);
  // Store rule 2: deletion starts in the app (two steps) and finishes on the public deletion page.
  const deleteAccount = () =>
    Alert.alert("Delete account?", "Your FabriC++ account is deleted and you are signed out.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Delete",
        style: "destructive",
        onPress: () => {
          void cid.signOut().then(() => WebBrowser.openBrowserAsync(DELETE_ACCOUNT_URL));
        },
      },
    ]);
  return (
    <View style={styles.container}>
      <Text style={styles.title}>{theme.name}</Text>
      <Text style={styles.subtitle}>End-to-end encrypted messaging</Text>
      <View style={styles.firm}>
        {!cid.ready ? (
          <ActivityIndicator color={theme.ink} />
        ) : cid.session ? (
          <>
            <View style={styles.who}>
              <Text style={styles.whoText} numberOfLines={1}>
                Signed in with Cumulus ID as {displayName(cid.session.profile)}
              </Text>
              <Pressable accessibilityRole="button" onPress={cid.signOut}>
                <Text style={styles.link}>Sign out</Text>
              </Pressable>
            </View>
            {BILLING_HIDDEN ? null : <Billing token={cid.session.token} />}
            <FirmSuite />
            <AdBanner />
            <View style={styles.legal}>
              <Pressable accessibilityRole="link" onPress={() => void WebBrowser.openBrowserAsync(PRIVACY_POLICY_URL)}>
                <Text style={styles.link}>Privacy policy</Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={deleteAccount}>
                <Text style={styles.link}>Delete account</Text>
              </Pressable>
            </View>
          </>
        ) : (
          <CumulusIdSignIn onSignedIn={cid.setSession} />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: theme.paper,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 16,
  },
  firm: {
    marginTop: 32,
    alignSelf: "stretch",
    maxWidth: 560,
  },
  title: {
    fontSize: 32,
    fontWeight: "400",
    color: theme.ink,
    fontFamily: theme.font,
  },
  subtitle: {
    fontSize: 16,
    color: theme.muted,
    marginTop: 8,
  },
  who: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 12,
    marginBottom: 16,
  },
  whoText: { flex: 1, fontSize: 13, color: theme.muted },
  link: { fontSize: 13, color: theme.accent },
  legal: {
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 24,
  },
});
