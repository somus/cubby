# Server adapter for fastmail/JMAP-TestSuite against Cubby's `wrangler dev`, or the deployed
# staging Worker.
#
# Written for Cubby (MIT, see LICENSE at the repository root). It implements the adapter
# contract described in the suite's docs/writing-a-server-adapter.md. No code is copied from the
# suite or its bundled adapters.
#
# Every account is a fresh User created through Cubby's real admin API with the Operator's
# app password: POST /admin/users (User, Personal Account, Primary Address; the Account starts
# with an Identity for the Address at its first use), then POST /admin/app-passwords. Users are
# deleted again (DELETE /admin/users/:id) when the test process exits. The Session is read from the configured
# Session URL, and the tester authenticates with HTTP Basic (address and app password) or
# Bearer (the app password), as configured.
#
# The harness (src/fastmail/fastmail.ts) writes the JSON config:
#   adapter         "=Cubby::Adapter"
#   origin          https://localhost:<port>, the admin API and Session origin
#   session_url     <origin>/.well-known/jmap
#   operator_token  an Operator's app password (admin API Bearer token; on staging one minted for
#                   the run and revoked at its end)
#   domain          the ready Domain new Addresses go under
#   auth            "basic" or "bearer"
#   local_prefix    optional: every new Address starts with it
#                   (staging: `ct-<time>-<random>-<mode>-`)
#   erase_after_ms  optional: sent as eraseAfterMs with each User delete (staging: 0, erased at once)
#   location_hint   optional: sent as locationHint with each User create (staging: `weur`)
# The harness CA (or, on staging, the system CA bundle) reaches LWP through PERL_LWP_SSL_CA_FILE.
package Cubby::Adapter;
use Moose;
with 'JMAP::TestSuite::ServerAdapter';

use HTTP::Request;
use JSON qw(decode_json encode_json);
use LWP::Protocol::http ();
use LWP::UserAgent;
use Socket qw(AF_INET);
use Time::HiRes qw(sleep time);

# CUBBY_IP_FAMILY=inet, set by the harness when its preflight cannot reach the origin over IPv6,
# keeps every LWP connection in the process on IPv4: the adapter's and the suite tester's alike
# (LWP::Protocol::https adds these options too). IO::Socket::IP tries the host's addresses one
# after another, each with the agent's whole timeout, so on 2026-10-26, with this machine's IPv6
# dead, every request waited out staging's two IPv6 addresses: 121 s, against 1 s over IPv4.
push @LWP::Protocol::http::EXTRA_SOCK_OPTS, Family => AF_INET
  if ($ENV{CUBBY_IP_FAMILY} // '') eq 'inet';

has origin         => (is => 'ro', isa => 'Str', required => 1);
has session_url    => (is => 'ro', isa => 'Str', required => 1);
has operator_token => (is => 'ro', isa => 'Str', required => 1);
has domain         => (is => 'ro', isa => 'Str', required => 1);
has local_prefix   => (is => 'ro', isa => 'Str', default => '');
has erase_after_ms => (is => 'ro', isa => 'Maybe[Int]');
has location_hint  => (is => 'ro', isa => 'Maybe[Str]');
has auth => (
  is       => 'ro',
  isa      => 'Str',
  required => 1,
  trigger  => sub {
    my ($self, $value) = @_;
    die "auth must be basic or bearer, not $value\n"
      unless $value eq 'basic' || $value eq 'bearer';
  },
);

# Cloudflare's Browser Integrity Check answers LWP's default agent (libwww-perl) with 403 error
# 1010 on a deployed Worker, so every request, the tester's included, names this agent instead.
our $AGENT = 'cubby-conformance (JMAP-TestSuite adapter)';

has _ua => (
  is      => 'ro',
  lazy    => 1,
  default => sub { LWP::UserAgent->new(timeout => 60, agent => $AGENT) },
);

has _shared_account => (is => 'rw');

# User ids created by this process, deleted at exit.
my @CREATED;
my $CLEANUP_ADAPTER;
my $SEQUENCE = 0;

# Waits before each resend of a request that failed below HTTP. On staging on 2026-10-27, test
# setup failed with "Can't connect", "Server closed connection", resets and truncated bodies while
# the client entered Cloudflare at 8 colos. A request that may have reached the server is resent
# only when `$resend` says repeating it changes nothing; one whose connection never opened always
# is.
my @BACKOFF = (1, 2, 4);

sub _request {
  my ($self, $request, $resend) = @_;
  for my $wait (@BACKOFF, undef) {
    my $response = $self->_ua->request($request);
    # LWP makes up a response for a failure of its own (Client-Warning). It passes a body cut
    # short as a success, so a JSON body that does not parse counts as cut short.
    my $own = ($response->header('Client-Warning') // '') eq 'Internal response';
    my $unopened = $own && $response->message =~ /^Can't connect/;
    my $content = $response->decoded_content;
    my $truncated = $response->is_success
      && length $content
      && !eval { decode_json($content); 1 };
    my $failed = $unopened || ($resend && ($own || $truncated));
    return $response unless $failed && defined $wait;
    sleep $wait;
  }
}

sub _admin {
  my ($self, $method, $path, $body) = @_;
  my $request = HTTP::Request->new($method => $self->origin . $path);
  $request->header(Authorization => 'Bearer ' . $self->operator_token);
  if (defined $body) {
    $request->header('Content-Type' => 'application/json');
    $request->content(encode_json($body));
  }
  # A POST is resent only under an Idempotency-Key, which replays the first answer. App
  # passwords refuse one (their answer holds the secret), so their POST is never resent. On
  # staging on 2026-11-03 a User create's answer never came back within LWP's 60 s, though the
  # Worker answered every one in under 200 ms.
  my $keyed = $method eq 'POST' && $path ne '/admin/app-passwords';
  $request->header('Idempotency-Key' => sprintf 'cubby-adapter-%d-%d-%d',
    int(time() * 1000), $$, ++$SEQUENCE) if $keyed;
  my $response = $self->_request($request, $method ne 'POST' || $keyed);
  die "cubby admin $method $path: " . $response->status_line . ' '
    . $response->decoded_content . "\n"
    unless $response->is_success;
  my $content = $response->decoded_content;
  return length $content ? decode_json($content) : undef;
}

sub _unique_local_part {
  my ($self) = @_;
  my $stamp = sprintf '%x', int(time() * 1000);
  return $self->local_prefix . join '-', 'jt', $stamp, $$, ++$SEQUENCE;
}

# How long a User create waits for the zone's routing rules to free up, and how often it asks.
# A deleted User's Address counts against Cloudflare's 200 rules until the Directory erases it,
# within about a second as a rule; on staging on 2026-11-29 erasure fell behind the suite's
# creates and deletes and every create after the 200th was refused (`routingRuleLimit`). Under
# the harness's 180 s per test.
my $ROUTING_WAIT_S = 120;
my $ROUTING_POLL_S = 5;

sub _create_user {
  my ($self, $body) = @_;
  my $deadline = time() + $ROUTING_WAIT_S;
  for (;;) {
    my $created = eval { $self->_admin(POST => '/admin/users', $body) };
    return $created if $created;
    die $@ unless $@ =~ /"routingRuleLimit"/ && time() < $deadline;
    sleep $ROUTING_POLL_S;
  }
}

# Creates the User and an app password through the admin API only. The User has not
# authenticated yet, so the edge's 60 s credential cache holds nothing for it: Grants made now
# are in its first Session.
sub _provision {
  my ($self) = @_;
  my $address = $self->_unique_local_part . '@' . $self->domain;
  my $created = $self->_create_user({
    address     => $address,
    displayName => "Suite $address",
    (defined $self->location_hint ? (locationHint => $self->location_hint) : ()),
  });
  my $user_id = $created->{user}{id};
  push @CREATED, $user_id;
  $CLEANUP_ADAPTER //= $self;

  my $password = $self->_admin(POST => '/admin/app-passwords', {
    label  => 'jmap-test-suite',
    userId => $user_id,
  })->{secret};

  return Cubby::Account->new({
    server    => $self,
    accountId => $created->{account}{id},
    userId    => $user_id,
    address   => $address,
    password  => $password,
  });
}

sub _new_account {
  my ($self) = @_;
  return $self->_provision;
}

# One account per test process; the suite runs each file in its own process.
sub any_account {
  my ($self) = @_;
  my $account = $self->_shared_account;
  return $account if $account;
  $account = $self->_new_account;
  $self->_shared_account($account);
  return $account;
}

sub pristine_account {
  my ($self) = @_;
  return $self->_new_account;
}

# Two Users, each with a `member` Grant on the other's Personal Account, so both Accounts are in
# both Sessions and either side can copy from one into the other. The Grants are made before
# either User authenticates (see _provision).
sub pool_account_pair {
  my ($self) = @_;
  my $first  = $self->_provision;
  my $second = $self->_provision;
  for my $pair ([$first, $second], [$second, $first]) {
    my ($owner, $grantee) = @$pair;
    $self->_admin(POST => '/admin/grants', {
      accountId => $owner->accountId,
      role      => 'member',
      userId    => $grantee->userId,
    });
  }
  $first->wait_for_session_account($second);
  $second->wait_for_session_account($first);
  return ($first, $second);
}

sub cleanup {
  my ($self) = @_;
  while (my $user_id = shift @CREATED) {
    my $body = defined $self->erase_after_ms
      ? { eraseAfterMs => $self->erase_after_ms }
      : undef;
    eval { $self->_admin(DELETE => "/admin/users/$user_id", $body); 1 }
      or warn "cubby cleanup: $@";
  }
  return;
}

END {
  local $?;
  $CLEANUP_ADAPTER->cleanup if $CLEANUP_ADAPTER;
}

no Moose;
__PACKAGE__->meta->make_immutable;

package Cubby::Account;
use Moose;
with 'JMAP::TestSuite::Account';

use HTTP::Request;
use JMAP::TestSuite::JMAP::Tester::WithSugar;
use JSON qw(decode_json encode_json);
use MIME::Base64 qw(encode_base64);
use Time::HiRes qw(sleep time);

has userId   => (is => 'ro', isa => 'Str', required => 1);
has address  => (is => 'ro', isa => 'Str', required => 1);
has password => (is => 'ro', isa => 'Str', required => 1);

sub authorization {
  my ($self) = @_;
  return $self->server->auth eq 'bearer'
    ? 'Bearer ' . $self->password
    : 'Basic ' . encode_base64($self->address . ':' . $self->password, '');
}

sub session {
  my ($self) = @_;
  my $request = HTTP::Request->new(GET => $self->server->session_url);
  $request->header(Authorization => $self->authorization);
  $request->header(Accept => 'application/json');
  my $response = $self->server->_request($request, 1);
  die 'cubby Session for ' . $self->address . ': ' . $response->status_line . "\n"
    unless $response->is_success;
  return decode_json($response->decoded_content);
}

sub wait_for_session_account {
  my ($self, $other) = @_;
  my $deadline = time() + 30;
  while (time() < $deadline) {
    return if exists $self->session->{accounts}{ $other->accountId };
    sleep 0.25;
  }
  die 'cubby: ' . $other->accountId . ' never appeared in the Session of '
    . $self->address . "\n";
}

sub authenticated_tester {
  my ($self) = @_;
  my $session = $self->session;
  my $tester = JMAP::TestSuite::JMAP::Tester::WithSugar->new({
    api_uri            => $session->{apiUrl},
    authentication_uri => $self->server->session_url,
    upload_uri         => $session->{uploadUrl},
    download_uri       => $session->{downloadUrl},
  });
  $tester->ua->set_default_header(Authorization => $self->authorization);
  $tester->ua->lwp->agent($Cubby::Adapter::AGENT) if $tester->ua->can('lwp');
  # require_capabilities skips against this list, so it is what the Session advertises.
  $tester->default_using([ sort keys %{ $session->{capabilities} // {} } ]);
  return $tester;
}

no Moose;
__PACKAGE__->meta->make_immutable;

1;
