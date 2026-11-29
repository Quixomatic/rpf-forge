"""
Writes the Claude replay transcripts in this folder (test/fixtures/claude/<scenario>/claude_transcript.ndjson).

The transcripts are authored, not recorded: each lists what Forge must send to the Agent SDK (expect_outbound: the
query options, prompts, permission answers, an interrupt) and what the SDK answers (emit_inbound: its messages in
the Agent SDK's shapes, permission requests, and two replay-only frames, hook.invoke and fs.write, that stand in
for Claude Code running a Write). Run it after changing a scenario:

    python test/fixtures/claude/make-fixtures.py
"""
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
SID = '0f0e0d0c-0b0a-4909-8807-060504030201'
MODEL = 'claude-sonnet-5-5'

# The isolation every Forge query must ask for (design §10a): no user / project / local settings, only Forge's MCP
# config, permission mode "default", streamed partial messages.
OPEN = {
    'type': 'query.open',
    'options': {
        'settingSources': [],
        'strictMcpConfig': True,
        'permissionMode': 'default',
        'includePartialMessages': True,
    },
}


def out(label, frame):
    return {'type': 'expect_outbound', 'label': label, 'frame': frame}


def emit(label, frame):
    return {'type': 'emit_inbound', 'label': label, 'frame': frame}


def start(scenario, prompts, **meta):
    return {
        'type': 'transcript_start',
        'provider': 'claude',
        'protocol': 'claude-agent-sdk.query',
        'scenario': scenario,
        'metadata': {'prompts': prompts, 'model': MODEL, 'queryMode': 'streaming', **meta},
    }


def prompt(n, text):
    return out(
        f'prompt.offer:{n}',
        {'type': 'prompt.offer', 'message': {'type': 'user', 'message': {'role': 'user', 'content': text}}},
    )


def init(n=1):
    return emit(
        f'system:init:{n}',
        {
            'type': 'system',
            'subtype': 'init',
            'apiKeySource': 'none',
            'claude_code_version': '2.1.332',
            'cwd': '.',
            'tools': ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'TodoWrite'],
            'mcp_servers': [],
            'model': MODEL,
            'permissionMode': 'default',
            'slash_commands': [],
            'output_style': 'default',
            'skills': [],
            'plugins': [],
            'session_id': SID,
            'uuid': f'00000000-0000-4000-8000-00000000000{n}',
        },
    )


def ev(event):
    return emit(f'stream:{event["type"]}', {'type': 'stream_event', 'event': event, 'parent_tool_use_id': None, 'session_id': SID})


def usage(inp=1200, out_=40, read=800, write=0):
    return {
        'input_tokens': inp,
        'output_tokens': out_,
        'cache_read_input_tokens': read,
        'cache_creation_input_tokens': write,
    }


def text_message(mid, text, thinking=None):
    """A streamed assistant message: optional thinking, then text, then the snapshot."""
    frames = [ev({'type': 'message_start', 'message': {'id': mid, 'usage': usage(out_=1)}})]
    idx = 0
    content = []
    if thinking:
        frames += [
            ev({'type': 'content_block_start', 'index': idx, 'content_block': {'type': 'thinking'}}),
            ev({'type': 'content_block_delta', 'index': idx, 'delta': {'type': 'thinking_delta', 'thinking': thinking}}),
            ev({'type': 'content_block_stop', 'index': idx}),
        ]
        content.append({'type': 'thinking', 'thinking': thinking})
        idx += 1
    frames.append(ev({'type': 'content_block_start', 'index': idx, 'content_block': {'type': 'text'}}))
    words = text.split(' ')
    for i in range(0, len(words), 3):
        chunk = ' '.join(words[i : i + 3]) + (' ' if i + 3 < len(words) else '')
        frames.append(ev({'type': 'content_block_delta', 'index': idx, 'delta': {'type': 'text_delta', 'text': chunk}}))
    frames.append(ev({'type': 'content_block_stop', 'index': idx}))
    content.append({'type': 'text', 'text': text})
    frames.append(
        emit(
            'assistant',
            {'type': 'assistant', 'message': {'id': mid, 'role': 'assistant', 'content': content}, 'parent_tool_use_id': None, 'session_id': SID},
        )
    )
    frames.append(ev({'type': 'message_delta', 'usage': usage()}))
    frames.append(ev({'type': 'message_stop'}))
    return frames


def tool_call(mid, tid, name, inp):
    """An assistant message whose only block is one tool use (not streamed)."""
    return [
        ev({'type': 'message_start', 'message': {'id': mid, 'usage': usage(out_=1)}}),
        emit(
            f'assistant:tool_use:{name}',
            {
                'type': 'assistant',
                'message': {'id': mid, 'role': 'assistant', 'content': [{'type': 'tool_use', 'id': tid, 'name': name, 'input': inp}]},
                'parent_tool_use_id': None,
                'session_id': SID,
            },
        ),
        ev({'type': 'message_stop'}),
    ]


def tool_result(tid, content, is_error=False):
    return emit(
        f'user:tool_result:{tid}',
        {
            'type': 'user',
            'message': {'role': 'user', 'content': [{'type': 'tool_result', 'tool_use_id': tid, 'content': content, 'is_error': is_error}]},
            'parent_tool_use_id': None,
            'session_id': SID,
        },
    )


def permission(name, inp, tid, behavior):
    return [
        emit(f'permission.request:{name}', {'type': 'permission.request', 'toolName': name, 'input': inp, 'options': {'toolUseID': tid}}),
        out(f'permission.response:{name}', {'type': 'permission.response', 'result': {'behavior': behavior}}),
    ]


def permission_with(name, inp, tid, updated):
    """A permission request Forge allows, with the exact input the tool must run with ($ROOT = the project folder)."""
    return [
        emit(f'permission.request:{name}', {'type': 'permission.request', 'toolName': name, 'input': inp, 'options': {'toolUseID': tid}}),
        out(f'permission.response:{name}', {'type': 'permission.response', 'result': {'behavior': 'allow', 'updatedInput': updated}}),
    ]


def result(n=1, cost=0.0123, **kw):
    r = {
        'type': 'result',
        'subtype': 'success',
        'is_error': False,
        'duration_ms': 1800,
        'duration_api_ms': 1500,
        'num_turns': 1,
        'result': '',
        'stop_reason': 'end_turn',
        'total_cost_usd': cost,
        'usage': usage(inp=1500, out_=120, read=900, write=200),
        'modelUsage': {},
        'permission_denials': [],
        'session_id': SID,
        'uuid': f'00000000-0000-4000-8000-0000000001{n:02d}',
    }
    r.update(kw)
    return emit(f'result:{n}', r)


EXIT = {'type': 'runtime_exit', 'status': 'success'}

# Forge's tool list for Claude (built-ins that apply; the one shell depends on the platform, so it isn't listed) and the rpf tools left out of it while Safe.
OPEN_RPF = {
    'type': 'query.open',
    'options': {
        **OPEN['options'],
        'tools': {'$includes': ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'TodoWrite', 'AskUserQuestion', 'ToolSearch', 'WaitForMcpServers']},
        'disallowedTools': {'$includes': ['WebFetch', 'mcp__rpf__switch_app', 'mcp__rpf__create_component']},
    },
}

# Plans (.plans/forge-portal-builder.md §6.3): the plan Claude presents with ExitPlanMode in plan mode, the file Forge
# saves it as (the marker added), and the reference app's answer to the captured plan.
PLAN_MD = """# HR employee portal

## Summary
Employee self-service for HR cases.

## Phases
### Phase 1: Shell
- [ ] P1.1 Layout with the rail
### Phase 2: Pages
- [ ] P2.1 Cases list"""
PLAN_FILE = '<!-- forge-plan -->\n' + PLAN_MD + '\n'
PLAN_PATH = '.plans/hr-employee-portal.md'
PLAN_CAPTURED = "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn."
PLAN_MODE_REFUSAL = 'Plan mode is read-only: investigate, then present the plan with ExitPlanMode. Building starts after the user approves it.'
# Approve and build's first message: the reference app's prefix with the path and the phase.
IMPLEMENT_1 = f'PLEASE IMPLEMENT PHASE 1 OF THIS PLAN ({PLAN_PATH}):\n' + PLAN_FILE.rstrip()
PLAN_TICKED = PLAN_FILE.replace('- [ ] P1.1', '- [x] P1.1')

OPEN_PLAN = {
    'type': 'query.open',
    'options': {**OPEN['options'], 'permissionMode': 'plan', 'tools': {'$includes': ['Read', 'Write', 'ExitPlanMode']}},
}


def deny_with(name, inp, tid, message):
    """A permission request Forge denies with exactly this message."""
    return [
        emit(f'permission.request:{name}', {'type': 'permission.request', 'toolName': name, 'input': inp, 'options': {'toolUseID': tid}}),
        out(f'permission.response:{name}', {'type': 'permission.response', 'result': {'behavior': 'deny', 'message': message}}),
    ]


def write_file(mid, tid, path, content, before_tool='Write'):
    """A Write that passes the gate, with Claude Code's hooks around it and the file written."""
    return [
        *tool_call(mid, tid, before_tool, {'file_path': path, 'content': content}),
        *permission(before_tool, {'file_path': path, 'content': content}, tid, 'allow'),
        emit('hook:pre', {'type': 'hook.invoke', 'event': 'PreToolUse', 'tool_name': before_tool, 'tool_input': {'file_path': path}, 'tool_use_id': tid}),
        emit('fs.write', {'type': 'fs.write', 'file_path': path, 'content': content}),
        emit('hook:post', {'type': 'hook.invoke', 'event': 'PostToolUse', 'tool_name': before_tool, 'tool_input': {'file_path': path}, 'tool_use_id': tid}),
        tool_result(tid, 'File written'),
    ]


SCENARIOS = {
    # Plan mode: permission mode 'plan' with ExitPlanMode in the tools; a command outside the read list is refused
    # without asking; ExitPlanMode's plan is captured (Forge saves it to .plans/) and the call denied with the
    # reference app's text, so Claude stops and waits.
    'plan_mode': [
        start('plan_mode', ['Plan an HR portal']),
        out('query.open', OPEN_PLAN),
        prompt(1, 'Plan an HR portal'),
        init(),
        *tool_call('msg_p1', 'toolu_pread1', 'Read', {'file_path': 'README.md'}),
        *permission('Read', {'file_path': 'README.md'}, 'toolu_pread1', 'allow'),
        tool_result('toolu_pread1', '# Demo'),
        *tool_call('msg_p2', 'toolu_pnpm1', 'Bash', {'command': 'npm install left-pad'}),
        *deny_with('Bash', {'command': 'npm install left-pad'}, 'toolu_pnpm1', PLAN_MODE_REFUSAL),
        tool_result('toolu_pnpm1', PLAN_MODE_REFUSAL, True),
        *tool_call('msg_p3', 'toolu_exit1', 'ExitPlanMode', {'plan': PLAN_MD}),
        *deny_with('ExitPlanMode', {'plan': PLAN_MD}, 'toolu_exit1', PLAN_CAPTURED),
        tool_result('toolu_exit1', PLAN_CAPTURED, True),
        *text_message('msg_p4', 'The plan is ready for your review.'),
        result(1),
        EXIT,
    ],
    # Approve and build after plan mode: the session reopens in permission mode 'default' (the chat is in Build mode
    # again), the first prompt is the build message, and the build keeps a todo list and ticks P1.1 in the plan file
    # (a progress-only edit).
    'plan_build': [
        start('plan_build', [IMPLEMENT_1]),
        out('query.open', {**OPEN, 'options': {**OPEN['options'], 'permissionMode': 'default'}}),
        prompt(1, IMPLEMENT_1),
        init(),
        *tool_call('msg_b1', 'toolu_todo1', 'TodoWrite', {'todos': [{'content': 'Build the layout', 'status': 'in_progress', 'activeForm': 'Building the layout'}, {'content': 'Tick P1.1', 'status': 'pending', 'activeForm': 'Ticking P1.1'}]}),
        *permission('TodoWrite', {'todos': [{'content': 'Build the layout', 'status': 'in_progress', 'activeForm': 'Building the layout'}, {'content': 'Tick P1.1', 'status': 'pending', 'activeForm': 'Ticking P1.1'}]}, 'toolu_todo1', 'allow'),
        tool_result('toolu_todo1', 'Todos have been modified successfully'),
        *write_file('msg_b2', 'toolu_tick1', PLAN_PATH, PLAN_TICKED),
        *text_message('msg_b3', 'Phase 1 is built.'),
        result(1),
        EXIT,
    ],
    # The default flow: a plan file written with Write in Build mode is recognized (the marker) and recorded; its
    # check problems go back with the write (the PostToolUse hook's context; the write's output carries them).
    'plan_file': [
        start('plan_file', ['Write a plan for the HR portal']),
        out('query.open', OPEN),
        prompt(1, 'Write a plan for the HR portal'),
        init(),
        *write_file('msg_f1', 'toolu_pw1', '.plans/file-plan.md', PLAN_FILE.replace('HR employee portal', 'File plan').replace('- [ ] P2.1 Cases list', '- [ ] Cases list')),
        *text_message('msg_f2', 'I wrote the plan for your review.'),
        result(1),
        EXIT,
    ],
    # A turn whose Claude Code session never answers (seen on a resume): Forge's first-event timeout fails the turn
    # visibly, frees the chat, and drops the session id so the next turn starts a fresh session.
    'resume_stall': [
        start('resume_stall', ['revert the changes']),
        out('query.open', OPEN),
        prompt(1, 'revert the changes'),
        {'type': 'stall', 'label': 'no answer'},
    ],
    # rpf's docs and API lookups through Claude Code's MCP names: they run with exactly the model's input (their
    # schemas reject an extra `workspace`), while a workspace tool gets the project pinned.
    'rpf_tools': [
        start('rpf_tools', ['Look up the subheader docs']),
        out('query.open', OPEN_RPF),
        prompt(1, 'Look up the subheader docs'),
        init(),
        *tool_call('msg_r1', 'toolu_docs1', 'mcp__rpf__search_docs', {'query': 'page subtitle sub-header', 'limit': 8}),
        *permission_with('mcp__rpf__search_docs', {'query': 'page subtitle sub-header', 'limit': 8}, 'toolu_docs1', {'query': 'page subtitle sub-header', 'limit': 8}),
        tool_result('toolu_docs1', '[{"path":"concepts/layouts","title":"Layouts"}]'),
        *tool_call('msg_r2', 'toolu_doc1', 'mcp__rpf__read_doc', {'collection': 'react-portal', 'path': 'concepts/layouts'}),
        *permission_with('mcp__rpf__read_doc', {'collection': 'react-portal', 'path': 'concepts/layouts'}, 'toolu_doc1', {'collection': 'react-portal', 'path': 'concepts/layouts'}),
        tool_result('toolu_doc1', '# Layouts\n\nThe banner subheader takes subheaderSubtitle.'),
        *tool_call('msg_r3', 'toolu_api1', 'mcp__rpf__lookup_api', {'symbol': 'utilities:app/header-slots'}),
        *permission_with('mcp__rpf__lookup_api', {'symbol': 'utilities:app/header-slots'}, 'toolu_api1', {'symbol': 'utilities:app/header-slots'}),
        tool_result('toolu_api1', '{"exports":["HeaderSlot","useHeaderSlot"]}'),
        *tool_call('msg_r4', 'toolu_ws1', 'mcp__rpf__workspace_status', {}),
        *permission_with('mcp__rpf__workspace_status', {}, 'toolu_ws1', {'workspace': '$ROOT'}),
        tool_result('toolu_ws1', '{"local":[],"instance":[]}'),
        *text_message('msg_r5', 'The banner subheader takes a subtitle.'),
        result(1),
        EXIT,
    ],
    # One prompt, a thought and a streamed reply.
    'simple': [
        start('simple', ['Say hello']),
        out('query.open', OPEN),
        prompt(1, 'Say hello'),
        init(),
        *text_message('msg_s1', 'Hello from Claude Code. What should we build today?', thinking='The user wants a greeting.'),
        result(1),
        EXIT,
    ],
    # Two turns on one long-lived session (streaming input).
    'multi_turn': [
        start('multi_turn', ['First question', 'Second question']),
        out('query.open', OPEN),
        prompt(1, 'First question'),
        init(),
        *text_message('msg_m1', 'This is the first answer.'),
        result(1),
        prompt(2, 'Second question'),
        *text_message('msg_m2', 'And this is the second answer, same session.'),
        # The SDK's total_cost_usd is cumulative for the session: the second turn cost 0.03 - 0.0123.
        result(2, cost=0.03),
        EXIT,
    ],
    # A read-only command and a file write: both pass the gate without asking; the write lands in the ledger.
    'tool_allowed': [
        start('tool_allowed', ['Update the readme']),
        out('query.open', OPEN),
        prompt(1, 'Update the readme'),
        init(),
        *tool_call('msg_t1', 'toolu_bash1', 'Bash', {'command': 'git status'}),
        *permission('Bash', {'command': 'git status'}, 'toolu_bash1', 'allow'),
        tool_result('toolu_bash1', 'On branch main\nnothing to commit'),
        *tool_call('msg_t2', 'toolu_write1', 'Write', {'file_path': 'README.md', 'content': '# Demo\n\nUpdated by Claude.\n'}),
        *permission('Write', {'file_path': 'README.md', 'content': '# Demo\n\nUpdated by Claude.\n'}, 'toolu_write1', 'allow'),
        emit('hook:pre', {'type': 'hook.invoke', 'event': 'PreToolUse', 'tool_name': 'Write', 'tool_input': {'file_path': 'README.md'}, 'tool_use_id': 'toolu_write1'}),
        emit('fs.write', {'type': 'fs.write', 'file_path': 'README.md', 'content': '# Demo\n\nUpdated by Claude.\n'}),
        emit('hook:post', {'type': 'hook.invoke', 'event': 'PostToolUse', 'tool_name': 'Write', 'tool_input': {'file_path': 'README.md'}, 'tool_use_id': 'toolu_write1'}),
        tool_result('toolu_write1', 'File written'),
        *text_message('msg_t3', 'The readme is updated.'),
        result(1),
        EXIT,
    ],
    # A command outside the read list waits for the user, who declines it; `rpf push` is refused without asking.
    'tool_denied': [
        start('tool_denied', ['Install a package']),
        out('query.open', OPEN),
        prompt(1, 'Install a package'),
        init(),
        *tool_call('msg_d1', 'toolu_npm1', 'Bash', {'command': 'npm install left-pad'}),
        *permission('Bash', {'command': 'npm install left-pad'}, 'toolu_npm1', 'deny'),
        tool_result('toolu_npm1', 'The user declined this command', True),
        *tool_call('msg_d2', 'toolu_push1', 'Bash', {'command': 'rpf push'}),
        *permission('Bash', {'command': 'rpf push'}, 'toolu_push1', 'deny'),
        tool_result('toolu_push1', 'Pushes run from the push dialog', True),
        *text_message('msg_d3', 'Understood, I will not install it.'),
        result(1),
        EXIT,
    ],
    # The agent asks a question (AskUserQuestion becomes Forge's ask card).
    'ask_user': [
        start('ask_user', ['Pick a color']),
        out('query.open', OPEN),
        prompt(1, 'Pick a color'),
        init(),
        *tool_call('msg_q1', 'toolu_ask1', 'AskUserQuestion', {'questions': [{'question': 'Which accent color?', 'header': 'Color', 'options': [{'label': 'Blue'}, {'label': 'Green'}], 'multiSelect': False}]}),
        *permission('AskUserQuestion', {'questions': [{'question': 'Which accent color?', 'header': 'Color', 'options': [{'label': 'Blue'}, {'label': 'Green'}], 'multiSelect': False}]}, 'toolu_ask1', 'allow'),
        tool_result('toolu_ask1', 'User answered: Green'),
        *text_message('msg_q2', 'Green it is.'),
        result(1),
        EXIT,
    ],
    # Stop mid-stream: Forge interrupts the query.
    'interrupt': [
        start('interrupt', ['Write a long essay']),
        out('query.open', OPEN),
        prompt(1, 'Write a long essay'),
        init(),
        ev({'type': 'message_start', 'message': {'id': 'msg_i1', 'usage': usage(out_=1)}}),
        ev({'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text'}}),
        ev({'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': 'Once upon a time '}}),
        out('query.interrupt', {'type': 'query.interrupt'}),
        result(1, subtype='error_during_execution', is_error=True, errors=['Request interrupted by user'], terminal_reason='aborted_streaming'),
        EXIT,
    ],
    # The plan's limit is reached: a rejected rate limit event, then a failed result.
    'usage_limit': [
        start('usage_limit', ['Keep going']),
        out('query.open', OPEN),
        prompt(1, 'Keep going'),
        init(),
        emit('rate_limit_event', {'type': 'rate_limit_event', 'rate_limit_info': {'status': 'rejected', 'rateLimitType': 'five_hour', 'resetsAt': 4102444800, 'utilization': 1}, 'session_id': SID}),
        result(1, is_error=True, terminal_reason='blocking_limit', api_error_status=429, result="You've hit your limit"),
        EXIT,
    ],
    # Claude Code compacts its context during the turn.
    'compaction': [
        start('compaction', ['Continue the refactor']),
        out('query.open', OPEN),
        prompt(1, 'Continue the refactor'),
        init(),
        emit('status:compacting', {'type': 'system', 'subtype': 'status', 'status': 'compacting', 'session_id': SID}),
        emit('status:compacted', {'type': 'system', 'subtype': 'status', 'status': None, 'compact_result': 'success', 'session_id': SID}),
        emit('compact_boundary', {'type': 'system', 'subtype': 'compact_boundary', 'compact_metadata': {'trigger': 'auto', 'pre_tokens': 27445, 'post_tokens': 1192}, 'session_id': SID}),
        *text_message('msg_c1', 'Context compacted; carrying on with the refactor.'),
        result(1),
        EXIT,
    ],
    # A result that fails although its subtype is success (an expired sign-in).
    'result_error': [
        start('result_error', ['Say hello']),
        out('query.open', OPEN),
        prompt(1, 'Say hello'),
        init(),
        result(1, is_error=True, api_error_status=401, result='Failed to authenticate. API Error: 401 Invalid authentication credentials'),
        EXIT,
    ],
}

for name, frames in SCENARIOS.items():
    d = os.path.join(HERE, name)
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, 'claude_transcript.ndjson'), 'w', encoding='utf8', newline='\n') as f:
        for fr in frames:
            f.write(json.dumps(fr, separators=(',', ':')) + '\n')
print(f'{len(SCENARIOS)} transcripts written')
