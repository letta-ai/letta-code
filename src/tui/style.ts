import { replaceControlCharacters } from "@earendil-works/pi-tui";
import { colors, hexToFgAnsi } from "@/cli/helpers/colors";
export function safeText(value: string) {
  return value
    .split("\n")
    .map((line) => replaceControlCharacters(line))
    .join("\n");
}
export function accent(value: string) {
  return hexToFgAnsi(colors.welcome.accent) + value + "\x1b[39m";
}
export function muted(value: string) {
  return "\x1b[2m" + value + "\x1b[22m";
}
export function bold(value: string) {
  return "\x1b[1m" + value + "\x1b[22m";
}
