/**
 * What a repo got done, for `pnpm velocity` (#184). Apart from `Tracker`, which is about the tickets the launcher runs:
 * this is read-only history of a whole repo. The GitHub implementation is in `trackers/github-activity.ts`.
 */

export interface Merge {
  /** When the pull request was merged, as an ISO time. */
  at: string;
  /** The commit the merge made, when GitHub has one. It tells a launcher merge from one by hand. */
  commitSha?: string;
}

export interface Activity {
  /** Pull requests merged into the default branch. */
  merges: Merge[];
  /** When each issue closed as completed was closed, as ISO times. */
  ticketsClosed: string[];
}

export interface RepoActivity {
  /** The repo's whole history. Throws when it can't read all of it: a partial answer is never returned. */
  read(repo: string): Promise<Activity>;
}
