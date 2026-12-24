/* What a PR's CI said, as the server reads it off GitHub Actions and the page
   shows it - at the top of the PR, one fold per output the repo's
   .guidedReview/config.json asks for (actionOutputs.ts). */

/** a workflow run, as much of it as the page says */
export type ActionRun = {
  id: number;
  /** the run's number within its workflow - what GitHub titles it by */
  number: number;
  url: string;
  /** the commit it ran on */
  sha: string;
  status: string;
  /** success, failure, cancelled, skipped... - null while it runs */
  conclusion: string | null;
  event: string;
  /** when it was last updated: finished, for a finished run */
  at: string;
};

export type ActionOutput = {
  /** what the output is remembered by - its fold, open or closed, is kept
      under this across reloads and PRs */
  key: string;
  title: string;
  workflow: string;
  job?: string;
  /** open until the reader folds it, unless the config says otherwise */
  open: boolean;
  /** the newest finished run on the PR's branch, the one read */
  run?: ActionRun;
  /** the job read, on GitHub */
  jobUrl?: string;
  /** a newer run than that, not finished yet */
  newer?: ActionRun;
  /** what it said - GitHub markdown, html and all, which the page sanitises */
  markdown?: string;
  /** why there is nothing to show, where there isn't */
  error?: string;
};

export type ActionOutputs = {
  fetchedAt: string;
  /** where the config was read: the working tree's .guidedReview/config.json,
      or a branch's committed copy (tss-webgl:.guidedReview/config.json) */
  configFile: string;
  /** the PR's head branch, whose runs these are */
  branch: string;
  /** that branch's head here, to tell a run of it from one of an earlier commit */
  headSha?: string;
  outputs: ActionOutput[];
  /** the config file itself couldn't be read */
  error?: string;
};
