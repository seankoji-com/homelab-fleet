# Relay

Relay shows which GitHub Actions jobs are waiting for self-hosted runners, why each one is waiting and what to do next.

This repository holds two separate products that share one live view.

| | Private view | Relay for households |
|---|---|---|
| Who uses it | The owner only | Anyone who signs up on a server you run |
| Code | `api/`, `collector/` | `saas/` |
| Sign-in | Cloudflare Access | Email and password |
| Storage | Vercel Runtime Cache, one hour | One SQLite file, 90 days of history |
| Alerts and billing | None | Alerts, and a simulated US$5 subscription |

They share `lib/live.html`, `lib/hardware.html` and `lib/diagnosis.js`. They never share data, keys or sign-in. The Vercel deployment leaves out `saas/`.

## Relay for households

### Try it on this machine

You need Node 24.

```sh
npm ci --ignore-scripts
npm run saas:local
```

Open http://127.0.0.1:4310 and create a household. Local mode opens sign-up, simulates billing and allows alerts to addresses on your own network. It only listens on this machine. Data is kept in `.saas/relay.sqlite`, so it survives a restart.

### Connect runners

The setup page gives you three commands. They download `relay-collector.mjs`, pair it with a one-time code and start it.

- The collector is one file with no dependencies. It needs Node 22 or later and runs on Linux, macOS or Windows.
- It reads GitHub with GET requests only. Your GitHub token stays in `~/.relay` on that machine, or comes from `gh` with `--use-gh`.
- It sends repository, job, step and runner names, run numbers, labels, results and times. It never sends code, logs or the token.
- Workflow and branch names are your choice, because a branch can be named after something you have not announced. They are off until somebody ticks the box on the setup page, and a yes counts for one GitHub account only. The pair command there always says what the box says: when the box changes, the page gets a new command and the code in the old one stops working. Relay also drops these names if a collector sends them without that choice. Later, run `node relay-collector.mjs names on`, `names off`, `names workflow` or `names branch`. A running collector follows from its next round, and Relay then clears the stored names that are no longer sent. Settings shows what each collector sends, and lists the names that are still stored, by account, with a button that clears them. That works for a machine that is already disconnected too.
- `node relay-collector.mjs service` writes a systemd or launchd entry, or prints a Task Scheduler command. It also prints how to start it, restart it and read its log.
- An older collector keeps working, without workflow and branch names. Settings says so and gives the command that downloads the new one. Names that were stored before Relay asked stay until you press "Clear names", and Settings says how many there are. After that it sends run numbers, and no workflow or branch names until you turn them on. Without run numbers the queue tells two alike jobs apart by the end of their run ID.
- `node relay-collector.mjs check` tests GitHub access and names any missing permission.
- In an organisation, the collector reads shared runners. If some runners are registered to single repositories, pair with `--repos a,b` and also grant repository Administration, read-only. Without that, Relay does not know those runners exist and may report that nothing matches.
- For a second GitHub account, set `RELAY_HOME` to another folder and pair again.

If GitHub rejects the token, the collector stops using it, tells Relay and resumes when you replace the token file. If Relay is down, finished jobs wait on disk and are sent later. After you disconnect a machine in Settings, its next upload is refused.

### What opens an alert

| Alert | When |
|---|---|
| No match | No runner has a job's labels, or the runner that should have been created for it has not come |
| Offline | The only matching runner has been offline for two minutes |
| Held back | A matching runner has been idle for three minutes and has not taken the job, and nothing else can run it. If other runners work, once the job has waited 15 minutes |
| Long wait | A job has waited 15 minutes for a busy runner, or longer than you or Relay set as normal for its labels. Also if nothing in a line has started for that long because each job gave up while it waited. Lines behind the same held runners share one alert |
| Not moving | A problem was fixed, but none of the jobs behind it has started for an hour |
| Stalled | A job has run 1.5 times its usual time, or two hours with no history |
| Runner lost | A runner went offline during a job |
| All offline | Every runner of an account has been offline for 10 minutes, whether or not a job is waiting |
| No runners | GitHub has stopped listing the last runner of an account, after it went offline |
| Silent collector | Nothing heard for 10 minutes |
| GitHub access | The token was rejected or lacks a permission |

You can change the minutes in Settings. A partial or missing reading never closes an alert.

A runner is identified by its account, repository and name together. One machine registered to three repositories is three registrations, each with its own state, jobs and downtime.

### What one alert covers, and how it ends

One problem is one alert. It reminds you daily while it needs you, and speaks again sooner if the queue really gets worse.

- **Getting worse.** A line behind busy runners is news again when its oldest job has waited 1, 3, 6, 12 or 24 hours. Any waiting queue is, once it holds twice as many jobs as you last heard, and at least ten more. The message starts with the numbers and says what you last heard. After each one the gap to the next grows: at least 30 minutes, then 2, 4 and 6 hours. The alert's page says which mark comes next.
- **Repeated pushes.** If a job ends without running, the alert stays under "Still watching" while its cause remains, and the next job stuck the same way joins it. You hear about it again if that job waits 15 minutes, or your own limit if that is longer. After each such message the pause before the next one grows: 30 minutes, then 2, 4 and 6 hours. It starts again after a day without one. When a pause will outlast the usual 15 minutes, the message says until when. A pause that was not announced does not hold back a promise. The alert closes after a day with no such job, or after 6 hours for long waits and held-back jobs.
- **A new cause.** If the same job starts waiting for a different reason, the same alert is updated and you hear about each cause once.
- **Fixed, with a queue behind it.** When the runner is back or has the label but jobs are still in line, the page says so with the next reading. The message follows once the fix has lasted 2 minutes, half an hour the second time and 6 hours after that. It is not called recovered until the last of those jobs has started. If none of them starts for an hour (or your long-wait limit, if longer), that is a new problem and you hear about it, with what the runner is doing if Relay can see it. If the first problem returns, that is news again.
- **Held-back jobs.** One alert per account, about the runners that took nothing. Another runner is news. Another repository is news only if the runner has been seen at work since, because then the repository is what it refuses. The second message is at least 10 minutes after the first, then 20, 40 and so on. Later jobs that only those idle runners could take share the cause.
- **An idle runner beside working ones.** The jobs are in line, not blocked. The Queue page shows the idle runner after three minutes. The alert waits until a job has waited as long as any other may, and never more than an hour. The long line beside it is part of the same alert, with one set of checks: first the service, then runner group access. It ends when that runner is seen to take a job. A job that starts elsewhere does not end it.
- **Long waits.** One alert per account and set of labels while the line stays long. It is over when nobody in that line has waited more than half your limit, not when the first job starts.
- **One hung job, several lines.** If the same jobs hold every runner of two lines, whatever labels those ask for, they share one alert. It names the runner and the job. It also covers that job running for too long, so you do not get a "Stalled" alert for it later, unless you muted the first one. Lines on different runners keep their own alerts.
- **Separate causes stay separate.** A second machine's trouble never replaces an alert about the first. An alert that became part of another one carries on if it stands alone again, without repeating itself.
- **One collector, several accounts.** Accounts that one machine stopped reporting within 5 minutes of each other share one message out and one back. If only some return, the message waits up to 10 minutes and then says which are missing.
- **One machine, several registrations.** Registrations are covered by one alert only if they share a name and platform, and Relay saw them go offline within five minutes of each other. A shared name alone is never enough. The alert recovers only when every registration that was needed is back.
- **Several machines at once.** Each keeps its own alert and page. Outages that began within 5 minutes of each other, or came up in one reading, go out as one message that names every machine and its waiting job. The first stuck job is reported at once, with any other machine that went offline at about the same time. Jobs that then get stuck on a machine already named share one follow-up up to 10 minutes later. News that part of them is back waits up to 10 minutes for the rest, and is withdrawn if that machine drops again. Relay says when machines went offline, never why.
- **A problem that keeps coming back.** The second time within 6 hours, it has to stay clear for an hour before Relay calls it recovered. After that, 6 hours.

| Ends as | Webhook `event` | When |
|---|---|---|
| Recovered | `resolved` | Relay saw it fixed: the runner is back, a runner has the label, or the job started. Never while its job still waits |
| Not fixed, quiet | `ended`, once | Its jobs ended without running, and the cause was never seen to clear |
| Runner removed | `ended` | GitHub stopped listing the runner while it was offline |
| Ended | `ended` | A slow job failed, was cancelled or timed out |
| No longer watched | None | You disconnected the collector |

The other events are `opened`, `changed` (same alert, new cause), `worse` (same cause, clearly more jobs or longer waits), `eased` (fixed, jobs still in line), `reminder`, `learned`, `plan`, `weekly` and `test`.

`learned` says that Relay now treats a longer wait as normal for one line. It is not an alert and nothing has to be done. Its `title` names the limit and the line, `text` says what it was learned from, and `url` leads to the setting. `incident` is the last alert it was learned from, with `event` set to `learned`. There is no `incidents` list. It is sent only to a route that did not get the same news with a recovery, so most households see it rarely.

**What you hear, and when.** Every open alert's page has a line for each route: whether it was told, why Relay is holding back, and when the next message comes if nothing changes. The same rules decide the messages, and the page is worked out again when you mute, unmute or change a setting, so the page and a message never promise different things. "Nothing else looks broken" is said only after a complete reading of every repository, with every runner online and no other alert open.

One message can cover several alerts. A webhook gets all of them in `incidents`, each with its own `id`, `event`, `title`, `why`, `todo`, `command` and `url`. `event` and `incident` describe the most pressing one. `asOf` is the time of the reading behind the message.

### What is normal in your house

Relay can't know what you intend, so it asks where the question comes up. Every answer is listed on the Alerts page, can be changed in Settings, and is dated in Trends.

- **A runner kept idle on purpose.** Say so with one tap on its card in Queue, on the alert's page or in Settings. Relay then stops expecting it to take jobs from repositories that it was passing over. It still reports the runner if it stops taking work from repositories it has served, or if nothing else can run a job. If it is no longer meant to do some of that work, one tap on the same card or page says so. This is offered for runners that a whole organisation shares, because only those can be kept from a repository.
- **A wait that is normal.** An alert about a long wait asks whether that is usual for those labels, and suggests a number. Other labels keep the general limit.
- **Learned waits.** If one line goes over its limit at least three times in a week, over 20 hours or more, and clears by itself each time with every matching runner working, Relay allows a fifth more than the longest of the last three waits. It says so in that recovery message. A route that does not get that message, because you muted the alert or it came and went in quiet hours that hold everything, gets a message of its own (`learned`). If the route was down until every try had failed, Relay sends it again once the route works, or a day later, for two weeks. Changing the limit yourself withdraws it. When the house grows it can do so again, never beyond an hour, and then says that the line is getting slower. It never moves a limit that you set. Leave the number empty in Settings to go back to the general limit. Relay then won't learn that line again.
- **When a runner has left.** For a week after a matching runner was removed from GitHub or lost its labels, a longer wait is not learned. The alert names the runner and says how to get it back. A runner that was replaced, or had been offline for a day before it was removed, does not count.
- **Once a day.** After three such alerts in a week that Relay may not learn from, or not yet, it messages you about that line at most once a day and says so. The Alerts page still shows every one. You hear at once if a job waits longer than Relay would have learned from those alerts (an hour at most), many more jobs join, a runner stops, or nothing in that line starts for half as long again as it ever did in them. That last one is how a hung runner looks.
- **Runners created for one job.** GitHub marks them as ephemeral. Relay remembers their labels, how many it has seen at once and how long one usually takes to start, waits twice that (5 to 15 minutes, or 10 without history), and then says that none has started. Time that a job spent queueing for a place is not counted as start time. With as many running as Relay has ever seen, it says after about two minutes that they may be at their maximum. It doesn't tell you to wake or register a runner that was meant to disappear. Three recent jobs on runners that were never listed for long count as the same sign. The first job ever with a new label can still bring one alert. If an ordinary runner that does this work is off or was removed this week, it is named first, until three such runners have done its work since. One or two may be somebody clearing urgent jobs by hand.
- **An ordinary runner that is offline comes first.** If a registered runner matches a job and is off, or was removed within the week, Relay names it, even if you once tried a one-job runner with the same labels. Created runners count as the usual way only if one has started such a job since that runner went away, or if they ran at least five of the last ten and one within a week. Then the message starts with whatever creates them and offers the other machine second.
- **Muting** covers one alert, including word that it gets worse. The next alert like it is not muted, so use the answers above for something that is normal.

### Quiet hours

Quiet hours are off until you set them in Settings. You choose the times, the days they start on and a time zone. The end follows the clock on the wall, including when clocks change.

- **In both modes** a machine may be off. An offline runner that no job needs, or a quiet collector, is not a problem until quiet hours are over and it has had its usual minutes to come back.
- **"Still message me if a job is stuck"** sends every other alert as usual.
- **"Hold every alert until the end"** also holds messages. At the end Relay sends one message with current details. A problem that was fixed by then is left out. If its jobs gave up but the cause is still there, you hear that. Retries of earlier messages wait as well.
- **The weekly summary** waits for quiet hours to end in both modes.
- The Alerts page always shows everything. Plan messages are never held.

If a machine goes offline at about the same time on three days, the alert suggests quiet hours.

### Delivery

Alerts go to ntfy, Discord, Slack or a webhook signed with HMAC-SHA256. Failed messages are retried ten times over about seven hours, never more than an hour apart. When a route works again, everything waiting for a retry goes at once. A route that fails gets a pause, or the one it asks for, before anything else is sent to it.

**Late messages.** While a message waits for quiet hours or another try, each check brings its details up to date. If it still says the same thing it keeps its ID and its place in the retries. If the cause changed or the problem ended, a new message with a new ID takes its place, so nobody gets an alert that is already over. A route that was down for the whole problem gets one message that says how it ended and what it was. An alert that was not delivered stays back while its problem looks fixed, also if the collector stops at that moment. If there has been no newer reading for five minutes, the title starts with "As of" and the time, on your quiet-hours clock or in UTC, and the text says how old it is.

**What counts as heard.** Relay keeps, for each route, which causes its delivered messages named. A message that was withdrawn, refused or failed every try counts for nothing. If good news may have arrived although nobody confirmed it, Relay allows for that and corrects it if it stops being true. Relay says it again when the route works, when another job gets stuck on the same cause, or after a day. It does not repeat it on every reading. A route added while something is wrong hears about it at the next check. A recovery is sent only to routes that heard of the problem. The alert's timeline shows what happened to every message.

Delivery is **at least once**. A message is saved together with its alert, and marked delivered only after the address answers. If Relay stops between those two moments, it sends the message again when it starts. The repeat has the same ID:

- **Webhook:** drop a repeat by `id` in the body, which is also the `X-Relay-Delivery` header.
- **ntfy:** Relay sends the ID as `X-Sequence-ID`. An ntfy server and app that support it replace the first notification.
- **Discord and Slack:** they show a repeat twice.

A weekly summary is optional. It goes out on Mondays at 08:00 in your time zone, or when quiet hours end, with the biggest cause of waiting and what to change.

### Subscription

Billing is simulated. No payment provider is connected and no card details are requested.

- The trial lasts 14 days. A subscription is US$5 a month per household.
- After a declined renewal, Relay retries every two days and keeps working for seven.
- After you cancel, everything works until the paid month ends. Collection and alerts then stop.
- You can read and download history for 30 more days. It is then erased. Restarting before that carries on with the same history.
- Plan news goes to the same routes as alerts: 3 days before a trial ends, when a payment is declined, 2 days before a late plan stops, when Relay stops watching, 7 days before history is erased, and when the plan is active again. It does not depend on the collector. A route added late still gets the news that applies. After the usual tries, a failed message is offered once a day for a week.
- History is never erased without that 7-day warning. If the server was off, erasure moves back to allow for it.

`/test-controls` moves the billing date and sets whether the test card works. The page exists only with test billing.

### Run a server

`npm run saas` starts with sign-up closed and billing off.

| Variable | Meaning |
|---|---|
| `RELAY_DB` | Path to the SQLite file. Default `.saas/relay.sqlite` |
| `PORT`, `RELAY_HOST` | Default `4310` on `127.0.0.1` |
| `RELAY_PUBLIC_URL` | Public https address. Required to listen beyond this machine |
| `RELAY_SIGNUP` | `open` or `closed` |
| `RELAY_BILLING` | `off` or `test` |
| `RELAY_ALLOW_PRIVATE_WEBHOOKS` | `1` allows alerts to private addresses. Leave it off for a shared server |
| `RELAY_TRUST_PROXY` | `1` reads the visitor address from the last `X-Forwarded-For` entry |
| `RELAY_SMTP_HOST`, `RELAY_SMTP_PORT` | Mail server for account recovery. Off unless set. Default port `587`, or `465` with `tls` |
| `RELAY_SMTP_SECURITY` | `starttls` (default) or `tls`. Both require encryption and a valid certificate. `none` works only for a mail server on the same machine |
| `RELAY_SMTP_USER`, `RELAY_SMTP_PASSWORD` or `RELAY_SMTP_PASSWORD_FILE` | Sign-in for the mail server. Leave out if it needs none |
| `RELAY_MAIL_FROM` | Address that account email comes from. Required with a mail server |

Run one server process per database. Back up with `sqlite3 relay.sqlite ".backup copy.sqlite"`. The file holds alert addresses and signing secrets, so protect it.

### Getting back in

A recovery code works after a forgotten password. At sign-up it can be copied or downloaded, and Relay asks for its last 4 characters to check it was saved. It can be reopened for an hour. Someone signed in can make a new one in Settings with their password.

Recovery by email is an optional second way. It is **off until you set a mail server** (see the table above) and needs an https `RELAY_PUBLIC_URL`, because messages carry links. Without one the option is hidden, and a lost code means a lost household. Set one before you open sign-up.

- At start-up Relay signs in to the mail server, sends nothing, and logs whether that worked. Half a configuration stops the server.
- Relay sends only account messages: the code that proves an address, reset links, and notices about changes. If a code cannot be sent, the page says so.
- A failed connection is retried three times in about a minute. A refusal is final. After a rejected password Relay leaves the mail server alone for 10 minutes. Retries are kept in memory, so after a restart people ask for a new link.
- The log names the kind of failure, never an address, a code or a link.
- `npm run saas:local` writes each message to `.saas/mail` and never sends it, whatever is set.
- It has been tested only against a pretend mail server on loopback, not with a real provider.

How it works for a household:

- An address does nothing until its owner, signed in to that household, types the code sent to it. Sending a code needs the current password. It lasts 15 minutes and five tries.
- The reset link lasts 30 minutes, works once, and only the newest counts. Opening it changes nothing. Setting the password signs out every browser and replaces the recovery code.
- The page answers the same whether or not an account exists. Codes and links are stored only as hashes.
- Moving or removing the address, or resetting by email, sends a notice to the address that was in use.
- Anyone who can read that mailbox can take over the household. The settings page says so.

The database upgrades itself when a newer Relay first opens it. An older Relay then refuses to open it, so back it up first.

## Private view

The owner dashboard is served at `/` and the synthetic replay at `/replay`. Replace `example-org` in `collector/poll.mjs`, `collector/scan.mjs` and `api/relay.js` with the GitHub organisation. Configure the upload URL in `collector/send.mjs`. Set the hostname, email, issuer and audience in `lib/security.js` to match your Cloudflare Access application. The example values are placeholders.

The Mac collector reads recent workflow runs and per-attempt jobs through GitHub CLI. It prioritises active and recently pushed repos, rotating through other visible, unarchived repos. It reads the organisation runner list through Fleety's supported read command. These credentials stay on the Mac. A separate Pi invocation sends only aggregate statistics to the local Qwen4 model. No job text enters that prompt.

The collector signs each upload with a local Ed25519 key. The Vercel function verifies the signature and timestamp and keeps a snapshot in Runtime Cache for up to one hour. Eviction leaves an unavailable feed until the next upload. Cloudflare Access allows the configured owner's Google account. The origin also requires the canonical hostname and an Access JWT with the expected issuer, app audience, expiry, type and owner. Direct Vercel aliases accept signed uploads but cannot show the dashboard. Only the Vercel certificate challenge path is exempt from Access.

### Operating the private collector

For a new installation, `node collector/setup.mjs` creates a publisher key pair once. Deploy the matching public key with the API. Do not overwrite an existing key. The deployment contains only the API, lib, package manifests, public placeholder and Vercel configuration. Set `RELAY_PUBLISHER_JWK` on the server to the contents of `.state/publisher.json`. Never upload `.state/publisher.pem`.

`node collector/agent.mjs` generates two launchd plists in the ignored state directory using the current working directory and Node executable. The poll job runs every 75 seconds and the insight job every 600 seconds during this login. A sleeping Mac, logout or removal of the working directory interrupts collection. For persistence the plists and code need a durable installation. Inspect the two local logs for status. If access fails, verify the relevant client and resolve the cause before clearing the stop flag. Never reset a failed credential automatically.

The launchd job runs `collector/` straight from the working tree, so a change there affects the live collector at once.

## Reading the numbers

- A waiting job is unassigned, queued, asks for a self-hosted runner and was checked in the last three minutes.
- "At least" means some repositories were not checked, so more jobs may be waiting. A reading older than three minutes keeps its facts and loses its advice.
- Both collectors read quiet repositories in turn. The household one keeps up to about 125 fresh. While some were not read in the last three minutes, the headline gives the number checked and never says "Keeping up", and the Alerts page says "Nothing seen that needs you". Households also see about how often each repository is read, worked out from how many were read in three minutes. What was seen to be stuck or falling behind is still said plainly.
- The private view shows Sydney time and says so, wherever it is opened. Households see their browser's time.
- A runner's busy share is of "the last day" only after half a day of readings, or 12 hours online for a household. Before that it says how much it is a share of. The private view counts readings and calls a runner idle only after a quarter of an hour of idle readings.
- A household's queue shows each job's run number, the branch where two jobs have the same name, and the workflow where the number and branch are the same too. GitHub counts runs for each workflow. You can filter by all three.
- **Whether a line moves.** A line is the jobs of one account that ask for the same labels. With one line the headline says it, with more of them each has its own row under the headline, with the account if more than one has jobs waiting. What a row says is about that line alone:
  - "Moving, last start 4m ago" needs a job of that line that was seen to start. "Older jobs go first, 4m ago" means that its runners last took an older job from another line.
  - "Growing" means that this line is longer than when its oldest job joined, and than before the last start. A line beside it that grows does not count. It turns red once the line would outlast the limit at its pace so far.
  - "Nothing started for 12m" is certain: Relay saw every matching runner on one job for that time, or read everything. "No start seen for 12m" is not: some repositories were not read, or a runner is on a job Relay can't see.
- **Jobs that give up.** A job that is cancelled while it waits is not a start. If a new push cancels the one before it, the line has been waiting since the first of them, also when up to five minutes lie between two. Once nothing has started for longer than one job may wait, you get an alert that says so, although no job is that old.
- **Pushes with longer pauses.** While one job holds each runner that could take them, the waits of jobs that gave up are added up, without the pauses. The alert comes when they reach the limit, or when three pushes gave up in over an hour. A job counts only if the runners you see busy now could have taken it: not one whose label nobody has, one for another repository's runner, or one that waited while the runner was off. Such a hold looks the same as a long healthy build, so the alert says what to check and does not say that the job hangs.
- **The private view is not told** which jobs gave up or what they asked for. So it never adds up waits, and names the job that holds the runner instead: "Runners busy. tower has been on Long build for 41m."
- **A known job time counts.** While a matching runner is on a job that is still within its usual time (from 20 past runs, or with 3 to 19 the longest that succeeded), jobs behind it are not called falling behind. A job that went past them later excuses nothing. After ten minutes without a start the headline says only "Runners busy".
- "Not keeping up" rests on jobs that started, not on a window of time. So it never turns into something calmer just because time passes. It is said when a job is over its limit, when two or more wait for the same runners and their line has stood still for ten minutes, or earlier if the line would outlast the limit at its pace so far. Three jobs of a push that has waited four minutes are not that. The headline then says only "Runners busy". A job within its usual time doesn't count as standing still once the line has moved.
- Age starts when GitHub creates the job. Approvals and dependencies may delay when it can start.
- Label matching ignores case. GitHub does not tell Relay which repositories a runner group allows, so an idle match can still be refused.
- A runner that has been idle for three minutes while a job it could run waited is not counted as spare capacity. Its card says how many jobs it has not taken, and all of them share one card under "What to do next".
- "Keeping up" needs a free runner and no gap. With nothing waiting, Relay says so if no runner is registered, none is online, an offline runner has no stand-in, or every online runner is busy.
- "3rd of 5" is the order by age among jobs that match the same runners. GitHub does not promise to follow it. An estimate is for the next slot to open, never for when one job starts.
- Causes are ordered by job count times age. One that never clears by itself counts five times as much as a queue that is moving.
- On a phone the two oldest jobs come right after the lines, then the causes and what to do. On a wide screen the causes stay on top.
- On a phone the longer parts of Trends are folded, and each says what it found. In household Trends a wait counts on the day it ended: when the job started, when it ended without starting, or at the last reading if it is still waiting. "19 in 20" covers only jobs that started, and jobs that never started are shown beside it. GitHub does not say why a job was cancelled, so neither does Relay. The private view's history holds only jobs that started.
- With two GitHub accounts, Trends lists the same labels once for each, because no runner serves both. The totals at the top are for the household.
- Trends cover 7, 30 or 90 days. Relay compares 7 and 30 days with the period before. It keeps 90 days, so it compares the last 45 with the 45 before. A comparison needs history for at least three quarters of the older side and a recent reading for the newer side.
- When the last reading is more than three minutes old, Trends says what was waiting "when last checked" and gives no advice.
- "19 in 20" is the 95th percentile. A job needs 20 finished runs before Relay uses its usual time. A long run alone does not prove a stall.
- In the household service, gaps between readings count as neither uptime nor downtime. In the private view, busy percentages come from online samples over the last day, and local history keeps 14 days.

## Development

- `npm test` runs every unit and end-to-end test. The household tests start real servers and collectors on loopback against a synthetic GitHub.
- `npm run saas:ui -- OUTPUT_DIR` drives every household flow in Chromium at 1440 and 390 pixels and saves screenshots. Its six parts run side by side. Add `new`, `rack`, `house`, `trust`, `normal` or `cause` to run one. Set `RELAY_PLAYWRIGHT` and `RELAY_CHROMIUM` if Playwright is installed elsewhere.
- After editing `lib/diagnosis.js`, run `npm run sync` to update the copy inside `lib/live.html`. A test checks this.
- `node tests/display.mjs OUTPUT_DIR` checks the private view, machine pictures and replay in Chromium. It uses made-up data and never reads `.state`.

Keep the private state directory and `.saas/` outside Git and deployments. Never publish a directory containing either.
