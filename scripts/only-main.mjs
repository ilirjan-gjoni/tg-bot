// Runs before "deploy" and "db:migrate", so a test branch can never change the live bot by accident.
import { execFileSync } from 'node:child_process';

const branch = execFileSync('git', ['branch', '--show-current'], { encoding: 'utf8' }).trim();
if (branch !== 'main') {
  console.error(
    `Stopped: you are on the branch "${branch}", and this command changes the LIVE bot.\n` +
      'For the test bot, use "npm run test:deploy" or "npm run test:migrate".\n' +
      'For the live bot, run "git switch main" first.',
  );
  process.exit(1);
}
