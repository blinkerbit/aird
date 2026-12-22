"""Comments on lines (docs/planner-api.md §4)."""

from __future__ import annotations

import sqlite3

import aird.constants as constants
from tests.next.lists.test_e2ee import push_for, sealed
from tests.next.planner.support import PlannerE2EETest, PlannerHttpTest


class CommentsTest(PlannerHttpTest):
    def path(self, list_id: str, item_id: str) -> str:
        return f"/api/next/lists/{list_id}/items/{item_id}/comments"

    def test_write_read_edit_delete(self):
        list_id, (item_id,) = self.task("Team", participants=["ben", "cleo"])
        self.change(list_id, item_id, assignees=["ben"])
        code, made = self.call(self.path(list_id, item_id), "POST", {"body": "  Booked the 9:40  ", "mentions": ["cleo", "Dee"]}, user="ana")
        assert code == 200, made
        assert made["author"] == "ana" and made["body"] == "Booked the 9:40" and made["editedAt"] is None
        code, listed = self.call(self.path(list_id, item_id), user="cleo")
        assert code == 200 and [c["id"] for c in listed["comments"]] == [made["id"]]
        assert self.item(list_id, item_id)["commentCount"] == 1
        # The assignee and the mentioned reader hear of it; Dee can't open the list, so she doesn't.
        assert "list.comment" in self.kinds("ben") and "list.comment" in self.kinds("cleo")
        assert self.kinds("Dee") == []
        # Readers of the list were told which line's comments changed.
        assert any(changed == {"comments": item_id} and account == list_id for _u, _t, changed, account in self.published)
        # Only the author edits.
        code, _ = self.call(f"/api/next/lists/{list_id}/comments/{made['id']}", "PATCH", {"body": "x"}, user="ben")
        assert code == 403
        code, edited = self.call(f"/api/next/lists/{list_id}/comments/{made['id']}", "PATCH", {"body": "Booked the 10:10"})
        assert code == 200 and edited["body"] == "Booked the 10:10" and edited["editedAt"]
        # The author or the owner deletes.
        code, theirs = self.call(self.path(list_id, item_id), "POST", {"body": "Thanks"}, user="ben")
        assert code == 200
        assert self.delete(f"/api/next/lists/{list_id}/comments/{theirs['id']}", user="cleo")[0] == 403
        assert self.delete(f"/api/next/lists/{list_id}/comments/{theirs['id']}", user="ana")[0] == 200
        assert self.item(list_id, item_id)["commentCount"] == 1

    def test_who_may_comment(self):
        list_id, (item_id,) = self.task("Team", participants=["ben", "cleo"])
        self.engine("set", type="List", account="me", update={list_id: {"roles": {"ben": "commenter", "cleo": "viewer"}}})
        assert self.call(self.path(list_id, item_id), "POST", {"body": "ok"}, user="ben")[0] == 200
        assert self.call(self.path(list_id, item_id), "POST", {"body": "no"}, user="cleo")[0] == 403
        # Someone who can't open the list doesn't learn it exists.
        assert self.call(self.path(list_id, item_id), user="Dee")[0] == 404

    def test_bad_bodies_and_flag_off(self):
        list_id, (item_id,) = self.task()
        assert self.call(self.path(list_id, item_id), "POST", {"body": "   "})[0] == 422
        assert self.call(self.path(list_id, item_id), "POST", {"body": "x" * 8001})[0] == 413
        assert self.call(self.path(list_id, item_id), "POST", {"body": 5})[0] == 400
        self.flags_on = {"lists"}
        assert self.call(self.path(list_id, item_id))[0] == 404

    def test_deleting_the_line_deletes_its_comments(self):
        list_id, (item_id,) = self.task()
        assert self.call(self.path(list_id, item_id), "POST", {"body": "note"})[0] == 200
        self.engine("set", type="ListItem", account=list_id, destroy=[item_id])
        conn = sqlite3.connect(constants.DB_PATH)
        self.addCleanup(conn.close)
        assert conn.execute("SELECT COUNT(*) FROM list_item_comments").fetchone()[0] == 0


class SealedCommentsTest(PlannerE2EETest):
    def test_sealed_bodies_need_a_claimed_id(self):
        list_id, item_id = self.e2e_list(assignees=["ben"])
        path = f"/api/next/lists/{list_id}/items/{item_id}/comments"
        code, claimed = self.call("/api/next/lists/e2ee/claim", "POST", {"kind": "comment"})
        assert code == 200 and claimed["id"]
        assert self.call(path, "POST", {"id": claimed["id"], "body": "plain words"})[1]["error"] == "plain_rejected"
        assert self.call(path, "POST", {"body": sealed()})[0] == 422
        body = sealed()
        code, made = self.call(path, "POST", {"id": claimed["id"], "body": body, "push": push_for(f"list:{list_id}")})
        assert code == 200 and made["id"] == claimed["id"] and made["body"] == body
        # ben's alert says general words; the sealed push carries the real ones.
        (alert,) = [item for item in self.feed("ben") if item["kind"] == "list.comment"]
        assert body not in (alert.get("body") or "") and "e2e1" not in (alert.get("title") or "")
        # The claim is used up.
        assert self.call(path, "POST", {"id": claimed["id"], "body": sealed()})[0] in (409, 422)
