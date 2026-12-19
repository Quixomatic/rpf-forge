"""
Writes the Claude replay transcripts in this folder (test/fixtures/claude/<scenario>/claude_transcript.ndjson).

The transcripts are authored, not recorded: each lists what Forge must send to the Agent SDK (expect_outbound: the
query options, prompts, permission answers, an interrupt) and what the SDK answers (emit_inbound: its messages in
the Agent SDK's shapes, permission requests, and two replay-only frames, hook.invoke and fs.write, that stand in
for Claude Code running a Write). Run it after changing a scenario:

    python test/fixtures/claude/make-fixtures.py
"""
import json
import zlib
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


def with_session(frames, sid):
    """The frames with another session id (scenarios that stand for a second Claude session)."""
    return json.loads(json.dumps(frames).replace(SID, sid))

# A 1x1 PNG, for tool results that carry an image.
PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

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
IMPLEMENT_1 = (
    f'PLEASE IMPLEMENT PHASE 1 OF THIS PLAN ({PLAN_PATH}):\n'
    'Note: the user approved this plan. A build message is never approval to push or publish: ask the user before each '
    'push or publish, even when the plan lists it.\n\n' + PLAN_FILE.rstrip()
)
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


# Sub-agents (.plans/forge-portal-builder.md §8.2): Forge's agent types in the SDK's `agents` option, Agent offered.
OPEN_AGENTS = {
    'type': 'query.open',
    'options': {
        **OPEN['options'],
        'tools': {'$includes': ['Agent', 'Task']},
        'agents': {'researcher': {'model': 'haiku'}, 'builder': {'model': 'sonnet'}},
    },
}

CARD_PROMPT = 'Owns: components/@x_hr/card/**\nBuild the HR case card component and check it on the cases page.'
CASES_PROMPT = 'Find the tables and queries for my open HR cases.'


def agent_launches(mid, launches):
    """One parent message starting several sub-agents at once (parallel Agent calls), not streamed."""
    return [
        ev({'type': 'message_start', 'message': {'id': mid, 'usage': usage(out_=1)}}),
        emit(
            'assistant:tool_use:Agent*',
            {
                'type': 'assistant',
                'message': {
                    'id': mid,
                    'role': 'assistant',
                    'content': [{'type': 'tool_use', 'id': tid, 'name': 'Agent', 'input': inp} for tid, inp in launches],
                },
                'parent_tool_use_id': None,
                'session_id': SID,
            },
        ),
        ev({'type': 'message_stop'}),
    ]


def child_assistant(mid, parent, content, model='claude-sonnet-5-5'):
    """A sub-agent's assistant message: routed by its parent_tool_use_id (the parent's Agent call)."""
    return emit(
        f'child:{parent}:assistant',
        {
            'type': 'assistant',
            'message': {'id': mid, 'role': 'assistant', 'model': model, 'content': content, 'usage': usage(300, 20, 100)},
            'parent_tool_use_id': parent,
            'session_id': SID,
        },
    )


def child_result(parent, tid, content, is_error=False):
    return emit(
        f'child:{parent}:tool_result:{tid}',
        {
            'type': 'user',
            'message': {'role': 'user', 'content': [{'type': 'tool_result', 'tool_use_id': tid, 'content': content, 'is_error': is_error}]},
            'parent_tool_use_id': parent,
            'session_id': SID,
        },
    )


def child_permission(name, inp, tid, agent, behavior, updated=None):
    """A permission request from inside a sub-agent (the SDK's agentID option)."""
    result = {'behavior': behavior}
    if updated is not None:
        result['updatedInput'] = updated
    return [
        emit(
            f'permission.request:{agent}:{name}',
            {'type': 'permission.request', 'toolName': name, 'input': inp, 'options': {'toolUseID': tid, 'agentID': agent}},
        ),
        out(f'permission.response:{agent}:{name}', {'type': 'permission.response', 'result': result}),
    ]


def task(subtype, task_id, tool_use_id, **kw):
    return emit(
        f'{subtype}:{task_id}',
        {'type': 'system', 'subtype': subtype, 'task_id': task_id, 'tool_use_id': tool_use_id, 'session_id': SID, 'uuid': f'00000000-0000-4000-8000-{zlib.crc32((subtype + task_id).encode()):012d}', **kw},
    )


def steer(text):
    """The steer Forge sends into the running turn: priority "next" (read at Claude's next step)."""
    return out(
        'prompt.offer:steer',
        {'type': 'prompt.offer', 'message': {'type': 'user', 'message': {'role': 'user', 'content': text}, 'priority': 'next'}},
    )


def stamped(frames, uuid):
    """A message whose first stream event echoes the user message uuid it answers (a native turn's first frame)."""
    frames[0]['frame']['user_message_uuid'] = uuid
    frames[0]['frame']['user_message_uuids'] = [uuid]
    return frames


ASK_MANY = {'questions': [
    {'question': 'How should the cases page open?', 'header': 'Layout', 'multiSelect': False, 'options': [
        {'label': 'Table', 'description': 'Dense rows with sorting and filters.', 'preview': 'Number     State\n---------  -----\nHRC001042  Open'},
        {'label': 'Cards', 'description': 'One card per case with its next step.'},
    ]},
    {'question': 'Which accent color?', 'header': 'Color', 'multiSelect': False, 'options': [{'label': 'Blue'}, {'label': 'Green'}]},
    {'question': 'Which columns?', 'header': 'Columns', 'multiSelect': True, 'options': [
        {'label': 'Number', 'description': 'The case number, as a link.'},
        {'label': 'State', 'description': 'A colored badge.'},
        {'label': 'Assignee', 'description': 'Avatar and name.'},
    ]},
]}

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
    # Two turns on one session, each with a write: the session's hooks (made by the first turn) must record each
    # write under the turn that made it, not the turn that opened the session.
    'multi_turn_writes': [
        start('multi_turn_writes', ['Write the first note', 'Write the second note']),
        out('query.open', OPEN),
        prompt(1, 'Write the first note'),
        init(),
        *write_file('msg_w1', 'toolu_wa', 'notes-a.md', 'First note.\n'),
        *text_message('msg_w2', 'Wrote the first note.'),
        result(1),
        prompt(2, 'Write the second note'),
        *write_file('msg_w3', 'toolu_wb', 'notes-b.md', 'Second note.\n'),
        *text_message('msg_w4', 'Wrote the second note.'),
        result(2, cost=0.03),
        EXIT,
    ],
    # A read-only command and a file write: both pass the gate without asking; the write lands in the ledger.
    # Sub-agents (§8.2): two Agent calls in one message, a frame before its task_started (buffered), SubagentStart
    # context, a builder's write inside its paths and its refused write to portal.mjs, a command that needs approval
    # (answered from the parent's view), each child's dev_open on its own page, progress, notifications, the reports.
    'subagents': [
        start('subagents', ['Build the HR card and research the case data in parallel']),
        out('query.open', OPEN_AGENTS),
        prompt(1, 'Build the HR card and research the case data in parallel'),
        init(),
        *agent_launches(
            'msg_s1',
            [
                ('toolu_agentA', {'description': 'HR case card', 'prompt': CARD_PROMPT, 'subagent_type': 'builder'}),
                ('toolu_agentB', {'description': 'HR case data', 'prompt': CASES_PROMPT, 'subagent_type': 'researcher'}),
            ],
        ),
        emit('permission.request:Agent:A', {'type': 'permission.request', 'toolName': 'Agent', 'input': {'description': 'HR case card', 'prompt': CARD_PROMPT, 'subagent_type': 'builder', 'run_in_background': True, 'isolation': 'worktree'}, 'options': {'toolUseID': 'toolu_agentA'}}),
        out('permission.response:Agent:A', {'type': 'permission.response', 'result': {'behavior': 'allow', 'updatedInput': {'description': 'HR case card', 'prompt': CARD_PROMPT, 'subagent_type': 'builder', 'run_in_background': False}}}),
        emit('permission.request:Agent:B', {'type': 'permission.request', 'toolName': 'Agent', 'input': {'description': 'HR case data', 'prompt': CASES_PROMPT, 'subagent_type': 'researcher'}, 'options': {'toolUseID': 'toolu_agentB'}}),
        out('permission.response:Agent:B', {'type': 'permission.response', 'result': {'behavior': 'allow', 'updatedInput': {'description': 'HR case data', 'prompt': CASES_PROMPT, 'subagent_type': 'researcher', 'run_in_background': False}}}),
        # A child frame before its task_started: held until the child is registered.
        child_assistant('msg_a0', 'toolu_agentA', [{'type': 'text', 'text': 'Starting on the card.'}]),
        task('task_started', 'a1task', 'toolu_agentA', description='HR case card', subagent_type='builder', task_type='local_agent', prompt=CARD_PROMPT, spawn_depth=1),
        emit('hook:SubagentStart:a1task', {'type': 'hook.invoke', 'event': 'SubagentStart', 'agent_id': 'a1task', 'agent_type': 'builder'}),
        out('hook.result:a1task', {'type': 'hook.result', 'contains': ['You own: components/@x_hr/card/**', 'belong to the parent agent', 'final report']}),
        task('task_started', 'b2task', 'toolu_agentB', description='HR case data', subagent_type='researcher', task_type='local_agent', prompt=CASES_PROMPT, spawn_depth=1),
        emit('hook:SubagentStart:b2task', {'type': 'hook.invoke', 'event': 'SubagentStart', 'agent_id': 'b2task', 'agent_type': 'researcher'}),
        out('hook.result:b2task', {'type': 'hook.result', 'contains': ['research sub-agent', 'You write nothing']}),
        # The builder writes inside its paths (recorded on its chat, under the parent's turn)...
        child_assistant('msg_a1', 'toolu_agentA', [{'type': 'tool_use', 'id': 'toolu_a_write', 'name': 'Write', 'input': {'file_path': 'components/@x_hr/card/main.tsx', 'content': 'export default function Card() {\n    return null;\n}\n'}}]),
        *child_permission('Write', {'file_path': 'components/@x_hr/card/main.tsx', 'content': 'export default function Card() {\n    return null;\n}\n'}, 'toolu_a_write', 'a1task', 'allow'),
        emit('hook:pre:a', {'type': 'hook.invoke', 'event': 'PreToolUse', 'tool_name': 'Write', 'tool_input': {'file_path': 'components/@x_hr/card/main.tsx'}, 'tool_use_id': 'toolu_a_write', 'agent_id': 'a1task'}),
        emit('fs.write:a', {'type': 'fs.write', 'file_path': 'components/@x_hr/card/main.tsx', 'content': 'export default function Card() {\n    return null;\n}\n'}),
        emit('hook:post:a', {'type': 'hook.invoke', 'event': 'PostToolUse', 'tool_name': 'Write', 'tool_input': {'file_path': 'components/@x_hr/card/main.tsx'}, 'tool_use_id': 'toolu_a_write', 'agent_id': 'a1task'}),
        child_result('toolu_agentA', 'toolu_a_write', 'File written'),
        # ...and is refused outside them (portal.mjs belongs to the parent).
        child_assistant('msg_a2', 'toolu_agentA', [{'type': 'tool_use', 'id': 'toolu_a_portal', 'name': 'Edit', 'input': {'file_path': 'portal.mjs', 'old_string': 'pages: [', 'new_string': 'pages: [card, '}}]),
        *child_permission('Edit', {'file_path': 'portal.mjs', 'old_string': 'pages: [', 'new_string': 'pages: [card, '}, 'toolu_a_portal', 'a1task', 'deny'),
        child_result('toolu_agentA', 'toolu_a_portal', '<tool_use_error>portal.mjs is owned by the parent; report it instead</tool_use_error>', True),
        # The researcher drives its own page of the agent browser.
        child_assistant('msg_b1', 'toolu_agentB', [{'type': 'tool_use', 'id': 'toolu_b_open', 'name': 'mcp__rpf__dev_open', 'input': {'route': 'cases'}}], model='claude-haiku-5-5'),
        *child_permission('mcp__rpf__dev_open', {'route': 'cases'}, 'toolu_b_open', 'b2task', 'allow', {'route': 'cases', 'page': 'agent:b2task'}),
        child_result('toolu_agentB', 'toolu_b_open', '{"url":"http://127.0.0.1:5199/x/312987/portal/site/hr/params/page-id/cases","title":"Cases"}'),
        task('task_progress', 'b2task', 'toolu_agentB', description='Reading sn_hr_core_case', usage={'total_tokens': 900, 'tool_uses': 1, 'duration_ms': 1200}),
        task('task_notification', 'b2task', 'toolu_agentB', status='completed', output_file='', summary='Found the case tables'),
        tool_result('toolu_agentB', 'Research report: use sn_hr_core_case with active=true^opened_by=javascript:gs.getUserID().'),
        # The builder's own page, then a command that needs the user (its approval shows in the parent's view).
        child_assistant('msg_a3', 'toolu_agentA', [{'type': 'tool_use', 'id': 'toolu_a_open', 'name': 'mcp__rpf__dev_open', 'input': {'route': 'cases', 'screenshot': True}}]),
        *child_permission('mcp__rpf__dev_open', {'route': 'cases', 'screenshot': True}, 'toolu_a_open', 'a1task', 'allow', {'route': 'cases', 'screenshot': True, 'page': 'agent:a1task'}),
        child_result('toolu_agentA', 'toolu_a_open', '{"url":"http://127.0.0.1:5199/x/312987/portal/site/hr/params/page-id/cases","title":"Cases"}'),
        child_assistant('msg_a4', 'toolu_agentA', [{'type': 'tool_use', 'id': 'toolu_a_npm', 'name': 'Bash', 'input': {'command': 'npm install left-pad'}}]),
        *child_permission('Bash', {'command': 'npm install left-pad'}, 'toolu_a_npm', 'a1task', 'allow'),
        child_result('toolu_agentA', 'toolu_a_npm', 'added 1 package'),
        child_assistant('msg_a5', 'toolu_agentA', [{'type': 'text', 'text': 'Built components/@x_hr/card. Proposed for the parent: place the card on the cases page in portal.mjs.'}]),
        task('task_notification', 'a1task', 'toolu_agentA', status='completed', output_file='', summary='Card built'),
        tool_result('toolu_agentA', 'Built components/@x_hr/card (main.tsx). Proposed: place it on the cases page in portal.mjs.'),
        *text_message('msg_s2', 'Both sub-agents finished; placing the card next.'),
        result(1),
        EXIT,
    ],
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
    # One AskUserQuestion with three questions (the last one multi-select): every answer goes back under its question.
    'ask_many': [
        start('ask_many', ['Plan the page']),
        out('query.open', OPEN),
        prompt(1, 'Plan the page'),
        init(),
        *tool_call('msg_m1', 'toolu_many', 'AskUserQuestion', ASK_MANY),
        *permission_with('AskUserQuestion', ASK_MANY, 'toolu_many', {**ASK_MANY, 'answers': {
            'How should the cases page open?': 'Table',
            'Which accent color?': 'Teal, like the logo',
            'Which columns?': 'Number, State',
        }}),
        tool_result('toolu_many', 'User answered'),
        *text_message('msg_m2', 'Noted.'),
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
    # Usage accounting across a resume and a Stop (B9 Run A): the first turn's total is $0.40; the session reopens
    # (resumed) and the second turn is stopped before any result; the third turn's resumed session reports Claude's
    # running total ($0.80: it includes the stopped turn), not the turn's own cost.
    'cost_first': [
        start('cost_first', ['First run']),
        out('query.open', OPEN),
        prompt(1, 'First run'),
        init(),
        *text_message('msg_cf1', 'First answer.'),
        result(1, cost=0.40),
        EXIT,
    ],
    'cost_stop': [
        start('cost_stop', ['Second run']),
        out('query.open', {'type': 'query.open', 'options': {**OPEN['options'], 'resume': SID}}),
        prompt(1, 'Second run'),
        init(),
        ev({'type': 'message_start', 'message': {'id': 'msg_cs1', 'usage': usage(inp=1000, out_=1, read=2000)}}),
        ev({'type': 'message_delta', 'usage': {'output_tokens': 60}}),
        ev({'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text'}}),
        ev({'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': 'Working on it '}}),
        out('query.interrupt', {'type': 'query.interrupt'}),
        {'type': 'stall', 'label': 'no result after the interrupt'},
    ],
    'cost_resume': [
        start('cost_resume', ['Third run']),
        out('query.open', {'type': 'query.open', 'options': {**OPEN['options'], 'resume': SID}}),
        prompt(1, 'Third run'),
        init(),
        *text_message('msg_cr1', 'Third answer.'),
        result(1, cost=0.80),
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
    # Steering (the reference app's native steer): every prompt carries a uuid ("$UUID1" is the turn's own, "$UUID2" the
    # steer's). Claude folds the steer in at its next step; the result lists both uuids.
    'steer': [
        start('steer', ['Build the card', 'Use the blue accent']),
        out('query.open', OPEN),
        prompt(1, 'Build the card'),
        init(),
        *tool_call('msg_st1', 'toolu_st1', 'Bash', {'command': 'git status'}),
        *permission('Bash', {'command': 'git status'}, 'toolu_st1', 'allow'),
        tool_result('toolu_st1', 'On branch main'),
        steer('Use the blue accent'),
        *text_message('msg_st2', 'Switching to the blue accent.'),
        result(1, cost=0.05, user_message_uuid='$UUID2', user_message_uuids=['$UUID1', '$UUID2']),
        EXIT,
    ],
    # The steer arrives as Claude ends its native turn: the result echoes only the turn's own prompt, so Forge keeps
    # reading; Claude answers the steer as its next native turn, inside the same Forge turn.
    'steer_late': [
        start('steer_late', ['Say done', 'Also add a footer']),
        out('query.open', OPEN),
        prompt(1, 'Say done'),
        init(),
        *text_message('msg_sl1', 'Done.'),
        steer('Also add a footer'),
        result(1, cost=0.02, user_message_uuid='$UUID1', user_message_uuids=['$UUID1']),
        *stamped(text_message('msg_sl2', 'Footer added.'), '$UUID2'),
        result(2, cost=0.05, user_message_uuid='$UUID2', user_message_uuids=['$UUID2']),
        EXIT,
    ],
    # The steer cuts the streaming reply short (terminal_reason aborted_streaming): that result is a segment, and the
    # turn goes on with Claude's answer to the steer.
    'steer_cut': [
        start('steer_cut', ['Write the page', 'Make it two columns']),
        out('query.open', OPEN),
        prompt(1, 'Write the page'),
        init(),
        ev({'type': 'message_start', 'message': {'id': 'msg_sc1', 'usage': usage(out_=1)}}),
        ev({'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text'}}),
        ev({'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': 'Starting the page '}}),
        steer('Make it two columns'),
        result(1, cost=0.01, terminal_reason='aborted_streaming', user_message_uuid='$UUID1', user_message_uuids=['$UUID1']),
        *text_message('msg_sc2', 'Two columns it is.'),
        result(2, cost=0.03, user_message_uuid='$UUID1', user_message_uuids=['$UUID1', '$UUID2']),
        EXIT,
    ],
    # Stop while a steer is unread: the steer is dropped (the composer sends it next).
    'steer_stop': [
        start('steer_stop', ['Write a long essay', 'Make it short']),
        out('query.open', OPEN),
        prompt(1, 'Write a long essay'),
        init(),
        ev({'type': 'message_start', 'message': {'id': 'msg_ss1', 'usage': usage(out_=1)}}),
        ev({'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text'}}),
        ev({'type': 'content_block_delta', 'index': 0, 'delta': {'type': 'text_delta', 'text': 'Once upon a time '}}),
        steer('Make it short'),
        out('query.interrupt', {'type': 'query.interrupt'}),
        {'type': 'stall', 'label': 'no result after the interrupt'},
    ],
    # Claude ends its native turn and never starts the steer: after the hold the turn ends, the steer dropped.
    'steer_unread': [
        start('steer_unread', ['Say done', 'One more thing']),
        out('query.open', OPEN),
        prompt(1, 'Say done'),
        init(),
        *text_message('msg_su1', 'Done.'),
        steer('One more thing'),
        result(1, cost=0.02, user_message_uuid='$UUID1', user_message_uuids=['$UUID1']),
        {'type': 'stall', 'label': 'Claude never starts the steer'},
    ],
    # Decline and redirect: the message sent while the approval waited reaches Claude as the deny's feedback (the
    # permission answer's message is checked exactly), and an image in a tool result shows on its row.
    'redirect': [
        start('redirect', ['Look at the preview']),
        out('query.open', OPEN),
        prompt(1, 'Look at the preview'),
        init(),
        *tool_call('msg_rd1', 'toolu_rd1', 'Bash', {'command': 'npm install left-pad'}),
        *deny_with(
            'Bash',
            {'command': 'npm install left-pad'},
            'toolu_rd1',
            'The user declined this tool call and said:\nuse the existing date picker instead',
        ),
        tool_result('toolu_rd1', 'The user declined this tool call and said:\nuse the existing date picker instead', True),
        *tool_call('msg_rd2', 'toolu_rd2', 'ToolSearch', {'query': 'peek'}),
        tool_result(
            'toolu_rd2',
            [
                {'type': 'text', 'text': '{"ok":true}'},
                {'type': 'image', 'source': {'type': 'base64', 'media_type': 'image/png', 'data': PNG_1PX}},
                {'type': 'text', 'text': '[Image: source: C:\\x\\tool-results\\peek.png]'},
            ],
        ),
        *text_message('msg_rd3', 'I will use the existing date picker.'),
        result(1),
        EXIT,
    ],
    # A failed API call: Claude Code's synthetic message guesses at a cause; Forge shows the status and the code.
    'api_error': [
        start('api_error', ['Say hello']),
        out('query.open', OPEN),
        prompt(1, 'Say hello'),
        init(),
        emit(
            'assistant:synthetic',
            {
                'type': 'assistant',
                'message': {
                    'id': 'msg_ae1',
                    'role': 'assistant',
                    'model': '<synthetic>',
                    'content': [
                        {
                            'type': 'text',
                            'text': "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due.",
                        }
                    ],
                },
                'error': 'oauth_org_not_allowed',
                'parent_tool_use_id': None,
                'session_id': SID,
            },
        ),
        result(
            1,
            is_error=True,
            api_error_status=403,
            terminal_reason='api_error',
            result="Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due.",
        ),
        EXIT,
    ],
    # The tool-change restart (claude/tool-fingerprint.ts): two sessions with their own ids; any prompt ('*').
    'tools_s1': with_session(
        [
            start('tools_s1', ['*']),
            out('query.open', OPEN),
            prompt(1, '*'),
            init(),
            *text_message('msg_t1', 'Answer from the first session.'),
            result(1, cost=0.01),
            EXIT,
        ],
        '1a1a1a1a-0000-4000-8000-000000000001',
    ),
    'tools_s2': with_session(
        [
            start('tools_s2', ['*']),
            out('query.open', OPEN),
            prompt(1, '*'),
            init(),
            *text_message('msg_t2', 'Answer from the restarted session.'),
            result(1, cost=0.01),
            EXIT,
        ],
        '2b2b2b2b-0000-4000-8000-000000000002',
    ),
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
