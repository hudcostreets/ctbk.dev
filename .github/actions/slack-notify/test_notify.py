"""Run: `uv run --no-project --with pytest --with-requirements .github/actions/slack-notify/notify.py pytest .github/actions/slack-notify`"""
from dataclasses import dataclass, field

import pytest

from notify import EVENT, Head, Notice, footer, message, parse, plain, send

T1, T2, T3 = '2026-12-13 16:00 UTC', '2026-12-14 16:00 UTC', '2026-12-15 16:00 UTC'
LOGS = '<https://github.com/hudcostreets/ctbk.dev/actions/runs/1|logs>'
FAILED = f':x: *GBFS daily compaction (schedule) failed* — {LOGS}'
RECOVERED = ':white_check_mark: *GBFS daily compaction recovered*'


@dataclass
class FakeChannel:
    """Slack as a list of top-level messages (newest last) plus each thread's replies; ts are sequence numbers."""
    top: list[dict] = field(default_factory=list)
    replies: dict[str, list[dict]] = field(default_factory=dict)
    lookup_error: Exception | None = None

    def head(self, key):
        if self.lookup_error:
            raise self.lookup_error
        for m in reversed(self.top):
            md = m.get('metadata') or {}
            if md.get('event_type') == EVENT and md['event_payload']['key'] == key:
                return Head(m['ts'], md['event_payload'])
        return None

    def _ts(self):
        return f'{len(self.top) + sum(map(len, self.replies.values())) + 1}.0'

    def post(self, data, thread_ts=None, meta=None):
        m = {'ts': self._ts(), **data, **({'metadata': meta} if meta else {})}
        (self.replies.setdefault(thread_ts, []) if thread_ts else self.top).append(m)
        return m['ts']

    def update(self, ts, data, meta):
        m = next(m for m in self.top if m['ts'] == ts)
        m.update(text=data['text'], blocks=data.get('blocks', []), metadata=meta)


def body(m):
    """What the channel shows: the blocks' text, else `text`."""
    return '\n\n'.join(b['text']['text'] for b in m['blocks']) if m.get('blocks') else m['text']


def sender(m):
    return m.get('icon_emoji'), m.get('username')


def state(m):
    return m['metadata']['event_payload']


# ── parse / plain / message ─────────────────────────────────────────────────

def test_parse_moves_the_emoji_and_title_to_the_sender():
    assert parse(FAILED) == Notice(text=FAILED, icon=':x:', name='GBFS daily compaction (schedule) failed', body=LOGS)


def test_parse_keeps_later_lines_in_the_body():
    text = ':rocket: *ctbk.dev deployed* — <c|`aaa..bbb`> (4 commits since last deploy)\n<https://ctbk.dev|ctbk.dev> · <r|run>'
    assert parse(text) == Notice(
        text=text, icon=':rocket:', name='ctbk.dev deployed',
        body='<c|`aaa..bbb`> (4 commits since last deploy)\n<https://ctbk.dev|ctbk.dev> · <r|run>',
    )


def test_parse_without_a_title_keeps_the_app_name():
    assert parse(':warning: something odd') == Notice(text=':warning: something odd', icon=':warning:', body='something odd')


def test_parse_leaves_a_linked_title_in_the_body():
    text = ':x: *<u|tripdata> failed* — logs'
    assert parse(text) == Notice(text=text, icon=':x:', body='*<u|tripdata> failed* — logs')


def test_parse_plain_text_is_unchanged():
    assert parse('Thread reply\n• one') == Notice(text='Thread reply\n• one', body='Thread reply\n• one')


def test_plain_drops_markers_but_not_identifier_underscores():
    assert plain('`rides_tl` extend _failed_ for ~2026-11~') == 'rides_tl extend failed for 2026-11'
    assert plain('x' * 100) == 'x' * 79 + '…'


def test_message_shows_the_body_and_keeps_the_whole_text_for_notifications():
    assert message(parse(FAILED), '_2 in a row · latest x_') == {
        'text': f'{FAILED}\n_2 in a row · latest x_',
        'icon_emoji': ':x:',
        'username': 'GBFS daily compaction (schedule) failed',
        'blocks': [{'type': 'section', 'text': {'type': 'mrkdwn', 'text': f'{LOGS}\n_2 in a row · latest x_'}}],
    }


def test_message_with_only_a_title_has_no_blocks():
    assert message(parse(RECOVERED)) == {
        'text': RECOVERED, 'icon_emoji': ':white_check_mark:', 'username': 'GBFS daily compaction recovered',
    }


def test_footer():
    base = {'n': 1, 'open': True, 'latest': T1}
    assert footer(base) is None
    assert footer({**base, 'n': 3, 'latest': T3}) == f'_3 in a row · latest {T3}_'
    assert footer({**base, 'open': False, 'how': 'recovered', 'end': T2}) == f'_recovered {T2}_'
    assert footer({**base, 'n': 3, 'open': False, 'how': 'ended', 'end': T3}) == f'_3 in a row · ended {T3}_'


# ── streaks ─────────────────────────────────────────────────────────────────

def test_without_a_key_posts_a_notice_and_its_replies():
    ch = FakeChannel()
    ts = send(ch, ':bike: *New Citi Bike tripdata imported* — `202611`', replies=('• a', '• b'))
    assert ts == '1.0'
    assert [(sender(m), body(m)) for m in ch.top] == [((':bike:', 'New Citi Bike tripdata imported'), '`202611`')]
    assert [(sender(m), body(m)) for m in ch.replies['1.0']] == [((None, None), '• a'), ((None, None), '• b')]


def test_repeat_failures_reply_in_the_first_ones_thread_and_count():
    ch = FakeChannel()
    assert send(ch, FAILED, key='gbfs-compact', now=T1) == '1.0'
    assert send(ch, FAILED, key='gbfs-compact', now=T2) == '2.0'
    assert send(ch, FAILED, key='gbfs-compact', now=T3) == '3.0'
    [head] = ch.top
    assert sender(head) == (':x:', 'GBFS daily compaction (schedule) failed')
    assert body(head) == f'{LOGS}\n_3 in a row · latest {T3}_'
    assert head['text'] == f'{FAILED}\n_3 in a row · latest {T3}_'
    assert state(head) == {'key': 'gbfs-compact', 'status': 'fail', 'n': 3, 'open': True, 'text': FAILED, 'latest': T3}
    assert [(sender(m), body(m)) for m in ch.replies['1.0']] == [
        ((':x:', 'GBFS daily compaction (schedule) failed'), LOGS),
    ] * 2


def test_a_recovery_closes_the_open_failure_in_its_thread():
    ch = FakeChannel()
    send(ch, FAILED, key='gbfs-compact', now=T1)
    send(ch, FAILED, key='gbfs-compact', now=T2)
    assert send(ch, RECOVERED, key='gbfs-compact', close_only=True, now=T3) == '3.0'
    [head] = ch.top
    assert body(head) == f'{LOGS}\n_2 in a row · recovered {T3}_'
    assert state(head) == {
        'key': 'gbfs-compact', 'status': 'fail', 'n': 2, 'open': False, 'text': FAILED, 'latest': T2,
        'end': T3, 'how': 'recovered',
    }
    assert [sender(m) for m in ch.replies['1.0']] == [
        (':x:', 'GBFS daily compaction (schedule) failed'),
        (':white_check_mark:', 'GBFS daily compaction recovered'),
    ]


def test_a_quiet_success_posts_nothing():
    ch = FakeChannel()
    assert send(ch, RECOVERED, key='gbfs-compact', close_only=True, now=T1) is None
    send(ch, FAILED, key='gbfs-compact', now=T1)
    send(ch, RECOVERED, key='gbfs-compact', close_only=True, now=T2)
    assert send(ch, RECOVERED, key='gbfs-compact', close_only=True, now=T3) is None
    assert (len(ch.top), len(ch.replies['1.0'])) == (1, 1)


def test_a_failure_after_recovery_starts_a_new_thread():
    ch = FakeChannel()
    send(ch, FAILED, key='gbfs-compact', now=T1)
    send(ch, RECOVERED, key='gbfs-compact', close_only=True, now=T2)
    assert send(ch, FAILED, key='gbfs-compact', now=T3) == '3.0'
    assert [(m['ts'], state(m)['open']) for m in ch.top] == [('1.0', False), ('3.0', True)]


def test_keys_streak_separately():
    ch = FakeChannel()
    send(ch, FAILED, key='a', now=T1)
    send(ch, FAILED, key='b', now=T2)
    send(ch, FAILED, key='a', now=T3)
    assert [(state(m)['key'], state(m)['n']) for m in ch.top] == [('a', 2), ('b', 1)]


DEPLOYED = ':rocket: *ctbk.dev deployed* — <c|`aaa`> fix'
DEPLOY_FAILED = ':x: *ctbk.dev deploy FAILED* — <c|`bbb`> oops'


def test_deploys_fold_into_one_thread_until_a_failure():
    ch = FakeChannel()
    send(ch, DEPLOYED, key='www', replies=('• c1', '• c2'), now=T1)
    send(ch, ':rocket: *ctbk.dev deployed* — <c|`ccc`> next', key='www', replies=('• c3',), now=T2)
    send(ch, DEPLOY_FAILED, key='www', now=T3)
    first, failed = ch.top
    assert body(first) == f'<c|`aaa`> fix\n_2 in a row · ended {T3}_'
    assert [(sender(m), body(m)) for m in ch.replies[first['ts']]] == [
        ((None, None), '• c1'),
        ((None, None), '• c2'),
        ((':rocket:', 'ctbk.dev deployed'), '<c|`ccc`> next\n• c3'),
    ]
    assert (sender(failed), body(failed), state(failed)['status']) == ((':x:', 'ctbk.dev deploy FAILED'), '<c|`bbb`> oops', 'fail')


def test_a_deploy_after_failures_starts_a_new_thread_and_marks_the_failure_recovered():
    ch = FakeChannel()
    send(ch, DEPLOY_FAILED, key='www', now=T1)
    send(ch, DEPLOYED, key='www', now=T2)
    failed, deployed = ch.top
    assert body(failed) == f'<c|`bbb`> oops\n_recovered {T2}_'
    assert (state(deployed)['status'], state(deployed)['open']) == ('ok', True)
    assert ch.replies == {}


def test_explicit_status_overrides_the_emoji():
    ch = FakeChannel()
    send(ch, ':hourglass_flowing_sand: *tripdata 202612 incomplete*', key='incomplete:202612', status='wait', now=T1)
    send(ch, ':hourglass_flowing_sand: *tripdata 202612 incomplete*', key='incomplete:202612', status='wait', now=T2)
    assert [(state(m)['status'], state(m)['n']) for m in ch.top] == [('wait', 2)]


def test_a_failed_lookup_still_posts_a_failure_and_drops_a_recovery(capsys):
    ch = FakeChannel(lookup_error=RuntimeError('missing_scope'))
    assert send(ch, RECOVERED, key='k', close_only=True, now=T1) is None
    assert send(ch, FAILED, key='k', now=T1) == '1.0'
    assert [state(m)['n'] for m in ch.top] == [1]
    assert capsys.readouterr().err.splitlines() == [
        "streak lookup for 'k' failed (missing_scope); dropping 'ok' unthreaded",
        "streak lookup for 'k' failed (missing_scope); posting 'fail' unthreaded",
    ]


NOTE = ':mag: *Diagnosed* — R2 `DeleteObjects` timed out; fix `7053310`'


def test_a_note_replies_in_the_newest_streak_and_changes_nothing_else():
    ch = FakeChannel()
    send(ch, FAILED, key='k', now=T1)
    top = [dict(m) for m in ch.top]
    assert send(ch, NOTE, key='k', note=True) == '2.0'
    assert ch.top == top
    send(ch, RECOVERED, key='k', close_only=True, now=T2)
    assert send(ch, NOTE, key='k', note=True) == '4.0'
    assert [(sender(m), body(m)) for m in ch.replies['1.0']] == [
        ((':mag:', 'Diagnosed'), 'R2 `DeleteObjects` timed out; fix `7053310`'),
        ((':white_check_mark:', 'GBFS daily compaction recovered'), RECOVERED),
        ((':mag:', 'Diagnosed'), 'R2 `DeleteObjects` timed out; fix `7053310`'),
    ]
    assert [(state(m)['open'], body(m)) for m in ch.top] == [(False, f'{LOGS}\n_recovered {T2}_')]


def test_a_note_without_a_streak_raises():
    with pytest.raises(LookupError, match="no streak with key 'k' in the last 60 days"):
        send(FakeChannel(), NOTE, key='k', note=True)


def test_argument_conflicts_raise():
    with pytest.raises(ValueError, match='`close_only` / `note` need a streak `key`'):
        send(FakeChannel(), RECOVERED, close_only=True)
    with pytest.raises(ValueError, match='`close_only` / `note` need a streak `key`'):
        send(FakeChannel(), NOTE, note=True)
    with pytest.raises(ValueError, match='a `note` is one reply'):
        send(FakeChannel(), NOTE, key='k', note=True, close_only=True)
    with pytest.raises(ValueError, match='drop `thread_ts`'):
        send(FakeChannel(), FAILED, key='k', thread_ts='1.0')
