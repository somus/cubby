# The Bayes model trains from User labels, in an Account job

Status: Accepted (decided 2026-10-21)

Each Account's Bayes model learns only from what its Users say about a message through Email/set:

- An Email that gains `$junk` or moves into Junk is spam.
- One that gains `$notjunk` or moves out of Junk to anywhere but Trash is ham.
- An update that says both or neither trains nothing.

Nothing else trains:

- Delivery never trains, so neither the spam verdict nor a Sieve `fileinto "Junk"` feeds the model its own guesses.
- Pull imports, `onSuccessUpdateEmail` and Email/import do not train either.
- Deleting spam from Junk to Trash is not a "not spam" label.
- Replies are not a ham signal.

We chose this on 2026-10-21.

Training runs after the update has committed, not inside it:

- The Email/set update records the labelled Email ids in a `bayes train` job in the same transaction, one job per update batch.
- Each run of that job trains up to `TRAIN_PER_RUN` (10) Emails (`packages/worker/src/account/bayes.ts`). An alarm runs it alongside the Account's other due jobs and re-arms it while Emails remain.
- Jobs train oldest first: a newer `bayes train` job waits while an older one remains, even one backing off after a failure, so a later label always lands last.

A training writes up to 2,000 token rows per label, and a flip from one label to the other writes twice that. Doing that inside Email/set would put an unbounded number of writes on the hot path, scaled by how many Emails one request labels.

## Consequences

- The model lags a label by one job run, about a second. A bulk label of N Emails takes N/10 runs, one per alarm, so 500 Emails need about 50 alarms.
- Tokens are read from the Email's stored text (`fts_docs.body`, Subject, From and Reply-To), the same fields delivery scored. So training reads nothing from R2 and an untrain removes what the train added. Two cases break that: a token evicted by the 200,000-row cap in between is not restored, and a tokenizer change between the two splits the text differently. If `fts_docs` stops keeping body text (README, Known gaps), training must read the body from R2 instead.
- `emails.trainedAs` records the label an Email's tokens are counted under, so a repeated label counts nothing and the opposite label untrains first. A run that throws midway is retried whole; the Emails it already trained are skipped. A label set and cleared before its job runs is still trained, and an Email destroyed before then is skipped.
- A rollback to a build without this job fails each `bayes train` run as an unknown kind and backs it off, up to 6 hours. Nothing is lost; training resumes after the roll-forward.
