/**
 * Lightweight fail-closed HTML sanitizer for CMS/help rich-text snippets.
 * Strips active tags (script/iframe/object/embed/style/form), inline event
 * handlers (on*), and dangerous URI schemes (javascript:, vbscript:, data:text/html).
 */
export function sanitizeHtml(raw: string | null | undefined): string {
  const input = String(raw ?? "");
  if (!input) return "";

  return input
    // Remove dangerous elements with their contents
    .replace(
      /<\s*(script|iframe|object|embed|style|form|meta|base|link)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
      "",
    )
    // Remove self-closing / unclosed dangerous tags
    .replace(
      /<\s*\/?\s*(script|iframe|object|embed|style|form|meta|base|link)\b[^>]*>/gi,
      "",
    )
    // Strip inline event handlers (e.g. onclick=..., onerror=...)
    .replace(
      /\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi,
      "",
    )
    // Neutralize javascript: / vbscript: / data:text/html URIs in href/src/xlink:href
    .replace(
      /\b(href|src|xlink:href)\s*=\s*(["'])\s*(?:javascript|vbscript|data\s*:\s*text\/html)[\s\S]*?\2/gi,
      '$1="#"',
    )
    .replace(
      /\b(href|src|xlink:href)\s*=\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^\s>]*/gi,
      '$1="#"',
    );
}
