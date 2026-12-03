# Starts the commands bench times, one JSON request per line on stdin, one JSON reply per line on stdout.
# A child's peak memory (ru_maxrss) counts what its parent held resident before the exec, and python's spawn keeps that floor low where Bun's does not; wait4 hands back the usage of that one child.
import json
import os
import signal
import subprocess
import sys
import tempfile
import time

child = None


def finish(number, _frame):
    if child is not None:
        try:
            os.kill(child, number)
        except ProcessLookupError:
            pass
    sys.exit(0)


for name in ('SIGINT', 'SIGTERM', 'SIGHUP'):
    signal.signal(getattr(signal, name), finish)


def reply(data):
    sys.stdout.write(json.dumps(data) + '\n')
    sys.stdout.flush()


for line in sys.stdin:
    if not line.strip():
        continue

    request = json.loads(line)

    with tempfile.TemporaryFile() as errors:
        start = time.perf_counter_ns()

        try:
            process = subprocess.Popen(request['argv'], cwd=request['cwd'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=errors)
        except OSError as error:
            reply({'started': False, 'durationMs': 0, 'exitCode': 127, 'signalCode': None, 'stderr': str(error), 'maxRssBytes': 0})
            continue

        child = process.pid
        _, status, usage = os.wait4(child, 0)
        duration = time.perf_counter_ns() - start
        child = None
        errors.seek(0)
        code = os.waitstatus_to_exitcode(status)

        reply({
            'started': True,
            'durationMs': duration / 1e6,
            'exitCode': code if code >= 0 else None,
            'signalCode': None if code >= 0 else signal.Signals(-code).name,
            'stderr': errors.read(request['cap']).decode(errors='replace').strip(),
            # Linux counts kilobytes, macOS bytes.
            'maxRssBytes': usage.ru_maxrss * (1 if sys.platform == 'darwin' else 1024),
        })
