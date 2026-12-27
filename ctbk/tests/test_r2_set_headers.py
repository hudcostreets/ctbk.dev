from click import ClickException
from pytest import raises

from ctbk.gbfs_cli import IMMUTABLE, data_keys, set_headers


def test_data_keys_walks_manifest_in_order_and_dedupes():
    manifest = {
        'stations': {
            '202610': 'https://data.ctbk.dev/.dvc/files/md5/aa/1111',
            '202611': 'https://data.ctbk.dev/.dvc/files/md5/bb/2222',
        },
        'pairs': {
            '202610': 'https://data.ctbk.dev/.dvc/files/md5/cc/3333',
            '202611': 'https://data.ctbk.dev/.dvc/files/md5/aa/1111',
        },
        'latestMonth': '202611',
        'other': ['https://example.com/x', 'https://data.ctbk.dev/flows/v1/graph.bin'],
    }
    assert data_keys(manifest) == [
        '.dvc/files/md5/aa/1111',
        '.dvc/files/md5/bb/2222',
        '.dvc/files/md5/cc/3333',
        'flows/v1/graph.bin',
    ]


class FakeR2:
    """`head_object` / `copy_object` over an in-memory bucket; records copies."""

    def __init__(self, objects, etag_after=None):
        self.objects = objects
        self.copies = []
        self.etag_after = etag_after

    def head_object(self, Bucket, Key):
        return dict(self.objects[Key])

    def copy_object(self, **kw):
        self.copies.append(kw)
        obj = self.objects[kw['Key']]
        obj.update(ContentType=kw['ContentType'], CacheControl=kw['CacheControl'], Metadata=kw['Metadata'])
        if self.etag_after:
            obj['ETag'] = self.etag_after


KEY = '.dvc/files/md5/e2/a2fb'


def test_set_headers_copies_in_place_keeping_metadata():
    r2 = FakeR2({KEY: {'ETag': '"e2a2fb"', 'ContentLength': 5478307, 'Metadata': {'m': '1'}, 'ContentEncoding': 'identity'}})
    assert set_headers(r2, 'ctbk', KEY, 'application/json', IMMUTABLE) is True
    assert r2.copies == [{
        'Bucket': 'ctbk',
        'Key': KEY,
        'CopySource': {'Bucket': 'ctbk', 'Key': KEY},
        'CopySourceIfMatch': '"e2a2fb"',
        'MetadataDirective': 'REPLACE',
        'ContentType': 'application/json',
        'CacheControl': 'public, max-age=31536000, immutable',
        'Metadata': {'m': '1'},
        'ContentEncoding': 'identity',
    }]


def test_set_headers_skips_objects_already_set():
    r2 = FakeR2({KEY: {'ETag': '"e2a2fb"', 'ContentLength': 9, 'ContentType': 'application/json', 'CacheControl': IMMUTABLE}})
    assert set_headers(r2, 'ctbk', KEY, 'application/json', IMMUTABLE) is False
    assert r2.copies == []


def test_set_headers_raises_if_copy_changes_etag():
    r2 = FakeR2({KEY: {'ETag': '"e2a2fb"', 'ContentLength': 9}}, etag_after='"other"')
    with raises(ClickException) as exc:
        set_headers(r2, 'ctbk', KEY, 'application/json', IMMUTABLE)
    assert str(exc.value) == f'{KEY}: ETag/size changed by the copy: "e2a2fb" 9 → "other" 9'
