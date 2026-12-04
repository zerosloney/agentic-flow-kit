#!/usr/bin/env node
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const captured = {};

function ask(question) {
  return new Promise((resolve) => rl.question(question, resolve));
}

async function step(instruction) {
  console.log(`\n>>> ${instruction}`);
  await ask('    [Enter when done] ');
}

async function capture(name, question) {
  captured[name] = await ask(`\n>>> ${question}\n    > `);
}

// EDIT BELOW: replace these examples with the real reproduction steps.
await step('Open the app at http://localhost:3000 and sign in.');
await capture('ERRORED', "Click the 'Export' button. Did it throw an error? (y/n)");
await capture('ERROR_MSG', "Paste the error message (or 'none'):");
// EDIT ABOVE

rl.close();
console.log('\n--- Captured ---');
for (const [key, value] of Object.entries(captured)) console.log(`${key}=${value}`);
