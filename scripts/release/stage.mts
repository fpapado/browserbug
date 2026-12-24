/**
 * Stages the tarballs from `changeset pack` on npm, in dependency order. They
 * go live only once a maintainer approves them with 2FA, see "Releasing" in
 * CONTRIBUTING.md.
 *
 * Usage: node scripts/release/stage.mts <pack-dir> [...pnpm stage publish args]
 *
 * We do not use `changeset publish --stage`, because:
 * - it would need the full dependency tree installed in the job that holds the
 *   npm OIDC permission. This script only needs Node.js and pnpm.
 * - it fails when a version is already staged: Changesets 3.2.0 looks for an
 *   "E409" code, but pnpm 12 reports "ERR_PNPM_FAILED_TO_PUBLISH".
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';

const [packDir, ...publishArgs] = process.argv.slice(2);
if (!packDir) {
  throw new Error('Usage: node scripts/release/stage.mts <pack-dir>');
}

/**
 * The registry's replies when a version is already staged, or already live. The
 * wording does not tell which one it is.
 */
const ALREADY_DONE = /status 409.*previously (published|staged) version/s;

/** The parts that we use of the plan that `changeset pack` writes */
type PublishPlan = {
  plan: {
    name: string;
    version: string;
    access: string;
    tag: string;
    tarball: { path: string };
  }[][];
};

const { plan }: PublishPlan = JSON.parse(
  readFileSync(path.join(packDir, 'publish-plan.json'), 'utf8'),
);

const rows: string[][] = [];
let failed = false;

// The plan is sorted topologically. Stop at the first failure, so that a staged
// package never depends on a version that failed to stage.
for (const { name, version, access, tag, tarball } of plan.flat()) {
  const tarballPath = path.resolve(packDir, tarball.path);
  // npm's SHASUM is the SHA-1 of the tarball. Calculate it from the tarball that
  // we built, so that it can be compared with what is staged on npm, also when
  // this run is not the one that staged it.
  const shasum = createHash('sha1')
    .update(readFileSync(tarballPath))
    .digest('hex');

  const { status, stdout, stderr } = spawnSync(
    'pnpm',
    [
      'stage',
      'publish',
      tarballPath,
      '--json',
      '--no-git-checks',
      '--access',
      access,
      '--tag',
      tag,
      ...publishArgs,
    ],
    { encoding: 'utf8' },
  );
  process.stderr.write(stderr);

  if (status === 0) {
    const { stageId } = JSON.parse(stdout)[name];
    console.log(`Staged ${name}@${version} (${stageId})`);
    rows.push([`${name}@${version}`, 'staged', stageId, shasum]);
  } else if (ALREADY_DONE.test(stdout)) {
    console.log(
      `Skipped ${name}@${version}: already staged or published (built ${shasum})`,
    );
    rows.push([
      `${name}@${version}`,
      'already staged or published',
      '',
      shasum,
    ]);
  } else {
    console.error(`Failed to stage ${name}@${version}\n${stdout}`);
    rows.push([`${name}@${version}`, '**failed**', '', shasum]);
    failed = true;
    break;
  }
}

if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      '| Package | Result | Stage id | SHASUM of the built tarball |',
      '| --- | --- | --- | --- |',
      ...rows.map((row) => `| ${row.join(' | ')} |`),
      '',
      failed
        ? 'Do not approve anything until a re-run of this workflow succeeds.'
        : 'Check that each SHASUM matches the one on npm. Review, then approve one at a time, in this order, with `pnpm stage approve <stage-id>`. See CONTRIBUTING.md.',
      '',
    ].join('\n'),
  );
}

process.exitCode = failed ? 1 : 0;
