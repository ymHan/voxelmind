#!/usr/bin/env node
import { createNodeCliIo, runCli } from "./cli-runner.js";
import { CLI_EXIT_CODES, sanitizeTerminalText } from "./formatters/exit-codes.js";

const io = createNodeCliIo();

runCli(["service", "start", ...process.argv.slice(2)], io)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`오류 [INTERNAL_ERROR]: ${sanitizeTerminalText(message)}`);
    process.exitCode = CLI_EXIT_CODES.SERVICE_UNAVAILABLE;
  });
