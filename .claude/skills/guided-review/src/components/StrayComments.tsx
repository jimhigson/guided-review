import { threadsOfFiles, useStrayPaths } from "../commentCounts.ts";
import { githubStore } from "../github.ts";
import { notesStore } from "../notes.ts";
import { useStore } from "../stores.ts";
import { CommentBubbles } from "./CommentBubble.tsx";
import { GithubThread } from "./GithubThread.tsx";
import { NoteZone } from "./NoteZone.tsx";
import { PathLabel } from "./PathLabel.tsx";

const title = "Comments on files no longer in this change";
const where = "files no longer in this change";

/** where the section is, for the contents to link to */
export const strayCommentsId = "stray-comments";

/**
 * comments on files that no row of the review shows: a file reverted,
 * renamed away or moved to another PR since it was noted, or one the reading
 * order leaves out that the PR's reviewers commented on anyway. Every one of
 * them counts on the PR's pill, so each is here, after the last chapter, to
 * be answered or closed - a note as it is in a diff, a forge thread as it is
 * under a row. A file coming back into the change takes its comments back to
 * its row
 */
export const StrayComments = () => {
  const paths = useStrayPaths();
  const notes = useStore(notesStore);
  const github = useStore(githubStore);
  if (paths.length === 0) {
    return null;
  }
  return (
    <section class="group is-open stray-comments" id={strayCommentsId}>
      <div class="group-head">
        <span class="group-title">{title}</span>
        <CommentBubbles threads={threadsOfFiles(notes, github, paths)} where={where} listed="files" />
      </div>
      <div class="group-body">
        <p class="blurb">
          The change doesn't touch these files any more, or the reading order leaves them out, so they have no row
          to sit in. Their comments still count on the PR's pill, so they're here to answer or close.
        </p>
        <div class="rows">
          {paths.map((path) => (
            <div class="stray-file" key={path} data-path={path}>
              <div class="stray-file-head">
                <span class="path">
                  <PathLabel path={path} />
                </span>
              </div>
              {(notes[path] ?? []).map((note) => (
                <NoteZone key={note.line} path={path} line={note.line} done={() => undefined} />
              ))}
              {(github?.threads ?? [])
                .filter((thread) => thread.path === path)
                .map((thread) => (
                  <GithubThread key={thread.id} thread={thread} />
                ))}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
};

/** the contents' way to the section, with its bubbles - the files in it are
    in none of the contents' chapters */
export const StrayCommentsLink = () => {
  const paths = useStrayPaths();
  const notes = useStore(notesStore);
  const github = useStore(githubStore);
  if (paths.length === 0) {
    return null;
  }
  return (
    <a
      class="stray-comments-link"
      href={`#${strayCommentsId}`}
      title={title}
      onClick={(event) => {
        event.preventDefault();
        document.getElementById(strayCommentsId)?.scrollIntoView({ block: "start", behavior: "smooth" });
      }}
    >
      <span class="stray-comments-title">{title}</span>
      <CommentBubbles threads={threadsOfFiles(notes, github, paths)} where={where} listed="files" />
    </a>
  );
};
