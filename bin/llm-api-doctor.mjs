#!/usr/bin/env node

import {
  HELP_TEXT,
  VERSION,
  parseCliArgs,
  renderReport,
  resolveOptions,
  runDoctor,
} from "../src/doctor.mjs";

try {
  const rawOptions = parseCliArgs(process.argv.slice(2));
  if (rawOptions.help) {
    process.stdout.write(HELP_TEXT);
  } else if (rawOptions.version) {
    process.stdout.write(`${VERSION}\n`);
  } else {
    const options = resolveOptions(rawOptions, process.env);
    const report = await runDoctor(options);
    process.stdout.write(`${renderReport(report, options.format)}\n`);
    process.exitCode = report.summary.failed > 0 ? 1 : 0;
  }
} catch (error) {
  process.stderr.write(`llm-api-doctor: ${error.message}\n\n${HELP_TEXT}`);
  process.exitCode = 2;
}
