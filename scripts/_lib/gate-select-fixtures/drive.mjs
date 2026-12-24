/**
 * A driver for gate-select.cli.test.mjs: runs `runGateSelect` over a copy of
 * the fixture project with the options given as JSON in argv[2]
 * (`{ root, config, coverage, changed, extraTests }`), and exits with its
 * result. It reads no plan record, so a case that needs none can name the
 * changed files directly.
 */
import { runGateSelect } from '../gate-select.mjs';

const options = JSON.parse(process.argv[2] ?? '{}');
process.exitCode = await runGateSelect(options);
