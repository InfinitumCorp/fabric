package app.infinitumfabric.client.domain

fun redact(line: String): String {
    return line
        .replace(Regex("""@[A-Za-z0-9._=\-/]+:[A-Za-z0-9.\-]+"""), "[user]")
        .replace(Regex("""@[a-z0-9_]{2,24}\.veil"""), "[handle]")
        .replace(Regex("""\b(syt|syr|mat)_[A-Za-z0-9_\-]+"""), "[token]")
        .replace(Regex("""Bearer\s+\S+""", RegexOption.IGNORE_CASE), "Bearer [token]")
        // JSON-shaped secrets ("access_token":"...", "otp": 123456), also under hyphenated keys ("x-api-key")
        .replace(
            Regex("""("[A-Za-z_\-]*(?:token|password|secret|signature|authorization|otp|pin|key)")\s*:\s*(?:"(?:[^"\\]|\\.)*"|[A-Za-z0-9._+\-]+)""", RegexOption.IGNORE_CASE),
            "$1:\"[redacted]\"",
        )
        .replace(Regex("""\b([A-Za-z_]*token|secret|sig|signature|authorization|otp|pin|verification_code)=\S+""", RegexOption.IGNORE_CASE), "$1=[redacted]")
        .replace(Regex("""(body|password|key)=("[^"]*"|\S+)""", RegexOption.IGNORE_CASE), "$1=[redacted]")
        // header lines: API keys, auth tokens and cookies (a cookie value has spaces and ';', so to the end of the line)
        .replace(
            Regex("""\b((?:x-)?api-key|x-auth-token|x-access-token|proxy-authorization|authorization|set-cookie|cookie)(\s*:[ \t]*)[^\r\n]+""", RegexOption.IGNORE_CASE),
            "$1$2[redacted]",
        )
}
