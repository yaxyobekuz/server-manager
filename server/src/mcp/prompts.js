/**
 * Prompts: the jobs people actually bring to this panel, written out as the
 * order of work rather than left to be rediscovered each time.
 *
 * A client offers these as slash commands or starters. They matter less for
 * the words and more for the sequence — "read the build log BEFORE
 * redeploying", "check DNS before blaming certbot" — which is the part a
 * model has no way to know from a tool list.
 */

export const PROMPTS = [
  {
    name: 'diagnose_deploy',
    title: 'Why did the deploy fail?',
    description: 'Work out why a service failed to deploy, from the build log, and say what to do about it.',
    arguments: [{ name: 'service', description: 'Service as "Project/service"', required: true }],
    text: `The service {{service}} failed to deploy. Find out why.

Start with get_deployment on {{service}} — that is the build log, and the answer is almost always in
its last twenty lines. If the build itself succeeded but the process is not up, read get_logs next:
a build that passes and a process that exits are two different failures.

Then check the obvious culprits before guessing: get_variables for a missing or empty variable the
build needs, git_status for what is actually checked out, list_deployments to see whether this ever
worked and what changed since the last one that did.

Tell me the cause in one or two sentences, quote the lines that show it, and say what you would do.
Do not redeploy to "see if it works" — if the fix is obvious and small, say what it is and ask.`,
  },
  {
    name: 'health_check',
    title: 'Check the whole server',
    description: 'A sweep of the machine: load, processes in trouble, failing deploys, domains about to expire.',
    arguments: [],
    text: `Give me a health check of this server.

Work through it in this order and keep it short:
1. statistics_overview — load, memory, disk. Flag disk over 85% as something to act on now.
2. list_processes — anything errored or stopped that should not be, and anything whose restart count
   is high against a short uptime (that is a crash loop, not a restart).
3. For each service that looks wrong, get_logs and say what it is complaining about.
4. list_projects — any service whose last deployment failed.
5. list_domains — certificates expiring within 20 days, and any domain serving plain HTTP that was
   meant to have HTTPS.

Finish with a list of what needs doing, worst first. Change nothing without asking.`,
  },
  {
    name: 'investigate_errors',
    title: 'What is this app complaining about?',
    description: "Read a service's runtime logs and explain the errors it is producing.",
    arguments: [
      { name: 'service', description: 'Service as "Project/service"', required: true },
      { name: 'focus', description: 'A word to grep for, if you already suspect something', required: false },
    ],
    text: `Look into what {{service}} is logging{{focus_clause}}.

Read get_logs with a decent number of lines, stderr especially. Group what you find: the same stack
trace forty times is one problem, not forty. For each group say what it means, how often it appears,
and whether it is fatal or noise.

Cross-check what the logs suggest: get_metrics if it looks like memory or CPU, get_traffic if it
looks like load or a bad upstream, get_variables if it looks like configuration. If something there
confirms it, say so with the number.

End with: what is actually broken, what is cosmetic, and the single next step.`,
  },
  {
    name: 'set_up_service',
    title: 'Put a new app on this server',
    description: 'Create a service from a repo, deploy it, give it a domain, and verify it answers.',
    arguments: [
      { name: 'repo', description: 'GitHub repo URL or owner/name', required: true },
      { name: 'project', description: 'Project to put it in (an existing one, or a new name)', required: false },
      { name: 'domain', description: 'Hostname it should answer on', required: false },
    ],
    text: `Set up {{repo}} on this server{{project_clause}}{{domain_clause}}.

Do it in this order, and stop at anything that needs a decision:
1. list_projects to see what is here and whether the project exists already.
2. create_project if it does not, then create_service — leave build and start commands empty unless
   the repo needs something unusual; they are detected from the code.
3. If the app needs environment variables, ask me for them rather than inventing values, then
   set_variables.
4. deploy_service and wait. If it fails, diagnose it from the build log before trying again.
5. Only once it is up: add_domain, then domain_status to confirm the certificate really arrived.
   DNS is mine to point at this server — if it does not resolve here yet, say so and leave the
   domain on HTTP for repair_domain later.
6. get_logs at the end and tell me it is actually serving, not just running.`,
  },
  {
    name: 'capacity_review',
    title: 'What is eating this server?',
    description: 'Compare projects by CPU, memory, disk and traffic, and say what to do about the heaviest.',
    arguments: [{ name: 'month', description: 'YYYY-MM for a past month; omit for right now', required: false }],
    text: `Work out what is using this server{{month_clause}}.

project_usage for the comparison, storage_usage for the disk side, statistics_overview for what the
machine has in total. Then for the top two or three: get_metrics for the shape of their usage
(average against peak matters more than the current number) and get_traffic for whether the load is
real traffic or the app misbehaving.

Tell me where it is going, whether anything is out of proportion to what it does, and what would
actually free something up. Be concrete — "node_modules in four stale service folders, 2.1 GB" beats
"consider cleaning up disk".`,
  },
];

/**
 * Fill a prompt in.
 *
 * Optional arguments appear as `{{name_clause}}`: present, they read as a
 * sentence; absent, they vanish rather than leaving "undefined" in the text
 * for the model to puzzle over.
 */
export function renderPrompt(prompt, args = {}) {
  const value = (k) => String(args[k] ?? '').trim();
  const clauses = {
    focus_clause: value('focus') ? `, paying attention to anything about "${value('focus')}"` : '',
    project_clause: value('project') ? ` in the project "${value('project')}"` : '',
    domain_clause: value('domain') ? `, served at ${value('domain')}` : '',
    month_clause: value('month') ? ` during ${value('month')}` : ' right now',
  };
  return prompt.text.replace(/\{\{(\w+)\}\}/g, (whole, key) => {
    if (key in clauses) return clauses[key];
    return value(key) || whole;
  });
}
