/**
 * The tools of the agent lane's runs, a build's (docs/modules/lane.md, *What a run is granted*) and a
 * review's (lane-review.md), and nobody else's. The names a session knows from any chat are kept, but what answers them is the
 * lane's own (server/state/lane-run.mjs), which takes the repo, the base, the branch and the count
 * of tooling-gap reports from the run's record and none of it from the call, and holds a Jenkins job
 * the call names to that repo's.
 */

/** A chat's Jenkins reads, which a build run has of its repo's own jobs and no other. No start, stop or wait. */
const JOB_READS = ['jenkins_job_status', 'jenkins_build_log', 'jenkins_test_report']

/** What a build run may do beyond reading GitHub. No `push`, tag, merge, label, review, routine or data tool. */
export const LANE = Object.freeze(['start_work', 'pull', 'github_open_pull_request', 'github_issue_create', 'github_issue_comment', 'setup_status', 'standard_check', 'routine_end', ...JOB_READS])

/** What a review may do at all, beyond reading its checkout: see the diff of its own pull request, and review it once. */
export const REVIEW = Object.freeze(['github_pull', 'github_pull_review', 'routine_end'])

const text = { type: 'string' }

/**
 * The definitions that differ from a chat's tool of the same name; the rest are the chat's.
 * `work` answers what `configureMcp` was handed; `chat` is every chat's definitions.
 */
export function laneTools(work, chat, offset) {
  const lane = () => {
    const l = work().lane
    if (!l) throw new Error('Build runs are not available on this server.')
    return l
  }
  // Each of JOB_READS needs its entry here: a name in LANE with none is answered by the chat's tool, of any job.
  const ownJob = (name) => ({
    description: `${chat[name].description} This repo's jobs only.`,
    inputSchema: chat[name].inputSchema,
    run: (args, grant) => lane().readJob(grant.workspaceId, args.job, (job) => chat[name].run({ ...args, job }, grant)),
  })
  return {
    ...Object.fromEntries(JOB_READS.map((name) => [name, ownJob(name)])),
    start_work: {
      description: "Make this run's branch from the latest base, named for the work.",
      inputSchema: { type: 'object', properties: { name: { type: 'string', description: 'The work in a few words, like "fix toast position"' } }, required: ['name'] },
      run: async ({ name }, grant) => (await lane().startWork(grant.workspaceId)) || chat.start_work.run({ name }, grant),
    },
    pull: {
      description: 'Fetch the latest base and merge it into the branch (commit first). A conflict is left in place, its files named: resolve and commit, or git merge --abort.',
      inputSchema: { type: 'object', properties: {} },
      run: (_args, grant) => lane().pullBase(grant.workspaceId, () => chat.pull.run({}, grant)),
    },
    github_open_pull_request: {
      description: "Push this run's branch and open its pull request; called again, push what is new to the one open. Merges the base in first, and is refused while the repo standard does not pass.",
      inputSchema: { type: 'object', properties: { title: text, body: text, draft: { type: 'boolean', description: 'For the owner to check before it can be merged; never changed later' } }, required: ['title', 'body'] },
      run: ({ title, body, draft }, grant) => lane().openPull(grant.workspaceId, { title, body, draft }),
    },
    github_issue_create: {
      description: "Report a gap in Outpost's own tools as an issue on Outpost's repo. One report a run, this or a comment.",
      inputSchema: { type: 'object', properties: { title: text, body: text }, required: ['title', 'body'] },
      run: ({ title, body }, grant) => lane().reportGap(grant.workspaceId, { title, body }),
    },
    github_issue_comment: {
      description: "Add this case to a tooling-gap issue already open on Outpost's repo.",
      inputSchema: { type: 'object', properties: { number: { type: 'integer' }, body: text }, required: ['number', 'body'] },
      run: ({ number, body }, grant) => lane().reportGap(grant.workspaceId, { number, body }),
    },
    routine_end: {
      description: 'End this run, once: done or needs-you, with text.',
      inputSchema: { type: 'object', properties: { outcome: { type: 'string', enum: ['done', 'needs-you'] }, text }, required: ['outcome', 'text'] },
      async run({ outcome, text: said }, grant) {
        await work().routines.end(grant.workspaceId, { outcome, text: said })
        return 'Recorded. Stop here.'
      },
    },
    github_pull: {
      description: 'The pull request under review: its text, files and checks. With diff, its diff instead, file by file, paged by offset; path keeps files under it.',
      inputSchema: { type: 'object', properties: { diff: { type: 'boolean' }, path: { type: 'string', description: 'With diff: a file or folder' }, offset } },
      run: ({ diff, path, offset }, grant) => lane().readPull(grant.workspaceId, (url, number) => chat.github_pull.read(url, { number, diff, path, offset })),
    },
    github_pull_review: {
      description: 'Post the review, once: approve or request_changes, with text and line comments.',
      inputSchema: {
        type: 'object',
        properties: {
          verdict: { type: 'string', enum: ['approve', 'request_changes'] },
          body: text,
          comments: { type: 'array', items: { type: 'object', properties: { path: text, line: { type: 'integer', description: 'New-file line in the diff' }, body: text }, required: ['path', 'line', 'body'] } },
        },
        required: ['verdict', 'body'],
      },
      run: ({ verdict, body, comments }, grant) => lane().reviewPull(grant.workspaceId, { verdict, body, comments }),
    },
  }
}
