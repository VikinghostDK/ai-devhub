#!/usr/bin/perl
# ask-allowd.pl <daemon> <request>: runs aiws-allowd on one end of a socket pair, as the daemon would be
# under aiws-allow.socket, and prints its answer. For the tests only.
use strict;
use warnings;
use Socket;
my ($daemon, $request) = @ARGV;
socketpair(my $mine, my $theirs, AF_UNIX, SOCK_STREAM, PF_UNSPEC) or die "socketpair: $!";
my $pid = fork() // die "fork: $!";
if ($pid == 0) {
  close $mine;
  open(STDIN, '<&', $theirs) or die "stdin: $!";
  open(STDOUT, '>&', $theirs) or die "stdout: $!";
  exec('perl', $daemon) or die "exec: $!";
}
close $theirs;
$SIG{PIPE} = 'IGNORE';
syswrite($mine, "$request\n");
shutdown($mine, 1);
my $answer = <$mine>;
waitpid($pid, 0);
print defined $answer ? $answer : "no answer\n";
