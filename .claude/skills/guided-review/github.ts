/* Reading a PR's comments off the forge, and replying to them - everything
 * here shells out to `gh`, which the PR modes already depend on.
 *
 * Only GitHub: `gh` is a GitHub client, and every other forge words its review
 * threads differently. A review whose branch has no PR simply has none of this.
 */

import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

import {
  type GithubCheck,
  type GithubComment,
  type GithubReview,
  type GithubThread,
  type GithubVerdict,
} from "./src/githubTypes.ts";

const gh = (repo: string, ...args: string[]): string =>
  execFileSync("gh", args, {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 32 * 1_024 * 1_024,
    stdio: ["ignore", "pipe", "pipe"],
  });

const execFileAsync = promisify(execFile);

/** gh, without holding up the server while it asks */
const ghLater = async (repo: string, ...args: string[]): Promise<string> =>
  (await execFileAsync("gh", args, { cwd: repo, encoding: "utf8", maxBuffer: 32 * 1_024 * 1_024 })).stdout;

export type RepoSlug = { owner: string; name: string; url: string };

/* asked once per repo: a repo's origin doesn't move under a running server,
   and each ask is a GraphQL query against the hourly budget */
const slugs = new Map<string, RepoSlug>();

const slugFrom = (repo: string, said: string): RepoSlug => {
  const full = JSON.parse(said) as { nameWithOwner: string; url?: string };
  const [owner = "", name = ""] = full.nameWithOwner.split("/");
  const slug = { owner, name, url: full.url ?? `https://github.com/${full.nameWithOwner}` };
  slugs.set(repo, slug);
  return slug;
};

/** owner/name of the repo's origin, as the api wants them, and its address */
export const repoSlug = (repo: string): RepoSlug =>
  slugs.get(repo) ?? slugFrom(repo, gh(repo, "repo", "view", "--json", "nameWithOwner,url"));

/** repoSlug, without holding up the server */
export const repoSlugLater = async (repo: string): Promise<RepoSlug> =>
  slugs.get(repo) ?? slugFrom(repo, await ghLater(repo, "repo", "view", "--json", "nameWithOwner,url"));

const prListArgs = (branch: string): string[] => ["pr", "list", "--head", branch, "--state", "all", "--json", "number,state", "--limit", "10"];

/** an open PR wins over a closed one for the same branch */
const prOfList = (said: string): number | undefined => {
  const found = JSON.parse(said) as { number: number; state: string }[];
  return (found.find((pr) => pr.state === "OPEN") ?? found[0])?.number;
};

/** the open PR for a branch, where there is one - a stack layer nobody has
    pushed has no PR, and neither has a commit or working-tree review */
export const prForBranch = (repo: string, branch: string): number | undefined => {
  try {
    return prOfList(gh(repo, ...prListArgs(branch)));
  } catch {
    return undefined;
  }
};

/** prForBranch, without holding up the server */
export const prForBranchLater = async (repo: string, branch: string): Promise<number | undefined> => {
  try {
    return prOfList(await ghLater(repo, ...prListArgs(branch)));
  } catch {
    return undefined;
  }
};

const query = `
query($owner: String!, $name: String!, $pr: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) {
      number url title state
      comments(last: 100) { nodes { author { login } body createdAt url } }
      reviews(last: 100) { nodes { author { login } state body createdAt url } }
      reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line diffSide
          comments(first: 100) { nodes { databaseId author { login } body createdAt url } }
        }
      }
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(first: 100) {
                totalCount
                nodes {
                  __typename
                  ... on CheckRun {
                    name status conclusion detailsUrl isRequired(pullRequestNumber: $pr)
                    checkSuite { workflowRun { workflow { name } } }
                  }
                  ... on StatusContext { context state targetUrl isRequired(pullRequestNumber: $pr) }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

type RawComment = {
  databaseId?: number;
  author?: { login?: string } | null;
  body?: string;
  createdAt?: string;
  url?: string;
  state?: string;
};

type RawPullRequest = {
  number: number;
  url: string;
  title: string;
  state: string;
  comments: { nodes: RawComment[] };
  reviews: { nodes: RawComment[] };
  reviewThreads: {
    nodes: {
      id: string;
      isResolved: boolean;
      isOutdated: boolean;
      path: string;
      line: number | null;
      diffSide: "LEFT" | "RIGHT";
      comments: { nodes: RawComment[] };
    }[];
  };
  commits?: {
    nodes: {
      commit?: {
        statusCheckRollup?: {
          contexts?: { totalCount?: number; nodes: RawCheck[] };
        } | null;
      };
    }[];
  };
};

/** a check run (a workflow's job) or a commit status, as GraphQL has it */
type RawCheck = {
  __typename?: string;
  name?: string;
  status?: string;
  conclusion?: string | null;
  detailsUrl?: string | null;
  context?: string;
  state?: string;
  targetUrl?: string | null;
  isRequired?: boolean;
  checkSuite?: { workflowRun?: { workflow?: { name?: string } } | null } | null;
};

/** what a check came to: a check run by its conclusion once it has one, a
    commit status by its state */
const checkOf = (raw: RawCheck): GithubCheck => {
  const workflow = raw.checkSuite?.workflowRun?.workflow?.name;
  const base = {
    name: raw.name ?? raw.context ?? "check",
    ...(workflow === undefined ? {} : { workflow }),
    required: raw.isRequired === true,
    url: raw.detailsUrl ?? raw.targetUrl ?? "",
  };
  if (raw.__typename === "StatusContext") {
    const state = raw.state ?? "PENDING";
    return { ...base, state: state === "SUCCESS" ? "pass" : state === "FAILURE" || state === "ERROR" ? "fail" : "pending" };
  }
  if (raw.status !== "COMPLETED") {
    return { ...base, state: "pending" };
  }
  const conclusion = raw.conclusion ?? "";
  return {
    ...base,
    state:
      conclusion === "SUCCESS" ? "pass"
      : conclusion === "SKIPPED" || conclusion === "NEUTRAL" ? "skipped"
      : "fail",
  };
};

const commentOf = (raw: RawComment): GithubComment => ({
  author: raw.author?.login ?? "someone",
  body: raw.body ?? "",
  createdAt: raw.createdAt ?? "",
  url: raw.url ?? "",
});

/** the checks on the PR's head commit, and how many it has where that is
    more than one read brings */
const checksOf = (pull: RawPullRequest): { checks: GithubCheck[]; checksTotal?: number } => {
  const contexts = pull.commits?.nodes[0]?.commit?.statusCheckRollup?.contexts;
  const checks = (contexts?.nodes ?? []).map(checkOf);
  const total = contexts?.totalCount ?? checks.length;
  return total > checks.length ? { checks, checksTotal: total } : { checks };
};

const queryArgs = ({ owner, name }: RepoSlug, pr: number): string[] => [
  "api",
  "graphql",
  "-f",
  `query=${query}`,
  "-F",
  `owner=${owner}`,
  "-F",
  `name=${name}`,
  "-F",
  `pr=${pr}`,
];

/** everything the forge has to say about one PR */
export const fetchPrComments = (repo: string, pr: number): GithubReview => {
  const slug = repoSlug(repo);
  return reviewOf(gh(repo, ...queryArgs(slug, pr)), slug, pr);
};

/** fetchPrComments, without holding up the server */
export const fetchPrCommentsLater = async (repo: string, pr: number): Promise<GithubReview> => {
  const slug = await repoSlugLater(repo);
  return reviewOf(await ghLater(repo, ...queryArgs(slug, pr)), slug, pr);
};

const reviewOf = (said: string, { owner, name }: RepoSlug, pr: number): GithubReview => {
  const answer = JSON.parse(said) as { data?: { viewer?: { login?: string }; repository?: { pullRequest?: RawPullRequest } } };

  const pull = answer.data?.repository?.pullRequest;
  if (pull === undefined) {
    throw new Error(`no pull request ${pr} in ${owner}/${name}`);
  }

  const threads: GithubThread[] = pull.reviewThreads.nodes.flatMap((thread) => {
    const [first] = thread.comments.nodes;
    if (first?.databaseId === undefined) {
      return [];
    }
    return [
      {
        id: thread.id,
        replyTo: first.databaseId,
        path: thread.path,
        ...(thread.line === null ? {} : { line: thread.line }),
        side: thread.diffSide,
        outdated: thread.isOutdated,
        resolved: thread.isResolved,
        url: first.url ?? pull.url,
        comments: thread.comments.nodes.map(commentOf),
      },
    ];
  });

  const verdicts: GithubVerdict[] = pull.reviews.nodes
    // a review with no words and no verdict is the shell of an inline comment,
    // which is already in its thread
    .filter((review) => (review.body ?? "") !== "" || (review.state ?? "COMMENTED") !== "COMMENTED")
    .map((review) => ({ ...commentOf(review), state: review.state ?? "COMMENTED" }));

  return {
    pr: pull.number,
    url: pull.url,
    title: pull.title,
    state: pull.state,
    fetchedAt: new Date().toISOString(),
    ...(answer.data?.viewer?.login === undefined ? {} : { viewer: answer.data.viewer.login }),
    threads,
    conversation: pull.comments.nodes.map(commentOf),
    verdicts,
    ...checksOf(pull),
  };
};

/** answers an inline thread, in that thread */
export const replyToThread = (repo: string, pr: number, replyTo: number, body: string): void => {
  const { owner, name } = repoSlug(repo);
  gh(
    repo,
    "api",
    "--method",
    "POST",
    `repos/${owner}/${name}/pulls/${pr}/comments/${replyTo}/replies`,
    "-f",
    `body=${body}`,
  );
};

/** answers the PR itself, in its conversation */
export const commentOnPr = (repo: string, pr: number, body: string): void => {
  gh(repo, "pr", "comment", String(pr), "--body", body);
};
