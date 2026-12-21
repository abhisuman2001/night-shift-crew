/**
 * Removes trailing copies of one character. A scan rather than /c+$/, which backtracks quadratically on a long run
 * of the character followed by something else (Sonar typescript:S8786).
 */
export function trimTrailing(text: string, char: string): string {
  let end = text.length;
  while (end > 0 && text[end - 1] === char) {
    end -= 1;
  }
  return text.slice(0, end);
}

/** Removes leading and trailing copies of one character, with the same linear scan as trimTrailing. */
export function trimEdges(text: string, char: string): string {
  let start = 0;
  while (start < text.length && text[start] === char) {
    start += 1;
  }
  return trimTrailing(text.slice(start), char);
}
