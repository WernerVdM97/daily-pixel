import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUTO_LABELS,
  BASE_REF,
  type BoardItem,
  type BlockersByItem,
  UPSTREAM_REF,
  type Claim,
  type ConsultRecord,
  type Ctx,
  type Deps,
  type Exec,
  type ExecResult,
  type JobRecord,
  JOB_CAP_MS,
  type Liveness,
  MAX_REVISIONS,
  MAX_CONSULTS,
  SCHEMA_VERSION,
  STAGES,
  type StageName,
  type StageRun,
  acquireLock,
  attemptTimeoutMs,
  branchFor,
  claimedBranch,
  deriveFocus,
  decide,
  deliverCommands,
  drainOnce,
  EPIC_LABEL,
  feedbackPath,
  findAdoptable,
  focusWindow,
  focusCachePath,
  factoryApiKey,
  factoryAgentDir,
  HELD_LABEL,
  heldReport,
  holdReason,
  housekeeping,
  isGated,
  listJobs,
  loadJobs,
  nextStage,
  parseVerdict,
  parseArgs,
  pickCandidate,
  piAgentDir,
  prepareFactoryAgentDir,
  probeClaim,
  publicBody,
  readFocusCache,
  readProjectConfig,
  recordConsult,
  resolveFocus,
  resolveRepoRoot,
  retryPass,
  reviewerLogins,
  stageCredentialEnv,
  stagePiArgs,
  stageTask,
  staleReport,
  worktreePathFor,
  worktreeRootFor,
} from '../../scripts/factory-jobs.js';

const REPO_ROOT = resolve(dirname(new URL(import.meta.url).pathname), '../..');
const MIN = 60_000;
const T0 = Date.parse('2026-09-11T12:00:00Z');

// ── A board item, a job record, and a harness ─────────────────────────────

function item(over: Partial<BoardItem> & { number: number }): BoardItem {
  return {
    itemId: `PVTI_${over.number}`,
    title: `Item ${over.number}`,
    url: `https://example.test/issues/${over.number}`,
    status: 'Approved',
    priority: 'P2 - normal',
    milestone: 'v0.3.x polish',
    labels: [],
    ...over,
  };
}

function job(over: Partial<JobRecord> = {}): JobRecord {
  return {
    schemaVersion: SCHEMA_VERSION,
    item: 34,
    title: 'Last stand buttons/captions',
    priority: 'P2 - normal',
    milestone: 'v0.3.x polish',
    branch: 'feat/34-last-stand',
    worktree: '/tmp/factory-test/feat-34-last-stand',
    baseRef: BASE_REF,
    stage: 'build',
    stageState: 'ready',
    attempts: {},
    spentMs: 0,
    claim: null,
    artifacts: {},
    pr: null,
    startedAt: '2026-09-11T10:00:00.000Z',
    updatedAt: '2026-09-11T10:00:00.000Z',
    history: [],
    ...over,
  };
}

interface Call {
  cmd: string;
  args: string[];
  /** What was piped to the command, so a comment body can be asserted. */
  input?: string;
  /** Where it ran, so a command aimed at one worktree can be told from another. */
  cwd?: string;
}

type Handler = (cmd: string, args: string[]) => ExecResult | null;

class Harness {
  readonly dir = mkdtempSync(join(tmpdir(), 'factory-jobs-'));
  readonly root: string;
  readonly jobsDir: string;
  readonly worktreeRoot: string;
  readonly calls: Call[] = [];
  readonly logs: string[] = [];
  readonly spawns: StageRun[] = [];
  readonly killed: number[] = [];
  readonly pages: string[] = [];
  nowMs = T0;
  live: Liveness = { startTime: () => null };
  board: BoardItem[] = [];
  /** The board read fails, as `gh` does when the token or the network is gone. */
  boardFails = false;
  /** What the fake stage child writes to its report file, per stage. */
  reports: Partial<Record<StageName, string>> = { build: 'built', review: 'VERDICT: findings', fix: 'VERDICT: ok' };
  /** Exit code and timeout the fake stage returns. */
  stageOutcome: { code: number | null; timedOut: boolean } = { code: 0, timedOut: false };
  /** How long the fake stage appears to take, so the clock charges a real slice. */
  stageDurationMs = 12 * MIN;
  /** Runs inside the fake stage, for effects the drainer must notice after it returns. */
  afterSpawn?: (run: StageRun) => void;
  /** Repo shape the housekeeping pass reasons about. */
  branches: string[] = [];
  /** Linked worktrees beside the checkout at `root`, which the pass may remove. */
  worktrees: { path: string; branch?: string; head?: string; dirty?: boolean }[] = [];
  /** The folder of a bare clone, which git lists before the checkouts in it. */
  bareClone = '';
  /** Commits contained in the tracked ref, for worktrees whose HEAD is detached. */
  contained = new Set<string>();
  currentBranch = 'feat/34-last-stand';
  devBehind = 0;
  /** Merged PRs as gh reports them: the head ref *and* the commit that head was at. */
  mergedPrs: { branch: string; oid: string; number: number }[] = [];
  /** Branch tips, when they differ from `branchSha`. */
  tips: Record<string, string> = {};
  /** Pretend the bulk merged-PR page came back full, so the index cannot be trusted. */
  bulkTruncated = false;
  /** Branches already wholly contained in the tracked ref (no squash involved). */
  ancestors = new Set<string>();
  /** The branch the job is on, and its tip: a committing stage moves the tip. */
  jobBranch = 'feat/34-last-stand';
  branchSha = 'aaaaaaa';
  stageCommits = true;

  dirtyWorktree = '';
  private handlers: Handler[] = [];

  constructor() {
    this.root = join(this.dir, 'repo');
    this.jobsDir = join(this.dir, 'jobs');
    this.worktreeRoot = join(this.dir, 'worktrees');
    mkdirSync(this.jobsDir, { recursive: true });
    // The install a job worktree is provisioned from (the factory links it, never installs).
    mkdirSync(join(this.root, 'node_modules'), { recursive: true });
    mkdirSync(join(this.root, '.pi/factory'), { recursive: true });
    writeFileSync(
      join(this.root, '.pi/factory/project.json'),
      readFileSync(join(REPO_ROOT, '.pi/factory/project.json')),
    );
  }

  when(cmd: string, argsPrefix: string[], result: ExecResult | (() => ExecResult)): this {
    const prefix = argsPrefix.join(' ');
    this.handlers.push((seen, args) =>
      seen === cmd && args.join(' ').startsWith(prefix) ? (typeof result === 'function' ? result() : result) : null,
    );
    return this;
  }

  /** A well-behaved fake child: writes its report, then exits. */
  readonly deps = (): Deps => ({
    now: () => this.nowMs,
    exec: ((cmd, args, opts) => this.execSync(cmd, args, opts?.input, opts?.cwd)) as Exec,
    live: { startTime: (pid) => this.live.startTime(pid) },
    spawnStage: async (run) => {
      this.spawns.push(run);
      this.nowMs += this.stageDurationMs;
      if (['build', 'fix', 'revise', 'resolve'].includes(run.stage) && this.stageCommits) this.branchSha = 'bbbbbbb';
      this.afterSpawn?.(run);
      const report = this.reports[run.stage];
      if (report !== undefined) {
        const path = join(this.jobsDir, 'artifacts', String(run.item), `${run.stage}.md`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, report);
      }
      return { code: this.stageOutcome.code, timedOut: this.stageOutcome.timedOut, stdout: '', stderr: '' };
    },
    killGroup: (pid) => {
      this.killed.push(pid);
    },
    log: (msg) => {
      this.logs.push(msg);
    },
    page: (title, body) => {
      this.pages.push(`${title}\n${body}`);
    },
  });

  private execSync(cmd: string, args: string[], input?: string, cwd?: string): ExecResult {
    this.calls.push({ cmd, args, input, cwd });
    if (cmd === 'gh' && args.join(' ').startsWith('project item-list')) {
      if (this.boardFails) return { code: 1, stdout: '', stderr: 'HTTP 502' };
      return ok(JSON.stringify({ items: this.board.map(toRawItem) }));
    }
    if (cmd === 'git' && args.join(' ') === `rev-parse ${this.jobBranch}`) return ok(`${this.branchSha}\n`);
    if (cmd === 'git' && args.join(' ') === `rev-list --count ${BASE_REF}..${UPSTREAM_REF}`) {
      return ok(`${this.devBehind}\n`);
    }
    if (cmd === 'git' && args.join(' ') === 'status --porcelain') {
      const tree = this.worktrees.find((one) => one.path === cwd);
      return ok(tree ? (tree.dirty ? ' M file.ts\n' : '') : this.dirtyWorktree);
    }
    if (cmd === 'git' && args[0] === 'symbolic-ref') return ok(this.currentBranch ? `${this.currentBranch}\n` : '');
    if (cmd === 'git' && args[0] === 'for-each-ref') return ok(this.branches.map((b) => `${b}\n`).join(''));
    if (cmd === 'git' && args.join(' ') === 'worktree list --porcelain') {
      const primary = { path: this.root, branch: this.currentBranch || undefined, head: this.branchSha };
      const bare = this.bareClone ? `worktree ${this.bareClone}\nbare\n\n` : '';
      return ok(
        bare + [primary, ...this.worktrees]
          .map((tree) => {
            const head = `HEAD ${tree.head ?? this.branchSha}`;
            const ref = tree.branch ? `branch refs/heads/${tree.branch}` : 'detached';
            return `worktree ${tree.path}\n${head}\n${ref}\n\n`;
          })
          .join(''),
      );
    }
    // A branch containment probe (`merge-base --is-ancestor <branch|sha> origin/dev`).
    if (cmd === 'git' && args[0] === 'merge-base') {
      const subject = args[2] ?? '';
      return this.ancestors.has(subject) || this.contained.has(subject)
        ? ok('')
        : { code: 1, stdout: '', stderr: 'not an ancestor' };
    }
    if (cmd === 'gh' && args.join(' ').startsWith('pr list') && args.includes('merged')) {
      const heads = args.indexOf('--head');
      const only = heads === -1 ? null : args[heads + 1];
      if (!only && this.bulkTruncated) {
        const page = Array.from({ length: 1000 }, (_, i) => ({
          number: i + 1,
          headRefName: `bulk/${i}`,
          headRefOid: 'b',
        }));
        return ok(JSON.stringify(page));
      }
      const rows = this.mergedPrs
        .filter((pr) => (only ? pr.branch === only : true))
        .map((pr) => ({ number: pr.number, headRefName: pr.branch, headRefOid: pr.oid }));
      return ok(JSON.stringify(rows));
    }
    if (cmd === 'git' && args[0] === 'rev-parse' && args[1] === '--verify') {
      const name = (args[2] ?? '').replace(/\^\{commit\}$/, '');
      return ok(`${this.tips[name] ?? this.branchSha}\n`);
    }
    // `git branch -d` refuses anything not fully merged; `-D` forces it.
    if (cmd === 'git' && args[0] === 'branch' && (args[1] === '-d' || args[1] === '-D')) {
      const name = args[2] ?? '';
      if (args[1] === '-d' && !this.ancestors.has(name)) {
        return { code: 1, stdout: '', stderr: `error: the branch '${name}' is not fully merged` };
      }
      return ok('');
    }
    for (const handler of this.handlers) {
      const hit = handler(cmd, args);
      if (hit) return hit;
    }
    return ok('');
  }

  ctx(over: Partial<Ctx> = {}): Ctx {
    return {
      root: this.root,
      jobsDir: this.jobsDir,
      worktreeRoot: this.worktreeRoot,
      dryRun: false,
      deps: this.deps(),
      ...over,
    };
  }

  write(jobRecord: JobRecord): void {
    writeFileSync(join(this.jobsDir, `${jobRecord.item}.json`), JSON.stringify(jobRecord, null, 2));
  }

  read(itemNumber: number): JobRecord {
    return JSON.parse(readFileSync(join(this.jobsDir, `${itemNumber}.json`), 'utf8')) as JobRecord;
  }

  archived(itemNumber: number): JobRecord {
    return JSON.parse(readFileSync(join(this.jobsDir, 'archive', `${itemNumber}.json`), 'utf8')) as JobRecord;
  }

  has(itemNumber: number): boolean {
    return readdirSync(this.jobsDir).includes(`${itemNumber}.json`);
  }

  /** Command lines the fake exec saw, for asserting what the ledger asked gh and git to do. */
  called(cmd: string, prefix: string): boolean {
    return this.calls.some((call) => call.cmd === cmd && call.args.join(' ').startsWith(prefix));
  }
}

function ok(stdout = ''): ExecResult {
  return { code: 0, stdout, stderr: '' };
}

/** The item comment the drainer posted, so its wording is asserted rather than its existence. */
function commentBody(h: Harness, itemNumber: number): string {
  return (
    h.calls.find((call) => call.cmd === 'gh' && call.args.join(' ').startsWith(`issue comment ${itemNumber}`))
      ?.input ?? ''
  );
}

function toRawItem(entry: BoardItem): unknown {
  return {
    id: entry.itemId,
    status: entry.status,
    priority: entry.priority,
    labels: entry.labels,
    milestone: { title: entry.milestone },
    content: { number: entry.number, title: entry.title, url: entry.url },
  };
}

// ── The gate and the pick ─────────────────────────────────────────────────

describe('the gate', () => {
  it('admits Approved, and only the auto:* classes', () => {
    expect(isGated(item({ number: 1, status: 'Approved' }))).toBe(true);
    for (const label of AUTO_LABELS) {
      expect(isGated(item({ number: 1, status: 'Inbox', labels: [label] }))).toBe(true);
    }
    expect(isGated(item({ number: 1, status: 'Inbox' }))).toBe(false);
    expect(isGated(item({ number: 1, status: 'Triaged' }))).toBe(false);
    expect(isGated(item({ number: 1, status: 'Blocked', labels: ['auto:docs'] }))).toBe(false);
    expect(isGated(item({ number: 1, status: 'Done', labels: ['auto:docs'] }))).toBe(false);
  });

  it('picks by priority then oldest, and never Inbox or Blocked without a label', () => {
    const board = [
      item({ number: 90, status: 'Approved', priority: 'P2 - normal' }),
      item({ number: 12, status: 'Approved', priority: 'P1 - high' }),
      item({ number: 7, status: 'Approved', priority: 'P1 - high' }),
      item({ number: 5, status: 'Inbox' }),
      item({ number: 6, status: 'Blocked', labels: ['auto:tests'] }),
      item({ number: 8, status: 'Done' }),
    ];
    expect(pickCandidate(board, [])?.number).toBe(7);
  });

  it('skips an item that already has a job', () => {
    const board = [item({ number: 7, status: 'Approved', priority: 'P1 - high' }), item({ number: 9, status: 'Approved' })];
    expect(pickCandidate(board, [job({ item: 7 })])?.number).toBe(9);
  });

  it('runs an auto:* item ahead of nothing, at Inbox or Triaged', () => {
    const board = [item({ number: 3, status: 'Triaged', labels: ['auto:changelog'], priority: 'P3 - low' })];
    expect(pickCandidate(board, [])?.number).toBe(3);
  });

  it('refuses an epic whatever its Status or auto:* label, and names the hold', () => {
    expect(isGated(item({ number: 98, status: 'Approved', labels: [EPIC_LABEL] }))).toBe(false);
    expect(isGated(item({ number: 98, status: 'Triaged', labels: [EPIC_LABEL, 'auto:docs'] }))).toBe(false);
    expect(holdReason(item({ number: 98, status: 'Approved', labels: [EPIC_LABEL] }))?.reason).toBe('epic');
  });

  it('picks past an approved epic, and reports it rather than dropping it', () => {
    const board = [
      item({ number: 98, status: 'Approved', priority: 'P1 - high', labels: [EPIC_LABEL] }),
      item({ number: 34, status: 'Approved', priority: 'P2 - normal' }),
    ];
    expect(pickCandidate(board, [])?.number).toBe(34);
    expect(heldReport(board, []).map((held) => [held.item.number, held.reason])).toEqual([[98, 'epic']]);
    // A Triaged epic is unclaimed backlog, not work the gate is holding back.
    expect(heldReport([item({ number: 98, status: 'Triaged', labels: [EPIC_LABEL] })], [])).toEqual([]);
    // An adopted epic is reported the same way, so adoption never picks it up silently.
    expect(heldReport([item({ number: 98, status: 'In Progress', labels: [EPIC_LABEL] })], []).map((held) => held.reason)).toEqual([
      'epic',
    ]);
  });
});

// ── Readiness: owner holds, dependencies, the focus milestone ─────────────

const A = 'A. Release A closeout';
const B = 'B. v0.3.x polish';

function blockerMap(entries: [number, number[]][]): BlockersByItem {
  return new Map(
    entries.map(([item_, numbers]) => [
      item_,
      numbers.map((number) => ({ number, title: `Blocker ${number}`, repo: null })),
    ]),
  );
}

describe('the readiness gate', () => {
  it('records why an item cannot run, and null when it can', () => {
    expect(holdReason(item({ number: 1 }))).toBeNull();
    expect(holdReason(item({ number: 1, labels: [HELD_LABEL] }))?.reason).toBe('needs-decision');
    expect(holdReason(item({ number: 1 }), { blockers: blockerMap([[1, [119]]]) })).toMatchObject({
      reason: 'blocked-by',
      detail: 'waiting on #119',
    });
    expect(holdReason(item({ number: 1, milestone: B }), { focus: A })).toMatchObject({
      reason: 'out-of-focus',
      detail: B,
    });
  });

  it('holds an Approved item carrying needs-human-decision, whatever its priority', () => {
    const board = [
      item({ number: 97, status: 'Approved', priority: 'P1 - high', labels: [HELD_LABEL] }),
      item({ number: 98, status: 'Approved', priority: 'P3 - low' }),
    ];
    expect(pickCandidate(board, [])?.number).toBe(98);
    expect(heldReport(board, []).map((held) => [held.item.number, held.reason])).toEqual([[97, 'needs-decision']]);
  });

  it('holds an item whose dependency is still open, and releases it when it closes', () => {
    const board = [item({ number: 34, status: 'Approved' }), item({ number: 40, status: 'Approved' })];
    const blockers = blockerMap([[34, [119]]]);
    expect(pickCandidate(board, [], { blockers })?.number).toBe(40);
    expect(heldReport(board, [], { blockers }).map((held) => held.reason)).toEqual(['blocked-by']);
    expect(pickCandidate(board, [], { blockers: blockerMap([]) })?.number).toBe(34);
  });

  it('holds work outside the focus milestone, and names the milestone it is in', () => {
    const board = [
      item({ number: 34, status: 'Approved', milestone: B }),
      item({ number: 97, status: 'Approved', milestone: A }),
    ];
    const readiness = { focus: A };
    expect(pickCandidate(board, [], readiness)?.number).toBe(97);
    expect(heldReport(board, [], readiness).map((held) => held.detail)).toEqual([B]);
  });

  it('treats an item with no milestone as out of focus', () => {
    const board = [item({ number: 34, status: 'Approved', milestone: null })];
    expect(pickCandidate(board, [], { focus: A })).toBeNull();
    expect(heldReport(board, [], { focus: A })[0]?.detail).toBe('no milestone');
  });

  it('lists only work a human claimed to run, not the ungated backlog', () => {
    const board = [item({ number: 5, status: 'Inbox' }), item({ number: 6, status: 'Triaged' })];
    expect(heldReport(board, [], { focus: A })).toEqual([]);
  });

  it('reports an In Progress orphan the gate is holding back from adoption', () => {
    const board = [item({ number: 34, status: 'In Progress', labels: [HELD_LABEL], milestone: B })];
    expect(heldReport(board, [], { focus: A }).map((held) => [held.item.number, held.reason])).toEqual([
      [34, 'needs-decision'],
    ]);
  });

  it('leaves an item with a job record out of the report', () => {
    const board = [item({ number: 34, status: 'Approved', labels: [HELD_LABEL] })];
    expect(heldReport(board, [job({ item: 34 })])).toEqual([]);
  });
});

describe('the focus milestone', () => {
  it('takes the open milestone with the earliest due date', () => {
    expect(
      deriveFocus([
        { number: 2, title: 'C. POC+ arc', dueOn: '2026-11-30T00:00:00Z', state: 'open' },
        { number: 1, title: A, dueOn: '2026-09-30T00:00:00Z', state: 'open' },
        { number: 3, title: B, dueOn: '2026-10-31T00:00:00Z', state: 'open' },
      ]),
    ).toEqual({ milestone: A, dueOn: '2026-09-30T00:00:00Z' });
  });

  it('rolls to the next dated milestone when the sprint closes', () => {
    expect(
      deriveFocus([
        { number: 1, title: A, dueOn: '2026-09-30T00:00:00Z', state: 'closed' },
        { number: 3, title: B, dueOn: '2026-10-31T00:00:00Z', state: 'open' },
      ])?.milestone,
    ).toBe(B);
  });

  it('returns no focus when no open milestone is dated, so priority order decides', () => {
    expect(
      deriveFocus([
        { number: 1, title: A, dueOn: '2026-09-30T00:00:00Z', state: 'closed' },
        { number: 4, title: 'D. MVP', dueOn: null, state: 'open' },
      ]),
    ).toBeNull();
    const board = [item({ number: 34, status: 'Approved', milestone: 'D. MVP' })];
    expect(pickCandidate(board, [], { focus: null })?.number).toBe(34);
  });

  it('takes the focus and the milestone after it, and stops there', () => {
    const milestones = [
      { number: 1, title: A, dueOn: '2026-09-30T00:00:00Z', state: 'open' },
      { number: 2, title: 'C. POC+ arc', dueOn: '2026-11-30T00:00:00Z', state: 'open' },
      { number: 3, title: B, dueOn: '2026-10-31T00:00:00Z', state: 'open' },
      { number: 4, title: 'D. MVP', dueOn: null, state: 'open' },
      { number: 5, title: 'E. MVP+ / someday', dueOn: null, state: 'open' },
    ];
    expect(focusWindow(milestones, A)).toEqual([A, B]);
  });

  it('anchors on the focus the ledger is building, not on the head of the list', () => {
    const milestones = [
      { number: 1, title: A, dueOn: '2026-09-30T00:00:00Z', state: 'open' },
      { number: 3, title: B, dueOn: '2026-10-31T00:00:00Z', state: 'open' },
      { number: 2, title: 'C. POC+ arc', dueOn: '2026-11-30T00:00:00Z', state: 'open' },
    ];
    expect(focusWindow(milestones, B)).toEqual([B, 'C. POC+ arc']);
    // A focus that is no longer open (the owner closed it mid-cache) falls back to the head.
    expect(focusWindow(milestones, 'Z. gone')).toEqual([A, B]);
  });

  it('returns no window rather than every milestone when nothing is usable', () => {
    expect(focusWindow([], A)).toEqual([]);
    expect(
      focusWindow([{ number: 1, title: A, dueOn: '2026-09-30T00:00:00Z', state: 'closed' }], A),
    ).toEqual([]);
  });

  it('caches the derived focus, and reuses the cache inside its window', async () => {
    const h = new Harness();
    h.when(
      'gh',
      ['api', `repos/${readProjectConfig(h.root).repo}/milestones`],
      ok(JSON.stringify([{ number: 1, title: A, due_on: '2026-09-30T00:00:00Z', state: 'open' }])),
    );
    const config = readProjectConfig(h.root);
    expect(resolveFocus(h.ctx(), config)).toMatchObject({ focus: A, detail: 'derived, due 2026-09-30T00:00:00Z' });
    expect(readFocusCache(focusCachePath(h.ctx()))?.milestone).toBe(A);
    // Second call inside the window answers from disk, with no further gh call.
    const before = h.calls.filter((call) => call.cmd === 'gh' && call.args.join(' ').includes('milestones')).length;
    expect(resolveFocus(h.ctx(), config).focus).toBe(A);
    expect(h.calls.filter((call) => call.cmd === 'gh' && call.args.join(' ').includes('milestones')).length).toBe(before);
  });

  it('falls back to the stale cache, then to no filter, when gh cannot answer', async () => {
    const h = new Harness();
    const config = readProjectConfig(h.root);
    writeFileSync(
      focusCachePath(h.ctx()),
      JSON.stringify({ milestone: B, dueOn: '2026-10-31T00:00:00Z', derivedAt: '2026-09-01T00:00:00Z' }),
    );
    h.nowMs = Date.parse('2026-09-13T12:00:00Z');
    expect(resolveFocus(h.ctx(), config)).toMatchObject({ focus: B });
    rmSync(focusCachePath(h.ctx()));
    expect(resolveFocus(h.ctx(), config).focus).toBeNull();
    expect(h.logs.some((line) => line.includes('focus unresolved'))).toBe(true);
  });

  it('keeps the cached focus when the dependency lookup is what fails', async () => {
    const h = new Harness();
    const blockers = (await import('../../scripts/factory-jobs.js')).fetchOpenBlockers;
    h.when('gh', ['api', 'graphql'], { code: 1, stdout: '', stderr: 'not enabled' });
    expect(blockers(h.ctx(), readProjectConfig(h.root), [34]).size).toBe(0);
    expect(h.logs.some((line) => line.includes('dependency lookup failed'))).toBe(true);
  });
});

// ── Adoption ──────────────────────────────────────────────────────────────

describe('adoption', () => {
  const comments = (body: string) => [{ body }];

  it('takes over an orphan named in the factory claim comment', () => {
    expect(claimedBranch(comments('factory: claimed (branch feat/34-last-stand)'), 34, ['feat/34-last-stand'])).toBe(
      'feat/34-last-stand',
    );
    expect(
      claimedBranch(comments('factory: claimed (branch feat/34-last-stand)'), 34, ['origin/feat/34-last-stand']),
    ).toBe('feat/34-last-stand');
  });

  it('falls back to a branch carrying the item number', () => {
    expect(claimedBranch([], 34, ['dev', 'feat/34-last-stand-emojis'])).toBe('feat/34-last-stand-emojis');
    expect(claimedBranch([], 34, ['dev', 'feat/33-something'])).toBeNull();
  });

  it('enters at review when the branch has commits ahead of dev, else at build', () => {
    const orphans = [item({ number: 34, status: 'In Progress' })];
    const withCommits = findAdoptable(orphans, [], {
      branches: ['feat/34-last-stand'],
      commentsFor: () => comments('factory: claimed (branch feat/34-last-stand)'),
      hasCommits: () => true,
      headOf: () => '31eb9e3',
      log: () => {},
    });
    expect(withCommits).toMatchObject({ stage: 'review', commit: '31eb9e3', branch: 'feat/34-last-stand' });

    const withoutCommits = findAdoptable(orphans, [], {
      branches: ['feat/34-last-stand'],
      commentsFor: () => comments('factory: claimed (branch feat/34-last-stand)'),
      hasCommits: () => false,
      headOf: () => null,
      log: () => {},
    });
    expect(withoutCommits).toMatchObject({ stage: 'build', commit: null });
  });

  it('leaves an In Progress item with no claim and no branch for the sweeper', () => {
    const adopt = findAdoptable([item({ number: 40, status: 'In Progress' })], [], {
      branches: ['dev', 'main'],
      commentsFor: () => [],
      hasCommits: () => true,
      headOf: () => 'abc',
      log: () => {},
    });
    expect(adopt).toBeNull();
  });

  it('logs a claim comment naming a branch that no longer exists, and adopts nothing', () => {
    const logs: string[] = [];
    const adopt = findAdoptable([item({ number: 34, status: 'In Progress' })], [], {
      branches: ['dev', 'main'],
      commentsFor: () => comments('factory: claimed (branch feat/34-last-stand)'),
      hasCommits: () => true,
      headOf: () => 'abc',
      log: (msg) => logs.push(msg),
    });
    expect(adopt).toBeNull();
    expect(logs.join('\n')).toContain('#34');
    expect(logs.join('\n')).toContain('feat/34-last-stand');
  });

  it('never takes an item that already has a record', () => {
    const adopt = findAdoptable([item({ number: 34, status: 'In Progress' })], [job({ item: 34 })], {
      branches: ['feat/34-last-stand'],
      commentsFor: () => comments('factory: claimed (branch feat/34-last-stand)'),
      hasCommits: () => true,
      headOf: () => 'abc',
      log: () => {},
    });
    expect(adopt).toBeNull();
  });
});

// ── The state machine ─────────────────────────────────────────────────────

describe('the attempt budget', () => {
  it('caps an attempt at min(stage budget, what is left)', () => {
    expect(attemptTimeoutMs(job({ stage: 'build' }))).toBe(50 * MIN);
    expect(attemptTimeoutMs(job({ stage: 'review', spentMs: 91 * MIN }))).toBe(9 * MIN);
    expect(attemptTimeoutMs(job({ stage: 'fix', spentMs: 99 * MIN }))).toBe(MIN);
  });

  it('blocks rather than refunds when the cap is spent', () => {
    const spent = job({ stage: 'fix', spentMs: JOB_CAP_MS });
    expect(decide(spent, { startTime: () => null })).toMatchObject({ kind: 'block' });
  });

  it('blocks the third attempt at one stage', () => {
    expect(decide(job({ attempts: { build: 2 } }), { startTime: () => null })).toMatchObject({ kind: 'block' });
    expect(decide(job({ attempts: { build: 1 } }), { startTime: () => null })).toMatchObject({ kind: 'run' });
  });

  it('runs a ready stage, skips a blocked one and a waiting one', () => {
    const live: Liveness = { startTime: () => null };
    expect(decide(job(), live)).toMatchObject({ kind: 'run', timeoutMs: 50 * MIN });
    expect(decide(job({ stageState: 'blocked', pagedAt: '2026-09-11T11:00:00.000Z' }), live)).toMatchObject({
      kind: 'skip',
    });
    // Blocked with no page on record: the tick that blocked it died first, so page it again.
    expect(decide(job({ stageState: 'blocked' }), live)).toMatchObject({ kind: 'page' });
    expect(decide(job({ stage: 'reconcile', stageState: 'waiting' }), live)).toMatchObject({ kind: 'skip' });
  });
});

describe('liveness', () => {
  it('proves a claim only on a matching start time', () => {
    const claim: Claim = { pid: 50839, pidStart: '8123' };
    expect(probeClaim(claim, { startTime: () => '8123' })).toBe('live');
    expect(probeClaim(claim, { startTime: () => '9999' })).toBe('recycled');
    expect(probeClaim(claim, { startTime: () => null })).toBe('dead');
    expect(probeClaim({ pid: 1, pidStart: null }, { startTime: () => 'anything' })).toBe('recycled');
    expect(probeClaim(null, { startTime: () => '8123' })).toBe('none');
  });

  it('reaps a genuine orphan, and requeues one whose pid was recycled', () => {
    const live: Liveness = { startTime: (pid) => (pid === 11 ? 'aaa' : 'zzz') };
    const orphan = job({ stageState: 'running', stage: 'review', claim: { pid: 11, pidStart: 'aaa' }, stageStartedAt: '2026-09-11T11:40:00.000Z' });
    expect(decide(orphan, live)).toMatchObject({ kind: 'reap' });

    const recycled = job({ stageState: 'running', claim: { pid: 11, pidStart: 'bbb' }, stageStartedAt: '2026-09-11T11:40:00.000Z' });
    expect(decide(recycled, live)).toMatchObject({ kind: 'requeue' });
  });

  it('counts a drainer that died with its stage, and charges its elapsed time', async () => {
    const h = new Harness();
    h.write(job({ stageState: 'running', stage: 'build', claim: null, stageStartedAt: '2026-09-11T11:40:00.000Z' }));
    const outcome = await drainOnce(h.ctx());
    expect(outcome).toMatchObject({ action: 'requeued', item: 34 });
    const after = h.read(34);
    expect(after.attempts.build).toBe(1);
    expect(after.stageState).toBe('ready');
    expect(after.spentMs).toBe(20 * MIN);
    expect(after.history.at(-1)).toMatchObject({ result: 'failed', stage: 'build' });
    expect(h.killed).toEqual([]);
  });

  it('kills a genuine orphan as a group and counts the attempt', async () => {
    const h = new Harness();
    h.live = { startTime: (pid) => (pid === 4242 ? '8123' : null) };
    h.write(
      job({
        stageState: 'running',
        stage: 'build',
        claim: { pid: 4242, pidStart: '8123' },
        stageStartedAt: '2026-09-11T11:30:00.000Z',
      }),
    );
    const outcome = await drainOnce(h.ctx());
    expect(outcome).toMatchObject({ action: 'reaped' });
    expect(h.killed).toEqual([4242]);
    expect(h.read(34).attempts.build).toBe(1);
  });

  it('never kills a recycled pid, and still counts the attempt', async () => {
    const h = new Harness();
    h.live = { startTime: () => 'different' };
    h.write(
      job({
        stageState: 'running',
        claim: { pid: 4242, pidStart: '8123' },
        stageStartedAt: '2026-09-11T11:55:00.000Z',
      }),
    );
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'requeued' });
    expect(h.killed).toEqual([]);
    expect(h.read(34).attempts.build).toBe(1);
  });
});

// ── Locking ───────────────────────────────────────────────────────────────

describe('the drain lock', () => {
  it('makes a second drain exit on the lock rather than wait', async () => {
    const h = new Harness();
    writeFileSync(join(h.jobsDir, '.drain.lock'), `${JSON.stringify({ pid: 4242, pidStart: 'live' })}\n`);
    h.live = { startTime: (pid) => (pid === 4242 ? 'live' : null) };
    h.write(job());
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'locked' });
    expect(h.spawns).toEqual([]);
  });

  it('takes over a lock whose holder is gone', () => {
    const h = new Harness();
    writeFileSync(join(h.jobsDir, '.drain.lock'), `${JSON.stringify({ pid: 4242, pidStart: 'gone' })}\n`);
    const lock = acquireLock(h.ctx());
    expect(lock).not.toBeNull();
    lock?.release();
    expect(readdirSync(h.jobsDir)).not.toContain('.drain.lock');
  });

  it('fails a start soft when the lock is held, rather than waiting', async () => {
    const h = new Harness();
    writeFileSync(join(h.jobsDir, '.drain.lock'), `${JSON.stringify({ pid: 4242, pidStart: 'live' })}\n`);
    h.live = { startTime: (pid) => (pid === 4242 ? 'live' : null) };
    const { startPass } = await import('../../scripts/factory-jobs.js');
    expect(await startPass(h.ctx())).toMatchObject({ action: 'locked' });
  });
});

// ── Running the model stages ──────────────────────────────────────────────

describe('the model stages', () => {
  it('advances build to review, charges the time and records the artifact', async () => {
    const h = new Harness();
    h.write(job());
    const outcome = await drainOnce(h.ctx());
    expect(outcome).toMatchObject({ action: 'ran', detail: 'build ok' });
    const after = h.read(34);
    expect(after.stage).toBe('review');
    expect(after.stageState).toBe('ready');
    expect(after.spentMs).toBe(12 * MIN);
    expect(after.artifacts.build).toContain('artifacts/34/build.md');
    expect(after.attempts.build).toBeUndefined();
    expect(after.stageStartedAt).toBeUndefined();
    expect(h.spawns[0]).toMatchObject({ agent: 'delegate-executor', cwd: job().worktree });
    expect(h.branchSha).toBe('bbbbbbb');
    expect(h.spawns[0]?.timeoutMs).toBe(50 * MIN);
  });

  it('requeues a failed build silently, counting one attempt', async () => {
    const h = new Harness();
    h.write(job());
    h.stageOutcome = { code: 1, timedOut: false };
    h.stageDurationMs = 20 * MIN;
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'build failed' });
    const after = h.read(34);
    expect(after).toMatchObject({ stage: 'build', stageState: 'ready' });
    expect(after.attempts.build).toBe(1);
    expect(after.spentMs).toBe(20 * MIN);
    expect(h.pages).toEqual([]);
  });

  it('charges a timed-out attempt its whole budget', async () => {
    const h = new Harness();
    h.write(job({ stage: 'review', stageState: 'ready' }));
    h.stageOutcome = { code: null, timedOut: true };
    h.stageDurationMs = 20 * MIN;
    await drainOnce(h.ctx());
    const after = h.read(34);
    expect(after.attempts.review).toBe(1);
    expect(after.spentMs).toBe(20 * MIN);
    expect(after.history.at(-1)).toMatchObject({ result: 'timeout', exit: null });
  });

  it('fails a review that commits, not just one that edits', async () => {
    const h = new Harness();
    h.write(job({ stage: 'review' }));
    h.reports = { review: 'VERDICT: clean' };
    // The fake stage only moves the branch for build/fix, so move it by hand mid-review.
    h.afterSpawn = () => {
      h.branchSha = 'ccccccc';
    };
    await drainOnce(h.ctx());
    const after = h.read(34);
    expect(after.stage).toBe('review');
    expect(after.attempts.review).toBe(1);
    expect(h.logs.join('\n')).toContain('not read-only');
  });

  it('does not blame the reviewer for dirt the builder left behind', async () => {
    const h = new Harness();
    h.write(job({ stage: 'review' }));
    h.reports = { review: 'VERDICT: clean' };
    h.dirtyWorktree = '?? coverage/\n';
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran' });
    expect(h.read(34).stage).toBe('deliver');
    expect(h.logs.join('\n')).toContain('already dirty before the review');
  });

  it('says when a build leaves uncommitted files behind', async () => {
    const h = new Harness();
    h.write(job());
    h.afterSpawn = () => {
      h.dirtyWorktree = '?? coverage/\n';
    };
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran' });
    expect(h.read(34).stage).toBe('review');
    expect(h.logs.join('\n')).toContain('left uncommitted files behind');
  });

  it('fails a stage whose child reported nothing', async () => {
    const h = new Harness();
    h.write(job());
    h.reports = {};
    expect((await drainOnce(h.ctx()))?.detail).toBe('build failed');
    expect(h.read(34).attempts.build).toBe(1);
  });

  it('fails a build that committed nothing', async () => {
    const h = new Harness();
    h.stageCommits = false;
    h.write(job());
    await drainOnce(h.ctx());
    expect(h.read(34).attempts.build).toBe(1);
    expect(h.logs.join('\n')).toContain('committed nothing');
  });

  it('fails a review that left the worktree dirty, because read-only is code-enforced', async () => {
    const h = new Harness();
    h.write(job({ stage: 'review' }));
    h.reports = { review: 'VERDICT: clean' };
    h.afterSpawn = () => {
      h.dirtyWorktree = ' M src/engine/WorldEngine.ts\n';
    };
    await drainOnce(h.ctx());
    const after = h.read(34);
    expect(after.stage).toBe('review');
    expect(after.attempts.review).toBe(1);
    expect(h.logs.join('\n')).toContain('not read-only');
  });

  it('skips the fix stage when the review reports no findings', async () => {
    const h = new Harness();
    h.write(job({ stage: 'review' }));
    h.reports = { review: 'VERDICT: clean\n\nNothing to report.' };
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran' });
    const after = h.read(34);
    expect(after.stage).toBe('deliver');
    expect(after.history.map((entry) => `${entry.stage}:${entry.result}`)).toEqual(['review:ok', 'fix:skipped']);
    expect(h.spawns.map((run) => run.stage)).toEqual(['review']);
  });

  it('runs the fixer on the findings file when the review found something', async () => {
    const h = new Harness();
    h.write(job({ stage: 'review' }));
    h.reports = { review: 'VERDICT: findings\n\n- src/a.ts:1 does not compile' };
    await drainOnce(h.ctx());
    const after = h.read(34);
    expect(after.stage).toBe('fix');
    expect(after.artifacts.review).toContain('review.md');
  });

  it('accepts a fixer that reports nothing to change, without a commit', async () => {
    const h = new Harness();
    h.stageCommits = false;
    h.write(job({ stage: 'fix' }));
    h.reports = { fix: 'VERDICT: nochange\n\nAlready correct.' };
    await drainOnce(h.ctx());
    expect(h.read(34).stage).toBe('deliver');
  });

  it('points the fixer at the review findings file', async () => {
    const h = new Harness();
    h.write(job({ stage: 'fix' }));
    await drainOnce(h.ctx());
    expect(h.spawns[0]?.agent).toBe('delegate-fixer');
    expect(h.spawns[0]?.task).toContain(join(String(34), 'review.md'));
  });

  it('titles the review task with the verdict contract', async () => {
    const h = new Harness();
    h.write(job({ stage: 'review' }));
    await drainOnce(h.ctx());
    expect(h.spawns[0]?.task).toContain('VERDICT: clean');
    expect(h.spawns[0]?.task).toContain('read-only');
  });
});

// ── Blocking, paging, retrying ────────────────────────────────────────────

describe('the failure policy', () => {
  it('blocks and pages on the second failure, with the board and a comment', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'In Progress' })];
    h.write(job({ attempts: { build: 1 } }));
    h.stageOutcome = { code: 1, timedOut: false };
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'build failed' });
    expect(h.read(34).attempts.build).toBe(2);

    // The next tick is the one that reads the guard.
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'blocked' });
    const after = h.read(34);
    expect(after.stageState).toBe('blocked');
    expect(h.called('gh', 'project item-edit')).toBe(true);
    expect(h.called('gh', 'issue comment 34')).toBe(true);
    expect(h.pages).toHaveLength(1);
    expect(h.pages[0]).toContain('blocked');
  });

  it('blocks a spent job before another model stage, without running anything', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'In Progress' })];
    h.write(job({ stage: 'fix', spentMs: JOB_CAP_MS, attempts: {} }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'blocked' });
    expect(h.spawns).toEqual([]);
    expect(h.read(34).stageState).toBe('blocked');
  });

  it('still delivers a job that spent its whole budget getting through the model stages', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'In Progress' })];
    h.write(job({ stage: 'deliver', spentMs: JOB_CAP_MS, attempts: {} }));
    h.when('gh', ['pr', 'create'], ok('https://github.com/WernerVdM97/daily-pixel/pull/117\n'));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'deliver' });
    expect(h.read(34)).toMatchObject({ pr: 117, stage: 'reconcile' });
  });

  it('pages again when the block tick dies before the page goes out', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'In Progress' })];
    h.write(job({ stageState: 'blocked' }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'blocked' });
    expect(h.pages).toHaveLength(1);
    expect(h.read(34).pagedAt).toBeDefined();
    // Paged: a later tick leaves it alone.
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'idle' });
    expect(h.pages).toHaveLength(1);
  });

  it('retires a blocked job whose board item is Done, instead of blocking for ever', async () => {
    const h = new Harness();
    const worktree = join(h.worktreeRoot, 'feat-34-last-stand');
    mkdirSync(worktree, { recursive: true });
    h.board = [item({ number: 34, status: 'Done' })];
    h.write(job({ stage: 'reconcile', stageState: 'blocked', worktree, pagedAt: '2026-09-11T11:00:00.000Z' }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'finished', item: 34 });
    expect(h.has(34)).toBe(false);
    expect(h.archived(34).stageState).toBe('blocked');
    expect(h.called('git', 'worktree remove --force')).toBe(true);
    expect(h.logs.join('\n')).toContain('retired blocked #34');
  });

  it('leaves a blocked job alone while its item is still open, missing, or unreadable', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'Blocked' })];
    h.write(job({ stageState: 'blocked', pagedAt: '2026-09-11T11:00:00.000Z' }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'idle' });
    expect(h.has(34)).toBe(true);

    // An item that is not on the board at all is not a finished one.
    h.board = [item({ number: 40, status: 'Done' })];
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'idle' });
    expect(h.has(34)).toBe(true);

    h.boardFails = true;
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'idle' });
    expect(h.has(34)).toBe(true);
    expect(h.logs.join('\n')).toContain('board read failed');
  });

  it('spends one tick on a retirement and still runs the next job on the tick after', async () => {
    const h = new Harness();
    h.jobBranch = 'feat/40-next';
    h.board = [item({ number: 34, status: 'Done' }), item({ number: 40, status: 'In Progress' })];
    h.write(job({ item: 34, stageState: 'blocked', pagedAt: '2026-09-11T11:00:00.000Z' }));
    h.write(job({ item: 40, branch: 'feat/40-next', stage: 'build', startedAt: '2026-09-11T11:30:00.000Z' }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'finished', item: 34 });
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', item: 40, detail: 'build ok' });
  });

  it('keeps the page even when the board comment fails, and never claims it paged twice', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'In Progress' })];
    h.when('gh', ['issue comment'], { code: 1, stdout: '', stderr: 'HTTP 502' });
    h.write(job({ attempts: { build: 2 } }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'blocked' });
    expect(h.pages).toHaveLength(1);
    expect(h.read(34).pagedAt).toBeDefined();
    expect(h.logs.join('\n')).toContain('block comment failed');
  });

  it('retries a failed `done` instead of blocking an item that is already merged', async () => {
    const h = new Harness();
    h.when('gh', ['pr', 'view'], ok('{"state":"MERGED","mergedAt":"2026-09-11T13:00:00Z"}'));
    h.when('git', ['worktree remove'], { code: 1, stdout: '', stderr: 'locked' });
    h.board = [item({ number: 34, status: 'In Review' })];
    h.write(job({ stage: 'reconcile', pr: 117 }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'done failed' });
    expect(h.read(34)).toMatchObject({ stage: 'done', stageState: 'ready', attempts: { done: 1 } });
    // Two failures are a pattern, but blocking is for stages that still have work in them.
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran' });
    expect(h.read(34).stageState).toBe('ready');
    expect(h.pages).toEqual([]);
  });

  it('lets retry clear the block, zero the attempts and refresh the budget', () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'Blocked' })];
    h.write(job({ stage: 'fix', stageState: 'blocked', attempts: { build: 2, fix: 1 }, spentMs: JOB_CAP_MS }));
    const res = retryPass(h.ctx(), 34);
    expect(res.ok).toBe(true);
    const after = h.read(34);
    expect(after).toMatchObject({ stage: 'fix', stageState: 'ready', attempts: {}, spentMs: 0 });
    expect(after.history.at(-1)?.result).toBe('retried');
    expect(h.called('gh', 'issue comment 34')).toBe(true);
    // The one board write retry makes: Blocked back to In Progress.
    expect(h.calls.some((call) => call.cmd === 'gh' && call.args.includes('bfbe5d7d'))).toBe(true);
  });

  it('reports rather than waits when retry finds the drain lock held', () => {
    const h = new Harness();
    h.write(job({ stageState: 'blocked' }));
    writeFileSync(join(h.jobsDir, '.drain.lock'), `${JSON.stringify({ pid: 4242, pidStart: 'live' })}\n`);
    h.live = { startTime: (pid) => (pid === 4242 ? 'live' : null) };
    expect(retryPass(h.ctx(), 34).ok).toBe(false);
  });
});

// ── Escalator consults ──────────────────────────────────────────────

/** One logged consult, as the record holds it. */
function consult(over: Partial<ConsultRecord> = {}): ConsultRecord {
  return {
    at: '2026-09-11T11:00:00.000Z',
    stage: 'build',
    agent: 'delegate-executor',
    question: 'Which schema wins?',
    answer: 'The new one',
    action: 'kept both',
    ...over,
  };
}

describe('escalator consults', () => {
  it('logs the consult against the job, naming the stage, the agent, the question, the answer and the action', () => {
    const h = new Harness();
    h.write(job({ stage: 'build' }));
    const res = recordConsult(h.ctx(), 34, {
      question: 'Is the spec silence deliberate?',
      answer: 'Deliberate: the schema keeps both',
      action: 'kept both and said so in the report',
    });

    expect(res.ok).toBe(true);
    expect(res.remaining).toBe(MAX_CONSULTS - 1);
    const logged = h.read(34).consults!;
    expect(logged).toHaveLength(1);
    // The stage and the agent come off the job rather than the caller's memory of them.
    expect(logged[0]).toEqual({
      at: new Date(T0).toISOString(),
      stage: 'build',
      agent: 'delegate-executor',
      question: 'Is the spec silence deliberate?',
      answer: 'Deliberate: the schema keeps both',
      action: 'kept both and said so in the report',
    });
  });

  it('refuses the consult past the cap, and the refusal names the cap', () => {
    const h = new Harness();
    h.write(job());
    const ask = (n: number) => {
      h.nowMs += 1000;
      return recordConsult(h.ctx(), 34, { question: `question ${n}`, answer: 'gist', action: 'kept' });
    };

    expect(ask(1).ok).toBe(true);
    expect(ask(2).ok).toBe(true);
    const refused = ask(3);
    expect(refused.ok).toBe(false);
    expect(refused.remaining).toBe(0);
    expect(refused.detail).toContain(`cap ${MAX_CONSULTS} per job`);
    // Refused, not merely reported: nothing was written past the cap.
    expect(h.read(34).consults).toHaveLength(MAX_CONSULTS);
  });

  it('refuses a consult with no job, no question, or a stage it does not know', () => {
    const h = new Harness();
    expect(recordConsult(h.ctx(), 34, { question: 'q', answer: 'a', action: 'kept' }).ok).toBe(false);

    h.write(job());
    const noQuestion = recordConsult(h.ctx(), 34, { answer: 'a', action: 'kept' });
    expect(noQuestion.detail).toContain('--question');
    // Refused for its shape, not by the cap: the budget is untouched and still reported.
    expect(noQuestion.remaining).toBe(MAX_CONSULTS);
    // `in` would walk the prototype chain, so these keys would be logged as a stage.
    for (const stage of ['nope', 'constructor', '__proto__']) {
      expect(recordConsult(h.ctx(), 34, { stage, question: 'q', answer: 'a', action: 'kept' }).detail).toContain(
        'unknown stage',
      );
    }
    expect(h.read(34).consults).toBeUndefined();
  });

  it('logs nothing in a dry run, and says the consult would have been logged', () => {
    const h = new Harness();
    h.write(job());
    const before = readFileSync(join(h.jobsDir, '34.json'), 'utf8');
    const res = recordConsult(h.ctx({ dryRun: true }), 34, { question: 'q', answer: 'a', action: 'kept' });

    expect(res).toMatchObject({ ok: true, remaining: MAX_CONSULTS - 1 });
    expect(res.detail).toContain('[dry-run] would log');
    expect(readFileSync(join(h.jobsDir, '34.json'), 'utf8')).toBe(before);
  });

  it('keeps a consult logged mid-stage, so the drainer never writes its stale copy back over it', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'In Progress' })];
    h.write(job({ stage: 'build' }));
    // The stage's own child logs the consult while the drainer holds the record without it.
    h.afterSpawn = () => {
      expect(recordConsult(h.ctx(), 34, { question: 'q', answer: 'a', action: 'kept' }).ok).toBe(true);
    };

    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'build ok' });
    expect(h.read(34).consults).toHaveLength(1);
  });

  it('tells the stage how much of the consult budget is left, and how to log one', () => {
    const h = new Harness();
    const fresh = stageTask(h.ctx(), job({ stage: 'build' }), 'build', '/tmp/artifacts/34/build.md');
    expect(fresh).toContain(`Escalator consults left for this job: ${MAX_CONSULTS} of ${MAX_CONSULTS}`);
    expect(fresh).toContain('factory-jobs.ts consult 34 --question');
    expect(fresh).toContain('the ledger refuses one past the cap');

    const spent = job({ stage: 'review', consults: [consult(), consult({ at: '2026-09-11T11:05:00.000Z' })] });
    const review = stageTask(h.ctx(), spent, 'review', '/tmp/artifacts/34/review.md');
    expect(review).toContain(`Escalator consults left for this job: 0 of ${MAX_CONSULTS}`);
  });

  it('returns the consults with the attempts on retry, and the reset message says so', () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'Blocked' })];
    h.write(job({ stage: 'fix', stageState: 'blocked', attempts: { build: 2 }, consults: [consult()] }));

    const res = retryPass(h.ctx(), 34);
    expect(res.ok).toBe(true);
    expect(h.read(34).consults).toEqual([]);
    expect(res.detail).toContain('escalator consults');
    expect(commentBody(h, 34)).toContain('escalator consults reset');
  });

  it('reads the item and the flags apart, so a numeric flag value is never the item', () => {
    const opts = parseArgs(['consult', '34', '--question', 'why 2 schemas?', '--answer', 'one', '--action', 'kept']);
    expect(opts).toMatchObject({ command: 'consult', item: 34 });
    expect(opts.flags).toEqual({ question: 'why 2 schemas?', answer: 'one', action: 'kept' });
    expect(parseArgs(['consult', '--question', '2', '--answer', 'a', '--action', 'b']).item).toBeUndefined();
  });
});

// ── Delivery and the merge ────────────────────────────────────────────────

describe('deliver is code', () => {
  it('pushes the branch and opens a PR to dev with Closes', async () => {
    const h = new Harness();
    h.when('git', ['log', '--no-merges'], ok('- feat(#34): emoji labels\n- fix(#34): frame\n'));
    h.when('gh', ['pr', 'create'], ok('https://github.com/WernerVdM97/daily-pixel/pull/117\n'));
    const commands = deliverCommands(h.ctx(), job({ stage: 'deliver' }));
    expect(commands[0]).toMatchObject({ cmd: 'git', args: ['push', '--force-with-lease', '-u', 'origin', 'feat/34-last-stand'] });
    expect(commands[1]?.args).toEqual([
      'pr',
      'create',
      '--base',
      'dev',
      '--head',
      'feat/34-last-stand',
      '--title',
      'Last stand buttons/captions',
      '--body-file',
      '-',
    ]);
    expect(commands[1]?.input).toContain('Closes #34');
    expect(commands[1]?.input).toContain('- feat(#34): emoji labels');

    h.board = [item({ number: 34, status: 'In Progress' })];
    h.write(job({ stage: 'deliver' }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'deliver' });
    const after = h.read(34);
    expect(after.pr).toBe(117);
    expect(after.stage).toBe('reconcile');
    expect(after.lastPushAt).toBeDefined();
    expect(h.called('git', 'push --force-with-lease -u origin feat/34-last-stand')).toBe(true);
    expect(h.called('gh', 'project item-edit')).toBe(true);
    expect(h.logs.join('\n')).toContain('PR opened for review');
    expect(commentBody(h, 34)).toContain('factory: PR opened for review');
  });

  it('reuses the branch\'s open PR instead of creating a second one', async () => {
    const h = new Harness();
    h.when('gh', ['pr', 'list'], ok('[{"number":117,"url":"https://example.test/pull/117"}]'));
    h.board = [item({ number: 34, status: 'In Progress' })];
    h.write(job({ stage: 'deliver' }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'deliver' });
    expect(h.called('gh', 'pr create')).toBe(false);
    expect(h.read(34)).toMatchObject({ pr: 117, stage: 'reconcile' });
  });

  it('delivers even when the board write after the PR fails', async () => {
    const h = new Harness();
    h.when('gh', ['pr', 'create'], ok('https://github.com/WernerVdM97/daily-pixel/pull/117\n'));
    h.when('gh', ['issue comment'], { code: 1, stdout: '', stderr: 'HTTP 502' });
    h.board = [item({ number: 34, status: 'In Progress' })];
    h.write(job({ stage: 'deliver' }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'deliver' });
    expect(h.read(34)).toMatchObject({ pr: 117, stage: 'reconcile' });
    expect(h.logs.join('\n')).toContain('PR-link comment failed');
  });

  it('never composes the PR body from an agent report', () => {
    const h = new Harness();
    h.when('git', ['log', '--no-merges'], ok(''));
    const body = deliverCommands(h.ctx(), job({ stage: 'deliver' }))[1]?.input ?? '';
    expect(body).toContain('no agent ran this step');
    expect(body).toContain('(no commit subjects found)');
  });
});

describe('reconcile', () => {
  it('leaves the job waiting on an open PR, charged nothing', async () => {
    const h = new Harness();
    h.when('gh', ['pr', 'view'], ok('{"state":"OPEN","mergedAt":null}'));
    h.write(job({ stage: 'reconcile', pr: 117, spentMs: 91 * MIN }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'idle' });
    const after = h.read(34);
    expect(after.stageState).toBe('waiting');
    expect(after.spentMs).toBe(91 * MIN);
    expect(after.attempts).toEqual({});
    expect(after.waitingSince).toBeDefined();
  });

  it('survives many ticks without reaching the attempt or budget guards', async () => {
    const h = new Harness();
    h.when('gh', ['pr', 'view'], ok('{"state":"OPEN","mergedAt":null}'));
    h.write(job({ stage: 'reconcile', pr: 117, spentMs: 99 * MIN }));
    for (let tick = 0; tick < 6; tick += 1) {
      expect(await drainOnce(h.ctx())).toMatchObject({ action: 'idle' });
    }
    const after = h.read(34);
    expect(after).toMatchObject({ stageState: 'waiting', spentMs: 99 * MIN, attempts: {} });
    expect(after.history).toEqual([]);
    expect(h.called('gh', 'issue comment 34')).toBe(false);
  });

  it('does not let a waiting job starve a build that has work in it', async () => {
    const h = new Harness();
    h.when('gh', ['pr', 'view'], ok('{"state":"OPEN","mergedAt":null}'));
    h.write(
      job({
        item: 10,
        stage: 'reconcile',
        stageState: 'waiting',
        waitingSince: '2026-09-10T10:00:00.000Z',
        pr: 100,
        startedAt: '2026-09-10T10:00:00.000Z',
      }),
    );
    h.write(job({ item: 34, stage: 'build', startedAt: '2026-09-11T10:00:00.000Z' }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', item: 34, detail: 'build ok' });
    expect(h.read(10).stageState).toBe('waiting');
  });

  it('sets Done, closes the issue and archives the job on a merge', async () => {
    const h = new Harness();
    h.when('gh', ['pr', 'view'], ok('{"state":"MERGED","mergedAt":"2026-09-11T13:00:00Z"}'));
    h.board = [item({ number: 34, status: 'In Review' })];
    h.write(job({ stage: 'reconcile', pr: 117, spentMs: 60 * MIN }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'finished', item: 34 });
    expect(h.has(34)).toBe(false);
    const archived = h.archived(34);
    expect(archived.stage).toBe('done');
    expect(archived.pr).toBe(117);
    expect(h.called('gh', 'issue close 34')).toBe(true);
    expect(h.called('git', 'worktree remove --force')).toBe(true);
    expect(h.logs.join('\n')).toContain('branch feat/34-last-stand kept');
  });

  it('finishes a merged job in one tick on the waiting path too', async () => {
    const h = new Harness();
    h.when('gh', ['pr', 'view'], ok('{"state":"MERGED","mergedAt":"2026-09-11T13:00:00Z"}'));
    h.board = [item({ number: 34, status: 'In Review' })];
    h.write(
      job({ stage: 'reconcile', stageState: 'waiting', waitingSince: '2026-09-09T00:00:00.000Z', pr: 117 }),
    );
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'finished' });
    expect(h.has(34)).toBe(false);
    expect(h.archived(34).stage).toBe('done');
    expect(h.called('git', 'worktree remove --force')).toBe(true);
  });

  it('blocks a PR that was closed without merging', async () => {
    const h = new Harness();
    h.when('gh', ['pr', 'view'], ok('{"state":"CLOSED","mergedAt":null}'));
    h.board = [item({ number: 34, status: 'In Review' })];
    h.write(job({ stage: 'reconcile', stageState: 'waiting', pr: 117, waitingSince: '2026-09-01T00:00:00.000Z' }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'blocked' });
    expect(h.read(34).stageState).toBe('blocked');
    expect(h.pages[0]).toContain('closed without merging');
  });

  it('does not charge a failed check against a waiting job', async () => {
    const h = new Harness();
    h.when('gh', ['pr', 'view'], { code: 1, stdout: '', stderr: 'boom' });
    h.write(job({ stage: 'reconcile', stageState: 'waiting', pr: 117 }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'idle' });
    expect(h.read(34).attempts).toEqual({});
  });
});

// ── The revise cycle ──────────────────────────────────────────────────────

describe('the revise cycle', () => {
  const PR = 117;
  const WORKTREE = 'feat-34-last-stand';

  interface Fixture {
    /** The reviewing account, so a drive-by reviewer can stand in for the owner. */
    login?: string;
    /** The PR's `reviewDecision`: the cheap gate on fetching the reviews at all. */
    decision?: string | null;
    /** Reviews listed beside the change request, e.g. an owner approval. */
    extraReviews?: Record<string, unknown>[];
  }

  /** The owner has asked for changes on PR 117: one review, one inline comment, one reply. */
  function changeRequests(h: Harness, over: Fixture = {}): Harness {
    const repo = readProjectConfig(h.root).repo;
    const login = over.login ?? 'WernerVdM97';
    h.when(
      'gh',
      ['pr', 'view'],
      ok(
        JSON.stringify({
          state: 'OPEN',
          mergedAt: null,
          reviewDecision: over.decision === undefined ? 'CHANGES_REQUESTED' : over.decision,
        }),
      ),
    );
    h.when(
      'gh',
      ['api', `repos/${repo}/pulls/${PR}/reviews`],
      ok(
        JSON.stringify([
          {
            id: 9001,
            user: { login },
            state: 'CHANGES_REQUESTED',
            submitted_at: '2026-09-12T09:00:00Z',
            body: 'Please drop the emoji from the caption.',
          },
          ...(over.extraReviews ?? []),
        ]),
      ),
    );
    h.when(
      'gh',
      ['api', `repos/${repo}/pulls/${PR}/comments`],
      ok(
        JSON.stringify([
          {
            id: 41,
            review_id: 9001,
            user: { login },
            path: 'src/render/caption.ts',
            line: 42,
            body: 'This reads oddly.',
          },
        ]),
      ),
    );
    h.when(
      'gh',
      ['api', `repos/${repo}/issues/${PR}/comments`],
      ok(
        JSON.stringify([
          { id: 40, user: { login }, created_at: '2026-09-11T08:00:00Z', body: 'A note from before the push.' },
          { id: 42, user: { login }, created_at: '2026-09-12T09:05:00Z', body: 'And the frame is a column short.' },
        ]),
      ),
    );
    return h;
  }

  /** That PR in the state the ledger leaves it: open, reviewed, and waiting on the merge. */
  function reviewing(over: Partial<JobRecord> = {}, fixture: Fixture = {}): Harness {
    const h = changeRequests(new Harness(), fixture);
    const worktree = join(h.worktreeRoot, WORKTREE);
    mkdirSync(worktree, { recursive: true });
    h.when('git', ['rev-parse', 'origin/dev'], ok('d3f557b\n'));
    h.board = [item({ number: 34, status: 'In Review' })];
    h.write(
      job({
        stage: 'reconcile',
        stageState: 'waiting',
        waitingSince: '2026-09-11T13:00:00.000Z',
        pr: PR,
        worktree,
        lastPushAt: '2026-09-11T12:30:00.000Z',
        ...over,
      }),
    );
    return h;
  }

  it('enters revise on the owner\'s change requests, snapshotting them and merging dev in', async () => {
    const h = reviewing({ spentMs: 40 * MIN, attempts: { build: 1 } });
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', item: 34, detail: 'change requests \u2192 revise' });

    const after = h.read(34);
    expect(after.stage).toBe('revise');
    expect(after.stageState).toBe('ready');
    expect(after.revisions).toBe(1);
    expect(after.consumedReviews).toEqual([9001]);
    expect(after.spentMs).toBe(0);
    expect(after.attempts).toEqual({});
    expect(after.waitingSince).toBeUndefined();
    expect(after.history.at(-1)).toMatchObject({ stage: 'reconcile', result: 'retried', exit: null, spentMs: 0 });
    expect(h.called('git', 'merge --no-edit origin/dev')).toBe(true);
    // The whole PR is read, not its first GitHub page: the newest request is the one that matters.
    const repo = readProjectConfig(h.root).repo;
    expect(h.called('gh', `api repos/${repo}/pulls/${PR}/reviews?per_page=100`)).toBe(true);
    expect(h.called('gh', `api repos/${repo}/pulls/${PR}/comments?per_page=100`)).toBe(true);
    expect(h.called('gh', `api repos/${repo}/issues/${PR}/comments?per_page=100`)).toBe(true);

    const text = readFileSync(feedbackPath(h.ctx(), 34), 'utf8');
    expect(text).toContain('Change requests on PR #117');
    expect(text).toContain('#9001 by WernerVdM97, 2026-09-12T09:00:00Z');
    expect(text).toContain('Please drop the emoji from the caption.');
    expect(text).toContain('- src/render/caption.ts:42 \u2014 This reads oddly.');
    expect(text).toContain('And the frame is a column short.');
    // A comment from before the last push is history, not part of the request.
    expect(text).not.toContain('A note from before the push.');
    expect(text.trimEnd().endsWith('Address exactly these requests; anything else is out of scope.')).toBe(true);

    expect(commentBody(h, 34)).toContain('change requests on PR #117');
    expect(commentBody(h, 34)).toContain(`revise cycle 1 of ${MAX_REVISIONS}`);
    expect(commentBody(h, 34)).toContain('reviews 9001');
    // The status is the owner's review surface, so it stays where the deliver left it.
    expect(h.called('gh', 'project item-edit')).toBe(false);
  });

  it('does not re-trigger on a review it has already actioned', async () => {
    const h = reviewing();
    await drainOnce(h.ctx());
    // The cycle ran; the review is consumed and GitHub still reports the same decision.
    h.write({ ...h.read(34), stage: 'reconcile', stageState: 'waiting' });
    const before = h.calls.filter((call) => call.cmd === 'gh' && call.args.join(' ').startsWith('issue comment')).length;

    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'idle' });
    const after = h.read(34);
    expect(after).toMatchObject({ stage: 'reconcile', stageState: 'waiting', revisions: 1 });
    expect(h.calls.filter((call) => call.cmd === 'gh' && call.args.join(' ').startsWith('issue comment')).length).toBe(before);
  });

  it('ignores a change request from a login that is not the owner', async () => {
    const h = reviewing({}, {
      login: 'drive-by-reviewer',
      // A standing approval must not open a cycle while the decision is still changes-requested.
      extraReviews: [
        { id: 9002, user: { login: 'WernerVdM97' }, state: 'APPROVED', submitted_at: '2026-09-12T10:00:00Z', body: 'Looks good.' },
      ],
    });
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'idle' });
    const after = h.read(34);
    expect(after).toMatchObject({ stage: 'reconcile', stageState: 'waiting' });
    expect(after.revisions).toBeUndefined();
    expect(after.consumedReviews).toBeUndefined();
    expect(existsSync(feedbackPath(h.ctx(), 34))).toBe(false);
    expect(h.calls.some((call) => call.cmd === 'gh' && call.args.join(' ').startsWith('issue comment'))).toBe(false);
  });

  it('honours FACTORY_REVIEWER_LOGINS over the repo default', () => {
    expect(reviewerLogins({})).toEqual(['WernerVdM97']);
    expect(reviewerLogins({ FACTORY_REVIEWER_LOGINS: ' alice , bob ,' })).toEqual(['alice', 'bob']);
    expect(reviewerLogins({ FACTORY_REVIEWER_LOGINS: '   ' })).toEqual(['WernerVdM97']);
    expect(reviewerLogins({ FACTORY_REVIEWER_LOGINS: ',,' })).toEqual(['WernerVdM97']);
  });

  it('keeps a conversation comment made in the push\'s own second', async () => {
    const h = new Harness();
    const repo = readProjectConfig(h.root).repo;
    const worktree = join(h.worktreeRoot, WORKTREE);
    mkdirSync(worktree, { recursive: true });
    h.when('gh', ['pr', 'view'], ok('{"state":"OPEN","mergedAt":null,"reviewDecision":"CHANGES_REQUESTED"}'));
    h.when(
      'gh',
      ['api', `repos/${repo}/pulls/${PR}/reviews`],
      ok(
        JSON.stringify([
          { id: 9001, user: { login: 'WernerVdM97' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-09-12T09:00:00Z', body: 'Fix the caption.' },
        ]),
      ),
    );
    h.when('gh', ['api', `repos/${repo}/pulls/${PR}/comments`], ok('[]'));
    h.when(
      'gh',
      ['api', `repos/${repo}/issues/${PR}/comments`],
      ok(
        JSON.stringify([
          { id: 43, user: { login: 'WernerVdM97' }, created_at: '2026-09-11T12:30:00Z', body: 'Made in the push second.' },
          { id: 44, user: { login: 'WernerVdM97' }, created_at: '2026-09-11T12:29:58Z', body: 'Made two seconds earlier.' },
        ]),
      ),
    );
    h.board = [item({ number: 34, status: 'In Review' })];
    h.write(job({ stage: 'reconcile', stageState: 'waiting', pr: PR, worktree, lastPushAt: '2026-09-11T12:30:00.000Z' }));

    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', item: 34 });
    const text = readFileSync(feedbackPath(h.ctx(), 34), 'utf8');
    expect(text).toContain('Made in the push second.');
    expect(text).not.toContain('Made two seconds earlier.');
  });

  it('blocks rather than revising when the worktree has uncommitted changes', async () => {
    const h = reviewing();
    h.dirtyWorktree = '?? scratch.txt\n';
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'blocked' });
    const after = h.read(34);
    expect(after).toMatchObject({ stage: 'reconcile', stageState: 'blocked' });
    expect(after.consumedReviews).toBeUndefined();
    expect(h.pages[0]).toContain('uncommitted changes');
    expect(h.pages[0]).toContain('scratch.txt');
    expect(h.called('git', 'merge --no-edit')).toBe(false);
    expect(existsSync(feedbackPath(h.ctx(), 34))).toBe(false);
  });

  it('never publishes an absolute home path in an issue comment', async () => {
    // A home-rooted worktree is the case that publishes the account name. It is left absent so
    // the block fires on the reason that names the path.
    const home = homedir();
    const h = reviewing({ worktree: join(home, 'projects/worktrees/daily-pixel/feat-34-last-stand') });
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'blocked' });

    const body = commentBody(h, 34);
    expect(body).toContain('is gone');
    expect(body).toContain('~/projects/worktrees/daily-pixel/feat-34-last-stand');
    expect(body).not.toContain(home);
    // The page is the owner's own DM, so it keeps the path they can cd straight into.
    expect(h.pages[0]).toContain(home);
  });

  it('leaves a path that is not under home untouched', () => {
    expect(publicBody('/tmp/scratch/feat-34-x')).toBe('/tmp/scratch/feat-34-x');
  });

  it('resets the cycle count when the owner approves instead of requesting changes', async () => {
    const h = reviewing({ revisions: 1 }, { decision: 'APPROVED' });
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'idle' });
    expect(h.read(34)).toMatchObject({ stage: 'reconcile', stageState: 'waiting', revisions: 0 });
  });

  it('reads no review data on an ordinary waiting tick', async () => {
    const h = new Harness();
    h.when('gh', ['pr', 'view'], ok('{"state":"OPEN","mergedAt":null,"reviewDecision":null}'));
    h.write(job({ stage: 'reconcile', stageState: 'waiting', pr: PR }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'idle' });
    expect(h.called('gh', 'api ')).toBe(false);
  });

  it('blocks and pages once the cycles are exhausted, leaving the review unconsumed', async () => {
    const h = reviewing({ revisions: MAX_REVISIONS, consumedReviews: [1, 2, 3] });
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'blocked' });
    const after = h.read(34);
    expect(after).toMatchObject({ stage: 'reconcile', stageState: 'blocked', revisions: MAX_REVISIONS });
    expect(after.consumedReviews).toEqual([1, 2, 3]);
    expect(h.pages).toHaveLength(1);
    expect(h.pages[0]).toContain('revise cycles exhausted');
    expect(h.called('gh', 'project item-edit')).toBe(true);
  });

  it('enters resolve when dev will not merge into the branch, instead of blocking', async () => {
    const h = reviewing({ spentMs: 40 * MIN, attempts: { build: 1 } });
    h.when('git', ['merge', '--no-edit'], { code: 1, stdout: '', stderr: 'CONFLICT (content)' });
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', item: 34, detail: 'change requests \u2192 resolve' });

    const after = h.read(34);
    expect(after.stage).toBe('resolve');
    expect(after.stageState).toBe('ready');
    expect(after.revisions).toBe(1);
    expect(after.consumedReviews).toEqual([9001]);
    expect(after.spentMs).toBe(0);
    expect(after.attempts).toEqual({});
    expect(after.waitingSince).toBeUndefined();
    expect(after.history.at(-1)).toMatchObject({ stage: 'reconcile', result: 'retried', exit: null, spentMs: 0 });
    expect(h.called('git', 'merge --abort')).toBe(true);
    // The feedback file is the revise stage's input and is written on this path too.
    expect(readFileSync(feedbackPath(h.ctx(), 34), 'utf8')).toContain('Change requests on PR #117');
    expect(commentBody(h, 34)).toContain(`the branch conflicts with \`${UPSTREAM_REF}\`, so it enters at \`resolve\` first`);
    expect(h.pages).toEqual([]);
  });

  it('blocks when the failed merge left unmerged files behind, leaving the review unconsumed', async () => {
    const h = reviewing();
    h.when('git', ['merge', '--no-edit'], { code: 1, stdout: '', stderr: 'CONFLICT (content)' });
    h.when('git', ['merge', '--abort'], () => {
      h.dirtyWorktree = 'UU src/render/caption.ts\n';
      return { code: 1, stdout: '', stderr: 'error: could not abort' };
    });
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'blocked' });

    const after = h.read(34);
    expect(after).toMatchObject({ stage: 'reconcile', stageState: 'blocked' });
    expect(after.consumedReviews).toBeUndefined();
    expect(after.revisions).toBeUndefined();
    expect(h.pages[0]).toContain('unmerged files');
    expect(h.pages[0]).toContain('src/render/caption.ts');
    expect(h.logs.join('\n')).toContain('could not abort the failed merge');
    expect(existsSync(feedbackPath(h.ctx(), 34))).toBe(false);
  });

  it('blocks rather than revising when the worktree is gone', async () => {
    const h = reviewing();
    rmSync(join(h.worktreeRoot, WORKTREE), { recursive: true, force: true });
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'blocked' });
    expect(h.pages[0]).toContain('worktree');
    expect(h.called('git', 'merge --no-edit')).toBe(false);
  });

  it('keeps a waiting job alive when its own reconcile enters revise', async () => {
    const h = reviewing();
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', item: 34 });
    expect(h.has(34)).toBe(true);
    expect(h.called('git', 'worktree remove')).toBe(false);
    expect(h.called('gh', 'issue close')).toBe(false);
  });

  it('keeps a ready reconcile alive when it enters revise', async () => {
    const h = reviewing({ stageState: 'ready' });
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', item: 34, detail: 'change requests \u2192 revise' });
    expect(h.read(34).stage).toBe('revise');
    expect(h.has(34)).toBe(true);
    expect(h.called('git', 'worktree remove')).toBe(false);
  });

  it('keeps a ready reconcile alive when it enters resolve', async () => {
    const h = reviewing({ stageState: 'ready' });
    h.when('git', ['merge', '--no-edit'], { code: 1, stdout: '', stderr: 'CONFLICT' });
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', item: 34, detail: 'change requests \u2192 resolve' });
    expect(h.read(34).stage).toBe('resolve');
    expect(h.has(34)).toBe(true);
    expect(h.called('git', 'worktree remove')).toBe(false);
    expect(h.called('gh', 'issue close')).toBe(false);
  });

  it('runs the fixer on the feedback file, needing a commit unless it reports nochange', async () => {
    const h = new Harness();
    h.reports = { revise: 'VERDICT: ok' };
    h.write(job({ stage: 'revise', revisions: 1 }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'revise ok' });
    const after = h.read(34);
    expect(after.stage).toBe('deliver');
    expect(after.artifacts.revise).toContain(join('artifacts', '34', 'revise.md'));
    expect(h.spawns[0]).toMatchObject({ agent: 'delegate-fixer', stage: 'revise', timeoutMs: 30 * MIN });
    expect(h.spawns[0]?.task).toContain(join('artifacts', '34', 'feedback.md'));

    const stuck = new Harness();
    stuck.stageCommits = false;
    stuck.reports = { revise: 'VERDICT: ok' };
    stuck.write(job({ stage: 'revise', revisions: 1 }));
    await drainOnce(stuck.ctx());
    expect(stuck.read(34)).toMatchObject({ stage: 'revise', attempts: { revise: 1 } });
    expect(stuck.logs.join('\n')).toContain('committed nothing');

    const nothing = new Harness();
    nothing.stageCommits = false;
    nothing.reports = { revise: 'VERDICT: nochange' };
    nothing.write(job({ stage: 'revise', revisions: 1 }));
    await drainOnce(nothing.ctx());
    expect(nothing.read(34).stage).toBe('deliver');

    expect(nextStage('revise')).toBe('deliver');
    expect(attemptTimeoutMs(job({ stage: 'revise' }))).toBe(30 * MIN);
  });

  it('re-pushes an existing PR after a revise cycle instead of opening a second one', async () => {
    const h = new Harness();
    h.when('gh', ['pr', 'view'], ok('{"state":"OPEN"}'));
    h.when('gh', ['pr', 'list'], ok(`[{"number":${PR},"url":"https://example.test/pull/117"}]`));
    h.board = [item({ number: 34, status: 'In Review' })];
    h.write(job({ stage: 'deliver', revisions: 1, pr: PR }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'deliver' });

    const after = h.read(34);
    expect(after).toMatchObject({ pr: PR, stage: 'reconcile', revisions: 1 });
    expect(after.lastPushAt).toBeDefined();
    expect(h.called('git', 'push --force-with-lease -u origin feat/34-last-stand')).toBe(true);
    expect(h.called('gh', 'pr create')).toBe(false);
    expect(commentBody(h, 34)).toContain("factory: revised per the owner's change requests on PR #117");
    expect(commentBody(h, 34)).not.toContain('PR opened');
    expect(h.logs.join('\n')).not.toContain('PR opened for review');
  });

  it('does not push to or re-create a recorded PR that is no longer open', async () => {
    const h = new Harness();
    h.when('gh', ['pr', 'view'], ok('{"state":"MERGED"}'));
    h.board = [item({ number: 34, status: 'In Review' })];
    h.write(job({ stage: 'deliver', revisions: 1, pr: PR }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'deliver' });

    // `reconcile` reads the same state and finishes the job; deliver neither pushes nor comments.
    expect(h.read(34)).toMatchObject({ pr: PR, stage: 'reconcile' });
    expect(h.called('git', 'push')).toBe(false);
    expect(h.called('gh', 'pr create')).toBe(false);
    expect(h.called('gh', 'pr list')).toBe(false);
    expect(commentBody(h, 34)).toBe('');
    expect(h.logs.join('\n')).toContain('MERGED');
  });

  it('does not claim a revision when the revise stage reported nochange', async () => {
    const h = new Harness();
    h.when('gh', ['pr', 'view'], ok('{"state":"OPEN"}'));
    h.when('gh', ['pr', 'list'], ok(`[{"number":${PR},"url":"https://example.test/pull/117"}]`));
    h.board = [item({ number: 34, status: 'In Review' })];
    h.write(job({ stage: 'deliver', revisions: 1, pr: PR }));
    const report = join(h.jobsDir, 'artifacts', '34', 'revise.md');
    mkdirSync(dirname(report), { recursive: true });
    writeFileSync(report, 'VERDICT: nochange');

    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'deliver' });
    expect(h.read(34).stage).toBe('reconcile');
    expect(h.called('git', 'push --force-with-lease -u origin feat/34-last-stand')).toBe(true);
    expect(commentBody(h, 34)).toContain('need no code change');
    expect(commentBody(h, 34)).not.toContain('revised per');
    expect(h.logs.join('\n')).toContain('no code change');
  });

  it('clears the revise bookkeeping on an owner retry', () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'Blocked' })];
    h.write(job({ stage: 'reconcile', stageState: 'blocked', revisions: MAX_REVISIONS, consumedReviews: [9001] }));
    expect(retryPass(h.ctx(), 34).ok).toBe(true);
    expect(h.read(34)).toMatchObject({ revisions: 0, consumedReviews: [] });
  });
});

// ── The resolve stage ─────────────────────────────────────────────────────

describe('the resolve stage', () => {
  it('is revise\'s first half: ok plus a merge commit advances to revise', async () => {
    const h = new Harness();
    h.reports = { resolve: 'VERDICT: ok' };
    h.ancestors.add(UPSTREAM_REF);
    h.write(job({ stage: 'resolve', revisions: 1 }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'resolve ok' });
    expect(h.read(34).stage).toBe('revise');
    expect(h.spawns[0]).toMatchObject({ agent: 'delegate-fixer', stage: 'resolve', timeoutMs: 20 * MIN });

    expect(nextStage('resolve')).toBe('revise');
    expect(attemptTimeoutMs(job({ stage: 'resolve' }))).toBe(20 * MIN);
  });

  it('passes a second attempt whose merge is already in place, with nothing new to commit', async () => {
    const h = new Harness();
    h.stageCommits = false;
    h.reports = { resolve: 'VERDICT: ok' };
    h.ancestors.add(UPSTREAM_REF);
    h.write(job({ stage: 'resolve', revisions: 1, attempts: { resolve: 1 } }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'resolve ok' });
    expect(h.read(34)).toMatchObject({ stage: 'revise', attempts: { resolve: 1 } });
    expect(h.called('git', 'merge --abort')).toBe(false);
  });

  it('fails a resolve reporting unresolved, and blocks on the second one', async () => {
    const h = new Harness();
    h.reports = { resolve: 'VERDICT: unresolved\n\nTwo sides disagree on the frame ordering.' };
    h.write(job({ stage: 'resolve', revisions: 1 }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'resolve failed' });
    expect(h.read(34)).toMatchObject({ stage: 'resolve', stageState: 'ready', attempts: { resolve: 1 } });
    expect(h.pages).toEqual([]);
    // A failed attempt leaves no half-merge for the requeue to inherit.
    expect(h.called('git', 'merge --abort')).toBe(true);

    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'resolve failed' });
    expect(h.read(34).attempts.resolve).toBe(2);
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'blocked', detail: 'resolve failed twice' });
    expect(h.read(34).stageState).toBe('blocked');
    expect(h.pages).toHaveLength(1);
    expect(h.pages[0]).toContain('resolve failed twice');
  });

  it('fails a resolve that claims ok without the merge landing', async () => {
    const h = new Harness();
    h.stageCommits = false;
    h.reports = { resolve: 'VERDICT: ok' };
    h.write(job({ stage: 'resolve', revisions: 1 }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'resolve failed' });
    expect(h.read(34)).toMatchObject({ stage: 'resolve', attempts: { resolve: 1 } });
    expect(h.logs.join('\n')).toContain(`not contained in feat/34-last-stand`);
  });

  it('fails a resolve that moved the tip without containing dev', async () => {
    const h = new Harness();
    h.reports = { resolve: 'VERDICT: ok' };
    h.write(job({ stage: 'resolve', revisions: 1 }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'resolve failed' });
    expect(h.read(34)).toMatchObject({ stage: 'resolve', attempts: { resolve: 1 } });
    expect(h.logs.join('\n')).toContain(`resolve stage reported ok, but ${UPSTREAM_REF} is not contained`);
    expect(h.called('git', 'merge --abort')).toBe(true);
  });

  it('fails a resolve whose report carries no verdict at all', async () => {
    const h = new Harness();
    h.reports = { resolve: 'Resolved the caption conflict.' };
    h.write(job({ stage: 'resolve', revisions: 1 }));
    expect(await drainOnce(h.ctx())).toMatchObject({ action: 'ran', detail: 'resolve failed' });
    expect(h.read(34)).toMatchObject({ stage: 'resolve', attempts: { resolve: 1 } });
  });

  it('carries the both-intents rules in the task text', () => {
    const h = new Harness();
    const task = stageTask(h.ctx(), job({ stage: 'resolve', revisions: 1 }), 'resolve', '/tmp/artifacts/34/resolve.md');
    expect(task).toContain('git merge --no-edit origin/dev');
    expect(task).toContain('BOTH intents survive');
    expect(task).toContain('never delete a side wholesale');
    expect(task).toContain("keep `origin/dev`'s version");
    expect(task).toContain('keep both entries');
    expect(task).toContain('VERDICT: unresolved');
    expect(task).toContain('commit the merge on `feat/34-last-stand`');
    expect(task).toContain('full test suite and typecheck');
    expect(task).toContain('no new commit is required');
  });
});

// ── start ─────────────────────────────────────────────────────────────────

describe('start', () => {
  it('claims an approved item, cuts the worktree and leaves it at build', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'Approved', title: 'Last stand buttons' })];
    h.when('git', ['branch', '-a'], ok('dev\nmain\n'));
    const { startPass } = await import('../../scripts/factory-jobs.js');
    expect(await startPass(h.ctx())).toMatchObject({ action: 'started', item: 34, branch: 'feat/34-last-stand-buttons' });
    expect(h.called('git', 'worktree add -b feat/34-last-stand-buttons')).toBe(true);
    expect(h.called('gh', 'issue comment 34')).toBe(true);
    expect(h.calls.some((call) => call.cmd === 'gh' && call.args.includes('bfbe5d7d'))).toBe(true);
    expect(h.read(34)).toMatchObject({
      stage: 'build',
      stageState: 'ready',
      branch: 'feat/34-last-stand-buttons',
      baseRef: 'dev',
      spentMs: 0,
      attempts: {},
      pr: null,
    });
    // A fresh worktree has no node_modules, and every stage's contract needs one.
    expect(h.called('cp', '-al')).toBe(true);
  });

  it('leaves an install alone when the worktree already has one', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'Approved', title: 'Last stand buttons' })];
    h.when('git', ['branch', '-a'], ok('dev\nmain\n'));
    mkdirSync(join(h.worktreeRoot, 'feat-34-last-stand-buttons', 'node_modules'), { recursive: true });
    const { startPass } = await import('../../scripts/factory-jobs.js');
    await startPass(h.ctx());
    expect(h.called('cp', '-al')).toBe(false);
  });

  it('starts anyway when there is no install to link, and says so', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'Approved', title: 'Last stand buttons' })];
    h.when('git', ['branch', '-a'], ok('dev\nmain\n'));
    rmSync(join(h.root, 'node_modules'), { recursive: true, force: true });
    const { startPass } = await import('../../scripts/factory-jobs.js');
    expect(await startPass(h.ctx())).toMatchObject({ action: 'started', item: 34 });
    expect(h.called('cp', '-al')).toBe(false);
    expect(existsSync(join(h.worktreeRoot, 'feat-34-last-stand-buttons', 'node_modules'))).toBe(false);
  });

  it('adopts an orphan at review, merges the base ref in, and charges it nothing', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'In Progress' })];
    h.when('gh', ['issue view 34'], ok('{"comments":[{"author":{"login":"agent97eth"},"body":"factory: claimed (branch feat/34-last-stand)"}]}'));
    h.when('git', ['branch', '-a'], ok('dev\nfeat/34-last-stand\n'));
    h.when('git', ['rev-list', '--count'], ok('1\n'));
    h.when('git', ['rev-parse', '--short'], ok('31eb9e3\n'));
    h.when('git', ['rev-parse', 'origin/dev'], ok('d3f557b\n'));
    const { startPass } = await import('../../scripts/factory-jobs.js');
    expect(await startPass(h.ctx())).toMatchObject({ action: 'adopted', item: 34, branch: 'feat/34-last-stand' });
    const adopted = h.read(34);
    expect(adopted).toMatchObject({ stage: 'review', spentMs: 0, attempts: {} });
    expect(adopted.adoptedFrom).toEqual({ branch: 'feat/34-last-stand', commit: '31eb9e3', mergedDev: 'd3f557b' });
    expect(h.called('git', 'worktree add')).toBe(true);
    // Stages are discovered from the worktree, so the adopted tree has to be current.
    expect(h.called('git', 'merge --no-edit origin/dev')).toBe(true);
  });

  it('opens no job when the base ref will not merge into the orphan, and says so', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'In Progress' })];
    h.when('gh', ['issue view 34'], ok('{"comments":[{"author":{"login":"agent97eth"},"body":"factory: claimed (branch feat/34-last-stand)"}]}'));
    h.when('git', ['branch', '-a'], ok('dev\nfeat/34-last-stand\n'));
    h.when('git', ['rev-list', '--count'], ok('1\n'));
    h.when('git', ['rev-parse', '--short'], ok('31eb9e3\n'));
    h.when('git', ['merge --no-edit origin/dev'], { code: 1, stdout: '', stderr: 'CONFLICT' });
    const { startPass } = await import('../../scripts/factory-jobs.js');
    expect(await startPass(h.ctx())).toMatchObject({ action: 'conflict', item: 34 });
    expect(h.called('git', 'merge --abort')).toBe(true);
    expect(h.called('gh', 'issue comment 34')).toBe(true);
    expect(h.has(34)).toBe(false);
    // Nothing was claimed on the board either, so the item stays for the owner.
    expect(h.calls.some((call) => call.cmd === 'gh' && call.args.includes('bfbe5d7d'))).toBe(false);
  });

  it('starts other work when one orphan conflicts with the base ref', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'In Progress' }), item({ number: 40, status: 'Approved', title: 'Frames' })];
    h.when('gh', ['issue view 34'], ok('{"comments":[{"author":{"login":"agent97eth"},"body":"factory: claimed (branch feat/34-last-stand)"}]}'));
    h.when('git', ['branch', '-a'], ok('dev\nfeat/34-last-stand\n'));
    h.when('git', ['rev-list', '--count'], ok('1\n'));
    h.when('git', ['rev-parse', '--short'], ok('31eb9e3\n'));
    h.when('git', ['merge --no-edit origin/dev'], { code: 1, stdout: '', stderr: 'CONFLICT' });
    const { startPass } = await import('../../scripts/factory-jobs.js');
    expect(await startPass(h.ctx())).toMatchObject({ action: 'started', item: 40, branch: 'feat/40-frames' });
    expect(h.has(34)).toBe(false);
    expect(h.has(40)).toBe(true);
    expect(h.logs.join('\n')).toContain('does not merge cleanly into feat/34-last-stand');
  });

  it('reports a worktree it cannot create instead of throwing, and claims nothing', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'Approved' })];
    h.when('git', ['branch', '-a'], ok('dev\n'));
    h.when('git', ['worktree add'], { code: 1, stdout: '', stderr: "fatal: 'feat/34-last-stand-buttons' is already checked out" });
    const { startPass } = await import('../../scripts/factory-jobs.js');
    expect(await startPass(h.ctx())).toMatchObject({ action: 'stuck', item: 34 });
    expect(h.has(34)).toBe(false);
    expect(h.called('gh', 'issue comment')).toBe(false);
  });

  it('starts nothing when no item passes the gate', async () => {
    const h = new Harness();
    h.board = [item({ number: 5, status: 'Inbox' }), item({ number: 6, status: 'Triaged' })];
    h.when('git', ['branch', '-a'], ok('dev\n'));
    const { startPass } = await import('../../scripts/factory-jobs.js');
    expect(await startPass(h.ctx())).toMatchObject({ action: 'nothing' });
    expect(h.has(34)).toBe(false);
  });

  it('writes nothing at all in a dry run', async () => {
    const h = new Harness();
    h.board = [item({ number: 34, status: 'Approved' })];
    h.when('git', ['branch', '-a'], ok('dev\n'));
    const { startPass } = await import('../../scripts/factory-jobs.js');
    await startPass(h.ctx({ dryRun: true }));
    expect(h.called('git', 'worktree add')).toBe(false);
    expect(h.called('gh', 'issue comment')).toBe(false);
    expect(h.has(34)).toBe(false);
  });
});

// ── Housekeeping: a fresh base, no stale branches ─────────────────────────

describe('housekeeping', () => {
  it('fetches, fast-forwards the checked-out dev, and prunes merged branches', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.devBehind = 2;
    h.branches = ['dev', 'main', 'feat/merged', 'feat/34-last-stand'];
    h.mergedPrs = [{ branch: 'feat/merged', oid: h.branchSha, number: 5 }];
    const out = housekeeping(h.ctx());
    expect(h.called('git', 'fetch origin --prune')).toBe(true);
    expect(h.called('git', 'merge --ff-only origin/dev')).toBe(true);
    expect(out.devRef).toBe('advanced');
    expect(out.devRefBehind).toBe(2);
    expect(out.deleted).toContainEqual({
      branch: 'feat/merged',
      commit: 'aaaaaaa',
      reason: 'PR #5 merged at this exact commit',
    });
    expect(out.kept).toContainEqual({ branch: 'dev', commit: '', reason: 'protected' });
    expect(out.kept).toContainEqual({ branch: 'main', commit: '', reason: 'protected' });
    expect(out.kept).toContainEqual({ branch: 'feat/34-last-stand', commit: 'aaaaaaa', reason: 'not merged' });
  });

  it('does not report the folder of a bare clone as a worktree it kept', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.branches = ['dev'];
    h.bareClone = '/repo/daily-pixel';
    h.worktrees = [{ path: '/repo/worktrees/daily-pixel/detached', head: 'ccccccc' }];
    expect(housekeeping(h.ctx()).kept.map((entry) => entry.worktree).filter(Boolean)).toEqual([
      '/repo/worktrees/daily-pixel/detached',
    ]);
  });

  it('keeps a branch whose commits moved past what its merged PR saw', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.branches = ['dev', 'feat/34-last-stand'];
    h.mergedPrs = [{ branch: 'feat/34-last-stand', oid: 'aaaaaaa', number: 107 }];
    h.tips = { 'feat/34-last-stand': 'ccccccc' };
    const out = housekeeping(h.ctx());
    expect(out.deleted).toEqual([]);
    expect(h.called('git', 'branch')).toBe(false);
    expect(out.kept).toContainEqual({
      branch: 'feat/34-last-stand',
      commit: 'ccccccc',
      reason: "its tip differs from merged PR #107's head aaaaaaa",
    });
    expect(h.logs.join('\n')).toBe('');
  });

  it('tries the safe delete first, and forces it only with the tip proof', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.branches = ['dev', 'feat/squashed'];
    h.tips = { 'feat/squashed': 'bbbbbbb' };
    h.mergedPrs = [{ branch: 'feat/squashed', oid: 'bbbbbbb', number: 9 }];
    const out = housekeeping(h.ctx());
    expect(out.deleted).toEqual([
      { branch: 'feat/squashed', commit: 'bbbbbbb', reason: 'PR #9 merged at this exact commit' },
    ]);
    expect(h.called('git', 'branch -d feat/squashed')).toBe(true);
    expect(h.called('git', 'branch -D feat/squashed')).toBe(true);
    expect(h.logs.join('\n')).toContain('forcing');
  });

  it('asks gh about one branch when the bulk merged-PR page may be truncated', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.bulkTruncated = true;
    h.branches = ['dev', 'feat/squashed'];
    h.mergedPrs = [{ branch: 'feat/squashed', oid: h.branchSha, number: 9 }];
    const out = housekeeping(h.ctx());
    expect(out.deleted.map((entry) => entry.branch)).toEqual(['feat/squashed']);
    expect(h.calls.filter((call) => call.cmd === 'gh' && call.args.includes('--head')).length).toBe(1);
  });

  it('does not ask per branch when the bulk page came back whole', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.branches = ['dev', 'feat/unknown'];
    h.mergedPrs = [{ branch: 'someone/else', oid: h.branchSha, number: 9 }];
    expect(housekeeping(h.ctx()).deleted).toEqual([]);
    expect(h.calls.filter((call) => call.cmd === 'gh' && call.args.includes('--head')).length).toBe(0);
  });

  it('deletes a squashed branch, which is not an ancestor of dev', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.branches = ['dev', 'docs/squashed'];
    h.mergedPrs = [{ branch: 'docs/squashed', oid: h.branchSha, number: 108 }];
    h.ancestors = new Set();
    const out = housekeeping(h.ctx());
    expect(out.deleted.map((entry) => entry.branch)).toEqual(['docs/squashed']);
  });

  it('deletes a branch that is wholly contained in the tracked ref even with no PR', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.branches = ['dev', 'chore/merged-by-hand'];
    h.ancestors = new Set(['chore/merged-by-hand']);
    const out = housekeeping(h.ctx());
    expect(out.deleted).toEqual([
      { branch: 'chore/merged-by-hand', commit: 'aaaaaaa', reason: 'contained in origin/dev' },
    ]);
    // Ancestry is proof enough: no merged PR, no forcing.
    expect(h.called('git', 'branch -D')).toBe(false);
  });

  it('never deletes a branch a live job owns, or one a worktree it declines still holds', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.branches = ['dev', 'feat/34-last-stand', 'feat/in-a-worktree'];
    h.mergedPrs = [
      { branch: 'feat/34-last-stand', oid: h.branchSha, number: 1 },
      { branch: 'feat/in-a-worktree', oid: h.branchSha, number: 2 },
    ];
    h.worktrees = [{ path: join(h.worktreeRoot, 'in-a-worktree'), branch: 'feat/in-a-worktree', dirty: true }];
    h.write(job({ branch: 'feat/34-last-stand' }));
    const out = housekeeping(h.ctx());
    expect(out.deleted).toEqual([]);
    expect(out.kept).toContainEqual({ branch: 'feat/34-last-stand', commit: '', reason: 'a live job owns it' });
    expect(out.kept).toContainEqual({
      branch: 'feat/in-a-worktree',
      commit: '',
      reason: 'checked out in a worktree',
    });
  });

  it('removes a clean worktree, then its branch, in one pass', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.branches = ['dev', 'feat/34-last-stand'];
    h.mergedPrs = [{ branch: 'feat/34-last-stand', oid: h.branchSha, number: 5 }];
    h.worktrees = [{ path: join(h.worktreeRoot, 'feat-34-last-stand'), branch: 'feat/34-last-stand' }];
    const out = housekeeping(h.ctx());
    expect(out.deleted).toContainEqual({
      branch: 'feat/34-last-stand',
      commit: 'aaaaaaa',
      worktree: join(h.worktreeRoot, 'feat-34-last-stand'),
      reason: 'PR #5 merged at this exact commit',
    });
    expect(out.deleted).toContainEqual({
      branch: 'feat/34-last-stand',
      commit: 'aaaaaaa',
      reason: 'PR #5 merged at this exact commit',
    });
    expect(h.called('git', `worktree remove ${join(h.worktreeRoot, 'feat-34-last-stand')}`)).toBe(true);
    expect(h.called('git', 'branch -D feat/34-last-stand')).toBe(true);
    expect(out.kept).toEqual([{ branch: 'dev', commit: '', reason: 'protected' }]);
  });

  it('keeps a merged worktree outside its own folder, which may hold the only copy of an .env', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.branches = ['dev', 'feature/by-hand'];
    h.ancestors = new Set(['feature/by-hand']);
    // Its name starts like the folder's, so a prefix alone would take it for one inside.
    const worktree = `${h.worktreeRoot}-by-hand/feature`;
    h.worktrees = [{ path: worktree, branch: 'feature/by-hand' }];
    const out = housekeeping(h.ctx());
    expect(out.deleted).toEqual([]);
    expect(out.kept).toContainEqual({
      branch: 'feature/by-hand',
      commit: 'aaaaaaa',
      worktree,
      reason: "not in the factory's worktree folder",
    });
    expect(h.called('git', 'worktree remove')).toBe(false);
    expect(h.called('git', 'branch -d')).toBe(false);
  });

  it('keeps a worktree with uncommitted changes, and its branch with it', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.branches = ['dev', 'feat/dirty'];
    h.mergedPrs = [{ branch: 'feat/dirty', oid: h.branchSha, number: 6 }];
    h.worktrees = [{ path: join(h.worktreeRoot, 'feat-dirty'), branch: 'feat/dirty', dirty: true }];
    const out = housekeeping(h.ctx());
    expect(out.deleted).toEqual([]);
    expect(out.kept).toContainEqual({
      branch: 'feat/dirty',
      commit: 'aaaaaaa',
      worktree: join(h.worktreeRoot, 'feat-dirty'),
      reason: 'uncommitted changes in its worktree',
    });
    expect(out.kept).toContainEqual({ branch: 'feat/dirty', commit: '', reason: 'checked out in a worktree' });
    expect(h.called('git', 'branch -D')).toBe(false);
  });

  it('keeps a worktree a live job record names', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.branches = ['dev', 'feat/34-last-stand'];
    h.mergedPrs = [{ branch: 'feat/34-last-stand', oid: h.branchSha, number: 7 }];
    h.worktrees = [{ path: join(h.worktreeRoot, 'feat-34-last-stand'), branch: 'feat/34-last-stand' }];
    const worktree = join(h.worktreeRoot, 'feat-34-last-stand');
    h.write(job({ branch: 'feat/34-last-stand', worktree }));
    const out = housekeeping(h.ctx());
    expect(out.deleted).toEqual([]);
    expect(out.kept).toContainEqual({
      branch: 'feat/34-last-stand',
      commit: 'aaaaaaa',
      worktree,
      reason: 'a live job owns it',
    });
    expect(h.called('git', 'worktree remove')).toBe(false);
  });

  it('keeps a worktree a live job record names, matching the path git reports through a symlink', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.branches = ['dev'];
    const real = join(h.dir, 'real/feat-34-last-stand');
    mkdirSync(real, { recursive: true });
    symlinkSync(join(h.dir, 'real'), join(h.dir, 'link'));
    // Detached, and contained: only the path the job record names can save this tree.
    h.worktrees = [{ path: real, head: 'ddddddd' }];
    h.contained = new Set(['ddddddd']);
    h.write(job({ branch: 'feat/34-last-stand', worktree: join(h.dir, 'link/feat-34-last-stand') }));
    const out = housekeeping(h.ctx());
    expect(out.deleted).toEqual([]);
    expect(out.kept).toContainEqual({
      branch: '(detached)',
      commit: 'ddddddd',
      worktree: real,
      reason: 'a live job owns it',
    });
    expect(h.called('git', 'worktree remove')).toBe(false);
  });

  it('keeps a worktree that holds a protected branch', () => {
    const h = new Harness();
    h.currentBranch = 'feat/34-last-stand';
    h.branches = ['dev', 'main', 'feat/34-last-stand'];
    h.worktrees = [{ path: join(h.dir, 'dev-hold'), branch: 'dev' }];
    const out = housekeeping(h.ctx());
    expect(out.deleted).toEqual([]);
    expect(out.kept).toContainEqual({
      branch: 'dev',
      commit: 'aaaaaaa',
      worktree: join(h.dir, 'dev-hold'),
      reason: 'protected',
    });
    expect(h.called('git', 'worktree remove')).toBe(false);
  });

  it('never removes the checkout running the pass, even through a symlinked project dir', () => {
    const h = new Harness();
    symlinkSync(h.root, join(h.dir, 'repo-link'));
    // Detached at a commit already in origin/dev, so nothing but the root path can save it.
    h.currentBranch = '';
    h.branches = ['dev'];
    h.contained = new Set([h.branchSha]);
    const out = housekeeping(h.ctx({ root: join(h.dir, 'repo-link') }));
    expect(out.deleted).toEqual([]);
    expect(h.called('git', 'worktree remove')).toBe(false);
  });

  it('removes a detached worktree contained in origin/dev, and keeps one that is not', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.worktrees = [
      { path: join(h.worktreeRoot, 'merged-detached'), head: 'ddddddd' },
      { path: join(h.worktreeRoot, 'stray-detached'), head: 'eeeeeee' },
    ];
    h.contained = new Set(['ddddddd']);
    const out = housekeeping(h.ctx());
    expect(out.deleted).toEqual([
      {
        branch: '(detached)',
        commit: 'ddddddd',
        worktree: join(h.worktreeRoot, 'merged-detached'),
        reason: 'detached and contained in origin/dev',
      },
    ]);
    expect(out.kept).toContainEqual({
      branch: '(detached)',
      commit: 'eeeeeee',
      worktree: join(h.worktreeRoot, 'stray-detached'),
      reason: 'detached at eeeeeee, which is not in origin/dev',
    });
    expect(h.called('git', `worktree remove ${join(h.worktreeRoot, 'merged-detached')}`)).toBe(true);
    expect(h.called('git', `worktree remove ${join(h.worktreeRoot, 'stray-detached')}`)).toBe(false);
  });

  it('reports a worktree it could not remove instead of losing it', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.worktrees = [{ path: join(h.worktreeRoot, 'locked'), head: 'ddddddd' }];
    h.contained = new Set(['ddddddd']);
    h.when('git', ['worktree', 'remove'], { code: 1, stdout: '', stderr: "fatal: join(h.worktreeRoot, 'locked') is locked" });
    const out = housekeeping(h.ctx());
    expect(out.deleted).toEqual([]);
    expect(out.kept).toContainEqual({
      branch: '(detached)',
      commit: 'ddddddd',
      worktree: join(h.worktreeRoot, 'locked'),
      reason: "worktree remove failed: fatal: join(h.worktreeRoot, 'locked') is locked",
    });
  });

  it('leaves dev alone rather than moving it under a dirty checkout', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.devBehind = 1;
    h.dirtyWorktree = ' M src/a.ts\n';
    const out = housekeeping(h.ctx());
    expect(out.devRef).toBe('behind-but-unsafe');
    expect(h.called('git', 'merge --ff-only')).toBe(false);
    expect(h.logs.join('\n')).toContain('dirty');
  });

  it('moves the local dev ref without touching the tree when dev is not checked out', () => {
    const h = new Harness();
    h.currentBranch = 'feat/elsewhere';
    h.devBehind = 3;
    const out = housekeeping(h.ctx());
    expect(out.devRef).toBe('advanced');
    expect(h.called('git', 'fetch origin dev:dev')).toBe(true);
    expect(h.called('git', 'merge --ff-only')).toBe(false);
  });

  it('reports a base ref it cannot fast-forward instead of forcing it', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.devBehind = 4;
    h.when('git', ['merge', '--ff-only'], { code: 1, stdout: '', stderr: 'not possible to fast-forward' });
    expect(housekeeping(h.ctx()).devRef).toBe('behind-but-unsafe');
  });

  it('prunes nothing when the fetch fails, rather than acting on stale refs', () => {
    const h = new Harness();
    h.branches = ['dev', 'feat/merged'];
    h.mergedPrs = [{ branch: 'feat/merged', oid: h.branchSha, number: 5 }];
    h.when('git', ['fetch', 'origin', '--prune'], { code: 1, stdout: '', stderr: 'no network' });
    const out = housekeeping(h.ctx());
    expect(out.fetched).toBe(false);
    expect(out.deleted).toEqual([]);
    expect(h.called('git', 'branch -D')).toBe(false);
    expect(h.called('gh', 'pr list')).toBe(false);
  });

  it('moves no ref and deletes no branch in a dry run', () => {
    const h = new Harness();
    h.currentBranch = 'dev';
    h.devBehind = 1;
    h.branches = ['dev', 'feat/merged'];
    h.mergedPrs = [{ branch: 'feat/merged', oid: h.branchSha, number: 5 }];
    h.worktrees = [{ path: join(h.worktreeRoot, 'feat-merged'), branch: 'feat/merged' }];
    const out = housekeeping(h.ctx({ dryRun: true }));
    expect(h.called('git', 'fetch')).toBe(false);
    expect(h.called('git', 'merge --ff-only')).toBe(false);
    expect(h.called('git', 'branch -D')).toBe(false);
    expect(h.called('git', 'worktree remove')).toBe(false);
    // Reported as if it had run, so the operator can see what the tick would do.
    expect(out).toMatchObject({
      fetched: true,
      devRef: 'behind-but-unsafe',
      deleted: [
        {
          branch: 'feat/merged',
          commit: 'aaaaaaa',
          worktree: join(h.worktreeRoot, 'feat-merged'),
          reason: 'PR #5 merged at this exact commit',
        },
        { branch: 'feat/merged', commit: 'aaaaaaa', reason: 'PR #5 merged at this exact commit' },
      ],
    });
  });
});

// ── Read-only commands, dry run, plumbing ─────────────────────────────────

describe('the ledger read-outs', () => {
  it('lists live jobs and reports orphans and long waits', () => {
    const h = new Harness();
    h.write(job({ item: 34, stage: 'reconcile', stageState: 'waiting', pr: 117, waitingSince: '2026-09-01T00:00:00.000Z' }));
    h.write(job({ item: 40, stageState: 'running', claim: { pid: 4242, pidStart: 'gone' } }));
    const list = listJobs(h.ctx());
    expect(list).toContain('#34');
    expect(list).toContain('#40');
    const stale = staleReport(h.ctx());
    expect(stale).toContain('#40');
    expect(stale).toContain('#34');
    expect(stale).toContain('has been open 11 days');
  });

  it('ignores an unreadable record instead of crashing the tick', () => {
    const h = new Harness();
    writeFileSync(join(h.jobsDir, '99.json'), '{ not json');
    expect(loadJobs(h.jobsDir)).toEqual([]);
  });

  it('parses a verdict line, and defaults to findings when there is none', () => {
    expect(parseVerdict('VERDICT: clean\n\nnothing')).toBe('clean');
    expect(parseVerdict('**VERDICT: findings**')).toBe('findings');
    expect(parseVerdict('VERDICT: ok')).toBe('ok');
    expect(parseVerdict('VERDICT: nochange')).toBe('nochange');
    expect(parseVerdict('VERDICT: unresolved')).toBe('unresolved');
    expect(parseVerdict('I found three things')).toBe('findings');
  });

  it('names the branch and the worktree the way the repo does', () => {
    expect(branchFor(34, 'Last stand buttons/captions: emojis + combat scene frame')).toBe(
      'feat/34-last-stand-buttons-captions-emojis-combat-scene',
    );
    expect(worktreePathFor('/repo/worktrees/daily-pixel', 'feat/34-x')).toBe(
      '/repo/worktrees/daily-pixel/feat-34-x',
    );
  });

  it('resolves the canonical checkout, never a linked worktree of it', () => {
    const exec = (() => ok('/repo/daily-pixel/.git\n')) as Exec;
    expect(resolveRepoRoot({ env: {}, exec })).toBe('/repo/daily-pixel');
    expect(resolveRepoRoot({ env: { FACTORY_PROJECT_DIR: '/tmp/scratch' }, exec })).toBe('/tmp/scratch');
  });

  describe('in a bare clone, whose main checkout is base/', () => {
    const dirs: string[] = [];
    afterEach(() => {
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    /** A clone folder. Only a plain one has an index of its own, and either can hold a linked checkout in `base/`. */
    const clone = (name: string, shape: 'bare' | 'plain', base?: 'checkout' | 'folder'): string => {
      const dir = mkdtempSync(join(tmpdir(), 'factory-layout-'));
      dirs.push(dir);
      const root = join(dir, name);
      mkdirSync(join(root, '.git'), { recursive: true });
      if (shape === 'plain') writeFileSync(join(root, '.git/index'), '');
      if (base) mkdirSync(join(root, 'base'));
      if (base === 'checkout') writeFileSync(join(root, 'base/.git'), 'gitdir: ../.git/worktrees/base\n');
      return root;
    };
    const rootOf = (root: string): string =>
      resolveRepoRoot({ env: {}, exec: (() => ok(`${root}/.git\n`)) as Exec });

    it('resolves base/, and only when the clone is bare and base/ is a checkout', () => {
      const bare = clone('daily-pixel', 'bare', 'checkout');
      expect(rootOf(bare)).toBe(join(bare, 'base'));
      for (const root of [clone('daily-pixel', 'plain', 'checkout'), clone('daily-pixel', 'bare', 'folder')]) {
        expect(rootOf(root)).toBe(root);
      }
    });

    it('keeps the job worktrees under the name of the repo', () => {
      const trees = (name: string): string => join(homedir(), 'projects/worktrees', name);
      expect(worktreeRootFor(join(clone('daily-pixel', 'bare', 'checkout'), 'base'), {})).toBe(trees('daily-pixel'));
      expect(worktreeRootFor(clone('daily-pixel', 'plain'), {})).toBe(trees('daily-pixel'));
      expect(worktreeRootFor(clone('base', 'plain'), {})).toBe(trees('base'));
      expect(worktreeRootFor(join(clone('other-project', 'plain', 'checkout'), 'base'), {})).toBe(trees('base'));
      expect(worktreeRootFor('/x/base', { FACTORY_WORKTREE_DIR: '/tmp/trees' })).toBe('/tmp/trees');
    });
  });

  it('decides a dry run without spawning or writing', async () => {
    const h = new Harness();
    h.write(job());
    const before = readFileSync(join(h.jobsDir, '34.json'), 'utf8');
    const ctx = h.ctx({ dryRun: true });
    expect(await drainOnce(ctx)).toMatchObject({ action: 'ran', detail: 'dry-run: build' });
    expect(h.spawns).toEqual([]);
    expect(readFileSync(join(h.jobsDir, '34.json'), 'utf8')).toBe(before);
    expect(h.logs.join('\n')).toContain('would spawn delegate-executor');
  });

  it('never kills a process or removes a worktree in a dry run', async () => {
    const h = new Harness();
    h.live = { startTime: (pid) => (pid === 4242 ? 'x' : null) };
    h.write(
      job({
        stageState: 'running',
        claim: { pid: 4242, pidStart: 'x' },
        stageStartedAt: '2026-09-11T11:30:00.000Z',
      }),
    );
    expect(await drainOnce(h.ctx({ dryRun: true }))).toMatchObject({ action: 'reaped' });
    expect(h.killed).toEqual([]);
    expect(h.read(34).stageState).toBe('running');

    const merged = new Harness();
    merged.when('gh', ['pr', 'view'], ok('{"state":"MERGED","mergedAt":"2026-09-11T13:00:00Z"}'));
    merged.board = [item({ number: 34, status: 'In Review' })];
    merged.write(job({ stage: 'reconcile', pr: 117 }));
    expect(await drainOnce(merged.ctx({ dryRun: true }))).toMatchObject({ action: 'finished' });
    expect(merged.called('git', 'worktree remove')).toBe(false);
    expect(merged.has(34)).toBe(true);

    const retired = new Harness();
    retired.board = [item({ number: 34, status: 'Done' })];
    retired.write(job({ stageState: 'blocked', pagedAt: '2026-09-11T11:00:00.000Z' }));
    expect(await drainOnce(retired.ctx({ dryRun: true }))).toMatchObject({ action: 'finished' });
    expect(retired.called('git', 'worktree remove')).toBe(false);
    expect(retired.has(34)).toBe(true);
  });
});

// ── The start path under readiness ────────────────────────────────────────

describe('start under the readiness gate', () => {
  const MILESTONES = JSON.stringify([
    { number: 1, title: 'A. Release A closeout', due_on: '2026-09-30T00:00:00Z', state: 'open' },
    { number: 3, title: 'B. v0.3.x polish', due_on: '2026-10-31T00:00:00Z', state: 'open' },
    { number: 4, title: 'D. MVP', due_on: null, state: 'open' },
  ]);

  function milestones(h: Harness): Harness {
    return h.when('gh', ['api', `repos/${readProjectConfig(h.root).repo}/milestones`], ok(MILESTONES));
  }

  function blockedBy(h: Harness, entries: { item: number; blockers: { number: number; state: string }[] }[]): Harness {
    const repository = Object.fromEntries(
      entries.map((entry) => [
        `i${entry.item}`,
        {
          blockedBy: {
            nodes: entry.blockers.map((blocker) => ({
              number: blocker.number,
              title: `#${blocker.number}`,
              state: blocker.state,
              repository: { nameWithOwner: 'WernerVdM97/daily-pixel' },
            })),
          },
        },
      ]),
    );
    return h.when('gh', ['api', 'graphql'], ok(JSON.stringify({ data: { repository } })));
  }

  it('picks the in-focus item over a lower-numbered one two milestones out', async () => {
    const h = milestones(new Harness());
    h.board = [
      item({ number: 34, status: 'Approved', milestone: 'B. v0.3.x polish', title: 'Last stand buttons' }),
      item({ number: 97, status: 'Approved', priority: 'P2 - normal', milestone: 'A. Release A closeout', title: 'Combat card' }),
    ];
    h.when('git', ['branch', '-a'], ok('dev\nmain\n'));
    const { startPass } = await import('../../scripts/factory-jobs.js');
    expect(await startPass(h.ctx())).toMatchObject({
      action: 'started',
      item: 97,
      focus: 'A. Release A closeout',
      held: [{ number: 34, reason: 'out-of-focus', detail: 'B. v0.3.x polish' }],
    });
  });

  it('starts nothing, and names every hold, when the sprint has no runnable work', async () => {
    const h = blockedBy(milestones(new Harness()), [{ item: 34, blockers: [{ number: 119, state: 'OPEN' }] }]);
    h.board = [
      item({ number: 34, status: 'Approved', milestone: 'A. Release A closeout' }),
      item({ number: 97, status: 'Approved', priority: 'P1 - high', milestone: 'A. Release A closeout', labels: [HELD_LABEL] }),
      item({ number: 40, status: 'Approved', milestone: 'B. v0.3.x polish' }),
    ];
    h.when('git', ['branch', '-a'], ok('dev\nmain\n'));
    const { startPass } = await import('../../scripts/factory-jobs.js');
    const outcome = await startPass(h.ctx());
    expect(outcome).toMatchObject({ action: 'nothing', focus: 'A. Release A closeout' });
    expect(outcome.held).toEqual([
      { number: 34, reason: 'blocked-by', detail: 'waiting on #119', milestone: 'A. Release A closeout', priority: 'P2 - normal' },
      { number: 40, reason: 'out-of-focus', detail: 'B. v0.3.x polish', milestone: 'B. v0.3.x polish', priority: 'P2 - normal' },
      { number: 97, reason: 'needs-decision', detail: 'carries needs-human-decision', milestone: 'A. Release A closeout', priority: 'P1 - high' },
    ]);
    expect(h.has(34)).toBe(false);
  });

  it('does not ask for dependencies when no item is gated', async () => {
    const h = milestones(new Harness());
    h.board = [item({ number: 5, status: 'Inbox' })];
    const { startPass } = await import('../../scripts/factory-jobs.js');
    expect(await startPass(h.ctx())).toMatchObject({ action: 'nothing' });
    expect(h.called('gh', 'api graphql')).toBe(false);
  });

  it('holds back an orphan whose dependency is still open', async () => {
    const h = blockedBy(milestones(new Harness()), [{ item: 34, blockers: [{ number: 119, state: 'OPEN' }] }]);
    h.board = [item({ number: 34, status: 'In Progress', milestone: 'A. Release A closeout' })];
    h.when('gh', ['issue', 'view'], ok(JSON.stringify({ comments: [{ body: 'factory: claimed (branch feat/34-last-stand)' }] })));
    h.when('git', ['branch', '-a'], ok('dev\nfeat/34-last-stand\n'));
    const { startPass } = await import('../../scripts/factory-jobs.js');
    expect(await startPass(h.ctx())).toMatchObject({
      action: 'nothing',
      held: [
        {
          number: 34,
          reason: 'blocked-by',
          detail: 'waiting on #119',
          milestone: 'A. Release A closeout',
          priority: 'P2 - normal',
        },
      ],
    });
    expect(h.has(34)).toBe(false);
  });

  it('ignores a closed blocker', async () => {
    const h = blockedBy(milestones(new Harness()), [{ item: 97, blockers: [{ number: 34, state: 'CLOSED' }] }]);
    h.board = [item({ number: 97, status: 'Approved', milestone: 'A. Release A closeout', title: 'Combat card' })];
    h.when('git', ['branch', '-a'], ok('dev\nmain\n'));
    const { startPass } = await import('../../scripts/factory-jobs.js');
    expect(await startPass(h.ctx())).toMatchObject({ action: 'started', item: 97, held: [] });
  });

  /** A meta-oil proposal card: one per applied proposal, claiming the branch it opened the PR on. */
  function proposalCard(h: Harness, milestone: string): Harness {
    h.board = [item({ number: 220, status: 'In Progress', milestone, title: 'Meta-oil proposal 2: ledger adoption' })];
    h.when(
      'gh',
      ['issue view 220'],
      ok('{"comments":[{"author":{"login":"agent97eth"},"body":"factory: claimed (branch chore/meta-oil-2)"}]}'),
    );
    return h.when('git', ['branch', '-a'], ok('dev\nchore/meta-oil-2\n'));
  }

  it('adopts a meta-oil proposal branch at review, in the focus milestone', async () => {
    const h = proposalCard(milestones(new Harness()), 'A. Release A closeout');
    h.when('git', ['rev-list', '--count'], ok('3\n'));
    h.when('git', ['rev-parse', '--short'], ok('31eb9e3\n'));
    h.when('git', ['rev-parse', 'origin/dev'], ok('d3f557b\n'));
    const { startPass } = await import('../../scripts/factory-jobs.js');
    expect(await startPass(h.ctx())).toMatchObject({ action: 'adopted', item: 220, branch: 'chore/meta-oil-2' });
    // The proposal's PR has commits ahead of dev, so the ledger reviews it rather than rebuilding it.
    expect(h.read(220)).toMatchObject({ stage: 'review', spentMs: 0, pr: null });
    expect(h.called('git', 'merge --no-edit origin/dev')).toBe(true);
  });

  it('holds a meta-oil proposal branch outside the focus milestone', async () => {
    const h = proposalCard(milestones(new Harness()), 'B. v0.3.x polish');
    const { startPass } = await import('../../scripts/factory-jobs.js');
    expect(await startPass(h.ctx())).toMatchObject({
      action: 'nothing',
      held: [{ number: 220, reason: 'out-of-focus', detail: 'B. v0.3.x polish' }],
    });
    expect(h.has(220)).toBe(false);
  });
});

// ── the factory's own credential ──────────────────────────────────────────

describe('the factory OpenRouter key', () => {
  function scratchEnvFile(contents: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'factory-key-'));
    writeFileSync(join(dir, '.env'), contents);
    return dir;
  }

  it('reads the key out of the repo .env by name, never sourcing it', () => {
    const dir = scratchEnvFile('DISCORD_TOKEN=x\nFACTORY_ENABLED=1\nFACTORY_OPENROUTER_API_KEY=sk-or-v1-fromfile\n');
    expect(factoryApiKey(dir, {})).toBe('sk-or-v1-fromfile');
  });

  it('takes the last match, mirroring the launcher', () => {
    const dir = scratchEnvFile('FACTORY_OPENROUTER_API_KEY=sk-or-v1-first\nFACTORY_OPENROUTER_API_KEY=sk-or-v1-last\n');
    expect(factoryApiKey(dir, {})).toBe('sk-or-v1-last');
  });

  it('tolerates optional quoting, padding and a trailing comment', () => {
    expect(factoryApiKey(scratchEnvFile('FACTORY_OPENROUTER_API_KEY="sk-or-v1-q"\n'), {})).toBe('sk-or-v1-q');
    expect(factoryApiKey(scratchEnvFile('FACTORY_OPENROUTER_API_KEY=   sk-or-v1-pad   \n'), {})).toBe('sk-or-v1-pad');
    expect(factoryApiKey(scratchEnvFile('FACTORY_OPENROUTER_API_KEY=sk-or-v1-c # the factory key\n'), {})).toBe('sk-or-v1-c');
  });

  it('lets the process environment win over the file', () => {
    const dir = scratchEnvFile('FACTORY_OPENROUTER_API_KEY=sk-or-v1-fromfile\n');
    expect(factoryApiKey(dir, { FACTORY_OPENROUTER_API_KEY: 'sk-or-v1-fromenv' })).toBe('sk-or-v1-fromenv');
  });

  it('answers empty for a missing file, a missing key and a blank value', () => {
    const dir = mkdtempSync(join(tmpdir(), 'factory-key-none-'));
    expect(factoryApiKey(dir, {})).toBe('');
    expect(factoryApiKey(scratchEnvFile('DISCORD_TOKEN=x\n'), {})).toBe('');
    expect(factoryApiKey(scratchEnvFile('FACTORY_OPENROUTER_API_KEY=\n'), {})).toBe('');
  });
});

describe('the stage wrapper argv', () => {
  it('omits --api-key when there is no factory key, rather than passing it empty', () => {
    // An empty `--api-key` is not "no key", it is a broken key: it would replace the shared
    // auth.json credential with garbage and a pin failure into an unreachable model.
    const args = stagePiArgs('do the thing', '');
    expect(args).not.toContain('--api-key');
    expect(args.at(-1)).toBe('do the thing');
  });

  it('passes the key when there is one', () => {
    const args = stagePiArgs('do the thing', 'sk-or-v1-factory');
    expect(args[args.indexOf('--api-key') + 1]).toBe('sk-or-v1-factory');
  });

  it('keeps the wrapper on the cheap model with thinking off', () => {
    const args = stagePiArgs('x', '');
    expect(args[args.indexOf('--model') + 1]).toBe('openrouter/deepseek/deepseek-v4.1-flash');
    expect(args[args.indexOf('--thinking') + 1]).toBe('off');
    expect(args).toEqual(expect.arrayContaining(['-p', '--approve', '--tools', 'subagent']));
  });
});

/**
 * `--api-key` on a stage wrapper covers that wrapper and nothing under it: pi-subagents builds
 * each child as pi's own session on a `ModelRuntime` of its own, which reads `auth.json` from the
 * agent dir. Without this shadow a stage's children spend on the shared credential, outside the
 * factory key's cap, while the wrapper's own calls look correctly attributed.
 */
describe('the shadow agent dir a stage child resolves its credential from', () => {
  const KEY = 'sk-or-v1-factory-test';

  /** The parts of a real `~/.pi/agent` the shadow has to get right. */
  function scratchAgentDir(repoKey = 'sk-or-v1-shared', extraAuth: Record<string, unknown> = {}): string {
    const dir = mkdtempSync(join(tmpdir(), 'factory-agent-base-'));
    mkdirSync(join(dir, 'npm'));
    writeFileSync(join(dir, 'models.json'), '{"providers":{"openrouter":{}}}\n');
    writeFileSync(join(dir, 'settings.json'), '{"packages":["npm:pi-subagents"]}\n');
    writeFileSync(join(dir, 'auth.json'), JSON.stringify({ ...extraAuth, openrouter: { type: 'api_key', key: repoKey } }));
    return dir;
  }

  function scratchShadow(): string {
    return join(mkdtempSync(join(tmpdir(), 'factory-agent-shadow-')), 'agent');
  }

  /** A repo whose `.env` carries the factory key, so `stageCredentialEnv` has one to route. */
  function scratchRepo(key = KEY): string {
    const dir = mkdtempSync(join(tmpdir(), 'factory-agent-repo-'));
    writeFileSync(join(dir, '.env'), `FACTORY_OPENROUTER_API_KEY=${key}\n`);
    return dir;
  }

  it('re-keys auth.json and mirrors everything else by symlink', () => {
    const agentDir = scratchAgentDir();
    const factoryDir = scratchShadow();
    prepareFactoryAgentDir(agentDir, factoryDir, KEY);

    expect(lstatSync(join(factoryDir, 'auth.json')).isSymbolicLink()).toBe(false);
    expect(JSON.parse(readFileSync(join(factoryDir, 'auth.json'), 'utf8')).openrouter).toEqual({ type: 'api_key', key: KEY });
    // The dir holds a credential, and a shadow left by an earlier run keeps the mode it was
    // created with, so both are enforced on every prep rather than only at creation.
    expect(statSync(join(factoryDir, 'auth.json')).mode & 0o777).toBe(0o600);
    expect(statSync(factoryDir).mode & 0o777).toBe(0o700);
    // Symlinked, not copied: models.json carries the DeepSeek host pin and settings.json the
    // package list, and a copy would drift the moment either is edited.
    expect(lstatSync(join(factoryDir, 'models.json')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(factoryDir, 'npm')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(factoryDir, 'models.json'), 'utf8')).toBe(readFileSync(join(agentDir, 'models.json'), 'utf8'));
  });

  it('re-keys only openrouter, so a provider this factory does not use keeps its credential', () => {
    const agentDir = scratchAgentDir('sk-or-v1-shared', { deepseek: { type: 'api_key', key: 'sk-deepseek-shared' } });
    const factoryDir = scratchShadow();
    prepareFactoryAgentDir(agentDir, factoryDir, KEY);

    const auth = JSON.parse(readFileSync(join(factoryDir, 'auth.json'), 'utf8'));
    expect(auth.deepseek).toEqual({ type: 'api_key', key: 'sk-deepseek-shared' });
    expect(auth.openrouter.key).toBe(KEY);
  });

  it('survives a missing or malformed shared auth.json by writing only the factory key', () => {
    const factoryDir = scratchShadow();
    const bare = mkdtempSync(join(tmpdir(), 'factory-agent-bare-'));
    prepareFactoryAgentDir(bare, factoryDir, KEY);
    expect(JSON.parse(readFileSync(join(factoryDir, 'auth.json'), 'utf8'))).toEqual({ openrouter: { type: 'api_key', key: KEY } });

    writeFileSync(join(bare, 'auth.json'), 'not json at all');
    prepareFactoryAgentDir(bare, factoryDir, KEY);
    expect(JSON.parse(readFileSync(join(factoryDir, 'auth.json'), 'utf8')).openrouter.key).toBe(KEY);
  });

  it('rewrites the key every prep, so a rotated key reaches the next stage', () => {
    const agentDir = scratchAgentDir();
    const factoryDir = scratchShadow();
    prepareFactoryAgentDir(agentDir, factoryDir, 'sk-or-v1-first');
    prepareFactoryAgentDir(agentDir, factoryDir, 'sk-or-v1-second');

    expect(JSON.parse(readFileSync(join(factoryDir, 'auth.json'), 'utf8')).openrouter.key).toBe('sk-or-v1-second');
  });

  it('is idempotent, and leaves an entry that is already there alone', () => {
    const agentDir = scratchAgentDir();
    const factoryDir = scratchShadow();
    prepareFactoryAgentDir(agentDir, factoryDir, KEY);
    // A template pi wrote into the shadow itself must not be replaced by a link to the shared one.
    mkdirSync(join(factoryDir, 'sessions'), { recursive: true });
    prepareFactoryAgentDir(agentDir, factoryDir, KEY);

    expect(lstatSync(join(factoryDir, 'sessions')).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(factoryDir, 'models.json')).isSymbolicLink()).toBe(true);
  });

  it('routes a stage to the shadow when there is a key, and to the shared credential when there is not', () => {
    const agentDir = scratchAgentDir();
    const factoryDir = scratchShadow();
    const env = { PI_CODING_AGENT_DIR: agentDir, FACTORY_AGENT_DIR: factoryDir };

    expect(stageCredentialEnv(scratchRepo(), env)).toEqual({ PI_CODING_AGENT_DIR: factoryDir });
    expect(readFileSync(join(factoryDir, 'auth.json'), 'utf8')).toContain(KEY);

    const noKey = mkdtempSync(join(tmpdir(), 'factory-agent-nokey-'));
    expect(stageCredentialEnv(noKey, { PI_CODING_AGENT_DIR: agentDir, FACTORY_AGENT_DIR: scratchShadow() })).toEqual({});
  });

  it('fails soft and loud when the shadow cannot be built, rather than killing the stage', () => {
    const warnings: string[] = [];
    const env = { PI_CODING_AGENT_DIR: join(tmpdir(), 'factory-agent-does-not-exist'), FACTORY_AGENT_DIR: scratchShadow() };

    expect(stageCredentialEnv(scratchRepo(), env, (msg) => warnings.push(msg))).toEqual({});
    expect(warnings.join('\n')).toContain('shared ~/.pi/agent/auth.json credential');
  });

  it('refuses to aim a shadow at itself', () => {
    const warnings: string[] = [];
    const same = scratchShadow();
    const env = { PI_CODING_AGENT_DIR: same, FACTORY_AGENT_DIR: same };

    expect(stageCredentialEnv(scratchRepo(), env, (msg) => warnings.push(msg))).toEqual({});
    expect(warnings.join('\n')).toContain('children resolve the factory key from their own dir already');
  });

  it('defaults to the pi config dir and a sibling shadow under $HOME', () => {
    expect(piAgentDir({})).toBe(join(homedir(), '.pi', 'agent'));
    expect(factoryAgentDir({})).toBe(join(homedir(), '.pi', 'factory-agent'));
    // Not derived from PI_CODING_AGENT_DIR: a stage spawned under the shadow inherits that
    // variable, and deriving would nest one directory per spawn level.
    expect(factoryAgentDir({ PI_CODING_AGENT_DIR: '/tmp/elsewhere' })).toBe(join(homedir(), '.pi', 'factory-agent'));
    expect(piAgentDir({ PI_CODING_AGENT_DIR: '/tmp/elsewhere' })).toBe('/tmp/elsewhere');
  });
});

/**
 * The wrapper spawns a stage's child foreground (`async: false`) and a foreground child never
 * loads the parent's ambient extensions, while pi-subagents enforces the `tools` field as a
 * strict allowlist and aborts the launch at `agent_start` over a name it cannot resolve. An
 * agent that names an extension tool it has not loaded therefore costs the job a stage
 * attempt and writes no report to show for it: #97 lost both of its review attempts in 37ms.
 */
const BUILTIN_CHILD_TOOLS = new Set(['bash', 'edit', 'find', 'grep', 'ls', 'read', 'subagent', 'write']);

function agentFrontmatter(name: string): { tools: string[]; subagentOnlyExtensions: string[] } {
  const text = readFileSync(join(REPO_ROOT, '.pi/agents', `${name}.md`), 'utf8');
  const block = text.slice(3, text.indexOf('\n---', 3)).split('\n');
  const list = (key: string): string[] => {
    const at = block.findIndex((line) => line.startsWith(`${key}:`));
    if (at === -1) return [];
    const inline = block[at].slice(key.length + 1).trim();
    if (inline) return inline.split(',').map((entry) => entry.trim()).filter(Boolean);
    // The block form: one `- item` per line, which is how the docs say a list may be written.
    const items: string[] = [];
    for (const line of block.slice(at + 1)) {
      const match = /^\s+-\s+(.+)$/.exec(line);
      if (!match) break;
      items.push(match[1]!.trim());
    }
    return items;
  };
  return { tools: list('tools'), subagentOnlyExtensions: list('subagentOnlyExtensions') };
}

describe('an agent definition names only tools its child can resolve', () => {
  it('loads every non-builtin tool through subagentOnlyExtensions', () => {
    for (const file of readdirSync(join(REPO_ROOT, '.pi/agents')).filter((entry) => entry.endsWith('.md'))) {
      const name = file.replace(/\.md$/, '');
      const { tools, subagentOnlyExtensions } = agentFrontmatter(name);
      const unloaded = tools.filter((tool) => !BUILTIN_CHILD_TOOLS.has(tool));
      if (unloaded.length === 0) continue;
      expect(
        subagentOnlyExtensions.length,
        `${name} names ${unloaded.join(', ')} with no loader of its own`,
      ).toBeGreaterThan(0);
    }
  });

  it('keeps a ledger stage agent on builtins, so no stage depends on the machine', () => {
    // The stage wrapper configures no extensions at all, and a stage runs unattended in a
    // worktree, so it must launch with nothing from this box's global `~/.pi` packages.
    const stageAgents = Object.values(STAGES)
      .filter((spec) => spec.kind === 'model')
      .map((spec) => spec.agent!);
    expect(stageAgents.length).toBeGreaterThan(0);
    for (const name of stageAgents) {
      const { tools } = agentFrontmatter(name);
      expect(tools.filter((tool) => !BUILTIN_CHILD_TOOLS.has(tool)), `${name} is a ledger stage agent`).toEqual([]);
    }
  });
});

/** Derived from `.pi/agents/`: every definition that names the escalator must sit in this allowlist and hold `subagent`. */
const ESCALATOR_CALLERS = [
  'delegate-executor',
  'delegate-reviewer',
  'delegate-fixer',
  'delegate-coordinator',
  'factory-triage',
];

function agentText(name: string): string {
  return readFileSync(join(REPO_ROOT, '.pi/agents', `${name}.md`), 'utf8');
}

describe('only the roles that own work in flight can consult the escalator', () => {
  it('gives every definition that names the escalator the subagent tool', () => {
    const naming = readdirSync(join(REPO_ROOT, '.pi/agents'))
      .filter((entry) => entry.endsWith('.md'))
      .map((entry) => entry.replace(/\.md$/, ''))
      .filter((name) => name !== 'factory-escalator' && agentText(name).includes('factory-escalator'))
      .sort();
    expect(naming).toEqual([...ESCALATOR_CALLERS].sort());
    for (const name of naming) {
      expect(agentFrontmatter(name).tools, `${name} may consult the escalator`).toContain('subagent');
    }
  });

  it('keeps the escalator advisory, and childless so a consult cannot consult', () => {
    expect(agentText('factory-escalator')).not.toMatch(/binding/i);
    expect(agentFrontmatter('factory-escalator').tools).not.toContain('subagent');
  });
});
