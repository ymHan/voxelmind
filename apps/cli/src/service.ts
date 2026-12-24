#!/usr/bin/env node
import { createNodeCliIo, runCli } from "./cli-runner.js";
import { CLI_EXIT_CODES } from "./formatters/exit-codes.js";

const io = createNodeCliIo();

runCli(["service", "start", ...process.argv.slice(2)], io)
  .then((code) => {
    process.exitCode = code;
  })
  .catch(() => {
    io.stderr("오류 [INTERNAL_ERROR] 명령을 처리할 수 없습니다.");
    process.exitCode = CLI_EXIT_CODES.SERVICE_UNAVAILABLE;
  });
