# The fastmail runner's preflight (src/fastmail/preflight.ts), on the same Perl stack as the tests.
# Written for Cubby (MIT, see LICENSE at the repository root).
#
#   probe <origin>  one TCP connect to the origin per address family, each address given
#                   <timeout> seconds; prints a JSON array of { family, addresses, seconds, error? }
#   request         one admin request through the adapter the suite loads from
#                   JMAP_SERVER_ADAPTER_FILE, with its agent; prints { seconds, status }
use strict;
use warnings;

use IO::Socket::IP;
use JSON qw(encode_json);
use Socket qw(AF_INET AF_INET6 SOCK_STREAM getaddrinfo);
use Time::HiRes qw(time);
use URI;

my ($command, $origin, $timeout) = @ARGV;

if ($command eq 'probe') {
  my $uri = URI->new($origin);
  my @probes;
  for my $family ([inet6 => AF_INET6], [inet => AF_INET]) {
    my ($name, $af) = @$family;
    my (undef, @addresses) = getaddrinfo($uri->host, $uri->port,
      { family => $af, socktype => SOCK_STREAM });
    my $start = time;
    my $socket = @addresses && IO::Socket::IP->new(
      PeerHost    => $uri->host,
      PeerService => $uri->port,
      Family      => $af,
      Timeout     => $timeout,
    );
    push @probes, {
      family    => $name,
      addresses => scalar @addresses,
      seconds   => time - $start,
      (@addresses && !$socket ? (error => "$@") : ()),
    };
  }
  print encode_json(\@probes), "\n";
}
elsif ($command eq 'request') {
  require JMAP::TestSuite;
  my $server = JMAP::TestSuite->get_server;
  my $start = time;
  my $response = $server->_ua->get($server->origin . '/admin/settings',
    Authorization => 'Bearer ' . $server->operator_token);
  print encode_json({ seconds => time - $start, status => $response->status_line }), "\n";
}
else {
  die "usage: preflight.pl probe <origin> <timeout> | request\n";
}
