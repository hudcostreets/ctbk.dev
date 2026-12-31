from io import BytesIO
from types import SimpleNamespace

import click
import pytest

import ctbk.gbfs_cli as cli
from ctbk.gbfs_cli import _engine_config_sync, _engine_config_yaml
from ctbk.pyramid_cascade.engine_check import merged_yaml, scratch_yaml


class NoSuchKey(Exception):
	pass


class FakeR2:
	"""The two calls `_engine_config_sync` makes, over a dict of objects."""
	exceptions = SimpleNamespace(NoSuchKey=NoSuchKey)

	def __init__(self, objs: dict[str, str]):
		self.objs = objs
		self.puts: list[tuple[str, str]] = []

	def get_object(self, Bucket: str, Key: str) -> dict:
		assert Bucket == 'ctbk'
		if Key not in self.objs:
			raise NoSuchKey(Key)
		return {'Body': BytesIO(self.objs[Key].encode())}

	def put_object(self, Bucket: str, Key: str, Body: bytes, ContentType: str) -> None:
		assert (Bucket, ContentType) == ('ctbk', 'application/yaml')
		self.objs[Key] = Body.decode()
		self.puts.append((Key, Body.decode()))


WANT = 'a: 1\nrowGroupIndex:\n  indexMinFooterBytes: 262144\nb: 2\n'
STALE = 'a: 1\nb: 2\n'
DIFF = [
	'--- r2://ctbk/p/config.yaml',
	'+++ configs/pyramids/c.yaml',
	'@@ -1,2 +1,4 @@',
	' a: 1',
	'+rowGroupIndex:',
	'+  indexMinFooterBytes: 262144',
	' b: 2',
]


@pytest.fixture
def logged(monkeypatch) -> list[str]:
	"""`err` output, as lines."""
	out: list[str] = []
	monkeypatch.setattr(cli, 'err', lambda msg, end='\n': out.extend((msg + end).splitlines()))
	return out


@pytest.fixture
def r2(monkeypatch):
	def make(objs: dict[str, str]) -> FakeR2:
		fake = FakeR2(objs)
		monkeypatch.setattr(cli, '_r2_client', lambda rw=False: (fake, 'ctbk'))
		monkeypatch.setattr(cli, '_engine_config_yaml', lambda config_name, prefix: WANT)
		return fake
	return make


def test_in_sync(r2, logged):
	fake = r2({'p/config.yaml': WANT})
	_engine_config_sync('c', 'p', upload=False)
	assert fake.puts == []
	assert logged == []


def test_stale_fails_with_diff(r2, logged):
	fake = r2({'p/config.yaml': STALE})
	with pytest.raises(click.ClickException) as e:
		_engine_config_sync('c', 'p', upload=False)
	assert e.value.message == "r2://ctbk/p/config.yaml isn't this checkout's c config; pass -U to upload it"
	assert fake.puts == []
	assert logged == DIFF


def test_stale_uploads(r2, logged):
	fake = r2({'p/config.yaml': STALE})
	_engine_config_sync('c', 'p', upload=True)
	assert fake.puts == [('p/config.yaml', WANT)]
	assert logged == [*DIFF, '→ r2://ctbk/p/config.yaml (55 B)']


def test_missing_fails(r2, logged):
	fake = r2({})
	with pytest.raises(click.ClickException) as e:
		_engine_config_sync('c', 'p', upload=False)
	assert e.value.message == "r2://ctbk/p/config.yaml isn't this checkout's c config; pass -U to upload it"
	assert fake.puts == []
	assert logged == ['r2://ctbk/p/config.yaml: missing']


def test_missing_uploads(r2, logged):
	fake = r2({})
	_engine_config_sync('c', 'p', upload=True)
	assert fake.puts == [('p/config.yaml', WANT)]
	assert logged == [
		'r2://ctbk/p/config.yaml: missing',
		'→ r2://ctbk/p/config.yaml (55 B)',
	]


@pytest.mark.parametrize('config_name, prefix, expected', [
	('smg-v1', 'smg-v1', lambda: merged_yaml('smg-v1')),
	('smg-v1', 'smg-v1-engine-check', lambda: scratch_yaml('smg-v1', 'smg-v1-engine-check')),
	('rides-start', 'rides/start', lambda: merged_yaml('rides-start')),
])
def test_engine_config_yaml(config_name: str, prefix: str, expected):
	assert _engine_config_yaml(config_name, prefix) == expected()
