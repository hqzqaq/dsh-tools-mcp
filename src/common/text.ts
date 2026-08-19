/**
 * Shared text helpers mirroring the deepseek-harness tool conventions:
 * truncation markers, read envelopes, status markers.
 */

export const TRUNCATED_MESSAGE =
  '<response clipped><NOTE>To save on context only part of this file has been shown to you. You should retry this tool after you have searched inside the file with `grep -n` in order to find the line numbers of what you are looking for.</NOTE>'

/** Truncate `content` to `maxChars` and append the standard clipped marker. */
export function maybeTruncate(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content
  return content.slice(0, maxChars) + TRUNCATED_MESSAGE
}

/** Append `[exit code: N]` / `[shell ...]` style markers to command output. */
export function appendStatusMarker(content: string, marker: string | undefined): string {
  if (marker === undefined) return content
  return content.length === 0 ? marker : `${content}\n${marker}`
}

export function trimTrailingNewline(text: string): string {
  return text.replace(/\r?\n$/, '')
}
