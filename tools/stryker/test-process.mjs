/**
 * Loaded (--import) into every test process the Stryker tap runner starts; see tools/stryker/stryker.config.mjs.
 *
 * A mutant can turn a loop or a retry into one that never ends and keeps allocating. With four test processes at once
 * that can fill the hosted runner's memory until the machine stops answering ("The hosted runner lost communication
 * with the server", "The runner has received a shutdown signal"), which ends the whole part with no report.
 * The workflow runs Stryker in a memory-limited cgroup; this makes a test process the one the kernel ends when that
 * limit is reached, not Stryker itself or one of its runner processes. Stryker records that mutant's test run as
 * failed and goes on with the next mutant.
 *
 * Linux only, and only ever raises the score (an unprivileged process may do that to itself). Elsewhere it does nothing.
 */
import fs from 'node:fs';

if (process.platform === 'linux') {
  try {
    fs.writeFileSync('/proc/self/oom_score_adj', '1000');
  } catch {
    /* no /proc (a container without it): the cgroup limit still holds, only the choice of process is the kernel's */
  }
}
