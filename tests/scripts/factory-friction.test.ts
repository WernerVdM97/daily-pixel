import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import {
  agentOf,
  agentTokens,
  commitExpectedFor,
  isProbeExit,
  modelFamily,
  projectFolderCandidates,
  rawOccurrences,
  readLedger,
  readSession,
  renderText,
  reportJson,
  RUNAWAY_GROUP_AFTER,
  SHIPPED,
  summarise,
  unprocessedOwnerAnswer,
} from '../../scripts/factory-friction.js';

const NOW = Date.parse('2026-09-13T12:00:00Z');
const EXECUTOR_CHILD = 'subagent-delegate-executor-8c1f2b4a-5d6e-4f70-9a11-2c3d4e5f6071-1';
const FIXER_CHILD = 'subagent-delegate-fixer-8c1f2b4a-5d6e-4f70-9a11-2c3d4e5f6072-2';

describe('agentOf', () => {
  it('extracts the agent from a subagent session name', () => {
    expect(agentOf('subagent-factory-triage-e0b801ef-9f9c-43f7-8b9e-3d552a5aff24-1', '')).toBe('factory-triage');
    expect(agentOf('subagent-delegate-reviewer-e6954b3b-70fd-49e7-b078-88e5363b6110-2', '')).toBe('delegate-reviewer');
  });

  it('labels a schedule.run-due launcher session as scheduler-run', () => {
    expect(agentOf(null, "Call subagent({action:'schedule.run-due'}) exactly once.")).toBe('scheduler-run');
  });

  it('falls back to interactive for an owner session', () => {
    expect(agentOf(null, 'how is the dark factory performing?')).toBe('interactive');
  });

  it('prefers the subagent name over the brief, since a fork replays both', () => {
    expect(agentOf('subagent-factory-sweeper-00000000-0000-0000-0000-000000000000-1', "subagent({action:'schedule.run-due'})")).toBe('factory-sweeper');
  });

  it('does not mistake a non-subagent session_info name for an agent', () => {
    expect(agentOf('my custom session name', '')).toBe('interactive');
  });

  it('labels a ledger stage relay as stage-wrapper, not as owner chatter', () => {
    const relay =
      'Spawn exactly one child agent, then stop.\n\nCall subagent({ agent: "delegate-fixer", context: "fresh", async: false, task: <the task text between the markers below> }) exactly once, and wait for it.';
    expect(agentOf(null, relay)).toBe('stage-wrapper');
  });

  it('keeps the launcher label ahead of the relay label, and the child name ahead of both', () => {
    const both = "Call subagent({action:'schedule.run-due'}) exactly once. Spawn exactly one child agent";
    expect(agentOf(null, both)).toBe('scheduler-run');
    expect(agentOf(EXECUTOR_CHILD, 'Spawn exactly one child agent, then stop.')).toBe('delegate-executor');
  });
});

describe('commitExpectedFor', () => {
  it('excuses a lead-driven delegate child, whose contract forbids a commit', () => {
    expect(commitExpectedFor(EXECUTOR_CHILD, 'Task: build item 97')).toBe(false);
    expect(commitExpectedFor(FIXER_CHILD, 'Task: fix item 97')).toBe(false);
  });

  it('holds a ledger stage child to a commit even though it runs under a child name', () => {
    // The stage wrapper prefixes the child's brief, so the marker is not at the string start.
    expect(commitExpectedFor(EXECUTOR_CHILD, 'Task: FACTORY LEDGER STAGE: build\nImplement card #97.')).toBe(true);
  });

  it('expects a commit from every other loop and from a non-delegate child', () => {
    expect(commitExpectedFor(null, 'how is the dark factory performing?')).toBe(true);
    expect(commitExpectedFor('subagent-delegate-reviewer-8c1f2b4a-5d6e-4f70-9a11-2c3d4e5f6073-1', 'review PR #189')).toBe(true);
    expect(commitExpectedFor('subagent-factory-triage-8c1f2b4a-5d6e-4f70-9a11-2c3d4e5f6074-1', 'triage the board')).toBe(true);
  });
});

describe('dead-end', () => {
  const dirs: string[] = [];

  function scratch(): string {
    const dir = mkdtempSync(join(tmpdir(), 'factory-friction-test-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** Fifteen edit calls and no commit: the floor and the shape `dead-end` is built from. */
  function editsSession(paths: string[]): string {
    const lines: unknown[] = [
      { type: 'session', version: 3, id: '01a0dead-beef-7000-8000-000000000001', timestamp: '2026-10-30T06:00:00Z', cwd: '/repo' },
      { type: 'message', id: 'u1', timestamp: '2026-10-30T06:00:01Z', message: { role: 'user', content: [{ type: 'text', text: 'consolidate memory' }] } },
    ];
    paths.forEach((path, i) => {
      lines.push({
        type: 'message',
        id: `a${i}`,
        timestamp: '2026-10-30T06:00:02Z',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: `call-${i}`, name: 'edit', arguments: { path } }] },
      });
    });
    const file = join(scratch(), 'p/memory/session.jsonl');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    return file;
  }

  it('does not flag a session whose only edits are the gitignored memory tree', () => {
    const paths = Array.from({ length: 15 }, (_, i) => `.pi/factory/memory/meta/sessions/2026-10-3${i % 10}.md`);
    const stats = readSession(editsSession(paths), new Set());
    expect(stats.signals['dead-end']).toBeUndefined();
  });

  it('still flags a session that edited a tracked path and never committed', () => {
    const paths = Array.from({ length: 15 }, (_, i) => (i === 7 ? 'scripts/factory-friction.ts' : `.pi/factory/memory/meta/metrics/x${i}.md`));
    const stats = readSession(editsSession(paths), new Set());
    expect(stats.signals['dead-end']).toBe(1);
  });
});

describe('SHIPPED', () => {
  it('counts a commit however the command is wrapped', () => {
    expect(SHIPPED.test('git commit -m "feat(factory): x"')).toBe(true);
    expect(SHIPPED.test('cd /repo\ngit add -A\ngit commit -q -F -')).toBe(true);
    expect(SHIPPED.test('git -c core.editor=true commit -q -F -')).toBe(true);
    // The ledger stage children commit with the identity spelled out; `-c k="$(git config k)"`
    // is one atom, and a bare word boundary would split it at the nested command.
    expect(SHIPPED.test('cd /repo && git add a b && git -c user.name="$(git config user.name)" commit -q -F -')).toBe(true);
  });

  it('counts a PR opened or merged', () => {
    expect(SHIPPED.test('gh pr create --base dev --head feat/97-x')).toBe(true);
    expect(SHIPPED.test('gh pr merge 190 --squash')).toBe(true);
  });

  it('does not read prose or a heredoc mentioning a commit as a ship', () => {
    // These all matched the previous `\bgit\b[^;&|]*\bcommit\b`, each one suppressing a dead-end.
    expect(SHIPPED.test('cat >> .pi/factory/memory/x.md <<\'EOF\'\nthe old `\bgit\b[^;&|]*\bcommit\b` was loose\nEOF')).toBe(false);
    expect(SHIPPED.test('const tip = git(ctx, ["rev-parse", "--verify", `${branch}^{commit}`]).stdout.trim();')).toBe(false);
    expect(SHIPPED.test('grep -n "git commit\\|commit\\b" scripts/factory-jobs.ts')).toBe(false);
  });

  it('does not read a git subcommand that merely names a commit', () => {
    expect(SHIPPED.test('git log --oneline dev..feat/97-x | grep commit')).toBe(false);
    expect(SHIPPED.test('hg commit -m x')).toBe(false);
  });
});

describe('isProbeExit', () => {
  it('classifies grep/diff/cmp exits as probes: the nonzero exit is the check itself', () => {
    expect(isProbeExit('bash', 'grep -q "auto:docs" .pi/agents/factory-triage.md', '(no output)')).toBe(true);
    expect(isProbeExit('bash', 'diff -q a.md b.md', 'Files a.md and b.md differ')).toBe(true);
  });

  it('classifies negations, test/[ existence checks and git existence probes', () => {
    expect(isProbeExit('bash', '! gh pr view 12', 'not found')).toBe(true);
    expect(isProbeExit('bash', 'test -e .pi/factory/focus.json', 'not found')).toBe(true);
    expect(isProbeExit('bash', '[ -d docs/engine ]', 'not found')).toBe(true);
    expect(isProbeExit('bash', 'git rev-parse --verify refs/heads/dev', 'fatal:')).toBe(true);
  });

  it('classifies ls on an absent path as a probe, the 2026-09-12 survey case', () => {
    expect(isProbeExit('bash', 'ls .claude/skills/', "ls: cannot access '.claude/skills/': No such file or directory")).toBe(true);
  });

  it('strips a leading cd <dir> && wrapper before testing', () => {
    expect(isProbeExit('bash', 'cd /repo/daily-pixel && grep -q auto:docs .pi/agents/x.md', '(no output)')).toBe(true);
    expect(
      isProbeExit('bash', 'cd /repo && ls .claude/skills/', "ls: cannot access '.claude/skills/': No such file or directory"),
    ).toBe(true);
  });

  it('keeps genuine failures out of the probe bucket', () => {
    expect(isProbeExit('bash', 'npm test', 'Traceback (most recent call last):')).toBe(false);
    expect(isProbeExit('bash', 'npx tsx scripts/factory-jobs.ts drain', 'exit 1')).toBe(false);
    expect(isProbeExit('bash', 'ls -la', 'Permission denied')).toBe(false); // not a missing path
    expect(isProbeExit('edit', 'grep -q x y', '')).toBe(false); // probes are a bash-only concept
  });

  it('judges the segment that actually failed, not the first one', () => {
    // A chain exits with its last command's status, so a grep that matched in front of the
    // failure must not launder it as a probe (the observed `grep … | head; echo …; cmd` case).
    expect(
      isProbeExit('bash', 'grep -rn bulletin .pi/agents/ | head -5; echo "==="; npx tsx scripts/factory-jobs.ts drain', 'exit 1'),
    ).toBe(false);
    expect(isProbeExit('bash', 'cd /repo && grep -q x f && echo found; awk 1 g', 'awk: cannot open g')).toBe(false);
    // The probe as the last link is still a probe.
    expect(isProbeExit('bash', 'echo "---"; grep -q x f', '(no output)')).toBe(true);
    expect(isProbeExit('bash', 'cd /repo && test -e f', '')).toBe(true);
  });

  it('never calls a shell syntax error a probe', () => {
    expect(
      isProbeExit('bash', 'grep -rn "alias _=" ~/.zshrc | head; echo "==="', "/bin/bash: -c: line 1: unexpected EOF while looking for matching `\"'"),
    ).toBe(false);
  });
});

describe('unprocessedOwnerAnswer', () => {
  it('flags a Blocked item whose latest comment is the owner answer', () => {
    const comments = [
      { author: 'agent97eth', createdAt: '2026-09-10T21:51:49Z' },
      { author: 'WernerVdM97', createdAt: '2026-09-12T07:04:00Z' },
    ];
    const pending = unprocessedOwnerAnswer(comments, 'WernerVdM97', Date.parse('2026-09-12T13:00:00Z'));
    expect(pending).not.toBeNull();
    expect(pending!.ageHours).toBeCloseTo(6, 0);
    expect(pending!.missedPasses).toBe(false);
  });

  it('marks an answer that survived 24h as missed passes (two 12h triage passes)', () => {
    const comments = [{ author: 'WernerVdM97', createdAt: '2026-09-11T07:04:00Z' }];
    const pending = unprocessedOwnerAnswer(comments, 'WernerVdM97', NOW);
    expect(pending!.missedPasses).toBe(true);
  });

  it('returns null when a loop spoke last (the answer may already be digested)', () => {
    const comments = [
      { author: 'WernerVdM97', createdAt: '2026-09-12T07:04:00Z' },
      { author: 'agent97eth', createdAt: '2026-09-13T04:09:15Z' },
    ];
    expect(unprocessedOwnerAnswer(comments, 'WernerVdM97', NOW)).toBeNull();
  });

  it('matches the owner login case-insensitively and ignores empty comment tails', () => {
    expect(unprocessedOwnerAnswer([{ author: 'wernervdm97', createdAt: '2026-09-12T07:04:00Z' }], 'WernerVdM97', NOW)).not.toBeNull();
    expect(unprocessedOwnerAnswer([], 'WernerVdM97', NOW)).toBeNull();
  });
});

describe('readLedger', () => {
  const dirs: string[] = [];

  function scratch(): string {
    const dir = mkdtempSync(join(tmpdir(), 'factory-friction-test-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function jobRecord(item: number, over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      schemaVersion: 1,
      item,
      title: `Job ${item}`,
      stage: 'done',
      spentMs: 400_000,
      updatedAt: new Date(NOW).toISOString(),
      history: [
        { stage: 'build', endedAt: new Date(NOW).toISOString(), result: 'ok' },
        { stage: 'review', endedAt: new Date(NOW).toISOString(), result: 'ok' },
        { stage: 'fix', endedAt: new Date(NOW).toISOString(), result: 'ok' },
      ],
      ...over,
    };
  }

  it('returns null when the ledger dir does not exist', () => {
    expect(readLedger(join(scratch(), 'nope'), 7 * 86_400_000, NOW)).toBeNull();
  });

  it('summarises first-try stages, retries and budget burn', () => {
    const dir = scratch();
    writeFileSync(join(dir, '92.json'), JSON.stringify(jobRecord(92, { pr: 116 })));
    const report = readLedger(dir, 7 * 86_400_000, NOW)!;
    expect(report.jobs).toHaveLength(1);
    expect(report.jobs[0].item).toBe(92);
    expect(report.jobs[0].pr).toBe(116);
    expect(report.jobs[0].done).toBe(true);
    expect(report.jobs[0].stages).toHaveLength(3);
    expect(report.firstTryOk).toBe(3);
    expect(report.retries).toBe(0);
    // JOB_CAP_MS, not the sum of the stage budgets: the drainer clamps every stage to what
    // remains of the 100-minute job cap, so 103 minutes is a ceiling no job can reach.
    expect(report.jobs[0].budgetMs).toBe(100 * 60_000);
    expect(report.jobs[0].burnPct).toBeCloseTo(400_000 / (100 * 60_000) * 100, 1);
  });

  it('counts a retried stage as not first-try ok and reports the retry', () => {
    const dir = scratch();
    writeFileSync(
      join(dir, '93.json'),
      JSON.stringify(
        jobRecord(93, {
          history: [
            { stage: 'build', endedAt: new Date(NOW).toISOString(), result: 'failed' },
            { stage: 'build', endedAt: new Date(NOW).toISOString(), result: 'ok' },
            { stage: 'review', endedAt: new Date(NOW).toISOString(), result: 'ok' },
          ],
        }),
      ),
    );
    const report = readLedger(dir, 7 * 86_400_000, NOW)!;
    expect(report.firstTryOk).toBe(1);
    expect(report.retries).toBe(1);
    expect(report.jobs[0].stages.find((s) => s.stage === 'build')).toMatchObject({ attempts: 2, firstTryOk: false });
  });

  it('reads archive/ records and filters jobs outside the window', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'archive'));
    writeFileSync(join(dir, 'archive', '91.json'), JSON.stringify(jobRecord(91)));
    const old = new Date(NOW - 30 * 86_400_000).toISOString();
    writeFileSync(
      join(dir, 'archive', '90.json'),
      JSON.stringify(
        jobRecord(90, {
          updatedAt: old,
          history: [
            { stage: 'build', endedAt: old, result: 'ok' },
            { stage: 'review', endedAt: old, result: 'ok' },
          ],
        }),
      ),
    );
    const report = readLedger(dir, 7 * 86_400_000, NOW)!;
    expect(report.jobs.map((j) => j.item)).toEqual([91]);
  });

  it('does not count a skipped stage: a clean review is not a failed fix', () => {
    const dir = scratch();
    // factory-jobs.ts pushes this row when the reviewer's verdict is `clean` and the fix
    // stage is bypassed. The stage never ran, so it is neither a stage nor a first-try miss.
    writeFileSync(
      join(dir, '94.json'),
      JSON.stringify(
        jobRecord(94, {
          history: [
            { stage: 'build', endedAt: new Date(NOW).toISOString(), result: 'ok' },
            { stage: 'review', endedAt: new Date(NOW).toISOString(), result: 'ok' },
            { stage: 'fix', endedAt: new Date(NOW).toISOString(), result: 'skipped' },
            { stage: 'deliver', endedAt: new Date(NOW).toISOString(), result: 'ok' },
          ],
        }),
      ),
    );
    const report = readLedger(dir, 7 * 86_400_000, NOW)!;
    expect(report.jobs[0].stages.map((s) => s.stage)).toEqual(['build', 'review', 'deliver']);
    expect(report.firstTryOk).toBe(3);
    expect(report.retries).toBe(0);
  });

  it("counts the fixer's nochange verdict as a first-try pass", () => {
    const dir = scratch();
    // The fixer may accept a finding without committing; the drainer verifies that verdict
    // in code and advances the job, so the stage succeeded on its first attempt.
    writeFileSync(
      join(dir, '95.json'),
      JSON.stringify(
        jobRecord(95, {
          history: [
            { stage: 'build', endedAt: new Date(NOW).toISOString(), result: 'ok' },
            { stage: 'review', endedAt: new Date(NOW).toISOString(), result: 'ok' },
            { stage: 'fix', endedAt: new Date(NOW).toISOString(), result: 'nochange' },
          ],
        }),
      ),
    );
    const report = readLedger(dir, 7 * 86_400_000, NOW)!;
    expect(report.firstTryOk).toBe(3);
    expect(report.retries).toBe(0);
  });

  it("does not read the owner's retry stamp as a model retry", () => {
    const dir = scratch();
    // `factory-jobs retry <item>` stamps the current stage with `retried` before resuming it.
    writeFileSync(
      join(dir, '96.json'),
      JSON.stringify(
        jobRecord(96, {
          history: [
            { stage: 'build', endedAt: new Date(NOW).toISOString(), result: 'retried' },
            { stage: 'build', endedAt: new Date(NOW).toISOString(), result: 'ok' },
            { stage: 'review', endedAt: new Date(NOW).toISOString(), result: 'ok' },
          ],
        }),
      ),
    );
    const report = readLedger(dir, 7 * 86_400_000, NOW)!;
    expect(report.jobs[0].stages.find((s) => s.stage === 'build')).toMatchObject({ attempts: 1, firstTryOk: true });
    expect(report.firstTryOk).toBe(2);
    expect(report.retries).toBe(0);
  });

  it('prices the window burn against one budget per job', () => {
    const dir = scratch();
    writeFileSync(join(dir, '97.json'), JSON.stringify(jobRecord(97)));
    writeFileSync(join(dir, '98.json'), JSON.stringify(jobRecord(98)));
    const report = readLedger(dir, 7 * 86_400_000, NOW)!;
    // Two jobs that each spent 400s are 800s of 200 minutes, never 800s of 100.
    expect(report.spentMs).toBe(800_000);
    expect(report.budgetMs).toBe(2 * 100 * 60_000);
  });

  it('reports escalator consults per item and per stage, windowed by their own timestamp', () => {
    const dir = scratch();
    const at = (daysAgo: number) => new Date(NOW - daysAgo * 86_400_000).toISOString();
    const consult = (over: Record<string, unknown>) => ({ agent: 'delegate-executor', answer: 'a', action: 'kept', ...over });
    writeFileSync(
      join(dir, '92.json'),
      JSON.stringify(
        jobRecord(92, {
          consults: [
            consult({ at: at(1), stage: 'build', question: 'which schema?' }),
            consult({ at: at(2), stage: 'build', question: 'and the cap?' }),
          ],
        }),
      ),
    );
    writeFileSync(
      join(dir, '93.json'),
      JSON.stringify(
        jobRecord(93, {
          consults: [
            consult({ at: at(3), stage: 'review', agent: 'delegate-reviewer', question: 'is the silence deliberate?' }),
            consult({ at: at(30), stage: 'review', agent: 'delegate-reviewer', question: 'outside the window' }),
          ],
        }),
      ),
    );

    const report = readLedger(dir, 7 * 86_400_000, NOW)!;
    expect(report.consults).toBe(3);
    expect(report.consultsByStage).toEqual([
      { stage: 'build', count: 2 },
      { stage: 'review', count: 1 },
    ]);
    expect(report.jobs.find((j) => j.item === 92)!.consults.map((c) => c.question)).toEqual(['which schema?', 'and the cap?']);
    expect(report.jobs.find((j) => j.item === 93)!.consults.map((c) => c.question)).toEqual(['is the silence deliberate?']);
  });

  it('survives an unparseable record by noting it', () => {
    const dir = scratch();
    writeFileSync(join(dir, 'broken.json'), '{not json');
    const report = readLedger(dir, 7 * 86_400_000, NOW)!;
    expect(report.jobs).toHaveLength(0);
    expect(report.notes.some((n) => n.includes('broken.json'))).toBe(true);
  });
});

describe('readSession', () => {
  const dirs: string[] = [];

  function scratch(): string {
    const dir = mkdtempSync(join(tmpdir(), 'factory-friction-test-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // Header, one failed `edit` call, and its result: every child run transcript is named
  // `session.jsonl`, so the basename identifies nothing and the header uuid is the real id.
  function transcript(headerId: string): string {
    return [
      { type: 'session', version: 3, id: headerId, timestamp: '2026-10-03T06:00:00Z', cwd: '/tmp' },
      {
        type: 'message',
        id: 'e2',
        timestamp: '2026-10-03T06:00:01Z',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call-1', name: 'edit', arguments: { path: 'src/x.ts' } }] },
      },
      {
        type: 'message',
        id: 'e3',
        timestamp: '2026-10-03T06:00:02Z',
        message: { role: 'toolResult', toolName: 'edit', toolCallId: 'call-1', isError: true, content: [{ type: 'text', text: 'No such file' }] },
      },
    ]
      .map((line) => JSON.stringify(line))
      .join('\n');
  }

  function writeTranscript(relPath: string, headerId: string): string {
    const file = join(scratch(), relPath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${transcript(headerId)}\n`);
    return file;
  }

  it('names the header uuid on a child-run transcript whose basename carries no identity', () => {
    const file = writeTranscript('p/child/run-0/session.jsonl', '01a07d8c-3df2-727b-9556-872ca909ad6b');
    const stats = readSession(file, new Set());
    expect(stats.failedCalls).toHaveLength(1);
    expect(stats.failedCalls[0].session).toBe('01a07d8c-3df2-727b-9556-872ca909ad6b');
  });

  it('keeps the basename where it already identifies the transcript', () => {
    // The correction keys off the basename, not off the presence of a header id.
    const file = writeTranscript('p/2026-10-03T06-00-00-000Z_x.jsonl', '01a07d8c-3df2-727b-9556-872ca909ad6b');
    const stats = readSession(file, new Set());
    expect(stats.failedCalls[0].session).toBe('2026-10-03T06-00-00-000Z_x');
  });

  it('prices each failed call on the loop that made it', () => {
    // A `session_info` rename is how a child run's loop name reaches the transcript.
    const file = join(scratch(), 'p/child/run-0/session.jsonl');
    mkdirSync(dirname(file), { recursive: true });
    const rename = JSON.stringify({
      type: 'session_info',
      name: 'subagent-factory-muscle-memory-8c1f2b4a-5d6e-4f70-9a11-2c3d4e5f6075-1',
    });
    writeFileSync(file, `${transcript('01a07d8c-3df2-727b-9556-872ca909ad6b')}\n${rename}\n`);
    const stats = readSession(file, new Set());
    expect(stats.agent).toBe('factory-muscle-memory');
    expect(stats.failedCalls[0].agent).toBe('factory-muscle-memory');
  });

  it('names that loop on the printed --errors row and in its --json shape', () => {
    const file = join(scratch(), 'p/child/run-0/session.jsonl');
    mkdirSync(dirname(file), { recursive: true });
    const rename = JSON.stringify({
      type: 'session_info',
      name: 'subagent-factory-triage-e0b801ef-9f9c-43f7-8b9e-3d552a5aff24-1',
    });
    writeFileSync(file, `${transcript('01a1af58-f4c2-727b-9556-872ca909ad6b')}\n${rename}\n`);
    const stats = readSession(file, new Set());
    const report = summarise([stats], [], null);
    report.errors = { total: 1, probes: 0, calls: stats.failedCalls };
    expect(renderText(report, 10)).toContain('1. edit  [factory-triage · 01a1af58-f4c]');
    const emitted = JSON.parse(reportJson(report, { root: '/sessions', folders: [], files: 1 }));
    expect(emitted.errors.calls[0].agent).toBe('factory-triage');
  });

  it('names the run, not the day, on a row for an owner run', () => {
    // Owner transcripts are named `<ISO>_<uuid>`, so their first 12 chars are a day bucket
    // two runs from the same hour share.
    const stats = [
      '2026-11-02T16-50-00-354Z_01a19d2a-1111-7000-8000-000000000001',
      '2026-11-02T17-40-35-465Z_01a19d59-2222-7000-8000-000000000002',
    ].map((name) => readSession(writeTranscript(`p/${name}.jsonl`, '01a1af58-f4c2-727b-9556-872ca909ad6b'), new Set()));
    const report = summarise(stats, [], null);
    report.errors = { total: 2, probes: 0, calls: stats.flatMap((s) => s.failedCalls) };
    const text = renderText(report, 10);
    expect(text).toContain('[interactive · 01a19d2a-111]');
    expect(text).toContain('[interactive · 01a19d59-222]');
  });
});

describe('runaway failure groups', () => {
  const dirs: string[] = [];

  function scratch(): string {
    const dir = mkdtempSync(join(tmpdir(), 'factory-friction-test-'));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A session repeating one `subagent` call, the shape an unresolvable model id produces. */
  function repeatedFailures(count: number, errorText: (i: number) => string): unknown[] {
    const lines: unknown[] = [
      { type: 'session', version: 3, id: '01a1313f-0000-7000-8000-00000000edda', timestamp: '2026-10-12T17:53:00Z', cwd: '/tmp' },
    ];
    for (let i = 0; i < count; i++) {
      const at = `2026-10-12T17:54:${String(i % 60).padStart(2, '0')}Z`;
      lines.push({
        type: 'message',
        id: `a${i}`,
        timestamp: at,
        message: { role: 'assistant', content: [{ type: 'toolCall', id: `call-${i}`, name: 'subagent', arguments: {} }] },
      });
      lines.push({
        type: 'message',
        id: `r${i}`,
        timestamp: at,
        message: { role: 'toolResult', toolName: 'subagent', toolCallId: `call-${i}`, isError: true, content: [{ type: 'text', text: errorText(i) }] },
      });
    }
    return lines;
  }

  /** The same `bash` command run `times` over: the repeat-command signal, with no failures. */
  function repeatedCommands(command: string, times: number): unknown[] {
    const lines: unknown[] = [];
    for (let i = 0; i < times; i++) {
      const at = `2026-10-12T17:56:0${i}Z`;
      lines.push({
        type: 'message',
        id: `c${i}`,
        timestamp: at,
        message: { role: 'assistant', content: [{ type: 'toolCall', id: `bash-${i}`, name: 'bash', arguments: { command } }] },
      });
      lines.push({
        type: 'message',
        id: `cr${i}`,
        timestamp: at,
        message: { role: 'toolResult', toolName: 'bash', toolCallId: `bash-${i}`, isError: false, content: [{ type: 'text', text: 'ok' }] },
      });
    }
    return lines;
  }

  function writeLines(relPath: string, lines: unknown[]): string {
    const file = join(scratch(), relPath);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    return file;
  }

  function writeSession(relPath: string, count: number, errorText: (i: number) => string): string {
    return writeLines(relPath, repeatedFailures(count, errorText));
  }

  const oneRefusal = () => 'Tool subagent not found';

  it('collapses more than 20 identical failures to one incident carrying its call count', () => {
    const stats = readSession(writeSession('p/echo/session.jsonl', 21, oneRefusal), new Set());
    expect(RUNAWAY_GROUP_AFTER).toBe(20);
    expect(stats.signals['tool-error']).toBe(1);
    expect(stats.offenders['tool-error']).toEqual({ 'subagent · runaway': 21 });
    expect(stats.runaway).toEqual([{ calls: 21 }]);
    // The raw calls survive for `--errors`, which lists them one by one.
    expect(stats.failedCalls).toHaveLength(21);
  });

  it('leaves 20 identical failures as 20 separate incidents', () => {
    const stats = readSession(writeSession('p/edge/session.jsonl', 20, oneRefusal), new Set());
    expect(stats.signals['tool-error']).toBe(20);
    expect(stats.offenders['tool-error']).toEqual({ subagent: 20 });
    expect(stats.runaway).toEqual([]);
  });

  it('does not collapse a retry whose error text differs each time', () => {
    const stats = readSession(writeSession('p/retry/session.jsonl', 25, (i) => `Tool subagent not found (attempt ${i})`), new Set());
    expect(stats.signals['tool-error']).toBe(25);
    expect(stats.runaway).toEqual([]);
  });

  it('keeps the raw call total on the headline and the ranking on the collapsed count', () => {
    const stats = readSession(writeSession('p/echo/session.jsonl', 3611, oneRefusal), new Set());
    const report = summarise([stats], [], null);
    const signal = report.signals[0];
    expect(signal.name).toBe('tool-error');
    expect(signal.occurrences).toBe(1);
    expect(signal.runaway).toEqual({ groups: 1, calls: 3611 });
    expect(rawOccurrences(signal)).toBe(3611);
  });

  it('attributes the collapsed group to tool-error alone, not to every signal the session raised', () => {
    const file = writeLines('p/mixed/session.jsonl', [
      ...repeatedFailures(25, oneRefusal),
      ...repeatedCommands('npx vitest run', 3),
    ]);
    const report = summarise([readSession(file, new Set())], [], null);
    const toolError = report.signals.find((s) => s.name === 'tool-error')!;
    const repeat = report.signals.find((s) => s.name === 'repeat-command')!;
    expect(toolError.runaway).toEqual({ groups: 1, calls: 25 });
    expect(rawOccurrences(toolError)).toBe(25);
    expect(repeat.runaway).toEqual({ groups: 0, calls: 0 });
    expect(rawOccurrences(repeat)).toBe(1);
    expect(repeat.offenders[0].count).toBe(3);
  });

  it('renders the raw total beside the collapse, and no parenthetical for a signal without one', () => {
    const file = writeLines('p/headline/session.jsonl', [
      ...repeatedFailures(3611, oneRefusal),
      ...repeatedCommands('npx vitest run', 3),
    ]);
    const text = renderText(summarise([readSession(file, new Set())], [], null), 10);
    expect(text).toContain('1. tool-error — 3611x in 1 session(s) (3611 in 1 runaway group), ');
    expect(text).toContain('2. repeat-command — 1x in 1 session(s), ');
  });

  it('prints no parenthetical for a group sitting exactly at the threshold', () => {
    const stats = readSession(writeSession('p/at/session.jsonl', 20, oneRefusal), new Set());
    const text = renderText(summarise([stats], [], null), 10);
    expect(text).toContain('1. tool-error — 20x in 1 session(s), ');
    expect(text).not.toContain('runaway group');
  });

  it('counts two runaway groups separately in the parenthetical', () => {
    const stats = readSession(
      writeSession('p/two/session.jsonl', 46, (i) => (i < 21 ? 'Tool subagent not found' : 'Model echo returned nothing')),
      new Set(),
    );
    const text = renderText(summarise([stats], [], null), 10);
    expect(text).toContain('1. tool-error — 46x in 1 session(s) (46 in 2 runaway groups), ');
  });
});

describe('failed-call label', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** One failed `bash` call whose result text is `stdout` verbatim. */
  function labelOf(stdout: string): string {
    const file = join(mkdtempSync(join(tmpdir(), 'factory-friction-test-')), 'label/session.jsonl');
    dirs.push(dirname(dirname(file)));
    mkdirSync(dirname(file), { recursive: true });
    const lines = [
      { type: 'session', version: 3, id: '01a1313f-0000-7000-8000-00000000feed', timestamp: '2026-10-12T17:53:00Z', cwd: '/tmp' },
      {
        type: 'message',
        id: 'a0',
        timestamp: '2026-10-12T17:54:00Z',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call-0', name: 'bash', arguments: { command: 'make check' } }] },
      },
      {
        type: 'message',
        id: 'r0',
        timestamp: '2026-10-12T17:54:01Z',
        message: { role: 'toolResult', toolName: 'bash', toolCallId: 'call-0', isError: true, content: [{ type: 'text', text: stdout }] },
      },
    ];
    writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    return readSession(file, new Set()).failedCalls[0].firstLine;
  }

  it('names a cause below the command’s own stdout, not the stdout', () => {
    expect(labelOf("108 /tmp/open-issues.tsv\ncomm: file 1 is not in sorted order\nCommand exited with code 1")).toBe(
      'comm: file 1 is not in sorted order',
    );
  });

  it('names a traceback’s exception, not its boilerplate header', () => {
    expect(labelOf('Traceback (most recent call last):\n  File "<stdin>", line 4, in <module>\nKeyError: \'models\'\nCommand exited with code 1')).toBe(
      "KeyError: 'models'",
    );
  });

  it('steps over the closing bracket of a dump to the content above it', () => {
    expect(labelOf('--- a/configuration.nix\n+++ b/configuration.nix\n     };\n\n\nCommand exited with code 1')).toBe('+++ b/configuration.nix');
  });

  it('steps over a section heading to the content above it', () => {
    expect(labelOf('WantedBy=timers.target\n---SCHEDULES---\nCommand exited with code 1')).toBe('WantedBy=timers.target');
  });

  it('falls back to the content above the exit code when the transcript carries no cause at all', () => {
    expect(labelOf('total 4\n-rw-r--r-- 1 werner werner 12 notes.md\nCommand exited with code 1')).toBe('-rw-r--r-- 1 werner werner 12 notes.md');
  });

  it('keeps the old first line when nothing contentful sits above the exit code', () => {
    expect(labelOf('Command exited with code 1')).toBe('Command exited with code 1');
  });
});

describe('per-agent tokens', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** One assistant message per usage row: the granularity pi writes a usage block at. */
  function usageSession(
    agent: string,
    rows: { model: string; input: number; cacheRead?: number; cacheWrite?: number; output: number; reasoning?: number }[],
  ): string {
    const lines: unknown[] = [
      { type: 'session_info', name: `subagent-${agent}-8c1f2b4a-5d6e-4f70-9a11-2c3d4e5f6071-1`, timestamp: '2026-11-01T00:00:00Z' },
      { type: 'message', id: 'u1', timestamp: '2026-11-01T00:00:01Z', message: { role: 'user', content: [{ type: 'text', text: 'run a pass' }] } },
    ];
    rows.forEach((row, i) => {
      lines.push({
        type: 'message',
        id: `a${i}`,
        timestamp: `2026-11-01T00:00:0${i + 2}Z`,
        message: {
          role: 'assistant',
          provider: 'openrouter',
          model: row.model,
          content: [{ type: 'text', text: 'ok' }],
          usage: {
            input: row.input,
            cacheRead: row.cacheRead ?? 0,
            cacheWrite: row.cacheWrite ?? 0,
            output: row.output,
            reasoning: row.reasoning ?? 0,
          },
        },
      });
    });
    const dir = mkdtempSync(join(tmpdir(), 'factory-friction-tokens-'));
    dirs.push(dir);
    const file = join(dir, 'session.jsonl');
    writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
    return file;
  }

  it('sums input, cached and output per agent and derives the cached share', () => {
    const file = usageSession('factory-librarian', [
      { model: 'deepseek/deepseek-v4.1-flash', input: 1_000, cacheRead: 9_000, output: 200, reasoning: 50 },
      { model: 'deepseek/deepseek-v4.1-flash', input: 500, cacheRead: 4_500, output: 100 },
    ]);
    const [row] = agentTokens([readSession(file, new Set())]);
    expect(row.agent).toBe('factory-librarian');
    expect(row.requests).toBe(2);
    expect(row.inputTokens).toBe(1_500);
    expect(row.cachedTokens).toBe(13_500);
    expect(row.promptTokens).toBe(15_000);
    expect(row.cachedShare).toBeCloseTo(0.9);
    expect(row.outputTokens).toBe(300);
    expect(row.reasoningTokens).toBe(50);
  });

  it('collapses the legacy deepseek ids into one family, listed by traffic', () => {
    expect(modelFamily('openrouter/deepseek-flash')).toBe('deepseek-v4.1-flash');
    expect(modelFamily('openrouter/deepseek/deepseek-v4-flash-vision-exp')).toBe('deepseek-v4.1-flash');
    expect(modelFamily('openrouter/z-ai/glm-5.3-flash')).toBe('glm-5.3-flash');
    const file = usageSession('factory-sweeper', [
      { model: 'glm-5.3-flash', input: 10, output: 1 },
      { model: 'deepseek-flash', input: 10, output: 1 },
      { model: 'deepseek-v4-flash', input: 10, output: 1 },
    ]);
    expect(agentTokens([readSession(file, new Set())])[0].models).toEqual(['deepseek-v4.1-flash', 'glm-5.3-flash']);
  });

  it('ranks agents by prompt tokens and stays null unless asked', () => {
    const big = readSession(usageSession('factory-triage', [{ model: 'deepseek-flash', input: 10, cacheRead: 100_000, output: 5 }]), new Set());
    const small = readSession(usageSession('factory-scrumo', [{ model: 'deepseek-flash', input: 10, output: 5 }]), new Set());
    expect(agentTokens([small, big]).map((row) => row.agent)).toEqual(['factory-triage', 'factory-scrumo']);
    expect(summarise([big, small], [], null).byAgent).toBeNull();
    expect(summarise([big, small], [], null, { byAgent: true }).byAgent?.map((row) => row.agent)).toEqual([
      'factory-triage',
      'factory-scrumo',
    ]);
  });
});

describe('projectFolderCandidates', () => {
  let dir = '';
  let sessions = '';
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'factory-friction-folders-'));
    sessions = join(dir, 'sessions');
    mkdirSync(sessions);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** The session folder pi makes for a cwd. */
  const sessionOf = (cwd: string): string => {
    const name = `-${cwd.replace(/\//g, '-')}--`;
    mkdirSync(join(sessions, name), { recursive: true });
    return name;
  };

  it('reads the repo folder and its worktrees, because a ledger stage runs in one', () => {
    const repo = join(dir, 'daily-pixel');
    mkdirSync(join(repo, '.git'), { recursive: true });
    const own = sessionOf(repo);
    const stage = sessionOf(join(dir, 'worktrees/daily-pixel/feat-1-a-card'));
    sessionOf(join(dir, 'other-project'));
    expect(projectFolderCandidates(sessions, repo).sort()).toEqual([own, stage].sort());
  });

  it('reads the repo the script sits in when none is named', () => {
    const own = sessionOf(process.cwd());
    expect(projectFolderCandidates(sessions)).toEqual([own]);
  });

  describe('in a bare clone, whose main checkout is base/', () => {
    const bare = (): string => {
      const base = join(dir, 'daily-pixel/base');
      mkdirSync(join(dir, 'daily-pixel/.git'), { recursive: true });
      mkdirSync(base);
      writeFileSync(join(base, '.git'), 'gitdir: ../.git/worktrees/base\n');
      return base;
    };

    it('reads base/ and the worktrees under the name of the repo', () => {
      const base = bare();
      const own = sessionOf(base);
      const stage = sessionOf(join(dir, 'worktrees/daily-pixel/feat-1-a-card'));
      sessionOf(join(dir, 'other-project/base'));
      expect(projectFolderCandidates(sessions, base).sort()).toEqual([own, stage].sort());
    });

    it('never falls back to the base/ of another repo', () => {
      const base = bare();
      sessionOf('/elsewhere/other-project/base');
      expect(projectFolderCandidates(sessions, base)).toEqual([`-${base.replace(/\//g, '-')}--`]);
      const moved = sessionOf('/elsewhere/daily-pixel/base');
      expect(projectFolderCandidates(sessions, base)).toEqual([moved]);
    });
  });
});
