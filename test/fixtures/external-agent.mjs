import { spawn } from 'node:child_process';
import fs from 'node:fs';

const [mode, arg] = process.argv.slice(2);
if (mode === 'hang') {
  if (arg) {
    const child = spawn(process.execPath, [new URL(import.meta.url).pathname, 'heartbeat', arg], { stdio: 'ignore' });
    child.unref();
  }
  setInterval(() => {}, 100);
} else if (mode === 'heartbeat') {
  process.on('SIGTERM', () => {});
  setInterval(() => fs.appendFileSync(arg, '.'), 20);
} else if (mode === 'fail') {
  console.error('fixture failed: ECONNREFUSED');
  process.exitCode = 4;
} else if (mode === 'invalid') {
  console.log('{"summary": "missing fields"}');
  console.error('fixture diagnostic');
} else if (mode === 'large') {
  process.stdout.write('head\n' + 'x'.repeat(500_000) + '\ntail\n');
  process.stderr.write('err-head\n' + 'y'.repeat(500_000) + '\nerr-tail\n');
} else {
  const prompt = arg ?? (await Array.fromAsync(process.stdin)).map((chunk) => chunk.toString()).join('');
  if (mode === 'edit') fs.writeFileSync('work.txt', 'after');
  console.error(`fixture stderr ${process.env.CONDUCT_FIXTURE ?? ''}`.trim());
  console.log('```json\n' + JSON.stringify({
    summary: prompt, filesChanged: mode === 'edit' ? ['work.txt'] : [], planItemsCompleted: [],
    planItemsSkipped: [], reviewerItemsAddressed: [], commandsRun: [], knownIssues: [],
  }) + '\n```');
}
