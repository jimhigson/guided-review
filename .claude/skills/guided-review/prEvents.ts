/* GitHub saying when a PR changes, so the server needn't keep asking it.
 *
 * `gh event listen` (gh 2.108 on, a preview on github.com) holds a stream
 * open on one PR, and prints a line as each thing happens to it: a review,
 * a comment, a push, a merge or a close, a check suite finishing. The
 * server listens to the PRs its open pages are reading, and reads one again
 * only when its stream says something happened - and once each time the
 * stream is attached, since nothing from before that is sent.
 *
 * Where gh has no `event` command, the account can't subscribe (not let in
 * to the preview, or holding as many subscriptions as it may), or the PR
 * isn't on github.com, the stream ends at once: the PR is read the old way,
 * by prComments.ts on its round, and listened to again a while later.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";

/** what a PR's stream said: attached (read it now, nothing before this is
    sent), or something that happened to it */
export type PrHappening = "attached" | "review" | "comment" | "state" | "head" | "conflict" | "checks";

const happenings: Record<string, PrHappening> = {
  "com.github.pull_request.review.submitted.v1": "review",
  "com.github.pull_request.comment.created.v1": "comment",
  "com.github.pull_request.state.changed.v1": "state",
  "com.github.pull_request.head.changed.v1": "head",
  "com.github.pull_request.merge_conflict.v1": "conflict",
  "com.github.pull_request.check_suite.status.changed.v1": "checks",
};

/** a stream let go of this long after no page reads its PR: reading another
    PR and coming back costs no new one */
const keptUnreadMs = 5 * 60_000;
/** a stream that couldn't start is tried again after this */
const refusedRestMs = 10 * 60_000;
/** each stream ends after this and is started again: one left behind by a
    server that was killed outright dies on its own */
const streamFor = "30m";

type Stream = { child: ChildProcess | undefined; live: boolean; stopping: boolean; startedAt: number };

export class PrStreams {
  readonly #repo: string;
  readonly #urlOf: (pr: number) => Promise<string | undefined>;
  readonly #told: (pr: number, what: PrHappening) => void;
  #streams = new Map<number, Stream>();
  /** a PR whose stream couldn't start: not tried again before this */
  #restUntil = new Map<number, number>();
  /** PRs no page reads any more, and since when */
  #unread = new Map<number, number>();
  /** what each PR's stream last said of itself, so a change is said once */
  #said = new Map<number, string>();

  constructor(repo: string, urlOf: (pr: number) => Promise<string | undefined>, told: (pr: number, what: PrHappening) => void) {
    this.#repo = repo;
    this.#urlOf = urlOf;
    this.#told = told;
    process.once("exit", () => this.stopAll());
    // stopped outright, as a restart does, the server runs no exit handler:
    // its streams go first, then it ends as the signal would have ended it
    for (const signal of ["SIGTERM", "SIGHUP"] as const) {
      process.once(signal, () => {
        this.stopAll();
        process.kill(process.pid, signal);
      });
    }
  }

  /** whether GitHub is telling the server about this PR now */
  live(pr: number): boolean {
    return this.#streams.get(pr)?.live === true;
  }

  /** the PRs listened to, now */
  listening(): number[] {
    return [...this.#streams.entries()].filter(([, stream]) => stream.live).map(([pr]) => pr);
  }

  /** listens to these PRs, and lets the others go a while after no page
      reads them */
  want(prs: Iterable<number>): void {
    const wanted = new Set(prs);
    const now = Date.now();
    for (const pr of wanted) {
      this.#unread.delete(pr);
      if (!this.#streams.has(pr) && (this.#restUntil.get(pr) ?? 0) <= now) {
        void this.#listen(pr);
      }
    }
    for (const pr of this.#streams.keys()) {
      if (wanted.has(pr)) {
        continue;
      }
      const since = this.#unread.get(pr) ?? now;
      this.#unread.set(pr, since);
      if (now - since >= keptUnreadMs) {
        this.#stop(pr);
      }
    }
  }

  stopAll(): void {
    for (const pr of [...this.#streams.keys()]) {
      this.#stop(pr);
    }
  }

  #say(pr: number, line: string): void {
    if (this.#said.get(pr) !== line) {
      this.#said.set(pr, line);
      console.log(`  #${pr}: ${line}`);
    }
  }

  #stop(pr: number): void {
    const stream = this.#streams.get(pr);
    this.#streams.delete(pr);
    this.#unread.delete(pr);
    if (stream !== undefined) {
      stream.stopping = true;
      stream.child?.kill();
    }
  }

  async #listen(pr: number): Promise<void> {
    const stream: Stream = { child: undefined, live: false, stopping: false, startedAt: Date.now() };
    this.#streams.set(pr, stream);
    const url = await this.#urlOf(pr).catch(() => undefined);
    if (stream.stopping) {
      return;
    }
    if (url === undefined || !/^https:\/\/github\.com\//.test(url)) {
      // events are github.com's alone
      this.#streams.delete(pr);
      this.#restUntil.set(pr, Number.POSITIVE_INFINITY);
      return;
    }
    let lastWord = "";
    const child = spawn(
      "gh",
      ["event", "listen", "--follow", "--timeout", streamFor, "--resource", `${url}/pull/${pr}`, "--event", Object.keys(happenings).join(",")],
      { cwd: this.#repo, stdio: ["ignore", "pipe", "pipe"] },
    );
    stream.child = child;
    createInterface({ input: child.stdout }).on("line", (line) => {
      let type: unknown;
      try {
        type = (JSON.parse(line) as { type?: unknown }).type;
      } catch {
        return;
      }
      const what = typeof type === "string" ? happenings[type] : undefined;
      if (what !== undefined && !stream.stopping) {
        this.#told(pr, what);
      }
    });
    createInterface({ input: child.stderr }).on("line", (line) => {
      // said each time the stream is attached, again after a break: what
      // happened while it was down is never sent
      if (/^Listening for events/i.test(line)) {
        stream.live = true;
        this.#say(pr, "GitHub tells this server when the PR changes (gh event listen)");
        if (!stream.stopping) {
          this.#told(pr, "attached");
        }
      } else if (line.trim() !== "" && !/^Changes made before/i.test(line) && !/^Timed out/i.test(line)) {
        lastWord = line.trim();
      }
    });
    const ended = (code: number | null): void => {
      if (this.#streams.get(pr) === stream) {
        this.#streams.delete(pr);
      }
      if (stream.stopping) {
        return;
      }
      // a stream that ran its time, or ran a good while before it broke, is
      // started again now; one that couldn't start rests first
      const ranFine = code === 8 || (stream.live && Date.now() - stream.startedAt > 60_000);
      if (!ranFine) {
        this.#restUntil.set(pr, Date.now() + refusedRestMs);
        this.#say(pr, `GitHub can't tell this server when the PR changes${lastWord === "" ? "" : ` (${lastWord})`}: prComments.ts reads it on its round`);
      }
    };
    child.on("error", () => ended(null));
    child.on("close", (code) => ended(code));
  }
}
