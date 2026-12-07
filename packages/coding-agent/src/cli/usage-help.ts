import { APP_NAME } from "../config.js";

export const USAGE_COMMAND_USAGE = `Usage: ${APP_NAME} usage [--json] [--offline]\n`;

export const USAGE_COMMAND_HELP = `Usage:
  ${APP_NAME} usage [--json] [--offline]

Show subscription usage and quota status for configured provider accounts.

Options:
  --json       Print the usage report as one JSON object
  --offline    Read saved usage figures without contacting providers
  -h, --help   Show this help

Examples:
  ${APP_NAME} usage
  ${APP_NAME} usage --json
  ${APP_NAME} usage --offline

Exit codes:
  0  The usage report was printed.
  1  Subscription accounts couldn't be read.
  2  An option or argument was invalid.
`;
