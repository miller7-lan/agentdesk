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
# Options before the subcommand that take a separate value.
VALUE_OPTS = {'-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix'}


def local(args):
    os.execv(REAL, ['git'] + args)


def mac_path(value):
    real = os.path.realpath(value)
    if real == '/pc' or not real.startswith('/pc/'):
        return None
    return real[3:]


def plan(args):
    """The Mac folder to run in and the arguments to send, or None to stay here."""
    if os.environ.get('AGENTDESK_PC_GIT') != 'darwin':
        return None
    if any(name.startswith('GIT_') and name not in ('GIT_TERMINAL_PROMPT', 'GIT_PAGER', 'GIT_EDITOR', 'GIT_OPTIONAL_LOCKS')
           for name in os.environ):
        return None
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
    for item in args:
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
