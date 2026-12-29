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
  if (mode === 'plan') {
    console.log(JSON.stringify({ goal: 'Update work.txt', assumptions: [], risks: [], filesToInspect: [],
      filesToModify: [], filesToCreate: [], typesToCreate: [], controlFlow: [], errorHandling: [], tests: [],
      acceptanceCriteria: [], implementationOrder: [] }));
  } else if (mode === 'review-pause') {
    const draft = { status: 'needs_changes', summary: 'One nonessential concern',
      findings: [{ severity: 'important', issue: 'Optional concern', expectedFix: 'Follow up separately', rationale: 'Not needed now' }],
      testsToRun: [], riskNotes: [] };
    if (prompt.includes("The human used Conduct's structured Resume control")) {
      if (!prompt.includes('We can defer that concern.')) throw new Error('Pause conversation was not replayed');
      console.log(JSON.stringify({ ...draft, status: 'approved', findings: [], approvalRationale: 'Human accepted',
        deferredFindings: [{ issue: 'Optional concern', reason: 'Human deferred this' }] }));
    } else if (prompt.includes('Human instruction:')) {
      console.log('We can defer that concern.');
    } else console.log(JSON.stringify(draft));
  } else {
    if (mode === 'edit') fs.writeFileSync('work.txt', 'after');
    console.error(`fixture stderr ${process.env.CONDUCT_FIXTURE ?? ''}`.trim());
    console.log('```json\n' + JSON.stringify({
      summary: prompt, filesChanged: mode === 'edit' ? ['work.txt'] : [], planItemsCompleted: [],
      planItemsSkipped: [], reviewerItemsAddressed: [], commandsRun: [], knownIssues: [],
    }) + '\n```');
  }
}
