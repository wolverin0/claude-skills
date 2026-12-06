import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { init } from './plan.mjs';
import { runJob, login } from './runner.mjs';
import { report, markdown, importNative } from './report.mjs';
import { saveNew, encode } from './common.mjs';
export { init, runJob, report };
export { scoped } from './common.mjs';
export { permits } from './policy.mjs';
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [cmd, a, b, c, ...extra] = process.argv.slice(2);
    if (extra.length) throw Error('Unexpected arguments');
    if (cmd === 'init' && a && b && (c === undefined || c === '--allow-writes')) {
      await init(a, b, c === '--allow-writes');
      console.log(b);
    } else if (cmd === 'run' && a && b && !c) {
      await runJob(a, b);
      console.log('Terminal receipt: ' + b);
    } else if (cmd === 'replay' && a && b && c) {
      await runJob(a, b, c);
      console.log('Replay receipt: ' + b + '/' + c);
    } else if (cmd === 'login' && a && b && !c) {
      await login(a, b);
    } else if (cmd === 'import' && a && b && !c) {
      await importNative(a, b);
    } else if (cmd === 'report' && a && !c) {
      const r = await report(a);
      if (b) await saveNew(b, b.endsWith('.md') ? markdown(r) : encode(r));
      else console.log(encode(r));
      if (r.verdict === 'incomplete') process.exitCode = 2;
      else if (r.verdict === 'findings') process.exitCode = 1;
    } else
      throw Error(
        'Usage: qa.mjs init config.json RUN [--allow-writes] | run RUN JOB | replay RUN JOB CASE | report RUN [OUTPUT.json|OUTPUT.md] | login URL STATE | import RUN PLAYWRIGHT.json',
      );
  } catch (e) {
    console.error('QA stopped:', e.message);
    process.exitCode = 2;
  }
}
