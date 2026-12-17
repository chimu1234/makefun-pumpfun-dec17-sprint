// Entrypoint for the pumpfun-replay harness. The strategy lives in
// strategy.ts; this file only wires it to the vendored SDK shim and, when
// the run finishes, drops a small summary into the output directory the
// harness provides ($MAKEFUN_OUTPUT_DIR, falling back to /output). The
// summary write is best-effort: a read-only directory must never change
// the exit code or the orders, and it plays no part in any decision.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

const strategy = createStrategy();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
  onDone(state, done) {
    try {
      const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
      mkdirSync(outDir, { recursive: true });
      const summary = {
        reason: done.reason,
        final_cash_lamports: done.account.cash_lamports,
        open_positions: done.account.positions.length,
        batches_slot: state.slot,
      };
      writeFileSync(join(outDir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
    } catch {
      // Read-only or missing output directory: the run still exits 0.
    }
  },
});
