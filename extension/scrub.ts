interface ScrubRule {
  pattern: RegExp;
  replacement: string | ((match: string, ...groups: string[]) => string);
}

const SCRUB_RULES: ScrubRule[] = [
  // PEM / OpenSSH private key blocks
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  // JWTs (header.payload.signature)
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  // Authorization headers (Bearer / Basic / Token)
  {
    pattern: /(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s"'`]+/gi,
    replacement: "$1[REDACTED_AUTH]",
  },
  // Standalone Bearer tokens
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/g,
    replacement: "$1[REDACTED_TOKEN]",
  },
  // URLs with embedded user:pass@ credentials
  {
    pattern: /\b(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
    replacement: "$1[REDACTED_CREDENTIALS]@",
  },
  // Known provider API keys & tokens
  {
    pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED_ANTHROPIC_KEY]",
  },
  {
    pattern: /\bsk-or-v1-[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED_OPENROUTER_KEY]",
  },
  {
    pattern: /\bsk-(?:proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED_API_KEY]",
  },
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]",
  },
  {
    pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED_GITLAB_TOKEN]",
  },
  {
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED_AWS_KEY]",
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replacement: "[REDACTED_GOOGLE_KEY]",
  },
  {
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: "[REDACTED_SLACK_TOKEN]",
  },
  {
    pattern: /\b(?:pk|rk)_live_[A-Za-z0-9]{16,}\b/g,
    replacement: "[REDACTED_STRIPE_KEY]",
  },
  {
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/g,
    replacement: "[REDACTED_HF_TOKEN]",
  },
  {
    pattern: /\bnpm_[A-Za-z0-9]{20,}\b/g,
    replacement: "[REDACTED_NPM_TOKEN]",
  },
  // .env / config assignments for sensitive keys
  {
    pattern:
      /\b([A-Z0-9_]*(?:API_KEY|SECRET_KEY|CLIENT_SECRET|ACCESS_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|DATABASE_URL|SECRET|TOKEN)\s*[:=]\s*["']?)([^\s"'`,;]{6,})(["']?)/gi,
    replacement: (_match: string, prefix: string, value: string, suffix: string) => {
      if (value.startsWith("[REDACTED")) {
        return `${prefix}${value}${suffix}`;
      }
      return `${prefix}[REDACTED_SECRET]${suffix}`;
    },
  },
  // Home directory paths containing local username (/home/<user>/ or /Users/<user>/)
  {
    pattern: /(?:\/home|\/Users)\/[^/\s"'`]+(?=\/|(?=$|\s|["'`]))/g,
    replacement: "~",
  },
];

export function scrubSecrets(input: string): string {
  if (!input) {
    return input;
  }
  let output = input;
  for (const rule of SCRUB_RULES) {
    output =
      typeof rule.replacement === "string"
        ? output.replace(rule.pattern, rule.replacement)
        : output.replace(rule.pattern, rule.replacement);
  }
  return output;
}
