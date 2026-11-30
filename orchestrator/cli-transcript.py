"""Read the tail of a single native chat, without following links in its writable home."""
import os
import re
import stat
import sys

DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
LIMIT = 4 * 1024 * 1024

def scan(fd, parts, depth=0):
    if not parts:
        return False
    part, *rest = parts
    for name in os.listdir(fd):
        if not re.fullmatch(part, name):
            continue
        try:
            child = os.open(name, DIR if rest else os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        except OSError:
            continue
        try:
            if rest:
                if scan(child, rest, depth + 1):
                    return True
            else:
                info = os.fstat(child)
                if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                    os.lseek(child, max(0, info.st_size - LIMIT), 0)
                    sys.stdout.buffer.write(os.read(child, LIMIT))
                    return True
        finally:
            os.close(child)
    return False

if __name__ == '__main__':
    home, provider, session = sys.argv[1:]
    if not re.fullmatch(r'[0-9a-fA-F-]{36}', session):
        sys.exit(2)
    layouts = {
        'claude': [r'\.claude', 'projects', '.+', re.escape(session) + r'\.jsonl'],
        'codex': [r'\.codex', 'sessions', r'\d{4}', r'\d\d', r'\d\d', '.+-' + re.escape(session) + r'\.jsonl'],
    }
    root = os.open(home, DIR)
    try:
        sys.exit(0 if scan(root, layouts[provider]) else 1)
    finally:
        os.close(root)
