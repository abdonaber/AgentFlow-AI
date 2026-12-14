#!/usr/bin/env python3
"""Process-restart approval recovery proof, driven by compose-smoke.sh.

This helper only talks HTTP to the real API; compose-smoke.sh kills
(SIGKILL) and restarts the API container between phases against real
MongoDB, so pending approvals/checkpoints must survive in the database,
not in process memory. State (ids/token) is kept in a JSON file.
"""
import json
import sys
import time
import urllib.error
import urllib.request

BASE, STATE_PATH, PHASE = sys.argv[1], sys.argv[2], sys.argv[3]


def call(method, path, body=None, headers=None, expect=(200, 201, 202)):
    # GETs retry briefly on connection errors (API may still be coming
    # up after a restart); writes never retry — a retried register/run
    # could duplicate side effects.
    attempts = 30 if method == "GET" else 1
    for attempt in range(attempts):
        req = urllib.request.Request(
            BASE + path, method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"content-type": "application/json", **(headers or {})})
        try:
            with urllib.request.urlopen(req, timeout=10) as res:
                status, payload = res.status, json.loads(res.read() or b"{}")
            break
        except urllib.error.HTTPError as err:
            status, payload = err.code, json.loads(err.read() or b"{}")
            break
        except (urllib.error.URLError, TimeoutError, ConnectionError) as err:
            if attempt == attempts - 1:
                raise SystemExit(f"{method} {path} connection failed: {err}")
            time.sleep(0.5)
    if status not in expect:
        raise SystemExit(f"{method} {path} -> {status}: {payload}")
    return status, payload.get("data", payload)


def load():
    with open(STATE_PATH) as fh:
        return json.load(fh)


def save(state):
    with open(STATE_PATH, "w") as fh:
        json.dump(state, fh)


def headers(state):
    return {"authorization": f"Bearer {state['token']}",
            "x-organization-id": state["orgId"]}


def describe(data):
    if not data:
        return "no execution snapshot"
    approvals = [(a.get("stepId"), a.get("status"))
                 for a in data.get("pendingApprovals", [])]
    steps = [(r.get("stepId"), r.get("status"), r.get("error"))
             for r in data.get("stepRuns", [])]
    return (f"status={data.get('status')} error={data.get('error')!r} "
            f"approvals={approvals} stepRuns={steps}")


def wait_status(state, execution_id, statuses):
    deadline = time.time() + 60
    last = None
    while time.time() < deadline:
        _, data = call("GET", f"/api/v1/workflow-executions/{execution_id}",
                       headers=headers(state))
        last = data
        if data["status"] in statuses:
            return data
        # Fail fast on a terminal state instead of polling to timeout:
        # the snapshot (error/step/approval statuses, no secrets) is
        # the diagnostic that identifies the failing layer.
        if data["status"] in ("failed", "cancelled", "completed"):
            raise SystemExit(
                f"execution {execution_id} reached {describe(data)} "
                f"while waiting for {statuses}")
        time.sleep(0.5)
    raise SystemExit(
        f"execution {execution_id} stuck: {describe(last)} "
        f"while waiting for {statuses}")


def start_execution(state):
    _, run = call("POST", f"/api/v1/workflows/{state['workflowId']}/run",
                  {"input": "go"}, headers(state))
    waiting = wait_status(state, run["id"], ["waiting_approval"])
    approvals = waiting["pendingApprovals"]
    assert len(approvals) == 2, describe(waiting)
    assert all(a["status"] == "pending" for a in approvals), approvals
    assert len({a["id"] for a in approvals}) == 2, approvals
    return run["id"], [a["id"] for a in approvals]


def decide(state, execution_id, approval_id, expect=(202,)):
    return call("POST", f"/api/v1/workflow-executions/{execution_id}/approval",
                {"approvalId": approval_id, "decision": "approve"},
                headers(state), expect=expect)


if PHASE == "setup":
    email = f"restart-{int(time.time())}@example.com"
    _, data = call("POST", "/api/v1/auth/register", {
        "name": "Restart", "email": email,
        "password": "long-enough-123", "organizationName": "Restart Org"})
    print("setup: registered", flush=True)
    state = {"token": data["tokens"]["accessToken"],
             "orgId": data["organization"]["id"],
             "userId": data["user"]["id"]}
    step = lambda i, t, c=None: {"id": i, "type": t, "name": i, "config": c or {}}
    edge = lambda a, b: {"id": f"{a}-{b}", "from": a, "to": b}
    definition = {
        "steps": [step("start", "start"),
                  step("gateA", "human_approval", {"approvalMessage": "A?"}),
                  step("gateB", "human_approval", {"approvalMessage": "B?"}),
                  step("end", "end")],
        "edges": [edge("start", "gateA"), edge("start", "gateB"),
                  edge("gateA", "end"), edge("gateB", "end")],
    }
    _, wf = call("POST", "/api/v1/workflows",
                 {"name": "Restart approvals", "description": "",
                  "definition": definition}, headers(state))
    print("setup: workflow created", flush=True)
    state["workflowId"] = wf["id"]
    state["executionId"], state["approvalIds"] = start_execution(state)
    save(state)
    print(state["executionId"])
elif PHASE == "verify-pending":
    state = load()
    data = wait_status(state, state["executionId"], ["waiting_approval"])
    ids = sorted(a["id"] for a in data["pendingApprovals"])
    assert ids == sorted(state["approvalIds"]), data["pendingApprovals"]
    assert all(a["status"] == "pending" for a in data["pendingApprovals"])
    print("pending approvals survived API kill/restart unchanged")
elif PHASE == "decide-first":
    state = load()
    first, second = state["approvalIds"]
    decide(state, state["executionId"], first)
    data = wait_status(state, state["executionId"], ["waiting_approval"])
    by_id = {a["id"]: a for a in data["pendingApprovals"]}
    assert by_id[first]["status"] == "approved", by_id
    assert by_id[second]["status"] == "pending", by_id
    print("first approval resumed only its own interrupt; sibling pending")
elif PHASE == "verify-after-first":
    state = load()
    data = wait_status(state, state["executionId"], ["waiting_approval"])
    by_id = {a["id"]: a for a in data["pendingApprovals"]}
    first, second = state["approvalIds"]
    assert by_id[first]["status"] == "approved", by_id
    assert by_id[second]["status"] == "pending", by_id
    print("decision + sibling pending survived second API kill/restart")
elif PHASE == "decide-second":
    state = load()
    first, second = state["approvalIds"]
    # Consumed decision replay is refused even after restarts.
    decide(state, state["executionId"], first, expect=(409,))
    decide(state, state["executionId"], second)
    data = wait_status(state, state["executionId"], ["completed"])
    assert all(a["status"] == "approved" for a in data["pendingApprovals"])
    for gate in ("gateA", "gateB"):
        runs = [r for r in data["stepRuns"] if r["stepId"] == gate]
        assert len(runs) == 1 and runs[0]["status"] == "completed", runs
    print("second approval completed execution; each gate ran once")
elif PHASE in ("setup-expiry", "setup-orphan"):
    state = load()
    key = "expiry" if PHASE == "setup-expiry" else "orphan"
    state[key + "ExecutionId"], state[key + "ApprovalIds"] = start_execution(state)
    save(state)
    print(state[key + "ExecutionId"])
elif PHASE == "verify-expired":
    state = load()
    data = wait_status(state, state["expiryExecutionId"], ["failed"])
    statuses = sorted(a["status"] for a in data["pendingApprovals"])
    assert statuses == ["cancelled", "expired"], data["pendingApprovals"]
    assert all("decision" not in a for a in data["pendingApprovals"])
    print("approval expired during downtime failed closed on startup")
elif PHASE == "verify-orphan":
    state = load()
    data = wait_status(state, state["orphanExecutionId"], ["failed"])
    assert "interrupted by a server restart" in (data.get("error") or ""), data
    by_id = {a["id"]: a for a in data["pendingApprovals"]}
    first, second = state["orphanApprovalIds"]
    assert by_id[first]["status"] == "approved", by_id
    assert by_id[first].get("decidedBy") == state["userId"], by_id
    assert by_id[second]["status"] == "cancelled", by_id
    decide(state, state["orphanExecutionId"], second, expect=(409,))
    print("claimed-then-crashed execution failed closed; decision preserved")
else:
    raise SystemExit(f"unknown phase {PHASE}")
