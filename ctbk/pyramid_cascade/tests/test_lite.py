"""`lite.r2_head`: a missing key is None, any other error propagates."""
from __future__ import annotations

import pytest
from botocore.exceptions import ClientError

from ctbk.pyramid_cascade.lite import r2_head


class FakeR2:
    """`head_object` stub: known keys return their metadata, others raise
    the given S3 error code."""
    def __init__(self, objects: dict[str, dict], code: str = '404'):
        self.objects = objects
        self.code = code
        self.calls: list[tuple[str, str]] = []

    def head_object(self, Bucket: str, Key: str) -> dict:
        self.calls.append((Bucket, Key))
        if Key in self.objects:
            return self.objects[Key]
        raise ClientError({'Error': {'Code': self.code}}, 'HeadObject')


def test_present_key_returns_head():
    r2 = FakeR2({'a.parquet': {'ContentLength': 7}})
    assert r2_head(r2, 'a.parquet') == {'ContentLength': 7}
    assert r2.calls == [('ctbk', 'a.parquet')]


@pytest.mark.parametrize('code', ['404', 'NoSuchKey'])
def test_missing_key_returns_none(code: str):
    assert r2_head(FakeR2({}, code), 'b.parquet') is None


def test_other_errors_raise():
    with pytest.raises(ClientError) as exc:
        r2_head(FakeR2({}, '403'), 'c.parquet')
    assert exc.value.response['Error'] == {'Code': '403'}
