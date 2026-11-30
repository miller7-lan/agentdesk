#!/usr/bin/python3 -I
# `git` inside a native CLI sandbox on VPS2 whose project is the person's Mac (mounted over SFTP at /pc, with /Users
# and /Volumes linked into it, so paths are the same as on the Mac). Through the mount every file Git looks at is a
# round trip to the Mac (git status took a minute there); this runs the same git command on the Mac itself, quietly
# (not in the shared terminal), and passes its output and exit code back unchanged.
#
# Falls back to the real git here (slow but the same result) when the command is not about the Mac's files, needs
# a terminal or stdin, uses sandbox-only paths or GIT_* locations, or the Mac does not answer within a few seconds.
import base64
import json
import os
import shlex
import socket
import sys

REAL = '/run/agentdesk/git-real'
SOCKET = '/run/agentdesk/pc/bridge.sock'
# Commands that read stdin or need a person at a terminal stay here.
LOCAL_ONLY = {'apply', 'am', 'mailinfo', 'mailsplit', 'fast-import', 'fast-export', 'hash-object', 'mktree', 'mktag',
              'unpack-objects', 'index-pack', 'receive-pack', 'upload-pack', 'upload-archive', 'credential',
              'credential-cache', 'credential-store', 'interpret-trailers', 'stripspace', 'commit-tree', 'daemon',
              'filter-branch', 'difftool', 'mergetool', 'gui', 'gitk', 'instaweb', 'help', 'web--browse', 'send-email'}
# Commands that only read: when their output is too large to bring back, running them here instead is harmless.
READ_ONLY = {'status', 'log', 'diff', 'show', 'ls-files', 'ls-tree', 'cat-file', 'blame', 'grep', 'rev-list',
             'rev-parse', 'shortlog', 'describe', 'for-each-ref', 'show-ref', 'diff-tree', 'diff-index', 'diff-files',
             'ls-remote', 'count-objects', 'name-rev', 'reflog', 'whatchanged', 'check-ignore', 'check-attr', 'var',
             'config', 'branch', 'tag', 'remote', 'stash', 'worktree', 'symbolic-ref', 'merge-base'}
ON_MAC = ('/Users/', '/Volumes/', '/pc/')
# Set by the AgentDesk computer side anyway, or harmless there.
IGNORED_ENV = {'GIT_TERMINAL_PROMPT', 'GIT_PAGER', 'GIT_EDITOR', 'GIT_OPTIONAL_LOCKS', 'GIT_LITERAL_PATHSPECS'}
# Only matter when git talks to a remote or fills in files (LFS): such commands then stay here, with them.
NETWORK_ENV = {'GIT_ALLOW_PROTOCOL', 'GIT_PROXY_COMMAND', 'GIT_SSH_COMMAND', 'GIT_SSH', 'GIT_LFS_SKIP_SMUDGE',
               'GIT_NO_LAZY_FETCH', 'GIT_ASKPASS', 'GIT_HTTP_USER_AGENT'}
NETWORK_COMMANDS = {'fetch', 'pull', 'push', 'clone', 'ls-remote', 'submodule', 'remote', 'checkout', 'switch', 'reset',
                    'restore', 'merge', 'rebase', 'cherry-pick', 'revert', 'stash', 'lfs', 'archive', 'bundle', 'gc',
                    'maintenance', 'prune', 'repack', 'sparse-checkout', 'worktree'}
# Options before the subcommand that take a separate value.
VALUE_OPTS = {'-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix'}


def local(args):
    os.execv(REAL, ['git'] + args)


def mac_path(value):
    real = os.path.realpath(value)
    if real == '/pc' or not real.startswith('/pc/'):
        return None
    return real[3:]


def environment_options():
    """The caller's GIT_* settings as git options for the Mac (configuration as -c), plus whether some of them only
    matter for network/checkout commands; None when one cannot be carried over (paths of this sandbox, unknown)."""
    options = []
    network = False
    env = os.environ
    for name in env:
        if not name.startswith('GIT_') or name in IGNORED_ENV:
            continue
        if name in NETWORK_ENV:
            network = True
        elif name.startswith('GIT_TRACE'):
            # Tracing switched off (empty, 0, false) changes nothing; tracing into a file of the sandbox stays here.
            if env[name].strip().lower() not in ('', '0', 'false', 'no', 'off'):
                return None
        elif name == 'GIT_NO_REPLACE_OBJECTS':
            options.append('--no-replace-objects')
        elif name == 'GIT_CONFIG_PARAMETERS':
            try:
                for item in shlex.split(env[name]):
                    options += ['-c', item]
            except ValueError:
                return None
        elif name == 'GIT_CONFIG_COUNT' or name.startswith(('GIT_CONFIG_KEY_', 'GIT_CONFIG_VALUE_')):
            continue
        else:
            return None
    if 'GIT_CONFIG_COUNT' in env:
        try:
            count = int(env['GIT_CONFIG_COUNT'])
        except ValueError:
            return None
        for index in range(count):
            key = env.get('GIT_CONFIG_KEY_%d' % index)
            if key is None:
                return None
            options += ['-c', key + '=' + env.get('GIT_CONFIG_VALUE_%d' % index, '')]
    if env.get('GIT_LITERAL_PATHSPECS'):
        options.append('--literal-pathspecs')
    return options, network


def plan(args):
    """The Mac folder to run in and the arguments to send, or None to stay here."""
    if os.environ.get('AGENTDESK_PC_GIT') != 'darwin':
        return None
    carried = environment_options()
    if carried is None:
        return None
    options, network = carried
    try:
        if os.isatty(1) or os.isatty(0):
            return None
    except OSError:
        return None
    cwd = os.getcwd()
    index = 0
    while index < len(args) and args[index].startswith('-'):
        option = args[index]
        if option in ('--git-dir', '--work-tree') or option.startswith(('--git-dir=', '--work-tree=')):
            return None
        if option == '-C' and index + 1 < len(args):
            cwd = os.path.join(cwd, args[index + 1])
            index += 2
            continue
        index += 2 if option in VALUE_OPTS else 1
    command = args[index] if index < len(args) else ''
    if not command or command in LOCAL_ONLY or command.startswith('credential'):
        return None
    # `remote` only reaches the remote for these; get-url, -v, add, set-url… just read or write the configuration.
    if network and (command in NETWORK_COMMANDS - {'remote'} or
                    (command == 'remote' and any(item in ('update', 'prune', 'show', 'set-head') for item in args[index + 1:]))):
        return None
    rest = args[index + 1:]
    if '-' in rest or any(item.startswith('--stdin') for item in rest):
        return None
    if command == 'commit' and not any(item in ('-m', '-F', '-C', '-c', '--no-edit') or item.startswith(('-m', '--message', '--file=', '-F', '--reuse-message', '--fixup', '--squash', '--amend'))
                                       for item in rest):
        return None
    if command in ('rebase', 'add', 'checkout', 'reset', 'restore', 'commit', 'stash') and \
            any(item in ('-i', '--interactive', '-p', '--patch', '-e', '--edit') for item in rest):
        return None
    folder = mac_path(cwd)
    if not folder:
        return None
    sent = []
    for item in options + args:
        # An absolute path must be one the Mac has too (its own folders); sandbox paths (/tmp, /work…) stay here.
        value = item.split('=', 1)[1] if item.startswith('--') and '=' in item else item
        if value.startswith('/'):
            if not value.startswith(ON_MAC):
                return None
            if value.startswith('/pc/'):
                item = item.replace('/pc/', '/', 1)
        sent.append(item)
    return {'cwd': folder, 'args': sent, 'command': command}


def remote(request):
    """The command's result from the Mac; None if the Mac cannot run it (then it runs here)."""
    try:
        conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        conn.settimeout(4)
        conn.connect(SOCKET)
        conn.sendall((json.dumps({'op': 'git', 'chat': os.environ.get('AGENTDESK_CHAT', ''), 'cwd': request['cwd'],
                                  'args': request['args']}) + '\n').encode('utf-8'))
    except OSError:
        return None
    buffer = b''
    acknowledged = False
    while True:
        try:
            chunk = conn.recv(1 << 20)
        except socket.timeout:
            if acknowledged:
                continue
            return None            # an AgentDesk without this channel never answers: run it here
        except OSError:
            return None
        if not chunk:
            return None
        buffer += chunk
        while b'\n' in buffer:
            line, buffer = buffer.split(b'\n', 1)
            try:
                message = json.loads(line)
            except ValueError:
                continue
            if message.get('type') == 'ack':
                acknowledged = True
                conn.settimeout(130)
            elif message.get('type') == 'result':
                return message
            elif message.get('type') == 'done':
                return None        # refused (old AgentDesk, chat being handed over…)


def main(args):
    request = plan(args)
    if request is None:
        local(args)
    result = remote(request)
    if result is None or (result.get('tooLarge') and request['command'] in READ_ONLY):
        local(args)
    if result.get('tooLarge'):
        sys.stderr.write('git: 输出太大，没有从用户电脑取回。\n')
        return 1
    sys.stdout.buffer.write(base64.b64decode(result.get('stdout') or ''))
    sys.stdout.flush()
    sys.stderr.buffer.write(base64.b64decode(result.get('stderr') or ''))
    sys.stderr.flush()
    code = result.get('code')
    return code if isinstance(code, int) and 0 <= code <= 255 else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
