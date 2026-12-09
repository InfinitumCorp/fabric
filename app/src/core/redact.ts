export function redact(line: string): string {
  return line
    .replace(/@[a-zA-Z0-9._-]+:[a-zA-Z0-9.-]+/g, "[user]")
    .replace(/@[a-z0-9_]{2,24}\.veil\b/gi, "[user]") // FABRIC handles
    .replace(/\+\d[\d\s().-]{6,18}\d/g, "[phone]") // E.164 numbers, also written with spaces or dashes
    .replace(/token=[^\s]+/g, "token=[redacted]")
    .replace(/(Bearer|Basic)\s+[^\s]+/gi, "$1 [redacted]")
    .replace(/body="(?:[^"\\]|\\.)*"/g, 'body="[redacted]"')
    .replace(/password=[^\s]+/gi, "password=[redacted]")
    .replace(/\b(secret|sig|signature|auth|authorization|code)=[^\s]+/gi, "$1=[redacted]")
    .replace(/key=[^\s]+/gi, "key=[redacted]");
}
