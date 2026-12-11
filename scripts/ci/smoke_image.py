"""Check a built image using disposable Docker resources and no production secrets."""

import argparse
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'deploy' / 'production'))
from database_backup import backup_database


def docker(*args, check=True, stdin=None):
    result = subprocess.run(
        ["docker", *args], text=True, stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT, stdin=stdin, timeout=120,
    )
    if check and result.returncode:
        raise RuntimeError(result.stdout)
    return result


FILES_CHECK = """
import os
from pathlib import Path
from unittest.mock import patch
from src.main import app
from src.common.migrate import load_migrations
from src.langgraph.graph import build_graph
root = Path('/app')
assert os.getuid() == 10001
assert not list(root.rglob('.env*'))
assert not (root / '.git').exists()
assert not (root / 'src/web/node_modules').exists()
assert not (root / 'src/tests').exists()
assert load_migrations()
assert (root / 'src/web/dist/index.html').is_file()
with patch('src.langgraph.node.interview.call_qwen', return_value='Image smoke check') as interview:
    result = build_graph().invoke({}, {'configurable': {'thread_id': 'image-smoke'}})
    interview.assert_called_once()
    assert interview.call_args.kwargs['enable_thinking'] is False
    assert result['opening_text'] == 'Image smoke check'
print('Ordinary interview with thinking disabled: OK')
print('Runtime imports, SQL, frontend, and secret-file exclusions: OK')
"""

HTTP_CHECK = """
import json
from pathlib import Path
from urllib.request import urlopen
from urllib.parse import urljoin, urlsplit
from src.api.health import _PageAssets
base = 'http://127.0.0.1:8000'
for path, expected in [('/api/health', 'ok'), ('/api/ready', 'ready')]:
    with urlopen(base + path, timeout=8) as response:
        assert response.status == 200
        assert json.load(response)['status'] == expected
root = Path('/app/src/web/dist')
pages = list(root.glob('*.html'))
assert pages
assets = set()
for page in pages:
    with urlopen(base + '/web/' + page.name, timeout=8) as response:
        assert response.status == 200
        parser = _PageAssets()
        parser.feed(response.read().decode())
        for url in parser.urls:
            if not urlsplit(url).netloc and not urlsplit(url).scheme:
                assets.add(urljoin(base + '/web/' + page.name, url))
for resource in root.rglob('*'):
    if resource.is_file() and resource.suffix != '.html':
        assets.add(base + '/web/' + resource.relative_to(root).as_posix())
for url in sorted(assets):
    with urlopen(url, timeout=8) as response:
        assert response.status == 200 and response.read()
print(json.dumps({'health': 'ok', 'ready': 'ready', 'pages': len(pages), 'assets': len(assets)}))
"""

MEDIA_CHECK = """
import stat
from pathlib import Path
from src.service.media.storage import LocalMediaStorage
root = Path('/app/data/media/files')
storage = LocalMediaStorage(root)
key = '0' * 32 + '.png'
storage.save(key, b'ci-smoke')
assert storage.read(key) == b'ci-smoke'
storage.delete(key)
assert not (root / key).exists()
assert root.stat().st_uid == 10001
assert stat.S_IMODE(root.stat().st_mode) == 0o700
print('Media volume write/read/delete as non-root: OK')
"""


def check_database_backup(image, network, database, dsn):
    # Exercise the actual image-to-server contract. PostgreSQL's inet::text
    # includes a host mask, which a hand-written bare-IP fixture would miss.
    plan = json.loads(docker(
        'run', '--rm', '--platform', 'linux/amd64', '--network', network,
        '-e', 'DATABASE_URL=' + dsn, image, 'python', '-m', 'src.common.migrate', 'plan',
    ).stdout)
    assert plan['pending_versions'] == []
    postgres = json.loads(docker('inspect', database).stdout)[0]
    ledger_sql = ("SELECT json_agg(json_build_array(version, filename, checksum) ORDER BY version) "
                  "FROM src_schema_migrations")

    def ledger(name):
        return json.loads(docker('exec', database, 'psql', '-U', 'postgres', '-d', name,
                                 '-At', '-v', 'ON_ERROR_STOP=1', '-c', ledger_sql).stdout)

    expected = ledger('manji_smoke_test')
    assert expected
    with tempfile.TemporaryDirectory(prefix='manji-smoke-backup-') as temporary:
        archive = backup_database(plan, postgres, Path(temporary) / 'backups')
        # This separate database exists only inside this smoke run's temporary
        # PostgreSQL container. Never restore over the application's database.
        restored = 'manji_smoke_restore_test'
        docker('exec', database, 'createdb', '-U', 'postgres', restored)
        with archive.open('rb') as source:
            docker('exec', '-i', database, 'pg_restore', '-U', 'postgres', '-d', restored,
                   '--exit-on-error', stdin=source)
        assert ledger(restored) == expected
    print('Image migration plan, server backup, and isolated restore: OK '
          f'({len(expected)} migration records)', flush=True)


def check_topic_sync(image, network, database, dsn):
    python = ('run', '--rm', '--platform', 'linux/amd64', '--network', network,
              '-e', 'DATABASE_URL=' + dsn, image, 'python', '-m')
    schema = (*python, 'src.common.migrate')
    topics = (*python, 'src.tools.sync_topics')
    plan = json.loads(docker(*schema, 'plan').stdout)
    assert plan['pending_versions'] and plan['topic_sync'] is True
    print(docker(*topics, '--migrate').stdout.strip(), flush=True)
    assert json.loads(docker(*schema, 'check').stdout)['schema_valid'] is True
    assert json.loads(docker(*topics, '--plan').stdout)['needs_sync'] is False

    # Compare to the release source so an omitted Markdown file cannot pass.
    data_dir = Path(__file__).resolve().parents[2] / 'src' / 'data'
    expected = {int(path.stem) for path in data_dir.glob('[0-9][0-9].md')}
    psql = ('exec', database, 'psql', '-U', 'postgres', '-d', 'manji_smoke_test',
            '-At', '-v', 'ON_ERROR_STOP=1', '-c')
    query = """
        SELECT DISTINCT c.birth_decade
        FROM chapter c JOIN topic t ON t.chapter_id = c.id
        WHERE c.is_enabled AND c.template_key IS NOT NULL
          AND t.is_enabled AND t.source = 'template' AND t.template_key IS NOT NULL
    """
    rows = docker(*psql, query).stdout.splitlines()
    available = {int(row) for row in rows}
    assert expected and available == expected, f'Expected topic decades {expected}, found {available}'

    # Simulate a previous release's topic text while its SQL ledger is current.
    first_topic = "SELECT min(id) FROM topic WHERE template_key IS NOT NULL AND source = 'template'"
    read_description = f'SELECT description FROM topic WHERE id = ({first_topic})'
    expected_description = docker(*psql, read_description).stdout
    docker(*psql, f"UPDATE topic SET description = description || ' [older text]' WHERE id = ({first_topic})")
    assert json.loads(docker(*schema, 'plan').stdout)['pending_versions'] == []
    assert json.loads(docker(*topics, '--plan').stdout)['needs_sync'] is True
    print(docker(*topics).stdout.strip(), flush=True)
    assert docker(*psql, read_description).stdout == expected_description
    assert json.loads(docker(*topics, '--plan').stdout)['needs_sync'] is False
    print(f'Schema and Markdown upgrade, content-only upgrade, and repeat plan: OK ({len(available)} decades)',
          flush=True)


def smoke(image, postgres_image):
    prefix = 'manji-ci-smoke-' + uuid.uuid4().hex[:10]
    network, database, app, media = (prefix + suffix for suffix in ('-net', '-pg', '-app', '-media'))
    dsn = 'postgresql://postgres:ci-only-password@db:5432/manji_smoke_test'
    created = []
    try:
        info = json.loads(docker('image', 'inspect', image).stdout)[0]
        assert info['Architecture'] == 'amd64'
        assert info['Config']['User'] == '10001:10001'
        image = info['Id']
        print('Image architecture/user: amd64 / 10001:10001', flush=True)
        for command in [('python', '-m', 'pip', 'check'), ('python', '-c', FILES_CHECK)]:
            result = docker('run', '--rm', '--platform', 'linux/amd64', '--network', 'none', image, *command)
            print(result.stdout.strip(), flush=True)

        created.append(('network', network))
        docker('network', 'create', '--internal', network)
        created.append(('volume', media))
        docker('volume', 'create', media)
        created.append(('container', database))
        docker(
            'run', '-d', '--pull', 'never', '--platform', 'linux/amd64',
            '--name', database, '--network', network, '--network-alias', 'db',
            '--tmpfs', '/var/lib/postgresql:rw,size=256m',
            '-e', 'POSTGRES_PASSWORD=ci-only-password', '-e', 'POSTGRES_DB=manji_smoke_test',
            postgres_image,
        )
        for _ in range(60):
            if docker('exec', database, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'manji_smoke_test', check=False).returncode == 0:
                break
            time.sleep(1)
        else:
            raise RuntimeError('Temporary PostgreSQL startup timed out')

        check_topic_sync(image, network, database, dsn)
        check_database_backup(image, network, database, dsn)
        created.append(('container', app))
        docker(
            'run', '-d', '--platform', 'linux/amd64', '--name', app, '--network', network,
            '--read-only', '--tmpfs', '/tmp:rw,nosuid,size=64m',
            '--mount', 'type=volume,source=' + media + ',target=/app/data/media',
            '-e', 'DATABASE_URL=' + dsn, '-e', 'RTC_ENABLED=false', image,
        )
        for _ in range(90):
            state = json.loads(docker('inspect', app).stdout)[0]['State']
            if not state['Running']:
                raise RuntimeError('App stopped: ' + docker('logs', app).stdout)
            if state.get('Health', {}).get('Status') == 'healthy':
                break
            time.sleep(1)
        else:
            raise RuntimeError('App health timeout: ' + docker('logs', app).stdout)
        for check in (HTTP_CHECK, MEDIA_CHECK):
            print(docker('exec', app, 'python', '-c', check).stdout.strip(), flush=True)
        print('SMOKE PASSED', flush=True)
    finally:
        cleanup_errors = []
        for kind, name in reversed(created):
            args = ('rm', '-fv', name) if kind == 'container' else (kind, 'rm', name)
            try:
                result = docker(*args, check=False)
                missing = 'no such ' + kind
                if result.returncode and missing not in result.stdout.lower():
                    cleanup_errors.append(f'{kind} {name}: {result.stdout}')
            except (OSError, subprocess.TimeoutExpired) as error:
                cleanup_errors.append(f'{kind} {name}: {error}')
        if cleanup_errors:
            message = '\n'.join(cleanup_errors)
            if sys.exc_info()[0] is None:
                raise RuntimeError('Smoke cleanup failed: ' + message)
            print('Smoke cleanup failed: ' + message, file=sys.stderr)
        else:
            print('Temporary smoke resources cleaned up', flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('image')
    parser.add_argument('--postgres-image', default='postgres:18.6')
    args = parser.parse_args()
    smoke(args.image, args.postgres_image)
