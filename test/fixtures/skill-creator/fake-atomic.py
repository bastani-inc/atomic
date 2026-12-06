"""A stand-in for `atomic -p` used by the skill-creator script tests. No model, no network.

Started with `--mode rpc`, it answers each get_commands request on standard input with the skills
FAKE_ATOMIC_SKILLS (a JSON object of command name -> SKILL.md path, such as {"sample@builtin": ...})
names, records how it was started in FAKE_ATOMIC_LOG/<pid>.rpc, and exits.

Otherwise it waits FAKE_ATOMIC_STARTUP seconds when set, records how it was started in
FAKE_ATOMIC_LOG/<pid>.json, then plays the scenario that
FAKE_ATOMIC_PLAN (a JSON object of prompt -> scenario) or FAKE_ATOMIC_SCENARIO names:

  read-skill        the first tool call reads the --skill folder's SKILL.md (absolute path)
  read-skill-relative, read-skill-selector, read-skill-at
                    the same file as a cwd-relative path, with a :1-40 selector, with an @ prefix
  read-other        the first tool call reads another file in the same folder
  read-skill-url, read-skill-url-file, read-skill-url-selector
                    the first tool call reads the --skill folder's skill at its skill:// address, which
                    Atomic builds from the name in its SKILL.md: skill://<name>, skill://<name>/SKILL.md,
                    skill://<name>:1-40
  read-skill-url-raw, read-skill-url-at
                    the same as skill://<name>:RAW (Atomic reads selectors in any case) and @skill://<name>
  read-skill-lowercase, read-skill-url-lowercase
                    the first tool call reads the folder's skill.md, by path and as skill://<name>/skill.md
  read-skill-url-dotdot
                    the first tool call reads skill://<name>/missing/../SKILL.md, through a folder that does not exist
  read-skill-url-out-and-back
                    the first tool call reads skill://<name>/../<NAME>/SKILL.md, leaving the folder and coming back
                    to it in upper case
  read-other-url    the first tool call reads skill://<name>/helper.py
  read-installed-url
                    the first tool call reads skill://sample, a skill of that name the project could have
  bash-first        the first tool call is bash
  answer            an answer without tool calls
  retry-then-read   a failed request, then a read of SKILL.md
  final-only        SKILL.md read only in message_end (no streaming events)
  unterminated      the read of SKILL.md without a final newline, then exit
  slow:<seconds>    the read of SKILL.md after a delay
  hold              a running query that prints nothing more until it is stopped
  hold-ignore-term  the same, ignoring SIGTERM
  hold-child        the same, after starting a process in its own session with a child of its own
                    (like a credential command), which it ends when asked to stop, as Atomic does
  stalled-child     the same, but it does not act on SIGTERM; with FAKE_ATOMIC_CLEAN_GRANDCHILD
                    set, the helper starts its child with an environment of its own, and with
                    FAKE_ATOMIC_HELPER_EXITS set the helper exits at once, leaving its child
  exit-holding-output
                    exit at once, leaving a child that holds the output open
  exit:<status>     exit at once with a status and a stderr line
  no-credentials    exit at once as Atomic does without credentials for the model
  quotes-credentials-error
                    exit at once with an error that only quotes Atomic's missing-credentials text
  improve           text mode: an answer with <new_description> tags
"""

import json
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path

if os.environ.get("FAKE_ATOMIC_STARTUP"):
    # Slow to start: nothing is printed before this has passed.
    time.sleep(float(os.environ["FAKE_ATOMIC_STARTUP"]))
# Whether SIGTSTP was blocked when this process started (Linux), before it clears the mask.
started_with_tstp_blocked = None
if os.path.exists("/proc/self/status"):
    for status_line in open("/proc/self/status"):
        if status_line.startswith("SigBlk:"):
            started_with_tstp_blocked = bool(int(status_line.split()[1], 16) & (1 << (signal.SIGTSTP - 1)))
if hasattr(signal, "pthread_sigmask"):
    # Atomic's runtime starts with every signal unblocked, whatever mask its parent had.
    signal.pthread_sigmask(signal.SIG_SETMASK, set())

args = sys.argv[1:]
prompt = sys.stdin.buffer.read().decode("utf-8")
plan = json.loads(os.environ.get("FAKE_ATOMIC_PLAN", "{}"))
scenario = plan.get(prompt, os.environ.get("FAKE_ATOMIC_SCENARIO", "read-skill"))
# The candidate: the last --skill, after the skills a query lists beside it.
skill_dir = Path(args[len(args) - args[::-1].index("--skill")]) if "--skill" in args else None
record = {
    "pid": os.getpid(),
    "ppid": os.getppid(),
    "args": args,
    "cwd": os.getcwd(),
    "prompt": prompt,
    "scenario": scenario,
    "heap": os.environ.get("ATOMIC_HEAP_MB"),
    "tstp_blocked_at_start": started_with_tstp_blocked,
    "skill": (skill_dir / "SKILL.md").read_text(encoding="utf-8") if skill_dir else None,
}
log = Path(os.environ["FAKE_ATOMIC_LOG"])
# On Windows a record cannot be replaced while another process reads it, as the console harness does
# while it waits for the records; a read lasts moments, so the replace is tried again for this long.
REPLACE_ATTEMPTS = 250
REPLACE_RETRY_SECONDS = 0.02


def save() -> None:
    target = log / f"{os.getpid()}.json"
    temporary = target.with_suffix(".tmp")
    temporary.write_text(json.dumps(record), encoding="utf-8")
    for attempt in range(1, REPLACE_ATTEMPTS + 1):
        try:
            os.replace(temporary, target)
            return
        except PermissionError:
            if attempt == REPLACE_ATTEMPTS:
                raise
            time.sleep(REPLACE_RETRY_SECONDS)


def emit(event: dict, end: str = "\n") -> None:
    sys.stdout.write(json.dumps(event) + end)
    sys.stdout.flush()


def tool_call(name: str, arguments: dict, streamed: bool = True) -> None:
    call = {"type": "toolCall", "id": "call_0", "name": name, "arguments": arguments}
    if streamed:
        emit({"type": "message_update", "assistantMessageEvent": {"type": "toolcall_start", "contentIndex": 0, "toolName": name}})
        emit({"type": "message_update", "assistantMessageEvent": {"type": "toolcall_end", "contentIndex": 0, "toolCall": call}})
    emit({"type": "message_end", "message": {"role": "assistant", "content": [call], "stopReason": "toolUse"}})


def hold() -> None:
    save()
    while True:
        time.sleep(1)


if "--mode" in args and args[args.index("--mode") + 1 :][:1] == ["rpc"]:
    requests = [json.loads(line) for line in prompt.splitlines() if line.strip()]
    (log / f"{os.getpid()}.rpc").write_text(
        json.dumps({"pid": os.getpid(), "args": args, "cwd": os.getcwd(), "requests": requests}), encoding="utf-8"
    )
    skills = json.loads(os.environ.get("FAKE_ATOMIC_SKILLS", "{}"))
    for request in requests:
        if request.get("type") == "get_commands":
            commands = [{"name": "session-name", "source": "extension", "sourceInfo": {"path": "/extension.ts"}}]
            commands += [{"name": f"skill:{name}", "source": "skill", "sourceInfo": {"path": path}} for name, path in skills.items()]
            emit({"id": request.get("id"), "type": "response", "command": "get_commands", "success": True, "data": {"commands": commands}})
    sys.exit(0)

save()
emit({"type": "session", "version": 4})
emit({"type": "agent_start"})
skill_file = str(skill_dir / "SKILL.md") if skill_dir else ""
skill_name = re.search(r"^name: (.+)$", record["skill"], re.MULTILINE).group(1) if skill_dir else ""
if scenario == "read-skill":
    tool_call("read", {"path": skill_file})
elif scenario == "read-skill-relative":
    tool_call("read", {"path": os.path.relpath(skill_file, os.getcwd())})
elif scenario == "read-skill-selector":
    tool_call("read", {"path": skill_file + ":1-40"})
elif scenario == "read-skill-at":
    tool_call("read", {"path": "@" + skill_file})
elif scenario == "read-other":
    tool_call("read", {"path": str(skill_dir / "helper.py")})
elif scenario == "read-skill-url":
    tool_call("read", {"path": f"skill://{skill_name}"})
elif scenario == "read-skill-url-file":
    tool_call("read", {"path": f"skill://{skill_name}/SKILL.md"})
elif scenario == "read-skill-url-selector":
    tool_call("read", {"path": f"skill://{skill_name}:1-40"})
elif scenario == "read-skill-url-raw":
    tool_call("read", {"path": f"skill://{skill_name}:RAW"})
elif scenario == "read-skill-url-at":
    tool_call("read", {"path": f"@skill://{skill_name}"})
elif scenario == "read-skill-lowercase":
    tool_call("read", {"path": str(skill_dir / "skill.md")})
elif scenario == "read-skill-url-lowercase":
    tool_call("read", {"path": f"skill://{skill_name}/skill.md"})
elif scenario == "read-skill-url-dotdot":
    tool_call("read", {"path": f"skill://{skill_name}/missing/../SKILL.md"})
elif scenario == "read-skill-url-out-and-back":
    tool_call("read", {"path": f"skill://{skill_name}/../{skill_dir.name.upper()}/SKILL.md"})
elif scenario == "read-other-url":
    tool_call("read", {"path": f"skill://{skill_name}/helper.py"})
elif scenario == "read-installed-url":
    tool_call("read", {"path": "skill://sample"})
elif scenario == "bash-first":
    tool_call("bash", {"command": f"cat {skill_file}"})
elif scenario == "answer":
    emit({"type": "message_end", "message": {"role": "assistant", "content": [{"type": "text", "text": "Done."}], "stopReason": "stop"}})
    emit({"type": "agent_settled", "aborted": False})
elif scenario == "retry-then-read":
    emit({"type": "message_end", "message": {"role": "assistant", "content": [], "stopReason": "error"}})
    emit({"type": "auto_retry_start", "attempt": 1})
    tool_call("read", {"path": skill_file})
elif scenario == "final-only":
    tool_call("read", {"path": skill_file}, streamed=False)
elif scenario == "unterminated":
    call = {"type": "toolCall", "id": "call_0", "name": "read", "arguments": {"path": skill_file}}
    emit({"type": "message_end", "message": {"role": "assistant", "content": [call], "stopReason": "toolUse"}}, end="")
elif scenario.startswith("slow:"):
    time.sleep(float(scenario.split(":", 1)[1]))
    tool_call("read", {"path": skill_file})
elif scenario == "hold":
    hold()
elif scenario == "hold-ignore-term":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    hold()
elif scenario in ("hold-child", "stalled-child"):
    # Like Atomic's detached credential command: a process in its own session with a child of its own.
    code = (
        "import os, subprocess, sys, time\n"
        "environment = None\n"
        "if os.environ.get('FAKE_ATOMIC_CLEAN_GRANDCHILD'):\n"
        "    environment = {key: value for key, value in os.environ.items() if key == 'PATH'}\n"
        "child = subprocess.Popen([sys.executable, '-c', 'import time\\nwhile True: time.sleep(1)'], env=environment)\n"
        "print(child.pid, flush=True)\n"
        "while not os.environ.get('FAKE_ATOMIC_HELPER_EXITS'): time.sleep(1)"
    )
    if os.name == "nt":
        # As Node starts a detached process on Windows: no console, so no console events reach it.
        detached = {"creationflags": subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP}
    else:
        detached = {"start_new_session": True}
    helper = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE, **detached)
    record["child"] = helper.pid
    record["grandchild"] = int(helper.stdout.readline())

    def end_with_helper(signum, _frame):
        # Atomic's print mode ends the processes it started when it is asked to stop.
        if os.name == "nt":
            helper.kill()
        else:
            os.killpg(helper.pid, signal.SIGKILL)
        helper.wait()
        os._exit(128 + signum)

    for name in ("SIGTERM", "SIGINT", "SIGHUP"):
        if hasattr(signal, name):
            stalled = scenario == "stalled-child" and name == "SIGTERM"
            # A stalled Atomic does not act on SIGTERM in time.
            signal.signal(getattr(signal, name), signal.SIG_IGN if stalled else end_with_helper)
    hold()
elif scenario == "exit-holding-output":
    # Exit without a decision, leaving a process that keeps the output open.
    holder = subprocess.Popen([sys.executable, "-c", "import time\nwhile True: time.sleep(1)"])
    record["child"] = holder.pid
    save()
    os._exit(0)
elif scenario.startswith("exit:"):
    sys.stderr.write("fake atomic failed on purpose\n")
    sys.exit(int(scenario.split(":", 1)[1]))
elif scenario == "no-credentials":
    sys.stderr.write(
        "No API key found for local: local/model cannot run without it, and no other model runs in its place.\n\n"
        "Use /login to log into a provider via OAuth or API key.\n"
    )
    sys.exit(1)
elif scenario == "quotes-credentials-error":
    sys.stderr.write('Cannot read "notes/No API key found for local.md": no such file\n')
    sys.exit(2)
elif scenario == "improve":
    sys.stdout.write("<new_description>Use this skill for fake work. \u2713</new_description>\n")
else:
    sys.exit(f"unknown scenario {scenario}")
