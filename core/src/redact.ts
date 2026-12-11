export function redact(line: string): string {
  return line
    .replace(/@[a-zA-Z0-9._-]+:[a-zA-Z0-9.-]+/g, "[user]")
    .replace(/@[a-z0-9_]{2,24}\.veil\b/gi, "[user]") // FABRIC handles
    // E.164 numbers, also written in digit groups ("+1 555-765-4321"); not diff stats like "+120 -45"
    .replace(/\+\d{7,15}\b|\+\d{1,3}[\s.-]?\(?\d{2,4}\)?(?:[\s.-]?\d{2,4}){2,3}\b/g, "[phone]")
    // JSON-shaped secrets ("access_token":"...", "password": "...") as well as key=value ones
    // keys may be hyphenated too ("x-api-key", "client-secret")
    .replace(/"([a-z_-]*(?:token|password|secret|signature|authorization|otp|pin|key))"\s*:\s*(?:"(?:[^"\\]|\\.)*"|[A-Za-z0-9._+-]+)/gi, '"$1":"[redacted]"')
    .replace(/token=[^\s]+/gi, "token=[redacted]")
    .replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]")
    .replace(/\bBasic [A-Za-z0-9+/=]{8,}/g, "Basic [redacted]") // the word "basic" in prose stays
    .replace(/body="(?:[^"\\]|\\.)*"/g, 'body="[redacted]"')
    .replace(/password=[^\s]+/gi, "password=[redacted]")
    .replace(/\b(secret|sig|signature|authorization)=[^\s]+/gi, "$1=[redacted]")
    .replace(/\b(otp|pin|verification_code)=[^\s]+/gi, "$1=[redacted]")
    .replace(/key=[^\s]+/gi, "key=[redacted]")
    // header lines: API keys, auth tokens and cookies (a cookie value has spaces and ';', so to the end of the line)
    .replace(/\b((?:x-)?api-key|x-auth-token|x-access-token|proxy-authorization|authorization|set-cookie|cookie)(\s*:[ \t]*)[^\r\n]+/gi, "$1$2[redacted]");
}
