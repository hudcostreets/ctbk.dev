#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#     "click==8.3.0",
#     "thrds @ https://github.com/Open-Athena/thrds/archive/d793000f2b2ab3c2b443c92f6f3ea2b5c69a0c9b.tar.gz",
# ]
# ///
"""Post a notice to #ctbk-bot, sent as its status: the leading emoji is the avatar, the bold title the name.

A notice is Slack mrkdwn whose first line reads ``:emoji: *Title* — rest``. The emoji becomes the message's
avatar (``icon_emoji``) and the title its sender name (``username``); the channel shows only what's left
(``blocks``). The ``text`` fallback keeps the whole line, because phone notifications and the Activity feed
show the app's own name and icon, not the per-message sender.

With ``-k KEY``, consecutive notices with the same key and status share one thread. The first one is posted
to the channel and carries the streak's state as message metadata; each later one is a reply in its thread,
and the first one's last line counts them ("3 in a row · latest …"). A notice of another status ends the
streak (its first message then says "recovered …" or "ended …") and starts a new one, unless it's sent with
``-c``: then it only replies in an open streak's thread, to close it, and is dropped when nothing is open (a
workflow's quiet success). The streak is found again in the channel's recent history, so nothing else stores it.
``-n`` adds a note (a diagnosis, the fix that landed) to the thread of the key's newest streak, open or closed,
and changes nothing else.

Slack fixes a message's sender when it's posted, and an edit can't change it: a streak's first message keeps its
avatar after the streak ends. Its last line says how it ended.
"""
from __future__ import annotations

import re
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Protocol

CHANNEL = 'C0B5MKF28NP'
EVENT = 'ctbk_notice'
LOOKBACK_DAYS = 60
NAME_MAX = 80
FAIL = (':x:', ':rotating_light:')
WARN = (':warning:',)

LEAD = re.compile(r'(:[a-z0-9_+\-]+:)[ \t]+')
TITLE = re.compile(r'\*([^*\n<>]+)\*(?:[ \t]+[—–-][ \t]+|[ \t]+|$)')


@dataclass(frozen=True)
class Notice:
    """A notice as written (``text``), split into its sender (``icon``, ``name``) and what's left (``body``)."""
    text: str
    icon: str | None = None
    name: str | None = None
    body: str = ''


def plain(mrkdwn: str) -> str:
    """A sender name is plain text: drop mrkdwn's code / italic / strike markers, and fit Slack's 80 characters."""
    s = re.sub(r'(?<!\w)([_~])([^_~]+)\1(?!\w)', r'\2', mrkdwn.replace('`', '')).strip()
    return s if len(s) <= NAME_MAX else s[:NAME_MAX - 1].rstrip() + '…'


def parse(text: str) -> Notice:
    first, _, rest = text.partition('\n')
    lead = LEAD.match(first)
    if not lead:
        return Notice(text=text, body=text)
    icon, line = lead.group(1), first[lead.end():]
    name = None
    if title := TITLE.match(line):
        name, line = plain(title.group(1)), line[title.end():]
    body = '\n'.join(s for s in (line.strip(), rest) if s)
    return Notice(text=text, icon=icon, name=name, body=body)


def status_of(notice: Notice) -> str:
    if notice.icon in FAIL:
        return 'fail'
    if notice.icon in WARN:
        return 'warn'
    return 'ok'


def now_utc() -> str:
    return datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M UTC')


def message(notice: Notice, footer: str | None = None) -> dict:
    """``chat.postMessage`` fields for ``notice``, with ``footer`` as its last line.

    ``username`` / ``icon_emoji`` apply only when posting (``chat.update`` ignores them). When the sender carries
    the emoji and title, ``blocks`` show only the body; ``text`` stays whole for notifications."""
    from thrds.slack import fallback_text, section_blocks

    lines = lambda *ls: '\n'.join(l for l in ls if l)
    data: dict = {'text': fallback_text(lines(notice.text, footer))}
    if notice.icon:
        data['icon_emoji'] = notice.icon
    if notice.name:
        data['username'] = notice.name
    body = lines(notice.body, footer)
    if notice.icon and body:
        data['blocks'] = section_blocks(body, lines=True)
    return data


@dataclass(frozen=True)
class Head:
    """A streak's first message: its ``ts`` and the state its metadata carries."""
    ts: str
    state: dict


def footer(state: dict) -> str | None:
    parts = []
    if state['n'] > 1:
        parts.append(f"{state['n']} in a row")
    if not state['open']:
        parts.append(f"{state['how']} {state['end']}")
    elif state['n'] > 1:
        parts.append(f"latest {state['latest']}")
    return f"_{' · '.join(parts)}_" if parts else None


def metadata(state: dict) -> dict:
    return {'event_type': EVENT, 'event_payload': state}


class Channel(Protocol):
    def head(self, key: str) -> Head | None: ...
    def post(self, data: dict, thread_ts: str | None = None, meta: dict | None = None) -> str: ...
    def update(self, ts: str, data: dict, meta: dict) -> None: ...


def err(*args) -> None:
    print(*args, file=sys.stderr)


def send(
    ch: Channel,
    text: str,
    *,
    key: str | None = None,
    status: str | None = None,
    close_only: bool = False,
    note: bool = False,
    replies: tuple[str, ...] = (),
    thread_ts: str | None = None,
    now: str | None = None,
) -> str | None:
    """Post ``text`` (and ``replies`` in its thread); returns the ts it posted at, ``None`` if nothing was posted."""
    notice = parse(text)
    if key is None:
        if close_only or note:
            raise ValueError('`close_only` / `note` need a streak `key`')
        ts = ch.post(message(notice), thread_ts)
        for reply in replies:
            ch.post(message(parse(reply)), ts)
        return ts
    if thread_ts is not None:
        raise ValueError('a streak `key` picks its own thread; drop `thread_ts`')
    if note:
        if close_only or replies:
            raise ValueError('a `note` is one reply; drop `close_only` / `replies`')
        head = ch.head(key)
        if head is None:
            raise LookupError(f'no streak with key {key!r} in the last {LOOKBACK_DAYS} days')
        return ch.post(message(notice), head.ts)
    status = status or status_of(notice)
    now = now or now_utc()
    try:
        head = ch.head(key)
    except Exception as e:
        # The notice matters more than its threading: without the history read (e.g. a token missing
        # `channels:history`), a failure starts a new streak and a recovery has no streak to end.
        err(f'streak lookup for {key!r} failed ({e}); {"dropping" if close_only else "posting"} {status!r} unthreaded')
        head = None
    state = head.state if head and head.state.get('open') else None
    if state and state['status'] == status:
        ts = ch.post(message(parse('\n'.join((text, *replies)))), head.ts)
        state = {**state, 'n': state['n'] + 1, 'latest': now}
        ch.update(head.ts, message(parse(state['text']), footer(state)), metadata(state))
        return ts
    if state:
        closed = {**state, 'open': False, 'end': now, 'how': 'recovered' if status == 'ok' else 'ended'}
        if close_only:
            ts = ch.post(message(notice), head.ts)
            ch.update(head.ts, message(parse(closed['text']), footer(closed)), metadata(closed))
            return ts
        ch.update(head.ts, message(parse(closed['text']), footer(closed)), metadata(closed))
    elif close_only:
        return None
    state = {'key': key, 'status': status, 'n': 1, 'open': True, 'text': text, 'latest': now}
    ts = ch.post(message(notice), meta=metadata(state))
    for reply in replies:
        ch.post(message(parse(reply)), ts)
    return ts


class SlackChannel:
    """`Channel` over Slack's Web API, via `thrds`' client (retries; no resend after an ambiguous post failure)."""

    def __init__(self, token: str, channel: str):
        from thrds.slack import SlackClient
        self.client = SlackClient(token=token, channel=channel)
        self.channel = channel

    def head(self, key: str) -> Head | None:
        _, bot_id = self.client.bot_ids
        oldest = f'{time.time() - LOOKBACK_DAYS * 86400:.6f}'
        for m in self.client.iter_channel_history(self.channel, oldest=oldest):
            md = m.get('metadata') or {}
            payload = md.get('event_payload') or {}
            if m.get('bot_id') == bot_id and md.get('event_type') == EVENT and payload.get('key') == key:
                return Head(ts=m['ts'], state=payload)
        return None

    def post(self, data: dict, thread_ts: str | None = None, meta: dict | None = None) -> str:
        req = {'channel': self.channel, **data, 'unfurl_links': False, 'unfurl_media': False}
        if thread_ts:
            req['thread_ts'] = thread_ts
        if meta:
            req['metadata'] = meta
        return self.client._request('chat.postMessage', req)['ts']

    def update(self, ts: str, data: dict, meta: dict) -> None:
        req = {'channel': self.channel, 'ts': ts, 'text': data['text'], 'blocks': data.get('blocks', []), 'metadata': meta}
        self.client._request('chat.update', req)


def post(text: str, **kw) -> str | None:
    """`send` to #ctbk-bot with `$SLACK_BOT_TOKEN`, for workflow steps that build their notice in Python."""
    import os
    return send(SlackChannel(os.environ['SLACK_BOT_TOKEN'], CHANNEL), text, **kw)


def main() -> None:
    import os
    from click import argument, command, option

    @command(help=__doc__.split('\n\n')[0])
    @option('-c', '--close-only', is_flag=True, help="Only end an open streak of another status (a recovery); drop the notice if none is open")
    @option('-C', '--channel', default=CHANNEL, help=f'Slack channel ID (default: #ctbk-bot, {CHANNEL})')
    @option('-k', '--key', help='Streak key: consecutive notices with this key and the same status share one thread')
    @option('-n', '--note', is_flag=True, help="Reply in the thread of the key's newest streak, open or closed (a diagnosis, a fix); changes nothing else")
    @option('-r', '--reply', 'replies', multiple=True, help="A reply under the notice; folded into it when the notice continues a streak")
    @option('-s', '--status', help='Streak status (default from the leading emoji: :x: / :rotating_light: → fail, :warning: → warn, else ok)')
    @option('-t', '--thread-ts', help='Post as a reply in this thread (not with -k)')
    @argument('text')
    def cli(close_only, channel, key, note, replies, status, thread_ts, text):
        ch = SlackChannel(os.environ['SLACK_BOT_TOKEN'], channel)
        ts = send(ch, text, key=key, status=status, close_only=close_only, note=note, replies=replies, thread_ts=thread_ts)
        if ts:
            print(ts)

    cli()


if __name__ == '__main__':
    main()
