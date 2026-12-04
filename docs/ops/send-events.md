# Send events and SMTP DSNs

Email Sending reports what happens to a message after it accepts it (delivered, deferred, bounced, rejected, failed,
complaint) through an event subscription that feeds the `cubby-<env>-send-events` queue. Suppression, the bounce
risk, an SMTP Submission's DSNs after acceptance and an iMIP participant's scheduleStatus after acceptance all depend
on it
([ADR 0037](../adr/0037-smtp-outcomes-are-dsns-filed-in-the-sending-account.md)).

## The subscription

The subscription must deliver to `cubby-<env>-send-events` and include every message event the consumer reads, the
`delivered` event among them: a NOTIFY=SUCCESS DSN is filed only at `delivered`, so a subscription without it
silently loses every SUCCESS report. List the account's subscriptions and check the queue and the event types
(`api`, `$CF` and `$A` as in [test-deployment.md](test-deployment.md), "The session", with the deployment's account):

```sh
api "$CF/accounts/$A/event_subscriptions/subscriptions" | jq '.result[] | {id, name, destination, events}'
```

If the deployment has no subscription and will not get one, set the server setting `outbound.events` to `off`: each
Account then files a SUCCESS DSN when Email Sending accepts the recipient, and no bounce after acceptance is ever
reported. Recipients accepted before the change and not yet delivered get no SUCCESS DSN.

## The doctor signals

- `sendEventsSilent`: with `outbound.events` on, recipients were accepted between 24 hours and an hour ago and no
  event was applied in the last 24 hours. Check the subscription above, then the queue's consumer and its
  dead-letter queue (`sendEventDeadLettered`).
  The consumer counts applied events (`sendEvents` `applied`) only from the release that added the signal. For the
  first day after deploying it, sends accepted before the deploy have no applied events counted, so the signal can
  be active although events flow; it clears once those sends leave the window. Read it only from the second day.
- `dsnDropped`: an Account past its hard storage limit dropped a DSN in the hour; the Account needs room (its quota
  raised, or mail deleted). The DSN is not filed later.
