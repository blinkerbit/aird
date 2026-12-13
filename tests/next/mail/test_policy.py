"""The gateway's rules as pure functions: allowlist, guards, limits, session rewrite."""

from __future__ import annotations

import time

import pytest

from aird.next import contracts
from aird.next.mail import policy
from aird.next.mail.policy import GatewayRefusal
from tests.next.mail.conftest import check
from tests.next.mail.fake_stalwart import session_for

LIMITS = policy.compute_limits(None)
ALWAYS_REFUSED = contracts.gateway_allowlist()["alwaysRefused"]["methods"]
ACCOUNTS = {"a1", "shared1"}


def run(calls, *, owns=(), using=None, limits=LIMITS, accounts=ACCOUNTS, **extra):
    data = {"using": using or ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], "methodCalls": calls,
            **extra}
    return policy.check_request(data, limits=limits, owns_blob=lambda blob: blob in owns, session_accounts=accounts)


def refused(calls, **kwargs) -> GatewayRefusal:
    with pytest.raises(GatewayRefusal) as info:
        run(calls, **kwargs)
    check("GatewayError", info.value.body())
    return info.value


@pytest.mark.parametrize("method", ALWAYS_REFUSED)
def test_always_refused_methods_never_pass(method):
    assert method not in policy.allowed_methods()
    refusal = refused([[method, {"accountId": "a1"}, "c1"]])
    assert refusal.type == "urn:aird:gateway:forbiddenMethod" and refusal.status == 403
    assert refusal.method == method


@pytest.mark.parametrize("method", ALWAYS_REFUSED)
def test_always_refused_even_if_someone_adds_them_to_allowed(method, monkeypatch):
    data = dict(contracts.gateway_allowlist())
    data["allowed"] = [*data["allowed"], method]
    monkeypatch.setattr(contracts, "gateway_allowlist", lambda: data)
    assert method not in contracts.allowed_jmap_methods()


@pytest.mark.parametrize("method", ["Email/destroyEverything", "PushSubscription/get", "x:Account/set",
                                    "x:AppPassword/set", "x:Role/get", "email/get", ""])
def test_unknown_methods_are_refused(method):
    refusal = refused([[method, {}, "c1"]])
    assert refusal.type == "urn:aird:gateway:forbiddenMethod"


def test_every_allowed_method_has_a_capability():
    for method in policy.allowed_methods():
        assert policy.capability_of(method), method


def test_one_bad_call_refuses_the_whole_request():
    refusal = refused([["Mailbox/get", {"accountId": "a1"}, "c1"], ["x:ApiKey/set", {}, "c2"]])
    assert refusal.method == "x:ApiKey/set"


def test_using_keeps_core_first_and_drops_unknown_capabilities():
    out = run([["Email/get", {"accountId": "a1", "ids": []}, "c1"]],
              using=["urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:websocket", "urn:ietf:params:jmap:mail",
                     "urn:ietf:params:jmap:filenode"])
    assert out.body["using"] == ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"]
    assert out.methods == ["Email/get"]


@pytest.mark.parametrize("data", [
    None, [], {"methodCalls": []}, {"using": "x", "methodCalls": []}, {"using": [], "methodCalls": {}},
    {"using": [], "methodCalls": [["Email/get", {}]]}, {"using": [], "methodCalls": [["Email/get", [], "c"]]},
    {"using": [], "methodCalls": [["Email/get", {}, 5]]}, {"using": [], "methodCalls": [["Email/get", {}, "c" * 129]]},
    {"using": [], "methodCalls": [], "createdIds": []}, {"using": [], "methodCalls": [], "createdIds": {"a": 1}},
    {"using": ["x"] * 33, "methodCalls": []},
])
def test_non_jmap_bodies_are_value_errors(data):
    with pytest.raises(ValueError):
        policy.check_request(data, limits=LIMITS, owns_blob=lambda b: False, session_accounts=ACCOUNTS)


def test_created_ids_pass_through():
    out = run([["Core/echo", {"hello": True}, "c1"]], createdIds={"k1": "M1"})
    assert out.body["createdIds"] == {"k1": "M1"}


def test_too_many_calls():
    calls = [["Core/echo", {}, f"c{i}"] for i in range(LIMITS["maxCallsInRequest"] + 1)]
    refusal = refused(calls)
    assert refusal.type == "urn:aird:gateway:tooLarge" and refusal.status == 413
    run(calls[:-1])


@pytest.mark.parametrize("call", [
    ["Email/get", {"accountId": "a1", "ids": [str(i) for i in range(501)]}, "c"],
    ["Blob/lookup", {"accountId": "a1", "ids": [str(i) for i in range(501)]}, "c"],
    ["SearchSnippet/get", {"accountId": "a1", "emailIds": [str(i) for i in range(501)]}, "c"],
    ["Email/set", {"accountId": "a1", "update": {str(i): {} for i in range(300)},
                   "destroy": [str(i) for i in range(201)]}, "c"],
    ["Email/copy", {"fromAccountId": "a1", "accountId": "a1", "create": {str(i): {} for i in range(501)}}, "c"],
    ["Blob/upload", {"accountId": "a1", "create": {str(i): {} for i in range(501)}}, "c"],
    ["Email/import", {"accountId": "a1", "emails": {str(i): {} for i in range(501)}}, "c"],
    ["Blob/copy", {"fromAccountId": "a1", "accountId": "a1", "blobIds": [str(i) for i in range(501)]}, "c"],
    ["Email/parse", {"accountId": "a1", "blobIds": [str(i) for i in range(501)]}, "c"],
])
def test_object_limits(call):
    refusal = refused([call])
    assert refusal.type == "urn:aird:gateway:tooLarge" and refusal.method == call[0]


def test_object_limits_follow_a_stricter_session():
    limits = policy.compute_limits({"maxObjectsInGet": 10, "maxObjectsInSet": 5})
    refused([["Email/get", {"accountId": "a1", "ids": [str(i) for i in range(11)]}, "c"]], limits=limits)
    run([["Email/get", {"accountId": "a1", "ids": [str(i) for i in range(10)]}, "c"]], limits=limits)
    refused([["Mailbox/set", {"accountId": "a1", "destroy": ["1", "2", "3", "4", "5", "6"]}, "c"]], limits=limits)


# -- argument guards -------------------------------------------------------------


@pytest.mark.parametrize("value", [True, 1, "yes", {"x": 1}])
def test_mailbox_set_refuses_destroying_mail_with_the_mailbox(value):
    refusal = refused([["Mailbox/set", {"accountId": "a1", "destroy": ["m1"], "onDestroyRemoveEmails": value}, "c"]])
    assert refusal.type == "urn:aird:gateway:forbiddenArgument" and refusal.method == "Mailbox/set"


def test_mailbox_set_refuses_the_reference_form():
    refusal = refused([["Mailbox/set", {"accountId": "a1", "#onDestroyRemoveEmails": {"resultOf": "x", "name": "y",
                                                                                     "path": "/z"}}, "c"]])
    assert refusal.type == "urn:aird:gateway:forbiddenArgument"


@pytest.mark.parametrize("args", [{"destroy": ["m1"]}, {"destroy": ["m1"], "onDestroyRemoveEmails": False},
                                  {"destroy": ["m1"], "onDestroyRemoveEmails": None}])
def test_mailbox_set_allows_the_safe_forms(args):
    run([["Mailbox/set", {"accountId": "a1", **args}, "c"]])


@pytest.mark.parametrize("args", [
    {"onSuccessActivateScript": "s1"},
    {"onSuccessActivateScript": "#new"},
    {"onSuccessActivateScript": None},
    {"#onSuccessActivateScript": {"resultOf": "q", "name": "SieveScript/query", "path": "/ids/0"}},
    {"onSuccessDeactivateScript": True},
    {"onSuccessDeactivateScript": "yes"},
    {"#onSuccessDeactivateScript": {"resultOf": "x", "name": "y", "path": "/z"}},
])
def test_sieve_script_set_may_not_switch_scripts_on_or_off(args):
    # Either one switches off Aird's mail rules (Stalwart's "managed" script).
    refusal = refused([["SieveScript/set", {"accountId": "a1", "create": {"new": {"name": "f", "blobId": "b1"}},
                                            **args}, "c"]])
    assert refusal.type == "urn:aird:gateway:forbiddenArgument" and refusal.method == "SieveScript/set"


@pytest.mark.parametrize("args", [
    {"create": {"new": {"name": "f", "blobId": "b1"}}},
    {"update": {"s1": {"name": "renamed"}}, "onSuccessDeactivateScript": False},
    {"destroy": ["s1"], "onSuccessDeactivateScript": None},
])
def test_sieve_script_set_allows_scripts_that_stay_inactive(args):
    run([["SieveScript/set", {"accountId": "a1", **args}, "c"]])


def test_email_import_needs_a_blob_this_person_uploaded():
    spec = {"accountId": "a1", "emails": {"e1": {"blobId": "B7", "mailboxIds": {"m": True}}}}
    refusal = refused([["Email/import", spec, "c"]])
    assert refusal.type == "urn:aird:gateway:forbiddenArgument" and refusal.method == "Email/import"
    run([["Email/import", spec, "c"]], owns={"B7"})


def test_email_import_refuses_result_references():
    refused([["Email/import", {"accountId": "a1", "#emails": {"resultOf": "a", "name": "b", "path": "/c"}}, "c"]])
    refused([["Email/import", {"accountId": "a1", "emails": {"e1": {"#blobId": {"resultOf": "a", "name": "Blob/get",
                                                                               "path": "/list/0/id"}}}}, "c"]],
            owns={"B7"})


def test_email_import_may_use_a_blob_created_earlier_in_the_same_request():
    calls = [
        ["Blob/upload", {"accountId": "a1", "create": {"up": {"data": [{"data:asText": "hi"}]}}}, "u"],
        ["Email/import", {"accountId": "a1", "emails": {"e1": {"blobId": "#up", "mailboxIds": {"m": True}}}}, "i"],
    ]
    out = run(calls)
    assert out.blob_uploads == ["u"]
    # …but not one created by a call that comes after it, or never.
    refused([calls[1], calls[0]])
    refused([["Email/import", {"accountId": "a1", "emails": {"e1": {"blobId": "#nope"}}}, "i"]])


@pytest.mark.parametrize("args", [
    {"fromAccountId": "a1", "accountId": "other", "blobIds": ["b"]},
    {"fromAccountId": "other", "accountId": "a1", "blobIds": ["b"]},
    {"accountId": "a1", "blobIds": ["b"]},
    {"fromAccountId": "a1", "accountId": 5, "blobIds": ["b"]},
    {"#fromAccountId": {"resultOf": "x", "name": "y", "path": "/z"}, "accountId": "a1", "blobIds": ["b"]},
])
def test_blob_copy_stays_within_the_session(args):
    refusal = refused([["Blob/copy", args, "c"]])
    assert refusal.type == "urn:aird:gateway:forbiddenArgument"


def test_blob_copy_between_reachable_accounts():
    run([["Blob/copy", {"fromAccountId": "shared1", "accountId": "a1", "blobIds": ["b"]}, "c"]])


# -- limits and session -----------------------------------------------------------


def test_limits_take_the_stricter_value_and_validate():
    limits = policy.compute_limits({"maxSizeUpload": 1000, "maxCallsInRequest": 64, "maxObjectsInGet": True,
                                    "maxConcurrentUpload": 0})
    check("GatewayLimits", limits)
    assert limits["maxSizeUpload"] == 1000
    assert limits["maxCallsInRequest"] == policy.OUR_LIMITS["maxCallsInRequest"]
    assert limits["maxObjectsInGet"] == policy.OUR_LIMITS["maxObjectsInGet"]
    assert limits["maxConcurrentUpload"] == policy.OUR_LIMITS["maxConcurrentUpload"]


def test_session_rewrite():
    raw = session_for("ana@mailserver.test", "g", shared={"j": "team"})
    raw["capabilities"]["urn:ietf:params:jmap:core"]["maxSizeRequest"] = 1_000_000
    out = policy.rewrite_session(raw)
    assert "eventSourceUrl" not in out
    assert out["apiUrl"] == "/api/mail/jmap"
    assert out["uploadUrl"] == "/api/mail/upload/{accountId}/"
    assert out["downloadUrl"].startswith("/api/mail/download/{accountId}/{blobId}/{name}")
    gateway_limits = check("GatewayLimits", out["capabilities"]["urn:aird:gateway"])
    core = out["capabilities"]["urn:ietf:params:jmap:core"]
    assert core["maxSizeRequest"] == gateway_limits["maxSizeRequest"] == 1_000_000
    assert core["maxConcurrentRequests"] <= 4
    for dropped in ("urn:ietf:params:jmap:websocket", "urn:ietf:params:jmap:filenode", "urn:ietf:params:jmap:mdn",
                    "urn:ietf:params:jmap:metadata", "urn:ietf:params:jmap:emailpush",
                    "urn:ietf:params:jmap:webpush-vapid"):
        assert dropped not in out["capabilities"]
        assert dropped not in out["primaryAccounts"]
        for account in out["accounts"].values():
            assert dropped not in account["accountCapabilities"]
    assert set(out["accounts"]) == {"g", "j"}
    assert out["accounts"]["j"]["isPersonal"] is False
    caps = out["accounts"]["g"]["accountCapabilities"]
    assert "urn:ietf:params:jmap:mail:share" in caps and "urn:stalwart:jmap" in caps
    assert caps["urn:ietf:params:jmap:principals:owner"] == {"accountIdForPrincipal": "g"}
    assert out["primaryAccounts"]["urn:ietf:params:jmap:mail"] == "g"
    assert "mail.example" not in repr(out)


def test_session_rewrite_without_core_still_has_limits():
    out = policy.rewrite_session({"capabilities": {}, "accounts": {}, "primaryAccounts": {}})
    check("GatewayLimits", out["capabilities"]["urn:aird:gateway"])
    assert out["capabilities"]["urn:ietf:params:jmap:core"]["maxCallsInRequest"] == LIMITS["maxCallsInRequest"]


def test_rate_limiter_allows_a_burst_then_paces():
    # From the real clock: forget_idle uses it, and it starts near 0 on a fresh machine.
    start = time.monotonic()
    limiter = policy.RateLimiter(60, burst=3)
    assert [limiter.take("ana", now=start) for _ in range(3)] == [0.0, 0.0, 0.0]
    wait = limiter.take("ana", now=start)
    assert 0.9 < wait <= 1.0
    assert limiter.take("ben", now=start) == 0.0
    assert limiter.take("ana", now=start + 1.01) == 0.0
    limiter.forget_idle(older_than_s=-10)
    assert limiter._buckets == {}


def test_refusal_bodies_match_the_schema():
    for refusal in (policy.forbidden_method("x:Account/get"), policy.forbidden_argument("Mailbox/set", "no"),
                    policy.too_large("big" * 1000),
                    GatewayRefusal("urn:aird:gateway:rateLimited", 429, "slow", retry_after=3)):
        check("GatewayError", refusal.body())
