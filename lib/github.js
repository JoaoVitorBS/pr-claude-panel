const { run } = require('./process');
const { buildReview } = require('../media/findings');

const LIST_QUERY = `query($q: String!) { search(query: $q, type: ISSUE, first: 40) { nodes { ... on PullRequest {
  number title url isDraft state updatedAt createdAt baseRefName headRefName headRefOid additions deletions changedFiles reviewDecision mergeable
  totalCommentsCount
  repository { name nameWithOwner } author { login avatarUrl } labels(first: 8) { nodes { name color } }
  reviewRequests(first: 6) { nodes { requestedReviewer { ... on User { login avatarUrl } ... on Team { name } } } }
  latestReviews(first: 6) { nodes { state submittedAt author { login avatarUrl } } }
  commits(last: 1) { nodes { commit { committedDate statusCheckRollup { state } } } } } } } }`;

const ACTOR = 'login avatarUrl';

const DETAIL_QUERY = `query($url: URI!, $number: Int!) { viewer { login avatarUrl } resource(url: $url) { ... on PullRequest {
  id number title url body isDraft state closed merged mergedAt closedAt updatedAt createdAt locked
  mergeable mergeStateStatus reviewDecision viewerDidAuthor viewerCanUpdate viewerCanMergeAsAdmin
  viewerCanEnableAutoMerge viewerCanDisableAutoMerge viewerCanUpdateBranch viewerCanClose viewerCanReopen
  baseRefName headRefName headRefOid isCrossRepository additions deletions changedFiles totalCommentsCount
  headRepository { nameWithOwner }
  mergedBy { ${ACTOR} }
  autoMergeRequest { mergeMethod enabledBy { login } }
  repository { name nameWithOwner mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed deleteBranchOnMerge viewerDefaultMergeMethod viewerPermission }
  author { ${ACTOR} }
  milestone { title number }
  assignees(first: 10) { nodes { ${ACTOR} } }
  labels(first: 20) { nodes { name color description } }
  closingIssuesReferences(first: 10) { nodes { number title url state } }
  reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { ${ACTOR} } ... on Team { name slug } } } }
  latestOpinionatedReviews(first: 20, writersOnly: true) { nodes { id author { ${ACTOR} } state submittedAt } }
  latestReviews(first: 20) { nodes { id author { ${ACTOR} } state submittedAt } }
  baseRef { branchProtectionRule { requiredApprovingReviewCount requiresApprovingReviews requiresStatusChecks requiresCodeOwnerReviews } }
  reviewThreads(first: 100) { nodes { id isResolved isOutdated path line originalLine diffSide resolvedBy { login }
    comments(first: 40) { nodes { id databaseId author { ${ACTOR} } body createdAt url diffHunk pullRequestReview { id } } } } }
  commits(last: 100) { totalCount nodes { commit { oid abbreviatedOid messageHeadline messageBody committedDate url
    author { name user { ${ACTOR} } } statusCheckRollup { state } } } }
  timelineItems(last: 80, itemTypes: [ISSUE_COMMENT, PULL_REQUEST_REVIEW, PULL_REQUEST_COMMIT, LABELED_EVENT, UNLABELED_EVENT,
    REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT, REVIEW_DISMISSED_EVENT, MERGED_EVENT, CLOSED_EVENT, REOPENED_EVENT,
    HEAD_REF_FORCE_PUSHED_EVENT, READY_FOR_REVIEW_EVENT, CONVERT_TO_DRAFT_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT,
    BASE_REF_CHANGED_EVENT, AUTO_MERGE_ENABLED_EVENT, AUTO_MERGE_DISABLED_EVENT, HEAD_REF_DELETED_EVENT, RENAMED_TITLE_EVENT,
    MILESTONED_EVENT, CROSS_REFERENCED_EVENT]) { totalCount nodes {
    __typename
    ... on IssueComment { id databaseId author { ${ACTOR} } body createdAt url viewerCanUpdate viewerCanDelete }
    ... on PullRequestReview { id author { ${ACTOR} } state body submittedAt url viewerCanUpdate }
    ... on PullRequestCommit { commit { oid abbreviatedOid messageHeadline committedDate author { name user { ${ACTOR} } } } }
    ... on LabeledEvent { actor { ${ACTOR} } createdAt label { name color } }
    ... on UnlabeledEvent { actor { ${ACTOR} } createdAt label { name color } }
    ... on ReviewRequestedEvent { actor { ${ACTOR} } createdAt requestedReviewer { ... on User { login } ... on Team { name } } }
    ... on ReviewRequestRemovedEvent { actor { ${ACTOR} } createdAt requestedReviewer { ... on User { login } ... on Team { name } } }
    ... on ReviewDismissedEvent { actor { ${ACTOR} } createdAt dismissalMessage review { author { login } } }
    ... on MergedEvent { actor { ${ACTOR} } createdAt mergeRefName commit { abbreviatedOid } }
    ... on ClosedEvent { actor { ${ACTOR} } createdAt }
    ... on ReopenedEvent { actor { ${ACTOR} } createdAt }
    ... on HeadRefForcePushedEvent { actor { ${ACTOR} } createdAt beforeCommit { abbreviatedOid } afterCommit { abbreviatedOid } }
    ... on ReadyForReviewEvent { actor { ${ACTOR} } createdAt }
    ... on ConvertToDraftEvent { actor { ${ACTOR} } createdAt }
    ... on AssignedEvent { actor { ${ACTOR} } createdAt assignee { ... on User { login } } }
    ... on UnassignedEvent { actor { ${ACTOR} } createdAt assignee { ... on User { login } } }
    ... on BaseRefChangedEvent { actor { ${ACTOR} } createdAt previousRefName currentRefName }
    ... on AutoMergeEnabledEvent { actor { ${ACTOR} } createdAt }
    ... on AutoMergeDisabledEvent { actor { ${ACTOR} } createdAt }
    ... on HeadRefDeletedEvent { actor { ${ACTOR} } createdAt headRefName }
    ... on RenamedTitleEvent { actor { ${ACTOR} } createdAt previousTitle currentTitle }
    ... on MilestonedEvent { actor { ${ACTOR} } createdAt milestoneTitle }
    ... on CrossReferencedEvent { actor { ${ACTOR} } createdAt source { ... on PullRequest { title url number repository { nameWithOwner } } ... on Issue { title url number repository { nameWithOwner } } } }
  } }
  checks: commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { nodes {
    __typename
    ... on CheckRun { name status conclusion detailsUrl startedAt completedAt isRequired(pullRequestNumber: $number) summary
      checkSuite { workflowRun { databaseId event workflow { name } } } }
    ... on StatusContext { context state targetUrl description isRequired(pullRequestNumber: $number) } } } } } } }
} } }`;

const FILES_QUERY = `query($url: URI!, $after: String) { resource(url: $url) { ... on PullRequest {
  files(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { path viewerViewedState } } } } }`;

const REPO_META_QUERY = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) {
  labels(first: 100, orderBy: { field: NAME, direction: ASC }) { nodes { name color description } }
  assignableUsers(first: 100) { nodes { login avatarUrl name } }
  milestones(first: 30, states: OPEN, orderBy: { field: DUE_DATE, direction: ASC }) { nodes { title number } }
  refs(refPrefix: "refs/heads/", first: 100, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) { nodes { name } } } }`;

function graphqlArgs(query, variables) {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [name, value] of Object.entries(variables)) {
    if (value !== undefined && value !== null) args.push(typeof value === 'number' ? '-F' : '-f', `${name}=${value}`);
  }
  return args;
}

async function graphql(query, variables) {
  const body = JSON.parse(await run('gh', graphqlArgs(query, variables)));
  if (!body.data) throw new Error((body.errors ?? []).map((one) => one.message).join('; ') || 'resposta vazia do GitHub');
  return body.data;
}

const actor = (one) => ({ login: one?.login ?? 'ghost', avatar: one?.avatarUrl ?? '' });

function rollupState(node) {
  return node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? 'NONE';
}

function reviewerOf(node) {
  const who = node.requestedReviewer;
  return { login: who?.login ?? who?.name ?? '', avatar: who?.avatarUrl ?? '', isTeam: !who?.login };
}

function toPullRequest(node) {
  return {
    url: node.url,
    number: node.number,
    title: node.title,
    repo: node.repository.name,
    nameWithOwner: node.repository.nameWithOwner,
    author: node.author?.login ?? 'ghost',
    avatar: node.author?.avatarUrl ?? '',
    isDraft: node.isDraft,
    state: node.state,
    updatedAt: node.updatedAt,
    createdAt: node.createdAt,
    base: node.baseRefName,
    head: node.headRefName,
    headOid: node.headRefOid,
    additions: node.additions,
    deletions: node.deletions,
    changedFiles: node.changedFiles,
    comments: node.totalCommentsCount ?? 0,
    checks: rollupState(node),
    review: node.reviewDecision ?? 'NONE',
    hasConflict: node.mergeable === 'CONFLICTING',
    labels: (node.labels?.nodes ?? []).map((label) => ({ name: label.name, color: label.color, description: label.description ?? '' })),
    requested: (node.reviewRequests?.nodes ?? []).map(reviewerOf).filter((one) => one.login),
    reviewers: (node.latestReviews?.nodes ?? []).map((one) => ({ ...actor(one.author), state: one.state, at: one.submittedAt })),
    lastCommitAt: node.commits?.nodes?.[0]?.commit?.committedDate,
  };
}

async function searchPullRequests(query) {
  const data = await graphql(LIST_QUERY, { q: `is:pr is:open ${query} sort:updated-desc` });
  return data.search.nodes.filter((node) => node.url).map(toPullRequest);
}

async function loadPullRef(url) {
  const view = JSON.parse(await run('gh', ['pr', 'view', url, '--json', 'number,title,url,author,baseRefName,headRefName,headRefOid,state,isDraft']));
  const nameWithOwner = /github\.com\/([^/]+\/[^/]+)\/pull\//i.exec(view.url)?.[1] ?? '';
  return {
    url: view.url,
    number: view.number,
    title: view.title,
    repo: nameWithOwner.split('/')[1] ?? '',
    nameWithOwner,
    author: view.author?.login ?? 'ghost',
    base: view.baseRefName,
    head: view.headRefName,
    headOid: view.headRefOid,
    state: view.state,
    isDraft: view.isDraft,
  };
}

function checkRunState(status, conclusion) {
  if (status !== 'COMPLETED') return 'running';
  if (conclusion === 'SUCCESS') return 'ok';
  if (conclusion === 'SKIPPED' || conclusion === 'NEUTRAL') return 'skipped';
  if (conclusion === 'CANCELLED') return 'cancelled';
  return 'failed';
}

function statusState(state) {
  if (state === 'SUCCESS') return 'ok';
  if (state === 'FAILURE' || state === 'ERROR') return 'failed';
  return 'running';
}

const CHECK_ORDER = { failed: 0, cancelled: 1, running: 2, ok: 3, skipped: 4 };

function toCheck(node) {
  if (node.__typename === 'StatusContext') {
    return { name: node.context, group: '', state: statusState(node.state), url: node.targetUrl, detail: node.description ?? '', required: node.isRequired };
  }
  return {
    name: node.name,
    group: node.checkSuite?.workflowRun?.workflow?.name ?? '',
    event: node.checkSuite?.workflowRun?.event ?? '',
    state: checkRunState(node.status, node.conclusion),
    url: node.detailsUrl,
    runId: node.checkSuite?.workflowRun?.databaseId,
    startedAt: node.startedAt,
    completedAt: node.completedAt,
    detail: node.summary ?? '',
    required: node.isRequired,
  };
}

function toEvent(node) {
  const base = { type: node.__typename, at: node.createdAt ?? node.submittedAt, actor: actor(node.actor ?? node.author) };
  switch (node.__typename) {
    case 'IssueComment':
      return { ...base, id: node.id, databaseId: node.databaseId, body: node.body, url: node.url, canEdit: node.viewerCanUpdate, canDelete: node.viewerCanDelete };
    case 'PullRequestReview':
      return { ...base, id: node.id, state: node.state, body: node.body ?? '', url: node.url, canEdit: node.viewerCanUpdate };
    case 'PullRequestCommit': {
      const commit = node.commit;
      return { ...base, at: commit.committedDate, actor: commit.author?.user ? actor(commit.author.user) : { login: commit.author?.name ?? '?', avatar: '' }, sha: commit.abbreviatedOid, message: commit.messageHeadline };
    }
    case 'LabeledEvent':
    case 'UnlabeledEvent':
      return { ...base, label: node.label };
    case 'ReviewRequestedEvent':
    case 'ReviewRequestRemovedEvent':
      return { ...base, target: node.requestedReviewer?.login ?? node.requestedReviewer?.name ?? '' };
    case 'ReviewDismissedEvent':
      return { ...base, target: node.review?.author?.login ?? '', message: node.dismissalMessage ?? '' };
    case 'MergedEvent':
      return { ...base, sha: node.commit?.abbreviatedOid ?? '', target: node.mergeRefName };
    case 'HeadRefForcePushedEvent':
      return { ...base, from: node.beforeCommit?.abbreviatedOid ?? '', to: node.afterCommit?.abbreviatedOid ?? '' };
    case 'AssignedEvent':
    case 'UnassignedEvent':
      return { ...base, target: node.assignee?.login ?? '' };
    case 'BaseRefChangedEvent':
      return { ...base, from: node.previousRefName, to: node.currentRefName };
    case 'HeadRefDeletedEvent':
      return { ...base, target: node.headRefName };
    case 'RenamedTitleEvent':
      return { ...base, from: node.previousTitle, to: node.currentTitle };
    case 'MilestonedEvent':
      return { ...base, target: node.milestoneTitle };
    case 'CrossReferencedEvent':
      return { ...base, source: node.source?.url ? { title: node.source.title, url: node.source.url, number: node.source.number, repo: node.source.repository?.nameWithOwner } : undefined };
    default:
      return base;
  }
}

function mergeMethods(repository) {
  const methods = [];
  if (repository.mergeCommitAllowed) methods.push('merge');
  if (repository.squashMergeAllowed) methods.push('squash');
  if (repository.rebaseMergeAllowed) methods.push('rebase');
  return methods;
}

async function loadDetail(url) {
  const data = await graphql(DETAIL_QUERY, { url, number: Number(/\/pull\/(\d+)/.exec(url)?.[1]) });
  const node = data.resource;
  if (!node?.url) throw new Error(`não achei a PR ${url}`);
  const rollup = node.checks.nodes[0]?.commit?.statusCheckRollup;
  const checks = (rollup?.contexts?.nodes ?? []).map(toCheck).sort((a, b) => CHECK_ORDER[a.state] - CHECK_ORDER[b.state]);
  const protection = node.baseRef?.branchProtectionRule;
  const opinions = node.latestOpinionatedReviews.nodes.length ? node.latestOpinionatedReviews.nodes : node.latestReviews.nodes;
  return {
    ...toPullRequest({ ...node, commits: { nodes: [{ commit: { statusCheckRollup: rollup } }] } }),
    id: node.id,
    viewer: actor(data.viewer),
    body: node.body,
    merged: node.merged,
    mergedAt: node.mergedAt,
    mergedBy: node.mergedBy ? actor(node.mergedBy) : undefined,
    closedAt: node.closedAt,
    locked: node.locked,
    mergeState: node.mergeStateStatus,
    mergeable: node.mergeable,
    headOid: node.headRefOid,
    headRepo: node.headRepository?.nameWithOwner ?? node.repository.nameWithOwner,
    isCrossRepository: node.isCrossRepository,
    isMine: node.viewerDidAuthor,
    can: {
      update: node.viewerCanUpdate,
      mergeAsAdmin: node.viewerCanMergeAsAdmin,
      enableAutoMerge: node.viewerCanEnableAutoMerge,
      disableAutoMerge: node.viewerCanDisableAutoMerge,
      updateBranch: node.viewerCanUpdateBranch,
      close: node.viewerCanClose,
      reopen: node.viewerCanReopen,
    },
    permission: node.repository.viewerPermission,
    autoMerge: node.autoMergeRequest ? { method: node.autoMergeRequest.mergeMethod.toLowerCase(), by: node.autoMergeRequest.enabledBy?.login ?? '' } : undefined,
    mergeMethods: mergeMethods(node.repository),
    defaultMergeMethod: (node.repository.viewerDefaultMergeMethod ?? 'MERGE').toLowerCase(),
    deleteBranchOnMerge: node.repository.deleteBranchOnMerge,
    protection: protection
      ? { approvals: protection.requiresApprovingReviews ? protection.requiredApprovingReviewCount : 0, codeOwners: protection.requiresCodeOwnerReviews, statusChecks: protection.requiresStatusChecks }
      : undefined,
    milestone: node.milestone ? { title: node.milestone.title, number: node.milestone.number } : undefined,
    assignees: node.assignees.nodes.map(actor),
    issues: node.closingIssuesReferences.nodes.map((one) => ({ number: one.number, title: one.title, url: one.url, state: one.state })),
    reviews: opinions.map((one) => ({ id: one.id, ...actor(one.author), state: one.state, at: one.submittedAt })),
    threads: node.reviewThreads.nodes.map((thread) => ({
      id: thread.id,
      resolved: thread.isResolved,
      outdated: thread.isOutdated,
      resolvedBy: thread.resolvedBy?.login,
      path: thread.path,
      line: thread.line ?? thread.originalLine,
      side: thread.diffSide,
      reviewId: thread.comments.nodes[0]?.pullRequestReview?.id,
      comments: thread.comments.nodes.map((one) => ({ id: one.id, databaseId: one.databaseId, ...actor(one.author), body: one.body, at: one.createdAt, url: one.url, hunk: one.diffHunk })),
    })),
    commitCount: node.commits.totalCount,
    commitList: node.commits.nodes.map(({ commit }) => ({
      sha: commit.oid,
      short: commit.abbreviatedOid,
      headline: commit.messageHeadline,
      body: commit.messageBody,
      at: commit.committedDate,
      url: commit.url,
      author: commit.author?.user ? actor(commit.author.user) : { login: commit.author?.name ?? '?', avatar: '' },
      checks: commit.statusCheckRollup?.state ?? 'NONE',
    })),
    timelineTotal: node.timelineItems.totalCount,
    timeline: node.timelineItems.nodes.map(toEvent),
    checksList: checks,
    failedRunIds: [...new Set(checks.filter((one) => one.state === 'failed' && one.runId).map((one) => one.runId))],
  };
}

async function loadFiles(url, nameWithOwner, number) {
  const viewed = new Map();
  let after;
  for (let page = 0; page < 10; page++) {
    const data = await graphql(FILES_QUERY, { url, after });
    const files = data.resource.files;
    for (const file of files.nodes) viewed.set(file.path, file.viewerViewedState);
    if (!files.pageInfo.hasNextPage) break;
    after = files.pageInfo.endCursor;
  }
  const list = await listFiles(nameWithOwner, number);
  return list.map((file) => ({
    path: file.filename,
    previous: file.previous_filename,
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    patch: file.patch ?? '',
    viewed: viewed.get(file.filename) === 'VIEWED',
  }));
}

async function listFiles(nameWithOwner, number) {
  const out = await run('gh', ['api', '--paginate', `repos/${nameWithOwner}/pulls/${number}/files?per_page=100`]);
  return JSON.parse(out.replace(/\]\s*\[/g, ','));
}

async function prepareReview({ nameWithOwner, number, decision, summary, findings }) {
  const [head, list] = await Promise.all([
    run('gh', ['api', `repos/${nameWithOwner}/pulls/${number}`, '--jq', '.head.sha']),
    findings?.length ? listFiles(nameWithOwner, number) : [],
  ]);
  const files = list.map((file) => ({ path: file.filename, patch: file.patch ?? '' }));
  const review = buildReview({ decision, summary, findings, files, commitId: head.trim() });
  return { ...review, args: ['api', '-X', 'POST', `repos/${nameWithOwner}/pulls/${number}/reviews`, '--input', '-'], input: JSON.stringify(review.payload) };
}

async function loadRepoMeta(nameWithOwner) {
  const [owner, name] = nameWithOwner.split('/');
  const repo = (await graphql(REPO_META_QUERY, { owner, name })).repository;
  return {
    labels: repo.labels.nodes,
    users: repo.assignableUsers.nodes.map((one) => ({ login: one.login, avatar: one.avatarUrl, name: one.name ?? '' })),
    milestones: repo.milestones.nodes,
    branches: repo.refs.nodes.map((one) => one.name),
  };
}

const MUTATIONS = {
  resolveThread: 'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }',
  unresolveThread: 'mutation($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { thread { id } } }',
  replyThread: 'mutation($id: ID!, $body: String!) { addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $id, body: $body }) { comment { id } } }',
  markViewed: 'mutation($id: ID!, $path: String!) { markFileAsViewed(input: { pullRequestId: $id, path: $path }) { clientMutationId } }',
  unmarkViewed: 'mutation($id: ID!, $path: String!) { unmarkFileAsViewed(input: { pullRequestId: $id, path: $path }) { clientMutationId } }',
  editComment: 'mutation($id: ID!, $body: String!) { updateIssueComment(input: { id: $id, body: $body }) { clientMutationId } }',
  deleteComment: 'mutation($id: ID!) { deleteIssueComment(input: { id: $id }) { clientMutationId } }',
  editReviewComment: 'mutation($id: ID!, $body: String!) { updatePullRequestReviewComment(input: { pullRequestReviewCommentId: $id, body: $body }) { clientMutationId } }',
  deleteReviewComment: 'mutation($id: ID!) { deletePullRequestReviewComment(input: { id: $id }) { clientMutationId } }',
};

function mergeArgs({ url, method, admin, auto, deleteBranch, subject, body }) {
  const args = ['pr', 'merge', url, `--${method ?? 'merge'}`];
  if (admin) args.push('--admin');
  if (auto) args.push('--auto');
  if (deleteBranch) args.push('--delete-branch');
  if (subject) args.push('--subject', subject);
  if (body) args.push('--body', body);
  return args;
}

const ACTIONS = {
  approve: ({ url, body }) => ['pr', 'review', url, '--approve', ...(body ? ['--body', body] : [])],
  requestChanges: ({ url, body }) => ['pr', 'review', url, '--request-changes', '--body', body],
  reviewComment: ({ url, body }) => ['pr', 'review', url, '--comment', '--body', body],
  comment: ({ url, body }) => ['pr', 'comment', url, '--body', body],
  addReviewer: ({ url, login }) => ['pr', 'edit', url, '--add-reviewer', login],
  removeReviewer: ({ url, login }) => ['pr', 'edit', url, '--remove-reviewer', login],
  addLabel: ({ url, label }) => ['pr', 'edit', url, '--add-label', label],
  removeLabel: ({ url, label }) => ['pr', 'edit', url, '--remove-label', label],
  addAssignee: ({ url, login }) => ['pr', 'edit', url, '--add-assignee', login],
  removeAssignee: ({ url, login }) => ['pr', 'edit', url, '--remove-assignee', login],
  setMilestone: ({ url, title }) => ['pr', 'edit', url, '--milestone', title],
  removeMilestone: ({ url }) => ['pr', 'edit', url, '--remove-milestone'],
  editTitle: ({ url, title }) => ['pr', 'edit', url, '--title', title],
  editBody: ({ url, body }) => ['pr', 'edit', url, '--body', body],
  changeBase: ({ url, base }) => ['pr', 'edit', url, '--base', base],
  editMany: ({ url, addLabels = [], removeLabels = [], addReviewers = [], removeReviewers = [], addAssignees = [], removeAssignees = [] }) => [
    'pr', 'edit', url,
    ...addLabels.flatMap((one) => ['--add-label', one]),
    ...removeLabels.flatMap((one) => ['--remove-label', one]),
    ...addReviewers.flatMap((one) => ['--add-reviewer', one]),
    ...removeReviewers.flatMap((one) => ['--remove-reviewer', one]),
    ...addAssignees.flatMap((one) => ['--add-assignee', one]),
    ...removeAssignees.flatMap((one) => ['--remove-assignee', one]),
  ],
  ready: ({ url }) => ['pr', 'ready', url],
  draft: ({ url }) => ['pr', 'ready', url, '--undo'],
  merge: mergeArgs,
  disableAutoMerge: ({ url }) => ['pr', 'merge', url, '--disable-auto'],
  updateBranch: ({ url, rebase }) => ['pr', 'update-branch', url, ...(rebase ? ['--rebase'] : [])],
  close: ({ url, body, deleteBranch }) => ['pr', 'close', url, ...(body ? ['--comment', body] : []), ...(deleteBranch ? ['--delete-branch'] : [])],
  reopen: ({ url }) => ['pr', 'reopen', url],
  lineComment: ({ nameWithOwner, number, body, commitId, path, line, side }) => [
    'api', '-X', 'POST', `repos/${nameWithOwner}/pulls/${number}/comments`,
    '-f', `body=${body}`, '-f', `commit_id=${commitId}`, '-f', `path=${path}`, '-F', `line=${line}`, '-f', `side=${side}`,
  ],
  dismissReview: ({ nameWithOwner, number, reviewDatabaseId, message }) => [
    'api', '-X', 'PUT', `repos/${nameWithOwner}/pulls/${number}/reviews/${reviewDatabaseId}/dismissals`, '-f', `message=${message}`, '-f', 'event=DISMISS',
  ],
  deleteBranch: ({ headRepo, head }) => ['api', '-X', 'DELETE', `repos/${headRepo}/git/refs/heads/${head}`],
};

async function runAction(kind, payload) {
  if (kind === 'rerun') {
    await Promise.all(payload.runIds.map((id) => run('gh', ['run', 'rerun', String(id), '--failed', '-R', payload.nameWithOwner])));
    return;
  }
  if (kind === 'rerunAll') {
    await Promise.all(payload.runIds.map((id) => run('gh', ['run', 'rerun', String(id), '-R', payload.nameWithOwner])));
    return;
  }
  if (kind === 'submitReview') {
    const { args, input } = await prepareReview(payload);
    await run('gh', args, undefined, input);
    return;
  }
  if (kind === 'dismissReview') {
    const id = await reviewDatabaseId(payload.reviewId);
    await run('gh', ACTIONS.dismissReview({ ...payload, reviewDatabaseId: id }));
    return;
  }
  if (MUTATIONS[kind]) {
    await graphql(MUTATIONS[kind], payload.variables);
    return;
  }
  const build = ACTIONS[kind];
  if (!build) throw new Error(`ação desconhecida: ${kind}`);
  await run('gh', build(payload));
}

async function reviewDatabaseId(nodeId) {
  const data = await graphql('query($id: ID!) { node(id: $id) { ... on PullRequestReview { databaseId } } }', { id: nodeId });
  return data.node.databaseId;
}

module.exports = { searchPullRequests, loadPullRef, loadDetail, loadFiles, loadRepoMeta, runAction, prepareReview, graphql };
