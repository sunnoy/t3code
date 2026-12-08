// A static JSON import: rolldown drops the manifest's named exports from the shared chunk when
// binMain reads `.default` off a dynamic `import("../package.json")`, breaking the whole bundle.
import packageJson from "../package.json" with { type: "json" };

export const FORK_CLI_BRAND = "T3C Code (sunnoy/t3code fork)";
export const formatForkCliVersion = () => `${FORK_CLI_BRAND} v${packageJson.version}`;

/** Prints the release version without loading Effect's CLI. */
export function printCliVersion(): void {
  const { NO_COLOR, FORCE_COLOR, TERM } = process.env;
  const color =
    TERM !== "dumb" &&
    !NO_COLOR &&
    ((!!FORCE_COLOR && FORCE_COLOR !== "0" && FORCE_COLOR.toLowerCase() !== "false") ||
      process.stdout.isTTY === true);
  const { version } = packageJson;
  process.stdout.write(
    color
      ? `\x1b[1m${FORK_CLI_BRAND}\x1b[0m \x1b[2mv\x1b[0m\x1b[1m${version}\x1b[0m\n`
      : `${formatForkCliVersion()}\n`,
  );
}
