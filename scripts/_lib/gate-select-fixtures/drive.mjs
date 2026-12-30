/**
 * A driver for gate-select.cli.test.mjs: runs `runGateSelect` over a copy of
 * the fixture project with the options given as JSON in argv[2]
 * (`{ root, config, coverage, changed, extraTests, lane, stage }`), and exits
 * with its result. It reads no plan record, so a case that needs none can name
 * the changed files directly. An object result, a request to leave the small
 * lane, is one stdout line of JSON and exit code 1.
 */
import { runGateSelect } from '../gate-select.mjs';

const options = JSON.parse(process.argv[2] ?? '{}');
const result = await runGateSelect(options);
if (typeof result === 'number') {
  process.exitCode = result;
} else {
  console.log(JSON.stringify(result));
  process.exitCode = 1;
}
