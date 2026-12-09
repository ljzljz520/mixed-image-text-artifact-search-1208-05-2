import { runChecks, formatReport } from '../lib/selftest.mjs';

const report = await runChecks();
console.log(formatReport(report));
process.exit(report.ok ? 0 : 1);
